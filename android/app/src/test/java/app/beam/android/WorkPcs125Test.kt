package app.beam.android

import app.beam.android.core.Conversations
import app.beam.android.core.Device
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Android 1.25 (Beam 1.46, work PCs): a device the server marks `work` (a work PC with Beam's work agent: it sees
 * nothing of this Beam) is read and kept, but it has no conversation here (nothing is sent to it from the chat).
 */
@RunWith(RobolectricTestRunner::class)
class WorkPcs125Test {
    @Test
    fun aWorkPcIsReadAndKeptButIsNoConversation() {
        val work = Device.parse(JSONObject("""{"id":"work-0123456789abcdef","name":"Security Desktop","platform":"work","online":true,"lastSeen":1,"work":true}"""))
        assertTrue(work.work)
        assertTrue("kept across a save", Device.parse(work.toJson()).work)
        val desk = Device.parse(JSONObject("""{"id":"desk0000001","name":"Desk","platform":"windows","online":true,"lastSeen":2}"""))
        assertFalse(desk.work)
        val list = Conversations.summaries("phone000001", listOf(desk, work), emptyList(), emptyMap(), false)
        assertEquals(listOf(Conversations.ALL, "desk0000001"), list.map { it.key })
        // (1.26) once something came from it (a file copied from its drives), its conversation shows
        val item = app.beam.android.core.Item.parse(JSONObject("""{"id":"0123456789abcdef","kind":"file","name":"report.txt","size":5,"from":"work-0123456789abcdef","device":"Security Desktop","to":["phone000001"],"ts":5}"""))
        val after = Conversations.summaries("phone000001", listOf(desk, work), listOf(item), emptyMap(), false)
        assertEquals(setOf(Conversations.ALL, "desk0000001", "work-0123456789abcdef"), after.map { it.key }.toSet())
    }
}
