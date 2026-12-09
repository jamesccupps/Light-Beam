package app.beam.android

import android.Manifest
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import app.beam.android.core.BeamException
import app.beam.android.core.BeamLog
import app.beam.android.core.Device
import app.beam.android.core.Pairing
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.Duration

/**
 * Android 1.29 (Beam 1.53): the app's own log and Beam's own problems. An error is written to beam.log and counted by
 * kind (numbers and ids as N and H), the network's only written; what was counted goes to the server after a connect
 * (and is kept when it can't go); a crash is written at once and its count read back after the next start; another
 * device's `log-request` gets the log's end.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class Problems129Test {
    private val app: BeamApp get() = ApplicationProvider.getApplicationContext()
    private var fake: FakeBeam? = null

    private fun idleUntil(what: String, timeoutMs: Long = 20_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20))
            if (condition()) return
            Thread.sleep(10)
        }
        throw AssertionError("timed out: $what")
    }

    private fun kinds(body: JSONObject?): Map<String, Int> {
        val arr = body?.optJSONArray("problems") ?: return emptyMap()
        return (0 until arr.length()).map { arr.getJSONObject(it) }.associate { it.getString("kind") to it.getInt("count") }
    }

    @After
    fun stop() {
        app.connection.release("service")
        app.unpair()
        fake?.close()
        BeamLog.takeProblems()
    }

    @Test
    fun errorsAreCountedByKindAndTheNetworksAreNot() {
        BeamLog.takeProblems()
        assertEquals("Catch-up: ApiException N at H", BeamLog.normalize("Catch-up:  ApiException 404\nat deadbeef12"))
        for (t in listOf(SocketTimeoutException("read timed out"), UnknownHostException("beam"), BeamException("bad gateway", 502), BeamException("x", 504),
            IOException("unexpected end of stream on http://x"), kotlinx.coroutines.CancellationException("left"))) {
            assertTrue("the network's: $t", BeamLog.isNetwork(t))
        }
        for (t in listOf(BeamException("Not found", 404), FileNotFoundException("/x"), IOException("No space left on device"), IllegalStateException("x"))) {
            assertFalse("not the network's: $t", BeamLog.isNetwork(t))
        }
        BeamLog.error("Upload", IllegalStateException("boom 12"))
        BeamLog.error("Upload", IllegalStateException("boom 13"))
        BeamLog.error("Upload", SocketTimeoutException("slow"))
        BeamLog.error("Catch-up 5f3a9b2c11", BeamException("Not found", 404))
        val body = BeamLog.takeProblems()
        assertEquals(mapOf("Upload: IllegalStateException" to 2, "Catch-up H: BeamException" to 1), kinds(body))
        val upload = (0 until body!!.getJSONArray("problems").length()).map { body.getJSONArray("problems").getJSONObject(it) }.first { it.getString("kind").startsWith("Upload") }
        assertEquals("the last one's words", "boom 13", upload.getString("sample"))
        assertNull("taken: none left", BeamLog.takeProblems())
        // a report that didn't go comes back, counts added up
        BeamLog.error("Upload", IllegalStateException("boom 14"))
        BeamLog.putBack(body)
        assertEquals(mapOf("Upload: IllegalStateException" to 3, "Catch-up H: BeamException" to 1), kinds(BeamLog.takeProblems()))
        // all of it in the log, the network's too
        val log = BeamLog.tail()
        assertTrue(log, log.contains("Upload: IllegalStateException: boom 12"))
        assertTrue(log, log.contains("Upload: SocketTimeoutException: slow"))
    }

    @Test
    fun aCrashIsWrittenAtOnceAndCountedAfterTheNextStart() {
        BeamLog.takeProblems()
        BeamLog.crash(Thread.currentThread(), NullPointerException("item was null"))
        assertTrue("kept for the next start", File(app.filesDir, "problems.pending").isFile)
        BeamLog.takeProblems() // (this process "ends"; the next start reads the file)
        BeamLog.init(app)
        assertFalse(File(app.filesDir, "problems.pending").exists())
        val k = kinds(BeamLog.takeProblems())
        assertEquals(mapOf("Crashed: NullPointerException" to 1), k)
        val log = BeamLog.tail()
        assertTrue(log, Regex("Crashed \\(.+\\): NullPointerException: item was null at ").containsMatchIn(log))
        assertTrue(log, log.contains("Problems: 1 kept from the last run (it crashed) go to the server"))
    }

    @Test
    fun theyGoToTheServerAfterAConnectAndTheLogGoesToWhoAsks() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        BeamLog.takeProblems()
        val f = FakeBeam(listOf("stream-modes", "items-since", "problems")).also { fake = it }
        f.devices = JSONArray().put(Device("desk00000001", "Desk", "windows", true, System.currentTimeMillis()).toJson())
        BeamLog.error("Sharing", IllegalArgumentException("no such file 4"))
        app.completePairing(Pairing.Link(f.url, "k"), "Problems Phone", "fakebeam01")
        app.connection.acquire("service")
        idleUntil("a report after the connect", 30_000) { f.problemReports.isNotEmpty() }
        assertEquals(mapOf("Sharing: IllegalArgumentException" to 1), kinds(f.problemReports.first()))
        assertNull("sent, so gone here", BeamLog.takeProblems())

        Thread.sleep(500) // (its "sent" line is written as the answer comes back)
        f.send("log-request", JSONObject().put("id", "ask00000001"))
        idleUntil("the log's answer") { f.logAnswers.isNotEmpty() }
        val answer = f.logAnswers.first()
        assertEquals("ask00000001", answer.getString("id"))
        assertEquals("beam.log", answer.getString("name"))
        val text = answer.getString("text")
        assertTrue(text, text.contains("Sharing: IllegalArgumentException: no such file 4"))
        assertTrue(text, text.contains("Events: connected"))
        assertTrue(text, text.contains("Problems: sent to the server (Sharing: IllegalArgumentException ×1)"))
    }

    @Test
    fun aServerWithoutThemKeepsThemHere() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        BeamLog.takeProblems()
        val f = FakeBeam(listOf("stream-modes", "items-since")).also { fake = it }
        BeamLog.error("Sharing", IllegalArgumentException("x"))
        app.completePairing(Pairing.Link(f.url, "k"), "Problems Phone", "fakebeam01")
        app.connection.acquire("service")
        idleUntil("connected") { f.streamsOpened.isNotEmpty() }
        Thread.sleep(6_000)
        assertTrue("nothing sent: ${f.requests}", f.requests.none { it.contains("/problems") })
        assertNotNull("still here", BeamLog.takeProblems())
    }
}
