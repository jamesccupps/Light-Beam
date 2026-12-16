package app.beam.android.ui

import android.content.Context
import android.content.Intent
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.net.toUri
import androidx.lifecycle.lifecycleScope
import app.beam.android.BeamApp
import app.beam.android.R
import app.beam.android.core.Device
import app.beam.android.core.Format
import com.google.android.material.snackbar.Snackbar
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What can be done to another device (server 1.3): ring it (to find it), stop ringing it, wake it up
 * (Wake-on-LAN, when it's offline and the server knows its network card) and open Remote Desktop to it
 * (a Windows PC that accepts it, when a Remote Desktop app is installed here). Server 1.6: control a PC that
 * allows it (a locked one shows Remote Desktop, as before), and the kill switch: end whoever controls it, or turn its
 * remote control off (never on: that's only at the PC).
 */
object DeviceActions {
    /** The entries that apply to [d] right now, for its menu. [anchor]: where results show (a snackbar). */
    fun entries(activity: AppCompatActivity, d: Device, anchor: View): List<ActionSheet.Entry> {
        val app = BeamApp.from(activity)
        val list = ArrayList<ActionSheet.Entry>()
        // Being controlled right now: first, so it's quick to end if something looks wrong.
        if (app.remote.available) {
            for (s in app.remote.controlling(d.id)) {
                list += ActionSheet.Entry(R.drawable.ic_remote_control, activity.getString(R.string.remote_controlled_by_end, viewerName(activity, s.viewer))) {
                    endControl(activity, d, s.id, anchor)
                }
            }
        }
        if (d.can.ring) {
            list += if (app.ringer.isRinging(d.id)) {
                ActionSheet.Entry(R.drawable.ic_mute, activity.getString(R.string.device_stop_ringing)) { ring(activity, d, stop = true, anchor) }
            } else {
                ActionSheet.Entry(R.drawable.ic_ring, activity.getString(R.string.device_ring)) { ring(activity, d, stop = false, anchor) }
            }
        }
        // (1.22; server 1.42.1) On while its Beam app isn't: Remote Desktop (to sign in there) first, and no Wake.
        val pcOn = d.pcOnLine() != null
        val rdp = remoteDesktopIntent(activity, d)
        if (pcOn && rdp != null) {
            list += ActionSheet.Entry(R.drawable.ic_desktop, activity.getString(R.string.device_remote_desktop_sign_in)) { activity.startActivity(rdp) }
        }
        if (canWake(d) && !pcOn) list += ActionSheet.Entry(R.drawable.ic_power, activity.getString(R.string.device_wake)) { wake(activity, d, anchor) }
        // (1.30, server 1.57) at its lock or sign-in screen, its sign-in helper connected: sign in from here
        if (app.remote.canSignIn(d)) {
            list += ActionSheet.Entry(R.drawable.ic_remote_control, activity.getString(R.string.device_sign_in)) {
                activity.startActivity(RemoteActivity.intent(activity, d.id))
            }
        }
        if (app.remote.canControl(d)) {
            list += ActionSheet.Entry(R.drawable.ic_remote_control, activity.getString(R.string.device_control)) {
                activity.startActivity(RemoteActivity.intent(activity, d.id))
            }
            // (1.28, server 1.50) a work PC's Remote Desktop sessions going on: each one's own screen
            if (d.work) for (s in d.status?.screens.orEmpty().filter { it.rdp && it.active }) {
                list += ActionSheet.Entry(R.drawable.ic_desktop, activity.getString(R.string.device_control_session, s.user ?: activity.getString(R.string.device_session_n, s.id))) {
                    activity.startActivity(RemoteActivity.intent(activity, d.id, s.id))
                }
            }
        }
        if (!pcOn) rdp?.let { intent ->
            list += ActionSheet.Entry(R.drawable.ic_desktop, activity.getString(R.string.device_remote_desktop)) { activity.startActivity(intent) }
        }
        if (canBrowseFiles(app, d)) {
            list += ActionSheet.Entry(R.drawable.ic_folder, activity.getString(R.string.device_shared_folders)) {
                activity.startActivity(FilesActivity.intent(activity, d.id))
            }
        }
        if (canRunCommands(app, d)) {
            list += ActionSheet.Entry(R.drawable.ic_terminal, activity.getString(R.string.device_run_command)) {
                activity.startActivity(FilesActivity.commandsIntent(activity, d.id))
            }
        }
        // (1.28, server 1.46) a work PC's agent: restart, shut down, sign out, lock
        if (d.work && d.can.power && d.online) {
            list += ActionSheet.Entry(R.drawable.ic_power, activity.getString(R.string.device_power)) { askPower(activity, d, anchor) }
        }
        if (app.remote.available && d.status?.remoteControl == true && !d.work) {
            list += ActionSheet.Entry(R.drawable.ic_power, activity.getString(R.string.remote_turn_off)) { turnOffControl(activity, d, anchor) }
        }
        return list
    }

    /** Who a session's viewer is, for "Being controlled from …". */
    fun viewerName(ctx: Context, id: String): String {
        val app = BeamApp.from(ctx)
        return if (id == app.repo.me) ctx.getString(R.string.remote_this_phone) else app.repo.state.value.devicesById[id]?.name ?: id
    }

    /** The kill switch: ends session [id] controlling [d]. */
    fun endControl(activity: AppCompatActivity, d: Device, id: String, anchor: View) {
        val app = BeamApp.from(activity)
        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { app.remote.end(id) } }
            result.onSuccess { Snackbar.make(anchor, activity.getString(R.string.remote_ended, d.name), Snackbar.LENGTH_SHORT).show() }
                .onFailure { Snackbar.make(anchor, Format.error(it), Snackbar.LENGTH_LONG).show() }
        }
    }

    /** Turns [d]'s remote control off (its sessions end); only the PC itself can turn it on again. */
    fun turnOffControl(activity: AppCompatActivity, d: Device, anchor: View) {
        val app = BeamApp.from(activity)
        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { app.remote.turnOff(d.id) } }
            result.onSuccess { Snackbar.make(anchor, activity.getString(R.string.remote_turned_off, d.name), Snackbar.LENGTH_LONG).show() }
                .onFailure { Snackbar.make(anchor, Format.error(it), Snackbar.LENGTH_LONG).show() }
        }
    }

    /** (1.28) What a work PC does, picked from a list: [POWER] (action, delay in seconds, what it says). */
    private val POWER = listOf(
        Triple("restart", 60, R.string.power_restart_1m), Triple("restart", 0, R.string.power_restart_now),
        Triple("shutdown", 60, R.string.power_shutdown_1m), Triple("shutdown", 0, R.string.power_shutdown_now),
        Triple("signout", 0, R.string.power_signout), Triple("lock", 0, R.string.power_lock), Triple("cancel", 0, R.string.power_cancel),
    )

    fun askPower(activity: AppCompatActivity, d: Device, anchor: View) {
        var picked = 0
        com.google.android.material.dialog.MaterialAlertDialogBuilder(activity)
            .setTitle(activity.getString(R.string.power_title, d.name))
            .setSingleChoiceItems(POWER.map { activity.getString(it.third) }.toTypedArray(), 0) { _, which -> picked = which }
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.power_do) { _, _ -> power(activity, d, POWER[picked], anchor) }
            .show()
    }

    private fun power(activity: AppCompatActivity, d: Device, what: Triple<String, Int, Int>, anchor: View) {
        val app = BeamApp.from(activity)
        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { app.api?.power(d.id, what.first, what.second) ?: throw IllegalStateException("Not signed in") } }
            result.onSuccess { Snackbar.make(anchor, activity.getString(R.string.power_sent, d.name, activity.getString(what.third).lowercase()), Snackbar.LENGTH_LONG).show() }
                .onFailure { Snackbar.make(anchor, Format.error(it), Snackbar.LENGTH_LONG).show() }
        }
    }

    fun canWake(d: Device) = !d.online && d.can.wake

    /** (1.15) Shared folders: a PC online that shares folders (Beam for Windows 1.18+), on a server with their page (1.28.1). */
    fun canBrowseFiles(app: BeamApp, d: Device): Boolean =
        d.can.files && d.online && d.id != app.repo.me && app.repo.state.value.info?.lists(FilesActivity.FEATURE) == true

    /** (1.18) Run a command: a PC online that runs them from this phone's kind of device (Beam for Windows 1.25+, "Allow
     * commands too" on there), on a server with them (1.32). The PC itself checks this phone is on its list. */
    fun canRunCommands(app: BeamApp, d: Device): Boolean =
        d.can.commands && d.online && d.id != app.repo.me && app.repo.state.value.info?.lists(FilesActivity.COMMANDS_FEATURE) == true

    /** Rings [d] (or stops it). Shows the result as a snackbar on [anchor]. */
    fun ring(activity: AppCompatActivity, d: Device, stop: Boolean, anchor: View) {
        val app = BeamApp.from(activity)
        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { app.api?.ring(d.id, stop) ?: throw IllegalStateException("Not signed in") } }
            result.onSuccess { online ->
                app.ringer.rangOther(d.id, stop = stop || !online)
                when {
                    stop -> Snackbar.make(anchor, activity.getString(R.string.device_ring_stopped, d.name), Snackbar.LENGTH_SHORT).show()
                    !online -> Snackbar.make(anchor, activity.getString(R.string.device_ring_offline, d.name), Snackbar.LENGTH_LONG).show()
                    else -> Snackbar.make(anchor, activity.getString(R.string.device_ringing, d.name), RING_SNACK_MS)
                        .setAction(R.string.ring_stop) { ring(activity, d, stop = true, anchor) }
                        .show()
                }
            }.onFailure { Snackbar.make(anchor, Format.error(it), Snackbar.LENGTH_LONG).show() }
        }
    }

    /** Asks the server to send Wake-on-LAN packets to [d]. */
    fun wake(activity: AppCompatActivity, d: Device, anchor: View) {
        val app = BeamApp.from(activity)
        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { app.api?.wake(d.id) ?: throw IllegalStateException("Not signed in") } }
            result.onSuccess { Snackbar.make(anchor, activity.getString(R.string.device_wake_sent, d.name), Snackbar.LENGTH_LONG).show() }
                .onFailure { Snackbar.make(anchor, Format.error(it), Snackbar.LENGTH_LONG).show() }
        }
    }

    /**
     * `rdp://full%20address=s:<host>` for a PC that accepts Remote Desktop, if an app here opens such links
     * (Microsoft's "Windows App"/Remote Desktop do). Null otherwise: the entry isn't shown.
     */
    fun remoteDesktopIntent(ctx: Context, d: Device): Intent? {
        if (!d.can.remoteDesktop) return null
        val host = d.tailscaleDns?.takeIf { HOST.matches(it) } ?: return null
        val intent = Intent(Intent.ACTION_VIEW, "rdp://full%20address=s:$host".toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return intent.takeIf { ctx.packageManager.resolveActivity(it, 0) != null }
    }

    /** The PC in the viewer's Remote Desktop download, `…/api/devices/<id>/remote-desktop.rdp` (1.7.6), or null. */
    fun rdpDevice(path: String?): String? = path?.let { RDP_PATH.find(it)?.groupValues?.get(1) }

    private val RDP_PATH = Regex("/api/devices/([A-Za-z0-9_-]{1,64})/remote-desktop\\.rdp$")
    private val HOST = Regex("^[A-Za-z0-9.-]{1,253}$")
    private const val RING_SNACK_MS = 60_000
}
