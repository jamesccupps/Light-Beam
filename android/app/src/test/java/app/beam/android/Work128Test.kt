package app.beam.android

import app.beam.android.core.Device
import app.beam.android.remote.RemoteControl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Android 1.28 (Beam 1.50, the work agent 1.4): a work PC's `can.power` and its sessions (`status.screens`) are read
 * and kept; the viewer for one of its Remote Desktop sessions is #remote=<id>&screen=<n>.
 */
@RunWith(RobolectricTestRunner::class)
class Work128Test {
    @Test
    fun aWorkPcsPowerAndSessions() {
        val json = """{"id":"work-0123456789abcdef","name":"Main Server","platform":"work","online":true,"lastSeen":1,"work":true,
            "can":{"remoteControl":true,"power":true},
            "status":{"os":"Windows Server 2019","screens":[{"id":1,"user":"admin","state":"active","console":true},
              {"id":3,"user":"CORP\\alice","state":"active","rdp":true},{"id":4,"user":"bob","state":"disconnected","rdp":true},{"id":"x"}]}}"""
        val d = Device.parse(JSONObject(json))
        assertTrue(d.can.power)
        assertTrue("kept across a save", Device.parse(d.toJson()).can.power)
        val s = d.status!!.screens
        assertEquals(listOf(1, 3, 4), s.map { it.id })
        assertEquals(listOf(3), s.filter { it.rdp && it.active }.map { it.id })
        assertEquals("CORP\\alice", s[1].user)
        assertFalse(Device.parse(JSONObject("""{"id":"desk0000001","name":"Desk","platform":"windows","online":true,"lastSeen":2}""")).can.power)
        val base = "https://beam.example.ts.net/".toHttpUrl()
        assertEquals("https://beam.example.ts.net/#remote=work-0123456789abcdef&screen=3", RemoteControl.pageUrl(base, d.id, 3))
        assertEquals("https://beam.example.ts.net/#remote=work-0123456789abcdef", RemoteControl.pageUrl(base, d.id))
    }
}
