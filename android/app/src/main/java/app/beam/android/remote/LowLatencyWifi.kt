package app.beam.android.remote

import android.content.Context
import android.net.wifi.WifiManager

/**
 * (1.22.1) Android's low-latency Wi-Fi mode while the remote-control viewer is in sight: the phone's Wi-Fi doesn't doze
 * between packets. Dozing, the access point holds what comes for the phone until it wakes, so on the same network as
 * the PC a round trip went anywhere from 1 to 900 ms (the user's phone, 2026-12-02, with the PC and a Pi on the same
 * access point at 1-5 ms); Tailscale then gave up on the direct path for its relay, and the session failed.
 *
 * Android applies the mode only while the app is in the foreground with the screen on, and turns Wi-Fi's power saving
 * off for it where the phone has no low-latency mode of its own. Held while the viewer is started, let go when it
 * stops: never longer than the viewer is on screen. Nothing here may stop the viewer: a phone that refuses it simply
 * goes without.
 */
class LowLatencyWifi(context: Context) {
    private val lock: WifiManager.WifiLock? = runCatching {
        context.applicationContext.getSystemService(WifiManager::class.java)
            ?.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "Beam:remote-control")
            ?.apply { setReferenceCounted(false) }
    }.getOrNull()

    /** Whether the mode is asked for now. */
    val held: Boolean get() = runCatching { lock?.isHeld == true }.getOrDefault(false)

    fun hold() {
        runCatching { lock?.acquire() }
    }

    fun release() {
        runCatching { if (lock?.isHeld == true) lock.release() }
    }
}
