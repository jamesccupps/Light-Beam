package app.beam.android.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.random.Random

/**
 * (Android 1.22) F1 on the phone (server 1.40 `sha256`): the last PUT carries the file's SHA-256, the server's 422
 * `checksum` sends it again once, and a download is checked against `Repr-Digest` / the item's `sha256`. The first
 * tests need no server; the rest run against android-full's scratch server (skipped without it).
 */
class Checksum122Test {
    private val url = System.getProperty("beam.url").orEmpty()
    private val key = System.getProperty("beam.key").orEmpty()
    private val fastSleep: (Long) -> Unit = { Thread.sleep(minOf(it, 300)) }

    private fun server() = assumeTrue("Set BEAM_TEST_URL and BEAM_TEST_KEY to run the server tests", url.isNotEmpty() && key.isNotEmpty())
    private fun client(name: String) = TestNet.device(url, key, name, "android")
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)
    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    // ------------------------------------------------------------------ without a server

    @Test
    fun reprDigestAndHexAreRead() {
        val data = "hello".toByteArray()
        val b64 = java.util.Base64.getEncoder().encodeToString(sha256(data))
        assertArrayEquals(sha256(data), Downloader.reprDigest("sha-256=:$b64:"))
        assertArrayEquals(sha256(data), Downloader.reprDigest("sha-512=:AAAA:, sha-256=:$b64:"))
        assertNull(Downloader.reprDigest(null))
        assertNull(Downloader.reprDigest("sha-256=:AAAA:")) // not 32 bytes
        assertArrayEquals(sha256(data), Downloader.hexBytes(hex(sha256(data))))
        assertNull(Downloader.hexBytes("xyz"))
    }

    @Test
    fun runningDigestCountsRereadBytesOnceAndCatchesUp() {
        val data = Random(7).nextBytes(300_000)
        val source = MemorySource(data)
        // Read in order with a chunk read twice (sent once more), then the rest.
        val d = RunningDigest(source)
        d.feed(0, data, 0, 100_000)
        d.feed(50_000, data, 50_000, 100_000) // overlaps: only 100 000..150 000 is new
        d.feed(150_000, data, 150_000, 150_000)
        assertEquals(hex(sha256(data)), d.hex())
        // Resumed further on: the start read once beside it.
        val r = RunningDigest(source)
        r.catchUp(200_000)
        r.feed(200_000, data, 200_000, 100_000)
        assertEquals(hex(sha256(data)), r.hex())
        // Not every byte yet: no hash.
        val n = RunningDigest(source)
        n.feed(0, data, 0, 10)
        assertNull(n.hex())
        // A byte past the end (the check that the file didn't grow) changes nothing.
        val g = RunningDigest(source)
        g.feed(0, data, 0, data.size)
        g.feed(data.size.toLong(), byteArrayOf(1), 0, 1)
        assertEquals(hex(sha256(data)), g.hex())
    }

    // ------------------------------------------------------------------ uploads

    @Test
    fun uploadSendsItsHashAndTheServerKeepsIt() {
        server()
        val a = client("Checksum phone")
        assumeTrue("server 1.40 (sha256)", a.info().lists("sha256"))
        // 3 MB in one 8 MB chunk: the PUT stops 1 MB short and the tail carries the hash.
        val data = Random(1).nextBytes(3 * 1024 * 1024)
        val item = Uploader(a, MemorySource(data), emptyList(), sleep = fastSleep, checksums = true).run()
        assertEquals(hex(sha256(data)), a.item(item.id).sha256)
        // A small file (the whole of it the tail), and an empty one.
        val small = Random(2).nextBytes(1000)
        assertEquals(hex(sha256(small)), a.item(Uploader(a, MemorySource(small), emptyList(), sleep = fastSleep, checksums = true).run().id).sha256)
        val empty = Uploader(a, MemorySource(ByteArray(0)), emptyList(), sleep = fastSleep, checksums = true).run()
        assertEquals(hex(sha256(ByteArray(0))), a.item(empty.id).sha256)
    }

    @Test
    fun uploadThatBreaksOffMidChunkStillSendsTheRightHash() {
        server()
        val a = client("Checksum flaky")
        assumeTrue("server 1.40 (sha256)", a.info().lists("sha256"))
        val data = Random(3).nextBytes(5 * 1024 * 1024)
        val source = MemorySource(data, failAt = 2_500_000)
        val item = Uploader(a, source, emptyList(), sleep = fastSleep, checksums = true).run()
        assertTrue("it broke off once", source.failed)
        assertEquals(hex(sha256(data)), a.item(item.id).sha256)
    }

    @Test
    fun serverRefusingTheBytesSendsItAgainOnce() {
        server()
        val a = client("Checksum damaged")
        assumeTrue("server 1.40 (sha256)", a.info().lists("sha256"))
        val real = Random(4).nextBytes(3 * 1024 * 1024)
        // The server already holds the first MB of another file (an earlier run, say): the resumed upload's hash is this
        // file's, the server's bytes aren't: 422, then the whole file once more as a new upload.
        val other = real.copyOf().also { it[10] = (it[10] + 1).toByte() }
        val info = a.createUpload("damaged.bin", real.size.toLong(), "application/octet-stream", emptyList())
        a.putChunk(info.id, 0, ChunkBody(ByteArrayInputStream(other, 0, 1024 * 1024), 1024L * 1024) {}, CallHolder())
        val started = AtomicInteger()
        val item = Uploader(a, MemorySource(real), emptyList(), object : Uploader.Listener {
            override fun onStarted(uploadId: String) {
                started.incrementAndGet()
            }
        }, sleep = fastSleep, checksums = true).run(resumeId = info.id)
        assertTrue("a new upload after the 422", item.id != info.id && started.get() == 2)
        assertEquals(hex(sha256(real)), a.item(item.id).sha256)
        // (A second 422 stops it with the server's message: a run from the start hashes the very bytes it sends, so only
        // a file changing under a reopened stream, or a damaged link, gets there; no test can make that happen on cue.)
    }

    // ------------------------------------------------------------------ downloads

    private fun uploaded(a: BeamApi, data: ByteArray): Item = Uploader(a, MemorySource(data), emptyList(), sleep = fastSleep, checksums = true).run()

    @Test
    fun downloadIsCheckedAndAResumedOneToo() {
        server()
        val a = client("Checksum download")
        assumeTrue("server 1.40 (sha256)", a.info().lists("sha256"))
        val data = Random(5).nextBytes(2 * 1024 * 1024)
        val item = uploaded(a, data)
        val sink = MemorySink()
        Downloader(a, item.id, item.size, sink, sleep = fastSleep, checksums = true).run()
        assertArrayEquals(data, sink.bytes())
        // Broken off once, resumed with a range: the hash still covers the whole file.
        val flaky = MemorySink(breakEveryPassAfter = 700_000)
        Downloader(a, item.id, item.size, flaky, sleep = fastSleep, checksums = true).run()
        assertTrue("it broke off and went on", flaky.opens >= 2)
        assertArrayEquals(data, flaky.bytes())
        // Resumed after a restart (what was saved before is read back), and already complete (only checked).
        val half = MemorySink().also { it.preload(data.copyOf(1_000_000)) }
        Downloader(a, item.id, item.size, half, sleep = fastSleep, checksums = true).run()
        assertArrayEquals(data, half.bytes())
        val whole = MemorySink().also { it.preload(data) }
        Downloader(a, item.id, item.size, whole, sleep = fastSleep, checksums = true).run()
        assertEquals(0, whole.opens)
    }

    @Test
    fun damagedDownloadIsFetchedAgainOnceThenFails() {
        server()
        val a = client("Checksum damaged download")
        assumeTrue("server 1.40 (sha256)", a.info().lists("sha256"))
        val data = Random(6).nextBytes(1024 * 1024)
        val item = uploaded(a, data)
        // What arrives is hashed as it's written; what was saved before (a restart) is read back. A wrong part from before:
        // the whole file doesn't match, it's emptied and downloaded again, then right.
        val part = MemorySink().also { it.preload(ByteArray(400_000)) }
        Downloader(a, item.id, item.size, part, sleep = fastSleep, checksums = true).run()
        assertArrayEquals(data, part.bytes())
        // A complete file of the right size but other bytes: the same.
        val wrong = MemorySink().also { it.preload(ByteArray(data.size)) }
        Downloader(a, item.id, item.size, wrong, sleep = fastSleep, checksums = true).run()
        assertArrayEquals(data, wrong.bytes())
        // Damaged on every pass (each breaks off and what it kept reads back wrong): it stops after the second.
        val always = MemorySink(breakEveryPassAfter = 300_000, rotReads = true)
        try {
            Downloader(a, item.id, item.size, always, sleep = fastSleep, checksums = true).run()
            fail("expected it to fail")
        } catch (e: IOException) {
            assertTrue(e.message!!, e.message!!.contains("damaged twice"))
        }
        // Without the switch (an older server), nothing is checked: as before.
        val plain = MemorySink().also { it.preload(ByteArray(400_000)) }
        Downloader(a, item.id, item.size, plain, sleep = fastSleep).run()
        assertTrue(!plain.bytes().contentEquals(data))
    }

    @Test
    fun aFileStillArrivingIsCheckedAgainstItsItem() {
        server()
        val pc = TestNet.device(url, key, "Checksum sending PC", "windows")
        val phone = client("Checksum receiving phone")
        assumeTrue("server 1.40 (sha256) and live downloads", pc.info().let { it.lists("sha256") && it.lists("live-download") })
        phone.me() // (a device the server knows, to send to)
        val data = Random(8).nextBytes(2 * 1024 * 1024)
        val started = java.util.concurrent.CountDownLatch(1)
        var id: String? = null
        var failed: Throwable? = null
        val up = kotlin.concurrent.thread {
            try {
                Uploader(pc, SlowSource(data, 256 * 1024, 100), listOf(phone.deviceId), object : Uploader.Listener {
                    override fun onStarted(uploadId: String) {
                        id = uploadId
                        started.countDown()
                    }
                }, sleep = fastSleep, checksums = true).run()
            } catch (e: Throwable) {
                failed = e
                started.countDown()
            }
        }
        assertTrue(started.await(10, java.util.concurrent.TimeUnit.SECONDS))
        assertNull("the upload: $failed", failed)
        val sink = MemorySink()
        // No Repr-Digest while it arrives: the item's sha256 at the end (waiting while the server finishes it).
        Downloader(phone, id!!, data.size.toLong(), sink, sleep = fastSleep, checksums = true).run()
        up.join(30_000)
        assertArrayEquals(data, sink.bytes())
    }

    // ------------------------------------------------------------------ helpers

    /** An in-memory file; throws once when reading reaches [failAt] (-1: never). */
    private class MemorySource(private val data: ByteArray, private val failAt: Long = -1) : UploadSource {
        override val name = "file.bin"
        override val size = data.size.toLong()
        override val mime = "application/octet-stream"
        @Volatile var failed = false

        override fun open(offset: Long): InputStream = object : InputStream() {
            var pos = offset
            override fun read(): Int {
                val b = ByteArray(1)
                return if (read(b, 0, 1) < 0) -1 else b[0].toInt() and 0xff
            }
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (pos >= size) return -1
                var n = minOf(len.toLong(), size - pos).toInt()
                if (!failed && failAt in pos until pos + n) {
                    if (failAt == pos) {
                        failed = true
                        throw IOException("simulated network drop")
                    }
                    n = (failAt - pos).toInt()
                }
                System.arraycopy(data, pos.toInt(), b, off, n)
                pos += n
                return n
            }
        }
    }

    /** A source that hands out its bytes slowly: [pauseMs] after every [step] bytes. */
    private class SlowSource(private val data: ByteArray, private val step: Int, private val pauseMs: Long) : UploadSource {
        override val name = "arriving.bin"
        override val size = data.size.toLong()
        override val mime = "application/octet-stream"
        override fun open(offset: Long): InputStream = object : InputStream() {
            private val inner = ByteArrayInputStream(data, offset.toInt(), data.size - offset.toInt())
            private var sinceSleep = 0
            override fun read(): Int = inner.read()
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (sinceSleep >= step) {
                    Thread.sleep(pauseMs)
                    sinceSleep = 0
                }
                val n = inner.read(b, off, minOf(len, step - sinceSleep))
                if (n > 0) sinceSleep += n
                return n
            }
        }
    }

    /**
     * An in-memory download target that can be read back. [breakEveryPassAfter]: each pass from the start breaks off
     * once past that many bytes, keeping the piece it was given; [rotReads]: what's read back has its first byte changed.
     */
    private class MemorySink(private val breakEveryPassAfter: Long = Long.MAX_VALUE, private val rotReads: Boolean = false) : DownloadSink {
        private var data = ByteArray(0)
        private var len = 0
        private var brokeThisPass = false
        var opens = 0

        fun bytes() = data.copyOf(len)
        fun preload(b: ByteArray) {
            data = b.copyOf()
            len = b.size
        }
        override fun length() = len.toLong()
        override fun openRead(): InputStream {
            val b = data.copyOf(len)
            if (rotReads && b.isNotEmpty()) b[0] = (b[0] + 1).toByte()
            return ByteArrayInputStream(b)
        }
        override fun open(offset: Long): OutputStream {
            opens++
            len = offset.toInt()
            if (offset == 0L) brokeThisPass = false
            return object : OutputStream() {
                override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
                override fun write(b: ByteArray, off: Int, n: Int) {
                    if (len + n > data.size) data = data.copyOf(maxOf(len + n, data.size * 2))
                    System.arraycopy(b, off, data, len, n)
                    len += n
                    if (!brokeThisPass && len > breakEveryPassAfter) {
                        brokeThisPass = true
                        throw IOException("simulated disconnect")
                    }
                }
            }
        }
    }
}
