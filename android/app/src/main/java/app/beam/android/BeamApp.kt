package app.beam.android

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.StrictMode
import app.beam.android.core.BeamApi
import app.beam.android.core.BeamLog
import app.beam.android.core.Conversations
import app.beam.android.core.BeamException
import app.beam.android.core.Pairing
import app.beam.android.core.SignInClient
import app.beam.android.core.ServerInfo
import app.beam.android.data.Alerts
import app.beam.android.data.AppAlerts
import app.beam.android.data.AppUpdater
import app.beam.android.data.Connection
import app.beam.android.data.Inbox
import app.beam.android.data.Looks
import app.beam.android.data.NetworkMonitor
import app.beam.android.data.Outbox
import app.beam.android.data.Prefs
import app.beam.android.data.ReadMarkers
import app.beam.android.data.Repository
import app.beam.android.data.ServerMoves
import app.beam.android.data.SettingsBackups
import app.beam.android.data.SignIns
import app.beam.android.data.StatusReporter
import app.beam.android.data.TransferManager
import app.beam.android.notify.Notifier
import app.beam.android.notify.Shortcuts
import app.beam.android.phone.PhoneNotifications
import app.beam.android.remote.RemoteControl
import app.beam.android.service.ConnectionService
import app.beam.android.service.Ringer
import app.beam.android.ui.PairActivity
import app.beam.android.ui.BeamWidget
import app.beam.android.ui.Thumbs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

class BeamApp : Application() {
    lateinit var prefs: Prefs
        private set
    lateinit var network: NetworkMonitor
        private set
    lateinit var repo: Repository
        private set
    lateinit var readMarkers: ReadMarkers
        private set
    lateinit var outbox: Outbox
        private set
    lateinit var inbox: Inbox
        private set
    lateinit var transfers: TransferManager
        private set
    lateinit var connection: Connection
        private set
    lateinit var signIns: SignIns
        private set
    lateinit var moves: ServerMoves
        private set
    lateinit var updates: AppUpdater
        private set
    lateinit var status: StatusReporter
        private set
    lateinit var ringer: Ringer
        private set
    lateinit var alerts: Alerts
    lateinit var appAlerts: AppAlerts // (1.19) the alerts inbox
    lateinit var weather: app.beam.android.data.Weather // (1.21) LocalCast's weather for the main list
        private set
    lateinit var phone: PhoneNotifications
        private set
    lateinit var remote: RemoteControl
        private set
    lateinit var backups: SettingsBackups
        private set
    lateinit var looks: Looks
        private set

    /** Lives as long as the process. */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val http: OkHttpClient by lazy { MainThreadGuard.install(BeamApi.defaultClient()) }

    /** Null while not paired. */
    @Volatile
    var api: BeamApi? = null
        private set

    /** The conversation currently on screen (no notifications for it). */
    @Volatile
    var visibleConversation: String? = null

    private var startedActivities = 0
    private var checkedOnLaunch = false
    private val _foreground = MutableStateFlow(false)
    /** Some Beam screen is visible. */
    val foreground: StateFlow<Boolean> = _foreground
    val isInForeground: Boolean get() = _foreground.value
    private val switchingKey = AtomicBoolean(false)
    private val wiping = AtomicBoolean(false)

    override fun onCreate() {
        super.onCreate()
        // (1.29) Its own log and Beam's own problems (core/BeamLog): a crash is written there and counted first, then
        // Android's own handling goes on as before.
        BeamLog.init(this)
        val androidHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            BeamLog.crash(t, e)
            androidHandler?.uncaughtException(t, e)
        }
        BeamLog.write("Beam ${BuildConfig.VERSION_NAME} starting (Android ${android.os.Build.VERSION.RELEASE}, ${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL})")
        BeamLog.onProblem = { problemsSoon() }
        if (BuildConfig.DEBUG) {
            // Debug builds log main-thread disk and network work and leaked resources (logcat "StrictMode").
            StrictMode.setThreadPolicy(StrictMode.ThreadPolicy.Builder().detectAll().penaltyLog().build())
            StrictMode.setVmPolicy(StrictMode.VmPolicy.Builder().detectLeakedClosableObjects().detectLeakedRegistrationObjects().penaltyLog().build())
        }
        prefs = Prefs(this)
        looks = Looks(this).also { it.applyNightMode() } // (1.14) before any screen: it starts in its look
        Notifier.createChannels(this)
        network = NetworkMonitor(this).also { it.start() }
        moves = ServerMoves(this)
        rebuildApi()
        repo = Repository(this)
        readMarkers = ReadMarkers(this)
        outbox = Outbox(this)
        inbox = Inbox(this)
        transfers = TransferManager(this)
        connection = Connection(this)
        signIns = SignIns(this)
        updates = AppUpdater(this).also { it.start() }
        status = StatusReporter(this).also { it.start() }
        ringer = Ringer(this).also { it.recover() }
        alerts = Alerts(this)
        appAlerts = AppAlerts(this) // (1.19)
        weather = app.beam.android.data.Weather(this) // (1.21)
        phone = PhoneNotifications(this)
        remote = RemoteControl(this)
        backups = SettingsBackups(this).also { it.start() }
        publishShortcuts()
        publishWidget()
        // Folders a sign-out moved aside, if the process ended before they were deleted.
        scope.launch(Dispatchers.IO) { cacheDir.listFiles { f -> f.name.contains(GONE) }?.forEach { it.deleteRecursively() } }

        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                // Opening Beam stops "Ring this phone".
                if (ringer.ringing.value) ringer.stop(tellServer = true)
                if (startedActivities++ == 0) {
                    _foreground.value = true
                    connection.acquire("ui")
                    connection.onScreenChanged()
                    ensureBackgroundService()
                    if (prefs.paired) {
                        updates.checkSoon(force = !checkedOnLaunch) // "check on launch", then at most every 6 hours
                        checkedOnLaunch = true
                    }
                }
            }

            override fun onActivityStopped(activity: Activity) {
                if (--startedActivities == 0) {
                    // Turning the phone or a theme switch: the same screen starts again at once. Keep the stream
                    // (letting go closed it and the next start reconnected: ~8 requests and a new handshake).
                    if (activity.isChangingConfigurations) return
                    _foreground.value = false
                    connection.release("ui")
                    connection.onScreenChanged()
                }
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }

    fun rebuildApi() {
        val base = prefs.baseUrl
        val key = prefs.key
        api = if (prefs.paired && base != null && key != null) {
            BeamApi(base, key, prefs.deviceId, prefs.deviceName, "android", http, prefs.profileId).also {
                it.onMoved = moves::onMoved
                it.onToken = ::adoptToken
                it.onYou = { you -> if (::repo.isInitialized) repo.adoptYou(you) }
                it.onUnauthorized = { e -> onSignedOut(it, e) }
            }
        } else {
            null
        }
    }

    /**
     * API v3: the server offers this device its own token in place of the shared master key. Switch once it
     * has been seen to work, then forget the master key (a lost phone can then be signed out on its own).
     */
    private fun adoptToken(token: String) {
        if (!switchingKey.compareAndSet(false, true)) return
        scope.launch(Dispatchers.IO) {
            try {
                val base = prefs.baseUrl ?: return@launch
                val trial = BeamApi(base, token, prefs.deviceId, prefs.deviceName, "android", http, prefs.profileId)
                if (trial.me()) {
                    prefs.switchKey(token, deviceToken = true)
                    api?.key = token
                }
            } catch (_: Exception) {
                // Not accepted (yet): keep the current key; the server offers it again.
            } finally {
                switchingKey.set(false)
            }
        }
    }

    /** Starts or stops the background connection service to match the "Stay connected" setting. */
    fun ensureBackgroundService() {
        if (prefs.paired && prefs.stayConnected) ConnectionService.start(this) else ConnectionService.stop(this)
    }

    /**
     * The event stream is open: catch up. Called on the stream's thread before any event is read; the
     * refresh runs first so events apply to current data. (1.12.1) The rest goes side by side: what doesn't need
     * the server's info at once, what does as soon as it's in (it was one request after another: ten of them,
     * about a second on a slow link).
     */
    fun onConnected() {
        try {
            repo.refreshBlocking()
        } catch (e: Exception) {
            BeamLog.error("Catch-up", e) // (1.29)
        }
        inbox.catchUp()
        scope.launch(Dispatchers.IO) {
            outbox.flush()
            transfers.onConnected()
            val info = async { refreshServerInfo() }
            step { moves.refreshHello() }
            step { signIns.sync() }
            info.await()
            step { status.onConnected() }
            step {
                readMarkers.push()
                if (repo.state.value.info?.has("read-markers") == true) {
                    runCatching { api?.meResult() }.getOrNull()?.let { me ->
                        me.you?.let(repo::adoptYou)
                        readMarkers.merge(me.read)
                    }
                }
            }
            step { alerts.catchUp() }
            step { appAlerts.catchUp() } // (1.19, server 1.33)
            step { weather.refresh() } // (1.21, server 1.36) the Weather row
            step { phone.onConnected() }
            step { remote.onConnected() }
            step { backups.onConnected() }
            if (BeamLog.hasProblems) problemsSoon(5_000) // (1.29) what was counted while it was away
        }
        updates.checkSoon()
    }

    /** One step of the catch-up, beside the others: a failure stays its own (and is in the log, 1.29). */
    private fun CoroutineScope.step(block: () -> Unit) = launch { runCatching(block).onFailure { BeamLog.error("Catch-up step", it) } }

    // (1.29, server 1.53) Beam's own problems (core/BeamLog) go to the server a minute after the first one counted since
    // the last report: no timer while there's nothing to send (no wake-ups for nothing). Not connected, or a server
    // without them: kept for the next connect.
    private var problemsJob: Job? = null
    private var problemsAt = 0L

    /** Sends them [delayMs] from now, unless a send is already due sooner. */
    private fun problemsSoon(delayMs: Long = 60_000) {
        synchronized(this) {
            val at = System.currentTimeMillis() + delayMs
            if (problemsJob?.isActive == true && problemsAt <= at) return
            problemsJob?.cancel()
            problemsAt = at
            problemsJob = scope.launch(Dispatchers.IO) {
                delay(delayMs)
                sendProblems()
            }
        }
    }

    private fun sendProblems() {
        val api = api ?: return
        val s = repo.state.value
        if (s.conn != Repository.Conn.CONNECTED || s.info?.lists("problems") != true) return
        val body = BeamLog.takeProblems() ?: return
        try {
            api.postProblems(body)
            BeamLog.write("Problems: sent to the server (${BeamLog.summary(body)})")
        } catch (e: BeamException) {
            if (e.status == 400 || e.status == 403 || e.status == 404) BeamLog.write("Problems: the server didn't take them (${e.message})")
            else { BeamLog.putBack(body); BeamLog.write("Problems: not sent (${e.message}); again at the next connect") }
        } catch (e: Exception) {
            BeamLog.putBack(body)
            BeamLog.write("Problems: not sent (${BeamLog.describe(e)}); again at the next connect")
        }
    }

    /** (1.29, server 1.53) Another device asked for this phone's log (Device info → Beam log, `beam collect`). */
    fun sendLog(data: String) {
        val id = runCatching { JSONObject(data).optString("id") }.getOrNull()?.takeIf { it.isNotEmpty() } ?: return
        scope.launch(Dispatchers.IO) {
            val api = api ?: return@launch
            try {
                val text = BeamLog.tail()
                api.postLog(id, "beam.log", text)
                BeamLog.write("Log: sent its last ${text.length / 1024} KB to another device")
            } catch (e: Exception) {
                BeamLog.error("Log", e)
            }
        }
    }

    /** `/api/info`: what the server can do (API v3 features), its storage and addresses. Blocking. */
    fun refreshServerInfo() {
        val api = api ?: return
        try {
            val raw = api.execute(api.request(api.url("/api/info")).get().build()).use { it.body?.string().orEmpty() }
            val info = ServerInfo.parse(JSONObject(raw))
            prefs.serverInfoJson = raw
            repo.setInfo(info)
            // (1.7.6, audit S-33) also the addresses only the signed-in /api/info names (a later server leaves them
            // out of /api/hello)
            moves.learn(info.publicUrl, *info.urls.toTypedArray())
        } catch (e: Exception) {
            BeamLog.error("Server info", e) // (1.29)
        }
    }

    @OptIn(FlowPreview::class)
    private fun publishShortcuts() {
        scope.launch {
            // Settle first, then compute: the summaries go over every item.
            repo.state
                .debounce(1500)
                .map { s -> Conversations.summaries(s.me, s.devices, s.items, emptyMap(), s.notesOn).map { Triple(it.key, it.name, it.platform) } to s.loaded }
                .distinctUntilChanged()
                .collect { (_, loaded) ->
                    if (!loaded || !prefs.paired) return@collect
                    val s = repo.state.value
                    Shortcuts.publish(this@BeamApp, Conversations.summaries(s.me, s.devices, s.items, emptyMap(), s.notesOn))
                }
        }
    }

    /** (1.12) The home-screen widget follows the newest thing received (drawn only when one is on a home screen). */
    private fun publishWidget() {
        scope.launch {
            combine(repo.state, prefs.localFiles) { s, locals -> BeamWidget.Shown.of(this@BeamApp, s, locals) }
                .distinctUntilChanged()
                .collect { BeamWidget.render(this@BeamApp, it) }
        }
    }

    /** Something is being sent to [to] (any path): Android ranks Direct Share targets by this. Blocking. */
    fun reportSent(to: List<String>) {
        val s = repo.state.value
        val names = HashMap<String, Pair<String, String?>>()
        names[Conversations.ALL] = getString(R.string.all_devices) to null
        names[Conversations.NOTES] = getString(R.string.notes) to null // (1.20)
        for (d in s.devices) if (d.id != s.me) names[d.id] = d.name to d.platform
        // (1.20) a note (to this phone itself) counts for Notes, never a conversation with this phone
        Shortcuts.reportSent(this, if (to.size == 1 && to[0] == s.me) listOf(Conversations.NOTES) else to, names)
    }

    fun completePairing(link: Pairing.Link, name: String, serverId: String? = null) {
        prefs.savePairing(link.baseUrl, link.key, name, serverId)
        rebuildApi()
        repo.clear()
        status.forget() // a new (or restored) server gets this phone's status
        phone.onPaired() // sharing waits for the "Show on" setup on a server where it wasn't confirmed
        remote.forget() // a page sign-in left for the old server is revoked there; the viewer's WebView starts afresh
        backups.forget()
        Notifier.cancelSignedOut(this)
        connection.restart()
        ensureBackgroundService()
    }

    fun renameDevice(name: String) {
        prefs.deviceName = name
        api?.deviceName = prefs.deviceName
        connection.restart() // re-registers the name with the server right away
    }

    /** "Unpair" in Settings (main thread: the folders are moved aside now and deleted in the background). */
    fun unpair() {
        phone.leaveServer() // the server's copy of the shared notifications goes while the sign-in still works
        forgetServer()
    }

    /**
     * Nothing this server's sign-in had stays on the phone: the saved copy and its cursor, the outbox, previews
     * (and the small copies of saved photos), read marks, drafts, pending uploads and downloads with their resume
     * records, notifications and the Direct Share shortcuts (they name the devices). Files the user saved stay;
     * they're the user's. The device id, name and settings stay too.
     */
    private fun forgetServer() {
        transfers.cancelAll()
        outbox.clear()
        ConnectionService.stop(this)
        prefs.clearPairing()
        api = null
        repo.clear()
        connection.restart()
        readMarkers.clear()
        signIns.clear()
        status.forget()
        phone.forget()
        remote.forget() // a viewer page's sign-in left there is revoked (with its own cookie)
        backups.forget()
        Thumbs.forgetAll(this)
        for (dir in listOf("outgoing", "camera")) discard(File(cacheDir, dir)) // copies waiting to be sent
        discard(File(filesDir, "outgoing")) // (1.16) Beam's own copies of files waiting to go
        Notifier.cancelAll(this)
        Shortcuts.removeAll(this)
    }

    /** Moves a folder aside at once (a rename) and deletes it in the background. */
    fun discard(dir: File) {
        if (!dir.exists()) return
        val aside = File(dir.parentFile, dir.name + GONE + System.nanoTime())
        val target = if (dir.renameTo(aside)) aside else dir
        scope.launch(Dispatchers.IO) { target.deleteRecursively() }
    }

    /**
     * The server answered 401 (from any call): this device's sign-in was removed from another device, revoked
     * or has expired. Like the web app: everything goes ([forgetServer]), then sign-in shows, with the server's
     * address filled in. Network errors, 5xx, 503 (moving) and 410 (moved) never get here; that's offline mode.
     * Only the current sign-in counts: a late answer to an earlier one (or a test key) changes nothing.
     *
     * Only this Beam's 401 counts: its server id (in the 401 from 1.4, else from `/api/hello`) must be the one
     * paired with. A different or fresh Beam at the same address (a wrong data folder, a restore, a move gone
     * wrong) keeps everything and shows "rejected"; so does a check that can't be made (no network) until the
     * next 401.
     */
    private fun onSignedOut(from: BeamApi, e: BeamException) {
        if (from !== api || !wiping.compareAndSet(false, true)) return
        scope.launch(Dispatchers.IO) {
            try {
                val expected = prefs.serverId
                val actual = e.serverId ?: runCatching { SignInClient(prefs.baseUrl ?: from.base.toString(), http).hello().serverId }.getOrNull()
                if (from !== api) return@launch
                if (expected == null || actual == null || actual != expected) {
                    repo.setConn(Repository.Conn.AUTH_FAILED)
                    return@launch
                }
                val server = prefs.baseUrl
                forgetServer()
                if (isInForeground) {
                    startActivity(
                        Intent(this@BeamApp, PairActivity::class.java).putExtra(PairActivity.EXTRA_SIGNED_OUT, server)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                    )
                } else {
                    Notifier.signedOut(this@BeamApp)
                }
                prefs.signedOutFrom = server // last: tests (and sign-in after a restart) take it as "all done"
            } finally {
                wiping.set(false)
            }
        }
    }

    companion object {
        /** Folders moved aside by [discard] are named `<name>.gone-<n>` until deleted (also after a restart). */
        private const val GONE = ".gone-"

        fun from(context: Context) = context.applicationContext as BeamApp
    }
}
