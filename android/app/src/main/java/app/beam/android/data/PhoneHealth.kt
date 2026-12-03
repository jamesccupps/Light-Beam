package app.beam.android.data

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.usage.NetworkStats
import android.app.usage.NetworkStatsManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.telephony.TelephonyManager
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar

/**
 * (1.24) This phone's health for Beam (status `phone`, server 1.45 `phone-health`; the user: "monitor my phone like we
 * do with hwblackbox on other devices ... what's taking all the battery and all the device info and network and
 * everything"): the battery in detail (level, charging and how, temperature, voltage and current, Android's word for
 * its health, charge cycles, about how much it holds when full), heat (Android's thermal state), battery saver, Doze,
 * the screen, memory, Android and its security patch, the network (Wi-Fi's signal, band and link, or mobile bars),
 * data since the phone started and, with Android's Usage access (the user turns it on), how long each app was used
 * today and the data it sent and got. Which app uses the battery Android keeps to itself: never guessed here.
 *
 * Reading costs nothing much (a sticky broadcast, a few system services; Usage access's queries are the only real
 * work) and it's read only when StatusReporter is about to report anyway.
 */
class PhoneHealth(private val context: Context, private val prefs: Prefs? = null) {

    /** What this phone would report right now (`phone`). */
    fun read(now: Long = System.currentTimeMillis()): JSONObject {
        val out = JSONObject().put("at", now)
        runCatching { battery() }.getOrNull()?.let { out.put("battery", it) }
        val pm = context.getSystemService(PowerManager::class.java)
        if (pm != null) {
            runCatching { THERMAL.getOrNull(pm.currentThermalStatus) }.getOrNull()?.let { out.put("thermal", it) }
            if (Build.VERSION.SDK_INT >= 30) {
                runCatching { pm.getThermalHeadroom(0) }.getOrNull()?.takeIf { it.isFinite() && it >= 0f && it <= 10f }
                    ?.let { out.put("headroom", Math.round(it * 100) / 100.0) }
            }
            runCatching { out.put("saver", pm.isPowerSaveMode) }
            runCatching { out.put("idle", pm.isDeviceIdleMode) }
            runCatching { out.put("screen", pm.isInteractive) }
        }
        runCatching {
            val am = context.getSystemService(ActivityManager::class.java)
            val mi = ActivityManager.MemoryInfo()
            am?.getMemoryInfo(mi)
            if (mi.totalMem > 0) out.put("memory", JSONObject().put("avail", mi.availMem.coerceIn(0, mi.totalMem)).put("total", mi.totalMem).apply { if (mi.lowMemory) put("low", true) })
        }
        out.put("android", JSONObject().put("release", Build.VERSION.RELEASE.orEmpty().ifEmpty { Build.VERSION.SDK_INT.toString() }.take(20)).put("sdk", Build.VERSION.SDK_INT).apply {
            val patch = Build.VERSION.SECURITY_PATCH.orEmpty()
            if (PATCH.matches(patch)) put("patch", patch)
        })
        runCatching { network() }.getOrNull()?.let { out.put("net", it) }
        runCatching { data() }.getOrNull()?.let { out.put("data", it) }
        val allowed = usageAllowed()
        out.put("usage", if (allowed) "on" else "off")
        if (allowed) runCatching { apps(now) }.getOrNull()?.takeIf { it.length() > 0 }?.let { out.put("apps", it) }
        return out
    }

    /** When the phone last started (`bootedAt`, to the minute: "Up since"). */
    fun bootedAt(now: Long = System.currentTimeMillis()): Long = (now - SystemClock.elapsedRealtime()) / 60_000L * 60_000L

    /** Android's Usage access for Beam (turned on by the user in Android's settings). */
    fun usageAllowed(): Boolean = runCatching {
        val ops = context.getSystemService(AppOpsManager::class.java) ?: return false
        @Suppress("DEPRECATION")
        val mode = if (Build.VERSION.SDK_INT >= 29) ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        else ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        mode == AppOpsManager.MODE_ALLOWED
    }.getOrDefault(false)

    private fun battery(): JSONObject? {
        val sticky = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val bm = context.getSystemService(BatteryManager::class.java)
        var level = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.takeIf { it in 0..100 }
        if (level == null && sticky != null) {
            val raw = sticky.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = sticky.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
            if (raw >= 0 && scale > 0) level = (raw * 100 / scale).coerceIn(0, 100)
        }
        if (level == null) return null
        val plugged = sticky?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val status = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = bm?.isCharging ?: (status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)
        val out = JSONObject().put("level", level).put("charging", charging)
        out.put("plug", when {
            plugged and BatteryManager.BATTERY_PLUGGED_AC != 0 -> "ac"
            plugged and BatteryManager.BATTERY_PLUGGED_USB != 0 -> "usb"
            plugged and BatteryManager.BATTERY_PLUGGED_WIRELESS != 0 -> "wireless"
            Build.VERSION.SDK_INT >= 33 && plugged and BatteryManager.BATTERY_PLUGGED_DOCK != 0 -> "dock"
            else -> ""
        })
        if (sticky != null) {
            val tenths = sticky.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
            if (tenths in -400..1000) out.put("tempC", tenths / 10.0)
            val mv = sticky.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1)
            if (mv in 1..10_000) out.put("voltageMv", mv)
            HEALTH[sticky.getIntExtra(BatteryManager.EXTRA_HEALTH, -1)]?.let { out.put("health", it) }
            if (Build.VERSION.SDK_INT >= 34) {
                val cycles = sticky.getIntExtra(BatteryManager.EXTRA_CYCLE_COUNT, -1)
                if (cycles in 0..100_000) out.put("cycles", cycles)
            }
        }
        if (bm != null) {
            // Microamperes, + into the battery (Android's convention; a phone that says it the other way round, as seen
            // while it's unplugged, is turned round, and remembered).
            val ua = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)
            if (ua != Int.MIN_VALUE && ua != 0 && kotlin.math.abs(ua) < 30_000_000) {
                if (plugged == 0 && prefs != null) {
                    if (ua > 50_000 && !prefs.batteryCurrentInverted) prefs.batteryCurrentInverted = true
                    else if (ua < -50_000 && prefs.batteryCurrentInverted) prefs.batteryCurrentInverted = false
                }
                val sign = if (prefs?.batteryCurrentInverted == true) -1 else 1
                out.put("currentMa", sign * ua / 1000)
            }
            val counter = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER) // µAh left
            if (counter != Int.MIN_VALUE && counter > 0 && level >= 20) {
                val full = counter / 1000.0 / (level / 100.0)
                if (full in 500.0..50_000.0) out.put("fullMah", Math.round(full / 10.0) * 10)
            }
        }
        return out
    }

    /** The network under any VPN (Tailscale is one): Wi-Fi first, then Ethernet, then mobile data. */
    private fun network(): JSONObject {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return JSONObject().put("type", "none")
        @Suppress("DEPRECATION")
        val all = runCatching { cm.allNetworks.toList() }.getOrDefault(emptyList()).mapNotNull { n -> cm.getNetworkCapabilities(n)?.let { n to it } }
            .filter { (_, c) -> c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN) }
        val pick = all.firstOrNull { it.second.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) }
            ?: all.firstOrNull { it.second.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) }
            ?: all.firstOrNull { it.second.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) }
        val active = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        if (pick == null) return JSONObject().put("type", if (active?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true) "vpn" else "none")
        val caps = pick.second
        val type = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "cellular"
        }
        val out = JSONObject().put("type", type).put("metered", !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
        caps.linkDownstreamBandwidthKbps.takeIf { it > 0 }?.let { out.put("downKbps", it) }
        caps.linkUpstreamBandwidthKbps.takeIf { it > 0 }?.let { out.put("upKbps", it) }
        if (type == "wifi") {
            runCatching {
                val wm = context.applicationContext.getSystemService(WifiManager::class.java)
                @Suppress("DEPRECATION")
                val info = wm?.connectionInfo
                if (info != null) {
                    val w = JSONObject()
                    if (info.rssi in -127..-1) w.put("rssi", info.rssi)
                    if (info.linkSpeed > 0) w.put("linkMbps", info.linkSpeed)
                    if (info.frequency > 0) w.put("freqMhz", info.frequency)
                    if (Build.VERSION.SDK_INT >= 30) STANDARDS[info.wifiStandard]?.let { w.put("std", it) }
                    if (w.length() > 0) out.put("wifi", w)
                }
            }
        } else if (type == "cellular") {
            runCatching {
                val level = context.getSystemService(TelephonyManager::class.java)?.signalStrength?.level
                if (level != null && level in 0..4) out.put("cell", JSONObject().put("level", level))
            }
        }
        return out
    }

    private fun data(): JSONObject {
        val out = JSONObject()
        fun put(k: String, v: Long) { if (v >= 0) out.put(k, v) }
        put("rx", TrafficStats.getTotalRxBytes())
        put("tx", TrafficStats.getTotalTxBytes())
        put("mobileRx", TrafficStats.getMobileRxBytes())
        put("mobileTx", TrafficStats.getMobileTxBytes())
        return out
    }

    /** Today's apps (Usage access): how long each was in front, and what it sent and got; the 12 that did most. */
    private fun apps(now: Long): JSONArray {
        val start = Calendar.getInstance().apply { timeInMillis = now; set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0) }.timeInMillis
        val pm = context.packageManager
        class Use(var fgMs: Long = 0, var rx: Long = 0, var tx: Long = 0)
        val byPkg = HashMap<String, Use>()
        runCatching {
            val usm = context.getSystemService(UsageStatsManager::class.java)
            usm?.queryAndAggregateUsageStats(start, now)?.forEach { (pkg, s) ->
                if (s.totalTimeInForeground > 0) byPkg.getOrPut(pkg) { Use() }.fgMs += s.totalTimeInForeground
            }
        }
        runCatching {
            val nsm = context.getSystemService(NetworkStatsManager::class.java) ?: return@runCatching
            for (kind in listOf(ConnectivityManager.TYPE_WIFI, ConnectivityManager.TYPE_MOBILE)) {
                val stats = runCatching { nsm.querySummary(kind, null, start, now) }.getOrNull() ?: continue
                val bucket = NetworkStats.Bucket()
                while (stats.hasNextBucket()) {
                    stats.getNextBucket(bucket)
                    val pkg = when (bucket.uid) {
                        Process.SYSTEM_UID, NetworkStats.Bucket.UID_REMOVED, NetworkStats.Bucket.UID_TETHERING -> SYSTEM
                        else -> pm.getPackagesForUid(bucket.uid)?.firstOrNull() ?: continue
                    }
                    val u = byPkg.getOrPut(pkg) { Use() }
                    u.rx += bucket.rxBytes
                    u.tx += bucket.txBytes
                }
                stats.close()
            }
        }
        val named = byPkg.entries.map { (pkg, u) -> Triple(nameOf(pm, pkg), u, (u.fgMs / 60_000L).toInt()) }
            .groupBy { it.first }.map { (name, list) ->
                Use(list.sumOf { it.second.fgMs }, list.sumOf { it.second.rx }, list.sumOf { it.second.tx }).let { name to it }
            }
            .filter { (_, u) -> u.fgMs >= 60_000L || u.rx + u.tx >= 1_048_576L }
            .sortedWith(compareByDescending<Pair<String, Use>> { it.second.fgMs }.thenByDescending { it.second.rx + it.second.tx })
            .take(APPS_MAX)
        return JSONArray().apply {
            for ((name, u) in named) put(JSONObject().put("name", name).put("fgMin", (u.fgMs / 60_000L).toInt().coerceIn(0, 1440)).apply {
                if (u.rx > 0) put("rx", u.rx)
                if (u.tx > 0) put("tx", u.tx)
            })
        }
    }

    private fun nameOf(pm: PackageManager, pkg: String): String {
        if (pkg == SYSTEM) return "Android system"
        val label = runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrNull()
        return (label?.takeIf { it.isNotBlank() } ?: pkg).replace(Regex("[\\u0000-\\u001f\\u007f]"), "").trim().take(60).ifEmpty { pkg.take(60) }
    }

    companion object {
        const val APPS_MAX = 12
        private const val SYSTEM = "\u0000system"
        private val PATCH = Regex("^\\d{4}-\\d{2}-\\d{2}$")
        private val THERMAL = listOf("none", "light", "moderate", "severe", "critical", "emergency", "shutdown")
        private val HEALTH = mapOf(
            BatteryManager.BATTERY_HEALTH_GOOD to "good", BatteryManager.BATTERY_HEALTH_OVERHEAT to "overheat",
            BatteryManager.BATTERY_HEALTH_DEAD to "dead", BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE to "over-voltage",
            BatteryManager.BATTERY_HEALTH_COLD to "cold", BatteryManager.BATTERY_HEALTH_UNSPECIFIED_FAILURE to "failure",
            BatteryManager.BATTERY_HEALTH_UNKNOWN to "unknown",
        )
        private val STANDARDS = mapOf(4 to "n", 5 to "ac", 6 to "ax", 8 to "be")
    }
}
