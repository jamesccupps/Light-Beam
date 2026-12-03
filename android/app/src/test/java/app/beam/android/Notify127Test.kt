package app.beam.android

import app.beam.android.core.Device
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Android 1.27 (Beam 1.48): a PC's notifications setting (`settings.notifications`: all, alerts, none; absent: all) is
 * read and kept across the app's own save; anything else counts as all.
 */
@RunWith(RobolectricTestRunner::class)
class Notify127Test {
    @Test
    fun aPcsNotificationsSettingIsReadAndKept() {
        val quiet = Device.parse(JSONObject("""{"id":"shopdesk001","name":"Shop Desktop","platform":"windows","online":true,"lastSeen":1,"settings":{"phoneNotifications":false,"notifications":"none"}}"""))
        assertEquals("none", quiet.notifications)
        assertEquals("none", Device.parse(quiet.toJson()).notifications)
        val alerts = Device.parse(JSONObject("""{"id":"camdesk0001","name":"Office Desktop","platform":"windows","online":true,"lastSeen":1,"settings":{"phoneNotifications":true,"notifications":"alerts"}}"""))
        val kept = Device.parse(alerts.toJson())
        assertEquals("alerts", kept.notifications)
        assertEquals(true, kept.phoneNotifications)
        assertEquals("all", Device.parse(JSONObject("""{"id":"desk0000001","name":"Desk","platform":"windows","online":true,"lastSeen":2}""")).notifications)
        assertEquals("all", Device.parse(JSONObject("""{"id":"desk0000002","name":"Desk 2","platform":"windows","online":true,"lastSeen":2,"settings":{"notifications":"loud"}}""")).notifications)
    }
}
