package app.beam.android.core

import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

/** Thrown when a transfer was cancelled by the user. */
class TransferCancelledException : Exception("Cancelled")

/**
 * Thrown when a transfer was paused (Android's time limit for background transfers, or the user). The
 * server keeps the upload session and the partial download stays on disk, so it resumes later.
 */
class TransferPausedException : Exception("Paused")

/** (1.16) Getting a file ready to send would leave this phone too little free space. Not retried. */
class NoRoomException : IOException("Not enough free space on this phone to get the file ready.")

/**
 * (1.20.2, the 2026-11-21 audit's finding 17) The file being sent can't be opened or read any more (deleted or moved
 * before it was read, a cloud file its app can't supply, a removed card): not the network. Not retried as a lost
 * connection (that held every upload behind it for ten minutes); the upload stops and the next one goes.
 */
class SourceUnreadableException(cause: Throwable?) : IOException("Can't read this file any more", cause)

/** A failure opening or reading the source, told apart from the request's own (inside [Uploader.run] only). */
private class SourceReadException(cause: IOException) : IOException(cause.message, cause)

/** The source's stream, its read failures marked as the file's (not the connection's). */
private class SourceInput(private val inner: InputStream) : InputStream() {
    override fun read(): Int = try {
        inner.read()
    } catch (e: IOException) {
        throw SourceReadException(e)
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int = try {
        inner.read(b, off, len)
    } catch (e: IOException) {
        throw SourceReadException(e)
    }

    override fun skip(n: Long): Long = try {
        inner.skip(n)
    } catch (e: IOException) {
        throw SourceReadException(e)
    }

    override fun available(): Int = try {
        inner.available()
    } catch (_: IOException) {
        0
    }

    override fun close() = inner.close()
}

/** Something that can be uploaded: must know its size up front and be re-openable at any offset. */
interface UploadSource {
    val name: String
    val size: Long
    val mime: String

    /** Opens a stream positioned at [offset]. */
    fun open(offset: Long): InputStream
}

/** Where a download goes. Must survive failures so the download can resume from [length]. */
interface DownloadSink {
    /** Bytes already stored (the resume point). */
    fun length(): Long

    /** Opens a stream positioned at [offset], discarding anything stored after it. */
    fun open(offset: Long): OutputStream

    /** (1.22) What's stored, from the start, to check it against the server's SHA-256; null: it can't be read back. */
    fun openRead(): InputStream? = null
}

/**
 * (1.22, server 1.40 `sha256`) A file's SHA-256 as its bytes are read for sending, in order: bytes read again (a chunk
 * sent once more) count once, and a part never read here (an upload resumed further on) is read once by [catchUp].
 */
internal class RunningDigest(private val source: UploadSource) {
    private val md = MessageDigest.getInstance("SHA-256")
    private var hex: String? = null

    /** How much of the file, from its start, is in the hash. */
    var upTo = 0L
        private set

    /** [n] bytes of [b] from [off] were read at [pos] in the file. */
    fun feed(pos: Long, b: ByteArray, off: Int, n: Int) {
        val end = minOf(pos + n, source.size) // (never past the file: the check that it didn't grow reads one more)
        if (hex != null || end <= upTo || pos > upTo) return
        val skip = (upTo - pos).toInt()
        md.update(b, off + skip, (end - upTo).toInt())
        upTo = end
    }

    /** Reads the part before [pos] that isn't in the hash yet (an upload resumed further on than this run read). */
    fun catchUp(pos: Long) {
        if (pos <= upTo) return
        source.open(upTo).use { input ->
            val buf = ByteArray(64 * 1024)
            while (upTo < pos) {
                val n = input.read(buf, 0, minOf(buf.size.toLong(), pos - upTo).toInt())
                if (n < 0) throw SourceChangedException()
                md.update(buf, 0, n)
                upTo += n
            }
        }
    }

    /** The whole file's SHA-256 in hex, once every byte is in; null before. */
    fun hex(): String? {
        hex?.let { return it }
        if (upTo != source.size) return null
        return md.digest().joinToString("") { "%02x".format(it) }.also { hex = it }
    }
}

/** (1.22) A stream of the file being sent that feeds [digest] with what's read, where it was read. */
private class HashingInput(private val inner: InputStream, private var pos: Long, private val digest: RunningDigest) : InputStream() {
    override fun read(): Int {
        val b = inner.read()
        if (b >= 0) {
            digest.feed(pos, byteArrayOf(b.toByte()), 0, 1)
            pos++
        }
        return b
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        val n = inner.read(b, off, len)
        if (n > 0) {
            digest.feed(pos, b, off, n)
            pos += n
        }
        return n
    }

    override fun skip(n: Long): Long = inner.skip(n).also { pos += it }
    override fun available(): Int = inner.available()
    override fun close() = inner.close()
}

/**
 * Resumable upload (docs/API.md "Sending files: resumable"): create a session, PUT chunks at the server's
 * offset, and after a network failure resync the offset (`GET /api/uploads/{id}`, or the 409 body) and
 * carry on with exponential backoff. The file is streamed chunk by chunk, never loaded into memory.
 */
class Uploader(
    private val api: BeamApi,
    private val source: UploadSource,
    private val to: List<String>,
    private val listener: Listener = object : Listener {},
    private val maxFailures: Int = 25,
    private val sleep: (Long) -> Unit = { Thread.sleep(it) },
    /** A picture's size in pixels, if known (sent along so previews have the right shape early). */
    private val size: Pair<Int, Int>? = null,
    /**
     * The server lists `big-chunks` (1.4): each PUT carries about [CHUNK_TARGET_MS] of sending at the speed the
     * last one went, at least [BIG_CHUNK_MIN], at most the server's `maxChunkSize`. Each chunk waits a round trip
     * for its answer before the next one starts: 8 MB chunks left a 25 ms, 50 MB/s link idle 21 % of the time.
     * Bounded requests (not one PUT for the whole file) give clean checkpoints if Android stops the app, and
     * nobody has checked how `tailscale serve` treats a request that runs for hours.
     */
    private val bigChunks: Boolean = false,
    /**
     * (1.22) The server lists `sha256` (1.40): the last PUT carries the file's SHA-256, and the server refuses other
     * bytes (422 `checksum`): then it's sent again from the start, once.
     */
    private val checksums: Boolean = false,
) {
    interface Listener {
        fun onStarted(uploadId: String) {}
        fun onProgress(sent: Long, total: Long) {}
        fun onRetry(attempt: Int, error: Throwable, delayMs: Long) {}
    }

    /** The server's upload id (also the id of the finished item). */
    @Volatile var uploadId: String? = null
        private set

    @Volatile private var cancelled = false
    @Volatile private var paused = false
    @Volatile private var kicked = false
    private val holder = CallHolder()

    /** Stops for good and deletes the server's partial upload. */
    fun cancel() {
        cancelled = true
        holder.cancel()
    }

    /** Stops but keeps the server's partial upload, so [run] with the same id resumes it. */
    fun pause() {
        paused = true
        holder.cancel()
    }

    /** The network changed: drop the request in flight and carry on over the new network right away. */
    fun kick() {
        kicked = true
        holder.abortCurrent()
    }

    /** Uploads the file and returns the new item. Pass [resumeId] to continue an earlier session. */
    fun run(resumeId: String? = null): Item {
        val backoff = Backoff()
        var failures = 0
        var id: String? = resumeId
        var offset = -1L // -1: ask the server
        var chunk = UploadInfo.DEFAULT_CHUNK
        var minChunk = chunk
        var maxChunk = chunk
        fun sizes(info: UploadInfo) {
            maxChunk = if (bigChunks) maxOf(info.maxChunkSize, info.chunkSize) else info.chunkSize
            minChunk = if (bigChunks) minOf(BIG_CHUNK_MIN, maxChunk).coerceAtLeast(info.chunkSize) else info.chunkSize
            chunk = chunk.coerceIn(minChunk, maxChunk) // a size measured before a resync stays
        }
        var input: InputStream? = null
        var inputPos = -1L
        var sourceFailures = 0 // (1.20.2) in a row: the file couldn't be opened or read
        var digest = if (checksums) RunningDigest(source) else null // (1.22)
        var damaged = 0 // (1.22) times the server found other bytes than these (422 checksum)

        fun retryAfter(e: Throwable) {
            if (kicked) {
                // A deliberate reconnect after a network change isn't a failure.
                kicked = false
                return
            }
            failures++
            if (failures > maxFailures) throw e
            val delay = backoff.next()
            listener.onRetry(failures, e, delay)
            sleepChecked(delay)
        }

        try {
            while (true) {
                checkStopped()
                try {
                    if (id == null) {
                        val info = api.createUpload(source.name, source.size, source.mime, to, size?.first ?: 0, size?.second ?: 0)
                        id = info.id
                        sizes(info)
                        offset = info.offset
                        uploadId = id
                        listener.onStarted(info.id)
                    } else if (offset < 0) {
                        try {
                            val info = api.uploadStatus(id)
                            sizes(info)
                            offset = info.offset
                            if (uploadId == null) {
                                uploadId = id
                                listener.onStarted(id)
                            }
                        } catch (e: BeamException) {
                            if (e.status != 404) throw e
                            // The session is gone: it either finished (the item has the same id) or expired.
                            finishedItem(id)?.let { return it }
                            id = null
                            failures++
                            if (failures > maxFailures) throw e
                            continue
                        }
                    }

                    val start = offset
                    listener.onProgress(start, source.size)
                    var len = minOf(chunk, source.size - start)
                    // (1.22) The last PUT carries the hash, known only once every byte is read: a long last chunk stops
                    // [TAIL] short, and the tail is read into memory first (below).
                    if (digest != null && start + len == source.size && len > TAIL) len -= TAIL
                    if (input == null || inputPos != start) {
                        try {
                            input?.close()
                        } catch (_: IOException) {
                        }
                        input = null
                        input = try {
                            digest?.catchUp(start)
                            val opened = SourceInput(source.open(start))
                            if (digest != null) HashingInput(opened, start, digest) else opened
                        } catch (e: SourceChangedException) {
                            throw e
                        } catch (e: IOException) {
                            throw SourceReadException(e)
                        }
                        inputPos = start
                    }
                    val last = start + len == source.size
                    var sha256: String? = null
                    val from: InputStream = if (digest != null && last) {
                        // (1.22) The tail into memory (at most TAIL): every byte is in the hash before the PUT goes.
                        val tail = ByteArray(len.toInt())
                        var got = 0
                        while (got < tail.size) {
                            val n = input.read(tail, got, tail.size - got)
                            if (n < 0) throw SourceChangedException()
                            got += n
                        }
                        sha256 = digest.hex()
                        if (input.read() >= 0) throw SourceChangedException() // more than it said: never sent cut short
                        ByteArrayInputStream(tail)
                    } else {
                        input
                    }
                    val body = ChunkBody(from, len, last = last) { listener.onProgress(start + it, source.size) }
                    inputPos = -1 // unknown until the chunk went through
                    val t0 = System.nanoTime()
                    val result = api.putChunk(id, start, body, holder, sha256)
                    inputPos = start + len
                    chunk = nextChunk(len, (System.nanoTime() - t0) / 1_000_000, minChunk, maxChunk)
                    failures = 0
                    sourceFailures = 0
                    backoff.reset()
                    if (result.done) {
                        listener.onProgress(source.size, source.size)
                        return result.item ?: api.item(id)
                    }
                    offset = result.offset
                } catch (e: BeamException) {
                    checkStopped()
                    val serverOffset = e.offset
                    when {
                        // (1.22, server 1.40) The server's bytes aren't this file's: it dropped them; once more from the start.
                        e.status == 422 && e.reason == "checksum" && digest != null && ++damaged <= 1 -> {
                            try {
                                input?.close()
                            } catch (_: IOException) {
                            }
                            input = null
                            inputPos = -1
                            digest = RunningDigest(source)
                            id = null
                            offset = -1
                        }
                        e.status == 409 && serverOffset != null -> {
                            // Same offset means the server is still writing an interrupted chunk: wait a bit.
                            if (serverOffset == offset) retryAfter(e)
                            offset = serverOffset
                        }
                        e.status == 404 && id != null -> {
                            offset = -1
                            retryAfter(e)
                        }
                        // 410: the server moved; the app switches the address and the retry follows it.
                        e.status >= 500 || e.status == 408 || e.status == 429 || e.status == 410 || (e.status == 400 && serverOffset != null) -> {
                            retryAfter(e)
                            offset = -1
                        }
                        else -> throw e
                    }
                } catch (e: SourceChangedException) {
                    throw e
                } catch (e: SourceReadException) {
                    // (1.20.2) The file, not the connection: once more after a second (a provider's hiccup), then it stops.
                    checkStopped()
                    holder.abortCurrent() // (a chunk cut off by its file: its connection isn't used again)
                    try {
                        input?.close()
                    } catch (_: IOException) {
                    }
                    input = null
                    inputPos = -1
                    if (++sourceFailures > 1) throw SourceUnreadableException(e.cause)
                    sleepChecked(1000)
                    if (id != null) offset = -1
                } catch (e: IOException) {
                    checkStopped()
                    retryAfter(e)
                    if (id != null) offset = -1
                }
            }
        } finally {
            try {
                input?.close()
            } catch (_: IOException) {
            }
            if (cancelled) id?.let { uploadId ->
                try {
                    api.cancelUpload(uploadId)
                } catch (_: Exception) {
                }
            }
        }
    }

    companion object {
        /** Server 1.4 `big-chunks`: each PUT carries about this long of sending (the gap between them costs < 1 %)… */
        const val CHUNK_TARGET_MS = 4_000L

        /** …and at least this much. */
        const val BIG_CHUNK_MIN = 64L * 1024 * 1024

        /** (1.22) The last PUT's most (read into memory, so the file's hash is known before it goes). */
        const val TAIL = 1024L * 1024

        /** The next chunk: [CHUNK_TARGET_MS] at the speed of the last one ([sent] bytes in [ms]), within [min]…[max]. */
        fun nextChunk(sent: Long, ms: Long, min: Long, max: Long): Long {
            if (max <= min || sent <= 0) return min
            return (sent.toDouble() / ms.coerceAtLeast(1) * CHUNK_TARGET_MS).toLong().coerceIn(min, max)
        }
    }

    private fun finishedItem(id: String): Item? = try {
        api.item(id).takeIf { it.isFile && it.size == source.size }
    } catch (e: BeamException) {
        if (e.status == 404) null else throw e
    }

    private fun checkStopped() {
        if (cancelled) throw TransferCancelledException()
        if (paused) throw TransferPausedException()
    }

    private fun sleepChecked(ms: Long) {
        checkStopped()
        try {
            sleep(ms)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        checkStopped()
    }
}

/**
 * Downloads `GET /api/file/{id}` into a [DownloadSink], resuming with `Range: bytes=N-` after failures.
 * The retry budget counts failures in a row: any attempt that received bytes starts it over, so a
 * multi-GB download over a flaky connection keeps going as long as it makes progress.
 */
class Downloader(
    private val api: BeamApi,
    private val itemId: String,
    private val size: Long,
    private val sink: DownloadSink,
    private val listener: Listener = object : Listener {},
    private val maxFailures: Int = 25,
    private val sleep: (Long) -> Unit = { Thread.sleep(it) },
    /**
     * (1.22) The server lists `sha256` (1.40): what's saved is checked against its SHA-256 (`Repr-Digest`; a file that
     * was still arriving: the item's `sha256`); not the same: emptied and downloaded once more, then it fails.
     */
    private val checksums: Boolean = false,
) {
    interface Listener {
        fun onProgress(received: Long, total: Long) {}
        fun onRetry(attempt: Int, error: Throwable, delayMs: Long) {}
    }

    private val md: MessageDigest? = if (checksums) MessageDigest.getInstance("SHA-256") else null
    private var hashed = 0L // bytes of the sink, from its start, in [md]; -1: unknown
    private var expected: ByteArray? = null
    private var damaged = 0

    @Volatile private var cancelled = false
    @Volatile private var paused = false
    @Volatile private var kicked = false
    private val holder = CallHolder()

    fun cancel() {
        cancelled = true
        holder.cancel()
    }

    /** Stops but keeps what arrived, so the next [run] resumes from there. */
    fun pause() {
        paused = true
        holder.cancel()
    }

    /** The network changed: drop the request in flight and resume over the new network right away. */
    fun kick() {
        kicked = true
        holder.abortCurrent()
    }

    fun run() {
        val backoff = Backoff()
        var failures = 0

        fun retryAfter(e: Throwable, progressed: Boolean) {
            if (progressed) {
                failures = 0
                backoff.reset()
            }
            if (kicked) {
                kicked = false
                return
            }
            failures++
            if (failures > maxFailures) throw e
            val delay = backoff.next()
            listener.onRetry(failures, e, delay)
            checkStopped()
            try {
                sleep(delay)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            checkStopped()
        }

        while (true) {
            checkStopped()
            var received = 0L
            try {
                var have = sink.length()
                if (have > size) have = 0
                if (size > 0 && have == size) {
                    if (!verified()) continue // (1.22) damaged: emptied, once more
                    listener.onProgress(size, size)
                    return
                }
                api.openFile(itemId, have, holder).use { res ->
                    var start = 0L
                    if (res.code == 206) {
                        val range = res.header("Content-Range").orEmpty()
                        if (!range.startsWith("bytes $have-")) throw IOException("The server sent the wrong part of the file")
                        start = have
                    }
                    if (md != null) {
                        reprDigest(res.header("Repr-Digest"))?.let { expected = it }
                        digestTo(start)
                    }
                    val body = res.body ?: throw IOException("Empty download")
                    var got = start
                    listener.onProgress(got, size)
                    sink.open(start).use { out ->
                        body.byteStream().use { input ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                out.write(buf, 0, n)
                                if (md != null && hashed >= 0) {
                                    md.update(buf, 0, n)
                                    hashed += n
                                }
                                got += n
                                received += n
                                listener.onProgress(got, size)
                            }
                        }
                    }
                }
                val stored = sink.length()
                if (stored == size) {
                    if (!verified()) continue // (1.22) damaged: emptied, once more
                    return
                }
                throw IOException("Download incomplete ($stored of $size bytes)")
            } catch (e: BeamException) {
                checkStopped()
                when {
                    e.status == 416 -> {
                        if (sink.length() == size) return
                        sink.open(0).close()
                        retryAfter(e, progressed = false)
                    }
                    e.status >= 500 || e.status == 408 || e.status == 429 || e.status == 410 -> retryAfter(e, received > 0)
                    else -> throw e
                }
            } catch (e: IOException) {
                checkStopped()
                retryAfter(e, received > 0)
            }
        }
    }

    /**
     * (1.22) Brings the hash to [pos]: what the sink holds before it, read back when this run didn't write it (a download
     * resumed after a restart). A sink that can't be read back leaves it unknown (-1): that file isn't checked.
     */
    private fun digestTo(pos: Long) {
        val m = md ?: return
        if (hashed == pos) return
        m.reset()
        hashed = 0
        if (pos == 0L) return
        hashed = -1
        val input = try {
            sink.openRead()
        } catch (_: IOException) {
            null
        } ?: return
        var n = 0L
        input.use {
            val buf = ByteArray(64 * 1024)
            while (n < pos) {
                val r = it.read(buf, 0, minOf(buf.size.toLong(), pos - n).toInt())
                if (r < 0) return
                m.update(buf, 0, r)
                n += r
            }
        }
        hashed = pos
    }

    /**
     * (1.22) The whole file is in the sink: true when it's the server's (or there's nothing to check it against: an item
     * from before 1.40, a sink that can't be read back). False: it wasn't, and it's emptied for one more try.
     */
    private fun verified(): Boolean {
        val m = md ?: return true
        // A file that was still arriving has no Repr-Digest: its item has the hash (404: the server kept none of it).
        val want = expected ?: itemSha()?.also { expected = it } ?: return true
        digestTo(size)
        if (hashed != size) return true
        val ok = m.digest().contentEquals(want)
        hashed = 0
        if (ok) return true
        if (++damaged > 1) throw IOException("It arrived damaged twice (its SHA-256 isn't the server's)")
        sink.open(0).close()
        return false
    }

    /**
     * (1.22) The item's SHA-256 (null: an item from before 1.40). A live download can end a moment before the server has
     * made the upload an item: while the upload is still there it waits (as Windows 1.33 does; the server removes the one
     * and adds the other in one step, so with neither the server kept none of it: that 404 goes on, and the file goes).
     */
    private fun itemSha(): ByteArray? {
        repeat(40) {
            try {
                return api.item(itemId).sha256?.let(::hexBytes)
            } catch (e: BeamException) {
                if (e.status != 404) throw e
                val arriving = try {
                    api.uploadStatus(itemId)
                    true
                } catch (u: BeamException) {
                    if (u.status != 404) throw u
                    false
                }
                if (!arriving) return api.item(itemId).sha256?.let(::hexBytes) // an item by now, or that 404 goes on
                checkStopped()
                try {
                    sleep(500)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }
        throw IOException("The server is still finishing this file")
    }

    private fun checkStopped() {
        if (cancelled) throw TransferCancelledException()
        if (paused) throw TransferPausedException()
    }

    companion object {
        /** (1.22) `Repr-Digest: sha-256=:<base64>:` (RFC 9530) → the 32 bytes, or null. */
        fun reprDigest(header: String?): ByteArray? {
            val b64 = Regex("""sha-256=:([A-Za-z0-9+/=]+):""").find(header ?: return null)?.groupValues?.get(1) ?: return null
            return try {
                java.util.Base64.getDecoder().decode(b64).takeIf { it.size == 32 }
            } catch (_: IllegalArgumentException) {
                null
            }
        }

        /** 64 hex digits → the 32 bytes, or null. */
        fun hexBytes(hex: String): ByteArray? {
            if (!Regex("^[0-9a-fA-F]{64}$").matches(hex)) return null
            return ByteArray(32) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
        }
    }
}
