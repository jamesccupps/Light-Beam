package app.beam.android

import android.app.ActivityManager
import android.app.AppOpsManager
import android.content.Intent
import android.os.BatteryManager
import android.os.Looper
import android.os.Process
import androidx.test.core.app.ApplicationProvider
import app.beam.android.core.Pairing
import app.beam.android.data.PhoneHealth
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

/**
 * 1.24 (server 1.45 `phone-health`; the user: "monitor my phone like we do with hwblackbox on other devices"): what
 * [PhoneHealth] reads (the battery in detail, heat, memory, Android, the network; app use only with Usage access), a
 * phone that says its battery current the other way round, and when it's sent: in a status report of its own with
 * `bootedAt`, to a server that takes it, at most every 5 minutes but at once on a plug or unplug, never when it's off.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class PhoneHealth124Test {
    private val app: BeamApp get() = ApplicationProvider.getApplicationContext()
    private var fake: FakeBeam? = null

    @After
    fun tearDown() {
        app.connection.release("service")
        if (app.prefs.paired) app.unpair()
        fake?.close()
        app.prefs.phoneHealth = true
        app.prefs.batteryCurrentInverted = false
    }

    private fun idle(ms: Long = 20) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    private fun idleUntil(what: String, timeoutMs: Long = 10_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            idle()
            if (condition()) return
            Thread.sleep(10)
        }
        throw AssertionError("timed out: $what")
    }

    /** The app sends from a background thread (Robolectric refuses the network on the main one). */
    private fun offMain(block: () -> Unit) {
        val th = Thread(block)
        th.start()
        th.join(10_000)
    }

    @Suppress("DEPRECATION")
    private fun battery(level: Int, plugged: Int, charging: Boolean, currentUa: Int, tenthsC: Int = 384, mv: Int = 4012, health: Int = BatteryManager.BATTERY_HEALTH_GOOD, cycles: Int = 210) {
        app.sendStickyBroadcast(
            Intent(Intent.ACTION_BATTERY_CHANGED)
                .putExtra(BatteryManager.EXTRA_LEVEL, level).putExtra(BatteryManager.EXTRA_SCALE, 100)
                .putExtra(BatteryManager.EXTRA_PLUGGED, plugged)
                .putExtra(BatteryManager.EXTRA_STATUS, if (charging) BatteryManager.BATTERY_STATUS_CHARGING else BatteryManager.BATTERY_STATUS_DISCHARGING)
                .putExtra(BatteryManager.EXTRA_TEMPERATURE, tenthsC).putExtra(BatteryManager.EXTRA_VOLTAGE, mv)
                .putExtra(BatteryManager.EXTRA_HEALTH, health).putExtra(BatteryManager.EXTRA_CYCLE_COUNT, cycles),
        )
        val bm = shadowOf(app.getSystemService(BatteryManager::class.java))
        bm.setIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY, level)
        bm.setIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW, currentUa)
        bm.setIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER, 2_914_000)
        bm.setIsCharging(charging)
    }

    @Test
    fun readsTheBatteryHeatMemoryAndroidAndTheNetworkAndNoAppsWithoutUsageAccess() {
        battery(62, BatteryManager.BATTERY_PLUGGED_WIRELESS, true, 850_000)
        shadowOf(app.getSystemService(AppOpsManager::class.java)).setMode(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), app.packageName, AppOpsManager.MODE_IGNORED)
        shadowOf(app.getSystemService(ActivityManager::class.java)).setMemoryInfo(ActivityManager.MemoryInfo().apply { totalMem = 16L shl 30; availMem = 5L shl 30 })
        val j = PhoneHealth(app, app.prefs).read(1_800_000_000_000L)
        assertEquals(1_800_000_000_000L, j.getLong("at"))
        val b = j.getJSONObject("battery")
        assertEquals(62, b.getInt("level"))
        assertTrue(b.getBoolean("charging"))
        assertEquals("wireless", b.getString("plug"))
        assertEquals(38.4, b.getDouble("tempC"), 0.001)
        assertEquals(4012, b.getInt("voltageMv"))
        assertEquals("+ into the battery, in mA", 850, b.getInt("currentMa"))
        assertEquals("good", b.getString("health"))
        assertEquals(210, b.getInt("cycles"))
        assertEquals("2,914 mAh left at 62 %: about 4,700 when full", 4700, b.getInt("fullMah"))
        assertEquals("none", j.getString("thermal"))
        assertEquals(JSONObject().put("avail", 5L shl 30).put("total", 16L shl 30).toString(), j.getJSONObject("memory").toString())
        assertEquals(36, j.getJSONObject("android").getInt("sdk"))
        assertTrue("a network (none, Wi-Fi, mobile…)", j.getJSONObject("net").has("type"))
        assertEquals("off", j.getString("usage"))
        assertFalse("no apps without Usage access", j.has("apps"))
        assertTrue(j.has("screen") && j.has("saver") && j.has("idle"))
    }

    @Test
    fun aPhoneThatSaysItsBatteryCurrentTheOtherWayRoundIsTurnedRoundAndRemembered() {
        val health = PhoneHealth(app, app.prefs)
        battery(50, 0, false, 400_000) // unplugged, yet "into the battery": this phone says it the other way round
        assertEquals(-400, health.read().getJSONObject("battery").getInt("currentMa"))
        assertTrue(app.prefs.batteryCurrentInverted)
        battery(51, BatteryManager.BATTERY_PLUGGED_AC, true, -1_200_000) // charging, said as negative here
        assertEquals(1200, health.read().getJSONObject("battery").getInt("currentMa"))
        battery(50, 0, false, -300_000) // a phone that says it Android's way: as it is
        assertEquals(-300, health.read().getJSONObject("battery").getInt("currentMa"))
        assertFalse(app.prefs.batteryCurrentInverted)
    }

    private fun connect(features: List<String>): FakeBeam {
        val f = FakeBeam(features).also { fake = it }
        app.completePairing(Pairing.Link(f.url, "bt_phone_health_token_0001"), "Pixel", "fakebeam01")
        app.connection.acquire("service")
        idleUntil("connected") { app.connection.streamId != null && app.repo.state.value.info != null }
        return f
    }

    @Test
    fun sentToAServerThatTakesItAtMostEveryFiveMinutesAtOnceOnAPlugAndNeverWhenOff() {
        battery(70, 0, false, -350_000)
        val f = connect(listOf("stream-modes", "device-status", "phone-health"))
        idleUntil("its health reported after the connect") { f.statuses.any { it.has("phone") } }
        val body = f.statuses.first { it.has("phone") }
        assertTrue("with when it started", body.getLong("bootedAt") > 0)
        assertEquals(70, body.getJSONObject("phone").getJSONObject("battery").getInt("level"))
        assertFalse("its own report: the rest isn't in it", body.has("os"))
        val sent = { f.statuses.count { it.has("phone") } }
        val n = sent()
        offMain { app.status.sendHealth(false) }
        assertEquals("within 5 minutes: nothing new", n, sent())
        battery(70, BatteryManager.BATTERY_PLUGGED_USB, true, 900_000)
        offMain { app.status.sendHealth(true) }
        assertEquals("plugged in: at once", n + 1, sent())
        assertTrue(f.statuses.last { it.has("phone") }.getJSONObject("phone").getJSONObject("battery").getBoolean("charging"))
        app.prefs.phoneHealth = false
        offMain { app.status.sendHealth(false, force = true) }
        assertEquals("off in Settings: never", n + 1, sent())
    }

    @Test
    fun neverSentToAServerWithoutIt() {
        battery(70, 0, false, -350_000)
        val f = connect(listOf("stream-modes", "device-status"))
        idleUntil("the usual status") { f.statuses.any { it.has("battery") } }
        offMain { app.status.sendHealth(null, force = true) }
        assertTrue(f.statuses.none { it.has("phone") })
    }
}
