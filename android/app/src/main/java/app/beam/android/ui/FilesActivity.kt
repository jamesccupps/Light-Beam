package app.beam.android.ui

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.core.view.updatePadding
import androidx.lifecycle.lifecycleScope
import app.beam.android.BuildConfig
import app.beam.android.R
import app.beam.android.core.Format
import app.beam.android.databinding.ActivityFilesBinding
import app.beam.android.remote.RemoteControl
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl

/**
 * (1.15) Shared folders: the folders a PC shares with this phone (chosen at that PC, Beam for Windows 1.18+), as the
 * server's own page shows them (`#files=<PC id>`, server 1.28.1): look in them, sort, search, look at a file, tick files
 * and folders and copy them here (they arrive in the conversation with that PC, as anything it sends). The user,
 * 2026-10-15: "it says i can share folders to my phone, but i dont see a way to access them in the phone".
 *
 * Hosted as [RemoteActivity] hosts the viewer: the page signs in with a sign-in of its own for this phone (see
 * [RemoteControl]; one page of Beam's at a time, so never over an open viewer), may only stay on Beam's server, and
 * gets nothing of the app's. Back steps back inside the page (a file looked at, a search, a subfolder: its
 * `sharedBack()`), then leaves; the page's own Close leaves too, and the page's sign-in is revoked as it goes.
 *
 * (1.18, server 1.32) The same screen hosts the panel that runs commands on a PC (`#commands=<PC id>`,
 * [commandsIntent]): Back leaves it at once (its `commandsBack()` stops what still runs first).
 * (1.19, server 1.33) And the alerts inbox (`#alerts`, [alertsIntent]): Back steps from one app's alerts to all of them
 * (its `alertsBack()`), then leaves.
 */
class FilesActivity : BaseActivity() {
    override val followsLookAtOnce = false // (1.16) the page and where it was stay (its page follows the look itself)
    private lateinit var b: ActivityFilesBinding
    private var web: WebView? = null
    private var device = ""
    private var page = PAGE_FILES // (1.18) or PAGE_COMMANDS
    private var base: HttpUrl? = null
    private var ticket: Int? = null
    private var leaving = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        page = when (intent.getStringExtra(EXTRA_PAGE)) { PAGE_COMMANDS -> PAGE_COMMANDS; PAGE_ALERTS -> PAGE_ALERTS; PAGE_WORK -> PAGE_WORK; else -> PAGE_FILES }
        val id = if (page == PAGE_ALERTS || page == PAGE_WORK) "" else intent.getStringExtra(EXTRA_DEVICE)
        if (id == null || (page != PAGE_ALERTS && page != PAGE_WORK && !DEVICE_ID.matches(id)) || app.api == null) {
            finish()
            return
        }
        // The viewer holds the page sign-in: closing it first keeps its session (they share one, one page at a time).
        if (app.remote.pageOpen) {
            toast(getString(when (page) { PAGE_COMMANDS -> R.string.commands_remote_open; PAGE_ALERTS -> R.string.alerts_remote_open; PAGE_WORK -> R.string.work_remote_open; else -> R.string.files_remote_open }))
            finish()
            return
        }
        // (1.16, the review's Low) The PC's files aren't kept as the recent-apps snapshot (as the remote control's screen).
        if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        device = id
        b = ActivityFilesBinding.inflate(layoutInflater)
        setContentView(b.root)
        ViewCompat.setOnApplyWindowInsetsListener(b.root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
            insets
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = back()
        })
        b.retry.setOnClickListener { open() }
        b.close.setOnClickListener { leave() }
        open()
    }

    /** Signs the page in, then loads the folders. */
    private fun open() {
        val api = app.api?.pinned() ?: return finish()
        base = api.base
        closePage() // (a try before this one)
        b.problem.isVisible = false
        b.progress.isVisible = true
        val t = app.remote.opening().also { ticket = it }
        lifecycleScope.launch {
            val signedIn = withContext(Dispatchers.IO) { runCatching { app.remote.signIn(api, t) } }
            if (leaving || ticket != t || !app.remote.isOpen(t)) return@launch
            signedIn.onSuccess { cookie ->
                CookieManager.getInstance().apply {
                    setAcceptCookie(true)
                    setCookie(api.base.toString(), cookie)
                    flush()
                }
                webView().loadUrl(when (page) {
                    PAGE_COMMANDS -> RemoteControl.commandsUrl(api.base, device)
                    PAGE_ALERTS -> RemoteControl.alertsUrl(api.base)
                    PAGE_WORK -> RemoteControl.workUrl(api.base) // (1.26)
                    else -> RemoteControl.filesUrl(api.base, device)
                })
            }.onFailure {
                problem(getString(when (page) { PAGE_COMMANDS -> R.string.commands_sign_in_failed; PAGE_ALERTS -> R.string.alerts_sign_in_failed; PAGE_WORK -> R.string.work_sign_in_failed; else -> R.string.files_sign_in_failed }, Format.error(it)))
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled") // the page is a script, and only Beam's server's pages load here
    private fun webView(): WebView = web ?: WebView(this).also { w ->
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true // the page's own choices (list or pictures, the sort)
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString BeamAndroid/${BuildConfig.VERSION_NAME}"
        }
        w.setBackgroundColor(themeColor(com.google.android.material.R.attr.colorSurface))
        w.webViewClient = Client()
        w.webChromeClient = Chrome()
        w.setDownloadListener { _, _, _, _, _ -> } // (the page downloads nothing: copies arrive as messages)
        b.page.addView(w, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        web = w
    }

    private fun dropWebView() {
        val w = web ?: return
        web = null
        w.stopLoading()
        w.loadUrl("about:blank")
        b.page.removeView(w)
        w.destroy()
    }

    /** The page goes, and (when it was the open page of Beam's) its sign-in is revoked and the WebView's cookies go. */
    private fun closePage() {
        val t = ticket ?: return
        ticket = null
        if (::b.isInitialized) dropWebView()
        if (!app.remote.closing(t)) return
        runCatching {
            CookieManager.getInstance().removeAllCookies(null)
            CookieManager.getInstance().flush()
        }
        app.scope.launch(Dispatchers.IO) { app.remote.revokeKeptIfIdle() }
    }

    private fun problem(text: String) {
        closePage()
        b.progress.isVisible = false
        b.problemText.text = text
        b.problem.isVisible = true
    }

    /** Back: a step back inside the page while there is one, else the folders close. */
    private fun back() {
        val w = web
        if (w == null || leaving) return leave()
        val js = when (page) {
            PAGE_COMMANDS -> "typeof commandsBack === 'function' && commandsBack() === true"
            PAGE_ALERTS -> "typeof alertsBack === 'function' && alertsBack() === true"
            PAGE_WORK -> "typeof workBack === 'function' && workBack() === true" // (1.26)
            else -> "typeof sharedBack === 'function' && sharedBack() === true"
        }
        w.evaluateJavascript(js) { answer ->
            if (answer != "true" && web === w) leave()
        }
    }

    private fun leave() {
        if (leaving) return
        leaving = true
        closePage()
        finish()
    }

    private fun sameServer(u: Uri): Boolean = base?.let { RemoteControl.onBeam(it, u) } == true

    private fun loadFailed(): Int = when (page) { PAGE_COMMANDS -> R.string.commands_load_failed; PAGE_ALERTS -> R.string.alerts_load_failed; PAGE_WORK -> R.string.work_load_failed; else -> R.string.files_load_failed }

    /** On Beam's server and on this PC's folders (or its command panel). */
    private fun isFiles(url: String?): Boolean {
        val u = url?.toUri() ?: return false
        return sameServer(u) && u.fragment == (if (page == PAGE_ALERTS) "alerts" else if (page == PAGE_WORK) "work" else "$page=$device")
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (sameServer(url)) {
                if (isFiles(url.toString())) return false
                leave() // the page left the folders (its Close): so does Beam
                return true
            }
            // Not Beam's: a link the user tapped opens in the browser; nothing else leaves the page.
            if (request.hasGesture() && url.scheme in setOf("http", "https")) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE)) }
            }
            return true
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            // (1.26) The Work PCs page's Control: the app's own viewer, then the page again
            if (page == PAGE_WORK && web === view) {
                val m = url?.toUri()?.takeIf { sameServer(it) }?.fragment?.let { CONTROL.matchEntire(it) }
                if (m != null) {
                    startActivity(RemoteActivity.intent(this@FilesActivity, m.groupValues[2], m.groupValues[3].toIntOrNull() ?: -1))
                    view.evaluateJavascript("history.replaceState(null, '', '#work')", null)
                    return
                }
            }
            if (!leaving && web === view && url != "about:blank" && !isFiles(url)) leave()
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (web === view) b.progress.isVisible = false
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame && web === view) problem(getString(loadFailed()))
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && web === view) problem(getString(loadFailed()))
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // The page's process died (memory, a crash): Beam stays up.
            if (web === view) {
                web = null
                b.page.removeView(view)
                view.destroy()
                problem(getString(when (page) { PAGE_COMMANDS -> R.string.commands_stopped; PAGE_ALERTS -> R.string.alerts_stopped; PAGE_WORK -> R.string.work_stopped; else -> R.string.files_stopped }))
            } else {
                view.destroy()
            }
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        /** The folders never need the camera or the microphone. */
        override fun onPermissionRequest(request: PermissionRequest) = request.deny()

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean = false

        /** Nothing of the page goes to the log. */
        override fun onConsoleMessage(message: ConsoleMessage): Boolean = true

        override fun onCloseWindow(window: WebView) {
            if (window === web) leave()
        }
    }

    override fun onStart() {
        super.onStart()
        web?.onResume()
    }

    override fun onStop() {
        super.onStop()
        web?.onPause()
    }

    override fun onDestroy() {
        if (!leaving) {
            leaving = true
            closePage()
        }
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_DEVICE = "device"
        private const val EXTRA_PAGE = "page"
        private const val PAGE_FILES = "files"
        private const val PAGE_COMMANDS = "commands"
        private const val PAGE_ALERTS = "alerts"
        private const val PAGE_WORK = "work" // (1.26) the Work PCs (#work)
        private val CONTROL = Regex("^(remote|vnc)=([A-Za-z0-9_-]{8,64})(?:&screen=(\\d{1,5}))?$") // (1.28: + a work PC's session)
        const val WORK_FEATURE = "work-pcs" // (server 1.46; the #work page: 1.47's work-files)
        private val DEVICE_ID = Regex("^[A-Za-z0-9_-]{8,64}$")
        const val FEATURE = "shared-folders-page" // (server 1.28.1: index.html#files=<PC id>)
        const val COMMANDS_FEATURE = "commands" // (server 1.32: index.html#commands=<PC id>)

        /** PC [device]'s shared folders (one that [DeviceActions.canBrowseFiles]). */
        fun intent(ctx: Context, device: String): Intent = Intent(ctx, FilesActivity::class.java).putExtra(EXTRA_DEVICE, device)

        /** (1.18) The panel that runs commands on PC [device] (one that [DeviceActions.canRunCommands]). */
        fun commandsIntent(ctx: Context, device: String): Intent = intent(ctx, device).putExtra(EXTRA_PAGE, PAGE_COMMANDS)

        /** (1.19) The alerts inbox (on a server with it: [app.beam.android.data.AppAlerts.FEATURE]). */
        fun alertsIntent(ctx: Context): Intent = Intent(ctx, FilesActivity::class.java).putExtra(EXTRA_PAGE, PAGE_ALERTS)

        /** (1.26) The Work PCs (server 1.47: `#work`): their cards, their files, commands, power; Control here. */
        fun workIntent(ctx: Context): Intent = Intent(ctx, FilesActivity::class.java).putExtra(EXTRA_PAGE, PAGE_WORK)
    }
}
