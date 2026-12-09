package app.beam.android.core

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.net.ProtocolException
import java.net.SocketException
import java.net.UnknownHostException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.cancellation.CancellationException

/**
 * (1.29, server 1.53) This app's own log, `beam.log` in its files (512 KB, one old copy), and Beam's own problems. The
 * user, 2026-12-08: "Why do I have to always be the one to tell you about bugs or what we should implement into this?"
 * The Windows app has had a log from its start; this app had none, so nothing it ran into was ever seen. As the Windows
 * app's: never message text, keys or tokens, only ids, kinds and states. Another device's Device info → Beam log (the
 * `log-request` event) and `beam collect "<phone>" beam-log` read its end.
 *
 * [error]s are also counted by kind (where it was and the exception's type; numbers and long ids as N and H) and sent to
 * the server (POST /api/devices/me/problems, [BeamApp.sendProblems]) a minute after the first since the last report:
 * Device info's "Beam's own problems", `beam problems` and an alert for a kind new to this phone. Left out: the network
 * (the server restarting, Tailscale, a timeout), which comes with every deploy and which nothing here can fix. A crash
 * is written at once and its count kept in `problems.pending` until after the next start.
 */
object BeamLog {
    private const val MAX_BYTES = 512 * 1024L
    private const val KIND_MAX = 120
    private const val SAMPLE_MAX = 300
    private const val MAX_KINDS = 50

    @Volatile private var dir: File? = null
    private val writer = Executors.newSingleThreadExecutor { r -> Thread(r, "Beam log").apply { isDaemon = true; priority = Thread.MIN_PRIORITY } }
    private val stamp = ThreadLocal.withInitial { SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.ROOT) }

    private class Kind(var count: Int, var sample: String, var at: Long)
    private val pending = LinkedHashMap<String, Kind>()

    /** Something was counted: the app sends it a minute later ([BeamApp]). */
    @Volatile var onProblem: (() -> Unit)? = null

    private val file: File? get() = dir?.let { File(it, "beam.log") }
    private val pendingFile: File? get() = dir?.let { File(it, "problems.pending") }

    fun init(context: Context) {
        dir = context.filesDir
        restore()
    }

    fun write(message: String) {
        val f = file ?: return
        val line = line(message)
        writer.execute { append(f, line) }
    }

    private fun line(message: String) = "${stamp.get()!!.format(Date())}  ${message.replace("\r", " ").replace("\n", " / ")}\n"

    private fun append(f: File, line: String) {
        try {
            if (f.length() > MAX_BYTES) {
                val old = File(f.parentFile, "beam.log.old")
                old.delete()
                f.renameTo(old)
            }
            f.appendText(line)
        } catch (_: Exception) {
        }
    }

    /** Written, and counted among Beam's own problems unless it's the network's. */
    fun error(context: String, e: Throwable?) {
        write("$context: ${describe(e)}")
        val t = unwrap(e) ?: return
        if (!isNetwork(t)) note("$context: ${t.javaClass.simpleName}", t.message.orEmpty())
    }

    fun describe(e: Throwable?): String = if (e == null) "?" else "${e.javaClass.simpleName}: ${e.message}" + (e.cause?.let { " / ${it.message}" } ?: "")

    private fun unwrap(e: Throwable?): Throwable? {
        var t = e
        var i = 0
        while (t != null && i++ < 8 && (t is java.lang.reflect.InvocationTargetException || t is java.util.concurrent.ExecutionException) && t.cause != null) t = t.cause
        return t
    }

    /**
     * The server out of reach or restarting (Tailscale's 502 meanwhile), a timeout, a connection that dropped, a call
     * cancelled on purpose. A file that can't be written is an [IOException] too, but not one of these: it counts.
     */
    fun isNetwork(t: Throwable): Boolean = when (t) {
        is CancellationException -> true
        is BeamException -> t.status <= 0 || t.status == 408 || t.status == 429 || t.status in 502..504
        is SocketException, is UnknownHostException, is InterruptedIOException, is SSLException, is EOFException, is ProtocolException -> true
        is IOException -> t.javaClass.name.startsWith("okhttp3.") || (t.message ?: "").let { m ->
            m.contains("unexpected end of stream", true) || m.contains("Canceled", true) || m.contains("connection", true) || m.contains("stream was reset", true)
        }
        else -> false
    }

    fun note(kind: String, sample: String) {
        val k = normalize(kind)
        if (k.isEmpty()) return
        synchronized(pending) {
            val x = pending[k] ?: if (pending.size >= MAX_KINDS) return else Kind(0, "", 0).also { pending[k] = it }
            x.count++
            x.sample = oneLine(sample, SAMPLE_MAX)
            x.at = System.currentTimeMillis()
        }
        onProblem?.invoke()
    }

    fun normalize(kind: String): String {
        val s = oneLine(kind, KIND_MAX * 2).replace(Regex("\\b[0-9a-fA-F]{8,}\\b"), "H").replace(Regex("\\d+"), "N")
        return s.take(KIND_MAX).trim()
    }

    private fun oneLine(s: String, max: Int): String =
        s.map { if (it.isISOControl() || it == '\u2028' || it == '\u2029') ' ' else it }.joinToString("").replace(Regex("\\s+"), " ").trim().take(max)

    val hasProblems: Boolean get() = synchronized(pending) { pending.isNotEmpty() }

    /** What was counted, as the server takes it ({ problems: [...] }), and forgotten here; null when nothing was. */
    fun takeProblems(): JSONObject? {
        val list = synchronized(pending) {
            if (pending.isEmpty()) return null
            pending.entries.toList().also { pending.clear() }
        }
        val arr = JSONArray()
        for ((kind, x) in list) arr.put(JSONObject().put("kind", kind).put("count", x.count).put("at", x.at).apply { if (x.sample.isNotEmpty()) put("sample", x.sample) })
        return JSONObject().put("problems", arr)
    }

    /** A report that didn't go: back among the pending ones (counts added up), for the next try. */
    fun putBack(body: JSONObject) {
        val arr = body.optJSONArray("problems") ?: return
        synchronized(pending) {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val kind = o.optString("kind")
                if (kind.isEmpty()) continue
                val x = pending[kind]
                if (x != null) {
                    x.count += o.optInt("count")
                    x.at = maxOf(x.at, o.optLong("at"))
                } else if (pending.size < MAX_KINDS) pending[kind] = Kind(o.optInt("count"), o.optString("sample"), o.optLong("at"))
            }
        }
    }

    /** A short summary for this log: "Catch-up: IllegalStateException ×2; …". */
    fun summary(body: JSONObject): String {
        val arr = body.optJSONArray("problems") ?: return ""
        return (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.joinToString("; ") { "${it.optString("kind")} ×${it.optInt("count")}" }
    }

    // ---------------------------------------------------------------- a crash

    /** From the uncaught-exception handler: straight to the file (the process ends next), its count kept. */
    fun crash(thread: Thread, e: Throwable) {
        try {
            val top = e.stackTrace.take(6).joinToString(" < ") { "${it.className.substringAfterLast('.')}.${it.methodName}:${it.lineNumber}" }
            file?.let { append(it, line("Crashed (${thread.name}): ${describe(e)} at $top")) }
            note("Crashed: ${(unwrap(e) ?: e).javaClass.simpleName}", "${e.message.orEmpty()} at $top")
            keep()
        } catch (_: Throwable) {
        }
    }

    private fun keep() {
        val f = pendingFile ?: return
        val body = synchronized(pending) {
            if (pending.isEmpty()) return
            JSONArray().also { arr -> for ((kind, x) in pending) arr.put(JSONObject().put("kind", kind).put("count", x.count).put("at", x.at).put("sample", x.sample)) }
        }
        try { f.writeText(JSONObject().put("problems", body).toString()) } catch (_: Exception) {}
    }

    private fun restore() {
        val f = pendingFile ?: return
        if (!f.isFile) return
        try {
            val body = JSONObject(f.readText())
            putBack(body)
            write("Problems: ${body.optJSONArray("problems")?.length() ?: 0} kept from the last run (it crashed) go to the server")
        } catch (_: Exception) {
        } finally {
            f.delete()
        }
    }

    // ---------------------------------------------------------------- the log's end, for another device

    /** The last [maxBytes] of beam.log (with the old copy's end before it when needed), what's queued written first. */
    fun tail(maxBytes: Int = 1024 * 1024): String {
        try { writer.submit {}.get(2, TimeUnit.SECONDS) } catch (_: Exception) {}
        val d = dir ?: return ""
        val cur = readEnd(File(d, "beam.log"), maxBytes)
        val more = maxBytes - cur.size
        val old = if (more > 0) readEnd(File(d, "beam.log.old"), more) else ByteArray(0)
        return String(old + cur, Charsets.UTF_8)
    }

    private fun readEnd(f: File, max: Int): ByteArray {
        if (!f.isFile) return ByteArray(0)
        return try {
            RandomAccessFile(f, "r").use { r ->
                val n = minOf(r.length(), max.toLong()).toInt()
                r.seek(r.length() - n)
                ByteArray(n).also { r.readFully(it) }
            }
        } catch (_: IOException) {
            ByteArray(0)
        }
    }
}
