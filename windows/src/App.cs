// The app controller: tray icon, connection, item store, receiving (clipboard, auto-save, notifications,
// acks), sending, transfers, updates and moves. The messenger window is the web app hosted in WebView2
// (WebWindow); everything else is native. All state lives on the UI thread.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Timer = System.Windows.Forms.Timer;

namespace Beam
{
    enum Conn { Offline, Connecting, Online, Unauthorized }

    class ConvSummary
    {
        public Item Last;
        public int Unread;
    }

    class App : ApplicationContext
    {
        public static App Current;
        public Config Cfg;
        public State St;
        public Api Api;
        public List<Device> Devices = new List<Device>();
        public List<Item> Items = new List<Item>(); // newest first
        readonly Dictionary<string, Item> byId = new Dictionary<string, Item>();
        public readonly List<UploadJob> Uploads = new List<UploadJob>();
        public readonly Dictionary<string, DownloadJob> Downloads = new Dictionary<string, DownloadJob>();
        public Conn Conn = Conn.Offline;
        public string ConnText = "Not connected";
        public Dictionary<string, object> ServerInfo;   // GET /api/info
        public string ServerVersion;
        public int ServerApi = 2;
        public bool? PageBridge;   // does this server's web page speak the host bridge? (null: not seen yet)
        readonly HashSet<string> serverFeatures = new HashSet<string>(); // from the stream's hello (Beam 1.4 flags)
        readonly List<TaskCompletionSource<bool>> pokeWaiters = new List<TaskCompletionSource<bool>>(); // stream checks waiting for the poke's ping
        int liveViews;   // native UI showing who's online is open: the stream runs in foreground mode meanwhile
        string streamMode = "background", modeSent; // the mode the stream should be in, and the last one asked for
        bool modePoking;
        int session;     // bumped when a sign-in session ends: late callbacks from the old one are ignored
        readonly Timer netTimer; // a burst of network changes is checked once, a moment after the last one
        public string UpdateState = "none", UpdateVersion, UpdateError;
        public bool DevTools, TestOffscreen;
        public string TestCapture, TestPath;

        // For the web window: the page mirrors these.
        public event Action Changed;
        public event Action<Job> TransferChanged;
        public event Action<string, string> TransferRemoved;   // transfer id, finished item id
        public event Action<string, bool> LocalFileChanged;    // item id, saved
        public event Action SettingsChanged;
        public event Action UpdateChanged;
        public event Action ConnChanged;

        readonly Control marshal;
        readonly NotifyIcon tray;
        readonly ContextMenuStrip menu;
        readonly Notifier notifier;
        readonly PhoneNotices phone;      // Beam 1.5: the phone's notifications (memory only)
        bool? phoneWanted;                // the value asked for here, shown until the server's device list has it
        bool? phoneSent;                  // ...and the last one the server took
        bool phoneSending;
        int phoneChanges;                 // counts the switch's changes here (a settling list must not be older)
        readonly Timer phoneGrace;        // stops waiting for the device list to confirm (it asks the server instead)
        readonly Hotkeys hotkeys;
        readonly Uploader up;
        readonly Downloader down;
        readonly IpcServer ipc;
        readonly StatusReporter status;
        readonly Ringer ringer;
        public RemoteControl Rc;          // Beam 1.6: this PC being controlled from another device
        public KvmController Kvm;         // Beam 1.12: this PC's keyboard and mouse working the PCs beside it
        public SettingsBackups Backups;   // Beam 1.8.1: this PC's settings kept on the server too, and put back
        public PcHistory History;         // Beam 1.18 (app 1.13): Windows' record of restarts, power losses and crashes, sent
        public AppInstaller Apps;         // Beam 1.21 (app 1.16): the user's apps, installed here when asked (once allowed here)
        public CommandRunner Commands;    // Beam 1.32 (app 1.25): commands from the devices that may control this PC (once allowed here)
        public LogCollector Collector;    // Beam 1.41 (app 1.32): read-only requests (logs, processes…) from approved devices (once allowed here)
        public BeamCommand BeamCmd;       // Beam 1.41.1 (app 1.33): the beam command on this PC, for Claude Code (set up from Settings here)
        bool appsReported;                // ...what's installed told to the server on this stream
        readonly Dictionary<string, RemoteViewWindow> remoteViews = new Dictionary<string, RemoteViewWindow>(); // ...and controlling others
        FamilyWindow family;                     // (1.10) Beam Family in a window of its own
        WeatherWindow weather;                   // (1.28) LocalCast's page in a window of its own
        bool familyPending, familyPendingQuiet;  // asked for (--family, an update) before the server said where Family is
        readonly HashSet<string> alertsShown = new HashSet<string>();
        readonly Timer uiTimer, resyncTimer, integrationTimer, rediscoverTimer, updateTimer, updateRetryTimer, healthTimer;
        // (1.23.1, the user's review, speed item 4) What changes often (the zoom at each step, the last targets at each
        // send) is saved a second later, together: each was a whole config written and flushed to disk on the UI thread.
        readonly Timer saveSoonTimer;
        readonly Timer problemsTimer; // (1.41) Beam's own problems go to the server once a minute (Problems.cs)
        public void SaveSoon() { saveSoonTimer.Stop(); saveSoonTimer.Start(); }
        readonly Dictionary<string, ApproveForm> approvals = new Dictionary<string, ApproveForm>();
        readonly HashSet<string> dismissedLogins = new HashSet<string>();
        bool switchingServer, updateChecked, updating, restored, signInOffered;
        string updateWaitLogged; // (1.27.2) what the waiting update last said it waits for: said once, not every 30 s
        DateTime? offlineSince;
        DateTime lastRediscovery = DateTime.MinValue;
        UpdateInfo pendingUpdate;
        string updateOfferedVersion, updateFailNotified;
        string updateFailVersion; int updateFailures; // (1.41) failures in a row of that version: the network's first stays quiet
        string refusedOffer; // (1.7.3) an offer that failed its checks (signature, checksum): not downloaded again by itself
        bool cleanedUp;
        EventStream events;
        Outbox outbox;
        WebWindow main;
        PairForm pairForm;
        SettingsForm settingsForm;
        bool dirty, trayDot, quitting, catchingUp, catchUpAgain, devicesLoaded;
        volatile bool uiResting;          // the progress timer is stopped (nothing moving): progress starts it again
        HashSet<string> liveDuringCatchUp; // items that came in live while a catch-up's item list was on its way
        HashSet<string> goneDuringCatchUp; // ...and the ones deleted meanwhile (the list may still name them)
        string itemsCursor;                // (1.11.1) where the item list stands: a catch-up asks only what changed since
        int fullWanted, fullDone;          // a catch-up asks for the whole list while these differ (a `refresh`)
        readonly HashSet<string> receiving = new HashSet<string>();
        readonly HashSet<string> seenLive = new HashSet<string>();
        readonly HashSet<string> acking = new HashSet<string>();
        Options pending;
        int localIds;

        public string Me { get { return Cfg.DeviceId; } }

        public App(Options opts, Config cfg)
        {
            Current = this;
            Cfg = cfg;
            St = new State(cfg.Dir);
            DevTools = opts.DevTools;
            TestCapture = opts.TestCapture;
            TestOffscreen = (opts.TestOffscreen || cfg.TestOffscreen) && cfg.CustomPath;
            Ui.TestOffscreen = TestOffscreen;
            TestPath = cfg.CustomPath && opts.TestPath != null && opts.TestPath.StartsWith("/") ? opts.TestPath : null;
            if (!string.IsNullOrEmpty(St.ServerId) && !string.IsNullOrEmpty(Cfg.ServerId) && St.ServerId != Cfg.ServerId)
            {
                Log.Write("Local state belongs to another Beam; starting fresh");
                St.Reset(Cfg.ServerId);
            }
            ClipPayload.IsolatedDir = cfg.CustomPath ? cfg.Dir : null;
            marshal = new Control();
            marshal.CreateControl();
            Theme.ForcedTheme = Cfg.LookTheme; // (1.19) the look the page had last time
            Theme.AccentHex = Cfg.LookAccent;
            Theme.Load();
            Theme.Watch(marshal);
            Ui.Init();

            tray = new NotifyIcon();
            tray.Icon = AppIcon.Tray(false, Theme.Accent);
            tray.Text = "Beam";
            menu = new ContextMenuStrip();
            menu.Opening += (s, e) => { BuildMenu(); e.Cancel = false; LiveViewOpened(); };
            menu.Closed += (s, e) => LiveViewClosed();
            tray.ContextMenuStrip = menu;
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) ToggleMain(); };
            // (1.12.3) Built at the press too: WinForms places the menu from its size before Opening, so the first one
            // (still empty) went to the corner of the screen, its submenus off it (the user: "it shows in the corner").
            tray.MouseDown += (s, e) => { if (e.Button == MouseButtons.Right) { BuildMenu(); menu.PerformLayout(); } };
            tray.Visible = !cfg.Quiet;
            notifier = new Notifier(tray, () => ShowMain(null, null), cfg.Quiet);
            notifier.OpenItem = OpenItem;
            notifier.Level = () => { var me = DeviceById(Me); return me != null ? me.Notifications : "all"; }; // (1.38)
            Toasts.Start(this); // (1.21) Windows' own notifications, when Windows has them on for Beam
            phone = new PhoneNotices(this, notifier);
            phoneGrace = new Timer();
            phoneGrace.Interval = 10000;
            phoneGrace.Tick += (s, e) => { phoneGrace.Stop(); if (phoneWanted.HasValue && !phoneSending) RefreshDevices(true); };

            hotkeys = new Hotkeys();
            status = new StatusReporter(this);
            ringer = new Ringer(this);
            Rc = new RemoteControl(this);
            Kvm = new KvmController(this);
            Backups = new SettingsBackups(this);
            History = new PcHistory(this);
            Apps = new AppInstaller(this);
            Commands = new CommandRunner(this);
            Collector = new LogCollector(this);
            BeamCmd = new BeamCommand(this);

            up = new Uploader(() => Api, j => { var s = j.State; Post(() => OnUploadChanged(j, s)); }, j => { });
            down = new Downloader(() => Api, j => { var s = j.State; Post(() => OnDownloadChanged(j, s)); }, OnDownloadProgress);

            // Runs only while something changed or a transfer is moving (Tick stops it again).
            uiTimer = new Timer();
            uiTimer.Interval = 250;
            uiTimer.Tick += (s, e) => Tick();
            // A safety net only: the event stream brings every change, and every reconnect catches up.
            resyncTimer = new Timer();
            resyncTimer.Interval = 30 * 60 * 1000;
            resyncTimer.Tick += (s, e) => { if (Conn == Conn.Online) CatchUp(); };
            integrationTimer = new Timer();
            integrationTimer.Interval = 1500;
            integrationTimer.Tick += (s, e) => { integrationTimer.Stop(); SyncIntegrations(); };
            rediscoverTimer = new Timer();
            rediscoverTimer.Interval = Math.Min(60000, Math.Max(5000, Cfg.RediscoverSec * 1000 / 4));
            rediscoverTimer.Tick += (s, e) => MaybeRediscover(); // only while offline (see OnDisconnected)
            updateTimer = new Timer();
            updateTimer.Interval = 6 * 3600 * 1000;
            updateTimer.Tick += (s, e) => CheckForUpdates(false, null);
            saveSoonTimer = new Timer();
            saveSoonTimer.Interval = 1000;
            saveSoonTimer.Tick += (s, e) => { saveSoonTimer.Stop(); Cfg.Save(); };
            updateRetryTimer = new Timer();
            updateRetryTimer.Interval = 30000;
            updateRetryTimer.Tick += (s, e) => { updateRetryTimer.Stop(); TryInstallUpdate(); };
            healthTimer = new Timer();
            healthTimer.Interval = 20000; // running this long without crashing counts as healthy, even offline
            healthTimer.Tick += (s, e) => { healthTimer.Stop(); BecameHealthy(); };
            healthTimer.Start();
            problemsTimer = new Timer();
            problemsTimer.Interval = Cfg.CustomPath && Cfg.TestProblemsSec > 0 ? Cfg.TestProblemsSec * 1000 : 60000;
            problemsTimer.Tick += (s, e) => Problems.Send(this);
            problemsTimer.Start();
            Api.Moved += to => Post(() => OnMoved(to));
            Api.TokenIssued += token => Post(() => AdoptToken(token));
            Api.YouChanged += you => Post(() => AdoptId(you));

            ipc = new IpcServer(Program.PipeName(), args => Post(() => HandleCommand(Options.Parse(args))));
            SystemEvents.PowerModeChanged += (s, e) =>
            {
                if (e.Mode == PowerModes.Resume) Post(() =>
                {
                    Log.Write("Resumed from sleep");
                    CheckStream("waking up");
                    up.KickAll();
                    down.KickAll();
                });
                else if (e.Mode == PowerModes.StatusChange) Post(() => status.CheckBattery()); // plugged in/out, battery level
            };
            // Addresses change in bursts (docking, Wi-Fi off a few seconds after Ethernet comes up, VPN rebinds): the
            // stream is checked 3 s after the last change of a burst, when the routes have settled.
            netTimer = new Timer();
            netTimer.Interval = 3000;
            netTimer.Tick += (s, e) => { netTimer.Stop(); if (events != null) CheckStream("a network change"); };
            NetworkChange.NetworkAddressChanged += (s, e) => Post(() =>
            {
                if (events == null) return;
                if (Conn != Conn.Online) events.Kick();
                netTimer.Stop();
                netTimer.Start();
            });
            Theme.Changed += (s, e) => { SetTrayIcon(trayDot); MarkChanged(); };

            // (1.12.7) "Start with Windows" follows the user's choice, kept in the config, and an entry that went missing is
            // put back. (Desktop's value, written while Beam was started from a Claude session, lived only in that app's
            // private copy of the registry, so Windows never started Beam at sign-in.) Before 1.12.7 the entry was the choice.
            if (!Cfg.AutostartInitialized && Autostart.IsEnabled(Cfg)) { Cfg.AutostartInitialized = true; Cfg.Save(); }
            if (Cfg.AutostartInitialized && !Cfg.AutostartWanted.HasValue) { Cfg.AutostartWanted = Autostart.IsEnabled(Cfg); Cfg.Save(); }
            if (Cfg.AutostartWanted == true && !Autostart.IsEnabled(Cfg))
            {
                Autostart.Set(true, Cfg);
                Log.Write(Autostart.IsEnabled(Cfg) ? "Start with Windows was missing; put it back" : "Start with Windows is missing and couldn't be put back");
            }
            Autostart.Repair(Cfg);

            if (Cfg.Paired) StartSession();
            pending = opts;
            marshal.BeginInvoke(new Action(() =>
            {
                Perf.Mark("tray ready", Perf.SinceStart);
                if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
                var o = pending;
                pending = null;
                if (!o.Send && !o.Background && !o.Quit && !o.Settings && !o.Approve && !o.AddDevice && !o.PickClipboard
                    && !o.Screenshot && !o.CopyLatest && !o.Family && o.Updated == null && o.UpdateFailed == null) o.Show = true;
                HandleCommand(o);
            }));
        }

        // ------------------------------------------------------------------ threading & UI refresh

        public void Post(Action a)
        {
            try { if (!marshal.IsDisposed) marshal.BeginInvoke(a); }
            catch (Exception ex) { Log.Error("Post", ex); }
        }

        public void MarkChanged()
        {
            dirty = true;
            if (!uiTimer.Enabled) { uiResting = false; uiTimer.Start(); }
        }

        // (1.16.1) An app's question came or went, or Let Beam install apps changed: the page (its bar, This PC) and the
        // tray menu hear it.
        public void AppsChanged()
        {
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        void Tick()
        {
            // Transfer progress for the page, a few times a second. An early download waiting for its sender has none.
            bool moving = false;
            foreach (var j in Uploads.Where(u => u.Active).Cast<Job>().Concat(Downloads.Values.Where(Busy)))
            {
                moving = true;
                j.SampleRate();
                if (TransferChanged != null) TransferChanged(j);
            }
            if (dirty)
            {
                dirty = false;
                if (Changed != null) Changed();
                UpdateTray();
            }
            else if (!moving) { uiTimer.Stop(); uiResting = true; } // idle: no wakeups until the next change or bytes
        }

        // A download that is moving (or about to): not one that only waits for its sender.
        static bool Busy(DownloadJob d) { return d.Active && !d.Waiting; }

        // Background thread: bytes came in while the progress timer rests (an early download's sender went on).
        void OnDownloadProgress(DownloadJob job)
        {
            if (!uiResting) return;
            uiResting = false;
            Post(MarkChanged);
        }

        void UpdateTray()
        {
            int unread = 0;
            foreach (var kv in Summaries()) unread += kv.Value.Unread;
            bool dot = unread > 0;
            if (dot != trayDot) SetTrayIcon(dot);
            string rc = (Rc != null ? Rc.Status : null) ?? (Kvm != null ? Kvm.Status : null);
            string text = rc != null ? "Beam – " + rc : "Beam – " + ConnText + (unread > 0 ? " · " + unread + " unread" : "");
            tray.Text = text.Length > 63 ? text.Substring(0, 63) : text;
        }

        void SetTrayIcon(bool dot)
        {
            trayDot = dot;
            var old = tray.Icon;
            tray.Icon = AppIcon.Tray(dot, Theme.Accent);
            if (old != null) old.Dispose();
        }

        void SetConn(Conn c, string text)
        {
            bool changed = c != Conn || text != ConnText;
            Conn = c;
            ConnText = text;
            if (changed && ConnChanged != null) ConnChanged();
            MarkChanged();
        }

        // ------------------------------------------------------------------ session

        void StartSession()
        {
            StartEvents();
            RegisterHotkeys();
            resyncTimer.Start();
            updateTimer.Start();
            MarkChanged();
        }

        void RegisterHotkeys()
        {
            if (Cfg.CustomPath || Cfg.Quiet)
            {
                Log.Write("Hotkeys are off for a custom --config");
                return;
            }
            hotkeys.Set("picker", Cfg.Hotkeys["picker"], SendClipboardPicker);
            hotkeys.Set("lastTarget", Cfg.Hotkeys["lastTarget"], SendClipboardToLast);
            hotkeys.Set("copyLatest", Cfg.Hotkeys["copyLatest"], CopyLatestText);
            hotkeys.Set("screenshot", Cfg.Hotkeys["screenshot"], ScreenshotAndSend);
        }

        // Beam 1.8.1: hotkeys put back from a backup take effect at once.
        public void HotkeysChanged()
        {
            Cfg.Save();
            RegisterHotkeys();
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        public bool HotkeyRegistered(string name) { return hotkeys.IsRegistered(name); }

        // (Re)connects to Cfg.Server: a fresh Api and event stream.
        void StartEvents()
        {
            if (events != null) events.Stop();
            if (Rc != null) Rc.Reset("this PC's sign-in or server changed");
            if (Kvm != null) Kvm.Stop("this PC's sign-in or server changed"); // (the new stream's hello starts it again)
            phone.Clear(); // a new sign-in or server: what the old one sent goes
            // ...and what it said it can do: features come again with the new stream's hello and /api/info.
            serverFeatures.Clear();
            ServerInfo = null;
            itemsCursor = null;
            Api = new Api(Cfg);
            SetConn(Conn.Connecting, "Connecting…");
            events = new EventStream(Api, Cfg.HeartbeatSec);
            var ev = events;
            events.Connected = () => Post(() => { if (events == ev) OnConnected(); });
            events.Disconnected = reason => Post(() => { if (events == ev) OnDisconnected(reason); });
            events.Received = (name, data) => Post(() => { if (events == ev) OnEvent(name, data); });
            events.Start();
        }

        void StopSession()
        {
            session++;
            itemsCursor = null;
            if (events != null) events.Stop();
            events = null;
            phone.Clear();
            phoneWanted = null;
            phoneSent = null;
            phoneSending = false;
            phoneGrace.Stop();
            hotkeys.Clear();
            resyncTimer.Stop();
            updateTimer.Stop();
            foreach (var f in approvals.Values.ToList()) f.Close();
            Rc.Reset("signed out");
            Kvm.Stop("signed out");
            CloseRemoteViews();
            CloseFamily();
            foreach (var j in Uploads.ToList()) up.Cancel(j);
            foreach (var j in Downloads.Values.ToList()) down.Cancel(j);
            if (outbox != null) { outbox.Dispose(); outbox = null; }
            status.Stop();
            ringer.Stop("signed out");
            SetConn(Conn.Offline, "Not signed in");
        }

        bool connectedOnce;

        bool signInListSent; // (1.45) the sign-in helper hears the devices once per start (and on every change)

        void OnConnected()
        {
            rediscoverTimer.Stop();
            if (!connectedOnce) { connectedOnce = true; Perf.Mark("connected", Perf.SinceStart); }
            offlineSince = null;
            signInOffered = false;
            if (main != null && !main.IsDisposed) main.HideSignedOut();
            SetConn(Conn.Online, "Connected");
            CatchUp();
            status.OnConnected();
            if (!signInListSent) { signInListSent = true; SignInHelper.SendAllowed(this, "this app started"); } // (1.45)
            // (1.27.1) A file still arriving that this PC saves as it comes: its "more arrived" signals come through this
            // stream, so one that had caught up when it dropped waited out its pause (15 s) after the blip.
            foreach (var job in Downloads.Values) if (job.Active && job.Early) job.WakeUp();
        }

        void OnDisconnected(string reason)
        {
            if (offlineSince == null) offlineSince = DateTime.Now;
            if (!rediscoverTimer.Enabled) rediscoverTimer.Start();
            if (events != null && events.Unauthorized)
            {
                SetConn(Conn.Unauthorized, "Sign in again");
                OnUnauthorized();
                return;
            }
            int wait = events != null ? events.NextRetrySeconds : 1;
            SetConn(Conn.Connecting, "Offline – retrying" + (wait > 1 ? " in " + wait + " s" : ""));
            // Nobody at the address (refused, unknown name): the server may have moved; look now, not in 10 minutes.
            if (events != null && events.Unreachable && DateTime.Now - lastRediscovery > TimeSpan.FromMinutes(2)) Rediscover("the server isn't answering at " + HostOf(Cfg.Server));
        }

        // The key was rejected. If a different Beam now answers at this address, ours moved: look for it. If our
        // Beam itself says so (its serverId, from the 401 or from /api/hello), the sign-in is gone: forget what this
        // PC kept for it. Anything else (no answer, not a Beam, no serverId) keeps everything and only asks to sign
        // in again, as 1.3 did.
        async void OnUnauthorized(string serverIdFrom401 = null)
        {
            if (signInOffered || switchingServer) return;
            signInOffered = true;
            string id = serverIdFrom401;
            if (string.IsNullOrEmpty(id) && events != null) id = events.UnauthorizedServerId;
            if (string.IsNullOrEmpty(id))
            {
                try { id = Json.Str(await Api.Hello(Cfg.Server, 8, CancellationToken.None), "serverId"); }
                catch { }
            }
            if (!string.IsNullOrEmpty(Cfg.ServerId) && !string.IsNullOrEmpty(id) && id != Cfg.ServerId)
            {
                Log.Write("A different Beam answers at " + HostOf(Cfg.Server) + "; looking for ours");
                signInOffered = false;
                Rediscover("another Beam answers at " + HostOf(Cfg.Server));
                return;
            }
            bool keyRejected = events != null && events.KeyRejected;
            if (keyRejected) Log.Write("Sign-in refused: this install's device key isn't the one the server has for this PC");
            if (!string.IsNullOrEmpty(Cfg.ServerId) && id == Cfg.ServerId) ForgetRevokedSignIn();
            else Log.Write("Sign-in refused at " + HostOf(Cfg.Server) + ", which didn't say it is this Beam: keeping everything");
            if (main != null && !main.IsDisposed && main.Visible) main.ShowSignedOut();
            if (keyRejected) notifier.Show("This PC's Beam identity doesn't match", "Sign in again. Click to sign in.", SignInAgain, "sign-in needed (device key)");
            else notifier.Show("Beam needs you to sign in again", "This PC isn't signed in any more. Click to sign in again.", SignInAgain, "sign-in needed");
        }

        // This same Beam answered 401: this PC's sign-in is gone (revoked, or the device was removed). Like the web page,
        // forget what was kept for that account: the token, device names (Send to entries, recent targets), pending
        // transfers and Beam's temporary copies for them, cached history and the chat window's stored data. Saved
        // files stay, and so do the server's address and this PC's name and id, so signing in again is one step.
        // Network errors, 5xx, 503 (moving) and 410 (moved) never get here.
        void ForgetRevokedSignIn()
        {
            if (string.IsNullOrEmpty(Cfg.Key)) return;
            Log.Write("Sign-in revoked: clearing the token, device names, pending transfers and cached history on this PC");
            var copies = Uploads.Where(j => j.DeleteWhenDone && j.Path != null).Select(j => j.Path).ToList();
            StopSession();
            foreach (var path in copies) FileUtil.TryDelete(path);
            SendToMenu.Remove(this);
            Cfg.Key = null;
            Cfg.RotateToken = false;
            Cfg.RevokeKey = null;
            Cfg.LastTargets = new List<string>();
            Cfg.Save();
            St.Reset(Cfg.ServerId);
            Items.Clear();
            byId.Clear();
            Devices.Clear();
            Uploads.Clear();
            Downloads.Clear();
            devicesLoaded = false;
            restored = false;
            if (main != null && !main.IsDisposed) main.SignedOut();
            else WebHost.ForgetProfile(Cfg);
            SetConn(Conn.Unauthorized, "Sign in again");
            MarkChanged();
        }

        // After every (re)connect: refresh devices and items, then handle anything missed.
        async void CatchUp()
        {
            if (Api == null) return;
            if (catchingUp) { catchUpAgain = true; return; }
            catchingUp = true;
            try
            {
                var api = Api;
                int mine = session; // a revoke or sign-out meanwhile (state reset) ends this catch-up after its await
                // Know which Beam this is before handling anything: state from another Beam must not replay here.
                if (string.IsNullOrEmpty(Cfg.ServerId) || St.ServerId == null)
                {
                    string id = null;
                    try { id = Json.Str(await Api.Hello(Cfg.Server, 15, CancellationToken.None), "serverId"); }
                    catch (Exception ex) { Log.Error("Identifying the server", ex); }
                    if (api != Api || mine != session) return;
                    if (!string.IsNullOrEmpty(id))
                    {
                        if (string.IsNullOrEmpty(Cfg.ServerId)) { Cfg.ServerId = id; Cfg.Save(); }
                        if (St.ServerId != null && St.ServerId != id && id == Cfg.ServerId) { Log.Write("Local state belongs to another Beam; starting fresh"); St.Reset(id); }
                        else if (St.ServerId == null && St.Initialized && id == Cfg.ServerId) { St.ServerId = id; St.SaveHandled(); }
                    }
                }
                liveDuringCatchUp = new HashSet<string>();
                goneDuringCatchUp = new HashSet<string>();
                // (1.11.1) Only what changed since the last catch-up (every 30 minutes and after every reconnect: a few
                // KB instead of the whole list); the whole list the first time, after a `refresh` and whenever the
                // server can't tell (it restarted meanwhile).
                int wanted = fullWanted;
                string since = wanted == fullDone && itemsCursor != null && ServerHas("items-since") ? itemsCursor : null;
                var devTask = api.Devices();
                var itemsTask = api.ItemsSince(since);
                // (1.21.3) Both finish before either's failure is thrown: one awaited alone left the other's unobserved
                // (a "Task:" error in the log half a minute later, Office Desktop 2026-10-13).
                try { await Task.WhenAll(devTask, itemsTask); } catch { }
                var devices = await devTask;
                var page = await itemsTask;
                if (api != Api || mine != session) return;
                AdoptId(api.LastYou);
                bool phoneBefore = PhoneNotificationsOn == true;
                Devices = devices;
                devicesLoaded = true;
                PhoneSettingSeen(phoneBefore);
                if (page.Delta)
                {
                    ApplyDelta(page, goneDuringCatchUp);
                    if (page.Items.Count > 0 || page.Deleted.Count > 0)
                        Log.Write("Catch-up: " + page.Items.Count + " changed, " + page.Deleted.Count + " deleted since the last one (" + Items.Count + " items)");
                }
                else
                {
                    SetItems(page.Items, liveDuringCatchUp, goneDuringCatchUp);
                    Log.Write("Catch-up: the whole list (" + Items.Count + " items)");
                }
                itemsCursor = page.Cursor;
                fullDone = wanted;
                liveDuringCatchUp = null;
                goneDuringCatchUp = null;
                var forMe = Items.Where(IsForMe).OrderBy(i => i.Ts).ToList();
                if (!St.Initialized)
                {
                    // First run after signing in: don't replay old items, only what arrives from now on.
                    var old = forMe.Where(i => !seenLive.Contains(i.Id)).Select(i => i.Id).ToList();
                    St.BaselineTs = Items.Where(i => !seenLive.Contains(i.Id)).Select(i => i.Ts).DefaultIfEmpty(0).Max();
                    St.ServerId = Cfg.ServerId;
                    foreach (var kv in Summaries()) St.LastRead[kv.Key] = kv.Value.Last.Ts;
                    St.Save();
                    St.Initialized = true;
                    St.MarkHandled(old);
                    St.SaveHandled();
                    Log.Write("First sync: " + old.Count + " older item(s) marked as seen");
                }
                // Also re-sends receipts that didn't reach the server (Consider acks handled items not yet delivered).
                foreach (var it in forMe) Consider(it);
                hotkeys.Retry();
                integrationTimer.Stop();
                integrationTimer.Start();
                if (outbox != null) outbox.Rescan();
                MarkChanged();
                LearnServer();
                LoadReadMarkers();
                CheckPendingLogins();
                if (!restored) { restored = true; RestoreTransfers(); SweepOutgoing(); }
                SweepPartials();
                BecameHealthy();
                if (!updateChecked) { updateChecked = true; CheckForUpdates(false, null); }
                RenewSignIn(); // once, for a sign-in that was ever kept in clear
                Backups.Check(); // (1.8.1) an earlier install's settings offered once; then this one's go up
                History.Report(false); // (1.13) what Windows recorded since the server's copy (at most hourly)
                if (!appsReported && ServerHas("apps")) { appsReported = true; var ignored = Apps.ReportInstalled(); } // (1.16) once a stream
            }
            catch (Exception ex) { Log.Error("Catch-up", ex); }
            finally
            {
                liveDuringCatchUp = null;
                goneDuringCatchUp = null;
                catchingUp = false;
                if (catchUpAgain) { catchUpAgain = false; CatchUp(); }
            }
        }

        void BecameHealthy()
        {
            Health.MarkHealthy();
            if (cleanedUp) return;
            cleanedUp = true;
            Updater.CleanUp(Application.ExecutablePath, Cfg);
        }

        void OnEvent(string name, string data)
        {
            var d = Json.ParseObject(data);
            if (d == null) return;
            switch (name)
            {
                case "item":
                    var it = Item.Parse(d);
                    if (it == null) return;
                    seenLive.Add(it.Id);
                    if (liveDuringCatchUp != null) liveDuringCatchUp.Add(it.Id);
                    AddItem(it);
                    Consider(it);
                    break;
                case "delete":
                    if (liveDuringCatchUp != null) liveDuringCatchUp.Remove(Json.Str(d, "id") ?? "");
                    if (goneDuringCatchUp != null) goneDuringCatchUp.Add(Json.Str(d, "id") ?? "");
                    RemoveItem(Json.Str(d, "id"));
                    break;
                case "update":
                    Item existing;
                    string id = Json.Str(d, "id");
                    if (id != null && byId.TryGetValue(id, out existing))
                    {
                        if (Json.Get(d, "delivered") != null) existing.Delivered = Json.LongMap(d, "delivered");
                        // (audit X-2) An edited text's new words (cut as in lists): Copy in the chat window and "Copy
                        // latest received text" copy what the page shows. (Pins, reactions and thumbnails aren't kept here.)
                        long edited = Json.Long(d, "edited", 0);
                        if (existing.IsText && edited > 0 && edited >= existing.Edited && Json.Str(d, "text") != null)
                        {
                            existing.Text = Json.Str(d, "text");
                            existing.Truncated = Json.Bool(d, "truncated", false);
                            existing.TextLength = Json.Long(d, "textLength", existing.Text.Length);
                            existing.Edited = edited;
                        }
                        MarkChanged();
                    }
                    break;
                case "devices":
                {
                    bool phoneBefore = PhoneNotificationsOn == true;
                    Devices = Device.ListFrom(Json.Get(d, "devices"));
                    devicesLoaded = true;
                    OwnLookSeen(Json.Get(d, "devices")); // (1.19) this PC's own look, if it has one
                    PhoneSettingSeen(phoneBefore);
                    Rc.DevicesChanged();
                    if (menu.Visible) RefreshMenuPresence();
                    integrationTimer.Stop();
                    integrationTimer.Start();
                    MarkChanged();
                    break;
                }
                case "notification": // Beam 1.5: a phone notification for the devices showing them (urgent)
                    if (PhoneNotificationsOn == true) phone.OnNotification(d);
                    break;
                case "notification-removed":
                    phone.OnRemoved(d);
                    break;
                case "refresh": // devices were linked: senders/targets changed (the whole list again)
                    fullWanted++;
                    CatchUp();
                    break;
                case "read":
                    if (Json.Str(d, "device") == Me && St.SetLastRead(FromPageConv(Json.Str(d, "conversation")), Json.Long(d, "ts", 0))) MarkChanged();
                    break;
                case "moved":
                    OnMoved(Json.Str(d, "movedTo"));
                    break;
                case "settings":
                    if (d.ContainsKey("appearance")) ServerLookSeen(Json.Get(d, "appearance")); // (1.19)
                    FetchServerInfo();
                    break;
                case "hello": // v3: the first event on every stream
                    appsReported = false; // (1.16: what's installed goes to the server again on this stream)
                    ServerVersion = Json.Str(d, "version") ?? ServerVersion;
                    ServerApi = (int)Json.Long(d, "api", ServerApi);
                    serverFeatures.Clear();
                    foreach (var f in Json.StrList(d, "features")) serverFeatures.Add(f);
                    if (d.ContainsKey("appearance")) ServerLookSeen(Json.Get(d, "appearance")); // (1.19; an older server says nothing)
                    Kvm.Apply("Beam's stream"); // (1.12: on with a server that knows kvm sessions)
                    if (events != null) events.SetStream(Json.Str(d, "stream"), (int)Json.Long(d, "ping", 0));
                    modeSent = Json.Str(d, "mode") ?? "foreground"; // a new stream: the mode it was opened in
                    if (liveViews > 0) PokeMode("foreground"); // a new stream while the menu or picker is open
                    break;
                case "ping":
                    if (Json.Bool(d, "poke", false))
                    {
                        // A poke's ping answers every check waiting (two checks close together share it). (1.41.1) From a
                        // copy: a check's await goes on inside TrySetResult (the same UI thread) and its finally removes it
                        // from the list, so walking the list itself threw "Collection was modified" (Robin Laptop, 27 times
                        // on 2026-12-09, the first day Beam's own problems were counted) and left a second check unanswered.
                        var waiting = pokeWaiters.ToArray();
                        pokeWaiters.Clear();
                        foreach (var w in waiting) w.TrySetResult(true);
                    }
                    break;
                case "login-request":
                    var r = LoginRequest.Parse(d);
                    if (r != null && r.DeviceId != null && r.DeviceId == Me) return; // our own (the sign-in window)
                    OnLoginRequest(r, true);
                    break;
                case "login-request-done":
                    ApproveForm form;
                    string lid = Json.Str(d, "id");
                    if (lid != null && approvals.TryGetValue(lid, out form)) form.Settled(Json.Str(d, "status"));
                    break;
                case "app-update":
                    OnUpdateInfo(d, false, null);
                    break;
                case "ring": // Beam 1.3: only the device being rung reacts
                    if (Json.Str(d, "device") != Me) break;
                    if (Json.Bool(d, "stop", false)) ringer.Stop("stopped from " + ByName(Json.Str(d, "by")));
                    else ringer.Start(ByName(Json.Str(d, "by")));
                    break;
                case "alert":
                    OnAlert(d);
                    break;
                case "inbox": // Beam 1.33: an alert in the alerts inbox (a notification when the server says it pops up)
                    OnInbox(d);
                    break;
                case "speed-test": // Beam 1.18: another device asked this PC for a speed test (Settings → Connections)
                    SpeedTest.Run(this, Json.Str(d, "id"));
                    break;
                case "log-request": // Beam 1.20: another device asked for this PC's Beam log (Device info → Beam log)
                    DeviceLog.Send(this, Json.Str(d, "id"));
                    break;
                case "app-install": // Beam 1.21: install one of the user's apps here (asked once here until allowed)
                    Apps.OnInstall(d);
                    break;
                case "app-uninstall":
                    Apps.OnUninstall(d);
                    break;
                case "command-run": // Beam 1.32: a command from a device that may control this PC (once allowed here)
                case "command-stop":
                    Commands.OnEvent(name, d);
                    break;
                case "collect-request": // Beam 1.41: an approved device collects a log, the processes… (read only; once allowed here)
                    Collector.OnRequest(d);
                    break;
                case "files-request": // Beam 1.26: another device looks in this PC's shared folders (chosen here)
                    Shares.OnRequest(this, d);
                    break;
                case "files-copy": // ...and copies files from one: sent to it as anything is
                    Shares.OnCopy(this, d);
                    break;
                case "files-icons": // Beam 1.28: this PC's icon for each file type (shared folders more like Explorer)
                    Shares.OnIcons(this, d);
                    break;
                case "files-thumbs": // ...thumbnails, Windows' own
                    Shares.OnThumbs(this, d);
                    break;
                case "files-preview": // ...one file to look at before copying it
                    Shares.OnPreview(this, d);
                    break;
                case "files-search": // ...names in a folder and its subfolders
                    Shares.OnSearch(this, d);
                    break;
                case "files-put": case "files-mkdir": case "files-new": case "files-rename": case "files-delete": // Beam 1.52: a device that may control this PC changes files
                    Shares.OnWrite(this, name, d);
                    break;
                case "files-range": // ...and any device that may see a file reads it in pieces (a video, a whole text)
                    Shares.OnRange(this, d);
                    break;
                case "upload": // a file still arriving (Beam 1.4 servers can already serve what has arrived)
                    OnUploadProgress(d);
                    break;
                case "upload-cancelled":
                    OnUploadCancelled(Json.Str(d, "id"));
                    break;
                case "rc-request": // Beam 1.6: remote control of this PC (only its parties get these)
                case "rc-signal":
                case "rc-end":
                case "rc-disable":
                    // (1.12: this PC's own kvm sessions with the PCs beside it, as the viewer, go to Kvm)
                    if ((name == "rc-signal" || name == "rc-end") && Kvm.Owns(Json.Str(d, "id"))) Kvm.OnEvent(name, d);
                    else Rc.OnEvent(name, d);
                    break;
            }
        }

        // From the stream's hello, or GET /api/info (both carry the server's `features`).
        public bool ServerHas(string feature)
        {
            return serverFeatures.Contains(feature) || (ServerInfo != null && Json.StrList(ServerInfo, "features").Contains(feature));
        }

        // ------------------------------------------------------------------ phone notifications (Beam 1.5)

        public bool PhoneFeature { get { return Api != null && ServerHas("phone-notifications"); } }

        // This PC's "Show phone notifications": a server-side setting of this device, from the device list (while a
        // change is on its way, the value asked for). Null when the server doesn't have the feature or the list isn't in.
        public bool? PhoneNotificationsOn
        {
            get
            {
                if (!PhoneFeature) return null;
                if (phoneWanted.HasValue) return phoneWanted.Value;
                var me = DeviceById(Me);
                return me != null ? me.PhoneNotifications : (bool?)null;
            }
        }

        // The tray checkbox, Settings (native or the page) and tests. Takes effect at once; changes made quickly one
        // after another go out in order, and the last one wins.
        public void SetPhoneNotifications(bool on, string from)
        {
            if (!PhoneFeature) return;
            if (PhoneNotificationsOn == on) return;
            phoneWanted = on;
            phoneChanges++;
            phoneGrace.Stop();
            Log.Write("Phone notifications " + (on ? "on" : "off") + " for this PC (" + from + ")");
            if (!on) phone.Clear();
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
            if (!phoneSending) SendPhoneSetting();
        }

        async void SendPhoneSetting()
        {
            phoneSending = true;
            int mine = session;
            try
            {
                while (phoneWanted.HasValue && phoneSent != phoneWanted && Api != null && mine == session)
                {
                    bool on = phoneWanted.Value;
                    var body = new Dictionary<string, object>();
                    body["phoneNotifications"] = on;
                    try { await Api.SetDeviceSettings("me", body); }
                    catch (Exception ex)
                    {
                        if (mine != session) return;
                        Log.Write("Phone notifications: the server didn't take the change (" + Api.Describe(ex) + ")");
                        phoneWanted = null;
                        phoneSent = null;
                        notifier.Show("Couldn't turn phone notifications " + (on ? "on" : "off"), Api.Describe(ex), null, "phone notifications setting failed");
                        RefreshDevices(false);
                        break;
                    }
                    if (mine != session) return;
                    phoneSent = on;
                }
            }
            finally
            {
                if (mine == session)
                {
                    phoneSending = false;
                    // The value asked for stays until the server's device list shows it: a list held back from before
                    // the change (a background stream gets it with the next urgent event) must not undo it.
                    if (phoneWanted.HasValue) { phoneGrace.Stop(); phoneGrace.Start(); }
                    PhoneConfirm();
                }
                if (SettingsChanged != null) SettingsChanged();
                MarkChanged();
            }
        }

        // The server took the change and its device list now shows it: done waiting.
        void PhoneConfirm()
        {
            if (!phoneWanted.HasValue || phoneSending || phoneSent != phoneWanted) return;
            var me = DeviceById(Me);
            if (me == null || me.PhoneNotifications != phoneWanted.Value) return;
            phoneWanted = null;
            phoneSent = null;
            phoneGrace.Stop();
        }

        // settle: after waiting in vain for the device list to confirm a change, the server's fresh list decides, unless
        // the switch moved again while it was on its way (that list may be older than the new change). If the server
        // can't be asked, the wait goes on and it asks again later.
        async void RefreshDevices(bool settle)
        {
            var api = Api;
            if (api == null) return;
            int changes = phoneChanges;
            try
            {
                var list = await api.Devices();
                if (api != Api) return;
                bool before = PhoneNotificationsOn == true;
                Devices = list;
                if (settle && !phoneSending && changes == phoneChanges) { phoneWanted = null; phoneSent = null; }
                PhoneSettingSeen(before);
                MarkChanged();
            }
            catch (Exception ex)
            {
                Log.Error("Devices", ex);
                if (settle && api == Api && phoneWanted.HasValue) { phoneGrace.Stop(); phoneGrace.Start(); }
            }
        }

        // After a new device list: this PC's setting may have been changed elsewhere (another device's Settings).
        void PhoneSettingSeen(bool before)
        {
            PhoneConfirm();
            bool now = PhoneNotificationsOn == true;
            if (now == before) return;
            if (!phoneWanted.HasValue) Log.Write("Phone notifications are " + (now ? "on" : "off") + " for this PC");
            if (!now) phone.Clear();
            if (SettingsChanged != null) SettingsChanged();
        }

        // The page's Phone panel is on screen (the page says `viewing { conversation: "phone" }`).
        public bool WatchingPhone()
        {
            return main != null && !main.IsDisposed && main.IsShowing(new List<string> { "phone" });
        }

        // A click on a phone notification's balloon: the chat window on the Phone panel, with that notification.
        public void OpenPhoneNotification(string id)
        {
            ShowMain(null, null);
            if (main != null && !main.IsDisposed) main.OpenPhoneNotification(id);
        }

        // The stream holds presence (`devices`) for up to 3 minutes in background mode. While the tray menu or the
        // picker is open it switches to foreground (the poke also delivers what was held, so the dots are fresh).
        public void LiveViewOpened()
        {
            if (liveViews++ == 0) PokeMode("foreground");
        }

        public void LiveViewClosed()
        {
            if (liveViews > 0 && --liveViews == 0) PokeMode("background");
        }

        // Mode pokes go out one at a time; when one returns and the wish changed meanwhile (the menu closed while
        // "foreground" was on its way), the latest wish is sent. A failed switch is retried by the next one, and a
        // new stream starts in background mode anyway.
        async void PokeMode(string mode)
        {
            streamMode = mode;
            if (modePoking) return;
            modePoking = true;
            try
            {
                while (true)
                {
                    var ev = events;
                    var api = Api;
                    string want = streamMode;
                    if (ev == null || api == null || ev.StreamId == null || !ServerHas("stream-modes") || Conn != Conn.Online) return;
                    if (want == modeSent) return;
                    try
                    {
                        var body = new Dictionary<string, object>();
                        body["stream"] = ev.StreamId;
                        body["mode"] = want;
                        var d = Json.Obj(await api.Call(HttpMethod.Post, "/api/events/poke", body, 10, CancellationToken.None));
                        if (events != ev) return;
                        if (!Json.Bool(d, "alive", false)) { ev.Kick(); return; }
                        modeSent = want;
                        // The dead-stream limit stays at the background value (2 × 180 + 20 s) set by the stream's
                        // hello: a foreground spell lasts as long as a menu is open, and a shorter limit would race
                        // the switch back.
                        Log.Write("Events: stream in " + (Json.Str(d, "mode") ?? want) + " mode (ping " + Json.Long(d, "ping", 0) + " s)");
                    }
                    catch (Exception ex)
                    {
                        Log.Write("Events: switching to " + want + " failed (" + Api.Describe(ex) + ")");
                        return;
                    }
                }
            }
            finally { modePoking = false; }
        }

        // Fresh presence arrived while the tray menu is open: update the device entries in place.
        void RefreshMenuPresence()
        {
            foreach (var clip in menu.Items.OfType<ToolStripMenuItem>().Where(i => i.HasDropDownItems))
                foreach (var mi in clip.DropDownItems.OfType<ToolStripMenuItem>())
                {
                    var id = mi.Tag as string;
                    var dev = id != null ? DeviceById(id) : null;
                    if (dev == null) continue;
                    mi.Text = dev.Name + (dev.Online ? "" : "  (offline)");
                    var old = mi.Image;
                    mi.Image = MenuRenderer.Dot(dev.Online ? Theme.Online : Theme.Offline);
                    if (old != null) old.Dispose();
                }
            // The menu's poke also brings a `devices` event held back: "Show phone notifications" follows it.
            var phoneItem = menu.Items.OfType<ToolStripMenuItem>().FirstOrDefault(i => "phone" == i.Tag as string);
            if (phoneItem != null && PhoneNotificationsOn.HasValue) phoneItem.Checked = PhoneNotificationsOn.Value;
        }

        // After waking up or a network change: is the event stream still alive? With a Beam 1.4 server a poke answers
        // that in a round trip (and flushes anything held back) without reconnecting and re-reading everything;
        // otherwise, or when it's gone, reconnect now instead of waiting for the heartbeat to be missed.
        async void CheckStream(string why)
        {
            var ev = events;
            var api = Api;
            if (ev == null || api == null) return;
            string stream = ev.StreamId;
            if (stream == null || !ServerHas("stream-modes") || Conn != Conn.Online) { ev.Kick(); return; }
            var answered = new TaskCompletionSource<bool>();
            pokeWaiters.Add(answered);
            try
            {
                var body = new Dictionary<string, object>();
                body["stream"] = stream;
                var d = Json.Obj(await api.Call(HttpMethod.Post, "/api/events/poke", body, 10, CancellationToken.None));
                if (events != ev) return;
                if (!Json.Bool(d, "alive", false)) { Log.Write("Events: the stream was gone after " + why + ", reconnecting"); ev.Kick(); return; }
                if (await Task.WhenAny(answered.Task, Task.Delay(5000)) != answered.Task)
                {
                    if (events != ev) return;
                    Log.Write("Events: no answer on the stream after " + why + ", reconnecting");
                    ev.Kick();
                }
                else Log.Write("Events: the stream is fine after " + why);
            }
            catch (Exception ex)
            {
                if (events != ev) return;
                Log.Write("Events: checking the stream after " + why + " failed (" + Api.Describe(ex) + "), reconnecting");
                ev.Kick();
            }
            finally { pokeWaiters.Remove(answered); }
        }

        // Big files for this PC start saving while they're still being sent, so they're here moments after the sender
        // finishes (the download trails the upload). Small ones just wait for their item.
        const long SaveWhileArriving = 32L << 20;

        void OnUploadProgress(Dictionary<string, object> d)
        {
            if (!ServerHas("live-download") || !St.Initialized || !devicesLoaded) return;
            var it = Item.Parse(d);
            if (it == null || it.Put) return; // (1.40) to be put in a folder here: never saved by itself
            it.Kind = "file";
            // (1.37) A big file of a remote control viewer's drop or paste starts saving while it arrives too (into its
            // batch's folder, "Save files by themselves" or not).
            if (it.Size >= SaveWhileArriving && remoteClaims.ContainsKey(it.Id) && !Downloads.ContainsKey(it.Id) && !receiving.Contains(it.Id) && !St.IsHandled(it.Id))
            {
                if (it.Ts == 0) it.Ts = Fmt.NowMs();
                if (TakeRemote(it, true)) Log.Write("Saving " + it.Id + " while it's still arriving (" + it.Size + " bytes, for remote control)");
                return;
            }
            if (!Cfg.AutoSave || (Rc != null && Rc.ExpectsFilesFrom(it.From))) return; // (1.37: the viewer names it first)
            if (it.Size < SaveWhileArriving || it.Size > Cfg.MaxSaveBytes || !IsForMe(it)) return;
            if (!ActsOn(it) || !RoomToSave(it.Size)) return; // (1.23: decided when its item comes, ReceiveFile)
            DownloadJob running;
            if (Downloads.TryGetValue(it.Id, out running))
            {
                if (running.Active) { if (running.Early) running.WakeUp(); return; } // more arrived
                if (!running.Early) return;
                Downloads.Remove(it.Id); // an early download that gave up: its sender is back, so start again
            }
            if (St.IsHandled(it.Id) || receiving.Contains(it.Id)) return;
            if (it.Ts == 0) it.Ts = Fmt.NowMs();
            receiving.Add(it.Id);
            Log.Write("Saving " + it.Id + " while it's still arriving (" + it.Size + " bytes)");
            StartDownload(it, true, null, null, true);
        }

        // The sender cancelled an upload: an early download of it stops, and its partial file goes in any case
        // (also when that download had already failed, or Beam wasn't running when it started).
        void OnUploadCancelled(string id)
        {
            if (id == null || byId.ContainsKey(id)) return;
            DownloadJob job;
            if (Downloads.TryGetValue(id, out job) && job.Early)
            {
                Log.Write("Download " + job.TransferId + ": the sender cancelled it");
                job.SenderCancelled = true;
                if (job.Active) { down.Cancel(job); return; } // the partial file is deleted when it stops
                Downloads.Remove(id);
                if (TransferRemoved != null) TransferRemoved(job.TransferId, null);
                if (job.PartPath != null) FileUtil.TryDelete(job.PartPath);
            }
            DeletePartials(id);
        }

        // Partial files of uploads that will never finish: `<name>.<id>.beampart` in the save folder.
        void DeletePartials(string id)
        {
            string folder = Cfg.SaveFolderPath;
            // (1.23.1, the user's review, speed item 4) off the UI thread: a folder of thousands is a slow look
            Task.Run(() =>
            {
                try
                {
                    if (!Directory.Exists(folder)) return;
                    foreach (var f in Directory.GetFiles(folder, "*." + id + ".beampart"))
                    {
                        FileUtil.TryDelete(f);
                        Log.Write("Removed the partial file of cancelled upload " + id);
                    }
                }
                catch (Exception ex) { Log.Error("Partial files", ex); }
            });
        }

        // After a catch-up: partial files whose id is neither an item nor an upload still in progress (the sender
        // cancelled while Beam was off, or the upload expired) are leftovers.
        async void SweepPartials()
        {
            var api = Api;
            if (api == null) return;
            string[] files;
            string folder = Cfg.SaveFolderPath;
            try
            {
                // (1.23.1, the user's review, speed item 4) the look at the folder off the UI thread (after every catch-up)
                files = await Task.Run(() => Directory.Exists(folder) ? Directory.GetFiles(folder, "*.beampart") : new string[0]);
            }
            catch { return; }
            foreach (var f in files.Take(20))
            {
                string name = Path.GetFileNameWithoutExtension(f); // "<name>.<id>"
                int dot = name.LastIndexOf('.');
                string id = dot >= 0 ? name.Substring(dot + 1) : null;
                if (!Config.ValidId(id) || byId.ContainsKey(id) || Downloads.ContainsKey(id)) continue;
                try
                {
                    await api.Call(HttpMethod.Get, "/api/uploads/" + id, null, 15, CancellationToken.None);
                    continue; // still arriving
                }
                catch (ApiException ex)
                {
                    if (ex.Status != 404 || api != Api) continue;
                }
                catch { continue; }
                try { await api.GetItem(id); continue; } // finished meanwhile: the auto-save resumes it
                catch (ApiException ex) { if (ex.Status != 404 || api != Api) continue; }
                catch { continue; }
                FileUtil.TryDelete(f);
                Log.Write("Removed a partial file of an upload that never finished (" + id + ")");
            }
        }

        // A device id -> its name (else the text as given, e.g. when the server already sent a name).
        public string ByName(string idOrName)
        {
            if (string.IsNullOrEmpty(idOrName)) return null;
            var dev = DeviceById(idOrName);
            return dev != null ? dev.Name : idOrName;
        }

        // Beam 1.3 alerts (battery/storage low, a device offline, the server's disk). Alerts about this PC itself are
        // left out (it knows), except the server's disk.
        void OnAlert(Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id"), kind = Json.Str(d, "kind") ?? "alert", device = Json.Str(d, "device"), text = Json.Str(d, "text");
            if (string.IsNullOrEmpty(text)) return;
            if (device != null && device == Me && kind != "serverDisk" && kind != "powerLoss") return; // (1.13: why this PC restarted, shown here too)
            if (id != null && !alertsShown.Add(id)) return;
            bool warn = Json.Str(d, "level") == "warn";
            string conv = device != null && device != Me && DeviceById(device) != null ? device : null;
            notifier.ShowAlert(warn ? "Beam alert" : "Beam", text, () => ShowMain(conv, null), "alert " + kind, warn ? ToolTipIcon.Warning : ToolTipIcon.Info);
        }

        // (1.26, Beam 1.33) An alert from one of the user's apps (the alerts inbox): a notification when the server says it
        // pops up (priority 3 and up, the app neither muted nor snoozed; Beam's own pop up as `alert`), unless the window
        // shows the Alerts list. A click opens it there. beam.log names the app, never the alert's words.
        readonly HashSet<string> inboxShown = new HashSet<string>();
        void OnInbox(Dictionary<string, object> d)
        {
            if (!Json.Bool(d, "notify", false)) return;
            var a = Json.Obj(Json.Get(d, "alert"));
            var s = Json.Obj(Json.Get(d, "sender"));
            string id = a != null ? Json.Str(a, "id") : null, text = a != null ? Json.Str(a, "text") : null;
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(text)) return;
            if (inboxShown.Count > 500) inboxShown.Clear();
            if (!inboxShown.Add(id)) return;
            if (WatchingAlerts()) return;
            string app = (s != null ? Json.Str(s, "name") : null) ?? "An app";
            string head = ((Json.Str(a, "emojis") ?? "") + " " + (Json.Str(a, "title") ?? "")).Trim();
            bool high = Json.Long(a, "priority", 3) >= 4;
            notifier.ShowAlert(head.Length > 0 ? app + ": " + head : app, text, () => OpenAlerts(), "alert from " + app, high ? ToolTipIcon.Warning : ToolTipIcon.Info);
        }

        // The page's Alerts list is on screen (it says `viewing { conversation: "alerts" }`).
        public bool WatchingAlerts()
        {
            return main != null && !main.IsDisposed && main.IsShowing(new List<string> { "alerts" });
        }

        // An alert's notification was clicked: the window, on the Alerts list.
        void OpenAlerts()
        {
            ShowMain(null, null);
            if (main != null && !main.IsDisposed) main.OpenPanel("alerts");
        }

        // The page's "Remote Desktop" action (bridge remoteDesktop): Windows' own client for that computer.
        public string StartRemoteDesktop(string host)
        {
            if (TestOffscreen) { Log.Write("Remote Desktop: not started (test instance)"); return null; }
            try
            {
                string exe = Path.Combine(Environment.SystemDirectory, "mstsc.exe");
                if (!File.Exists(exe)) return "Remote Desktop Connection isn't installed on this PC";
                var psi = new System.Diagnostics.ProcessStartInfo(exe, "/v:" + host);
                psi.UseShellExecute = false;
                System.Diagnostics.Process.Start(psi);
                Log.Write("Remote Desktop started");
                return null;
            }
            catch (Exception ex)
            {
                Log.Error("Remote Desktop", ex);
                return "Couldn't start Remote Desktop Connection";
            }
        }

        // The server says which id it knows us by (e.g. after linking devices on one machine).
        void AdoptId(string you)
        {
            if (!Config.ValidId(you) || you == Cfg.DeviceId) return;
            Log.Write("Server knows this PC as " + you + " (was " + Cfg.DeviceId + "); adopting it");
            Cfg.DeviceId = you;
            Cfg.Save();
            if (main != null) main.IdentityChanged();
            StartEvents();
        }

        // API v3: the server replaced the master key with a device token of our own.
        void AdoptToken(string token)
        {
            if (string.IsNullOrEmpty(token) || token == Cfg.Key) return;
            Cfg.Key = token;
            Cfg.RotateToken = false; // the server's own new token was never in clear
            Cfg.Save();
            Log.Write("Switched to a device token for this PC");
            if (main != null) main.IdentityChanged();
            foreach (var w in remoteViews.Values) w.CookieAgain();
            // (1.12) The stream again with the new sign-in, as after a renewal: a remote control viewer's events go only
            // to the streams of the sign-in that started its session (this PC's keyboard-and-mouse links are one).
            if (events != null) events.Kick();
        }

        // Beam 1.6: a sign-in that config.json once kept in clear (before 1.6, or the installer's) is replaced, once, after
        // this install's device key is bound: copies of the old file (backups, a leftover .tmp) then hold a revoked token.
        // The new token is for the same device and bound to the key (POST /api/login with the old one, the app's way of
        // getting a token of its own). Only then is the old one revoked (/api/logout). Anything that fails keeps the
        // current sign-in and tries again at the next start: a failed renewal never signs this PC out.
        bool renewing;

        async void RenewSignIn()
        {
            if (renewing || Api == null || DeviceKey.Value == null || !Cfg.Paired) return;
            renewing = true;
            var api = Api;
            int mine = session;
            try
            {
                if (!string.IsNullOrEmpty(Cfg.RevokeKey) && Cfg.RevokeKey != Cfg.Key)
                {
                    await RevokeOldKey(Cfg.RevokeKey); // a renewal whose revocation didn't get through
                    return;
                }
                if (!Cfg.RotateToken) return;
                string old = Cfg.Key;
                var body = new Dictionary<string, object>();
                body["secret"] = old;
                body["client"] = "app";
                body["platform"] = "windows";
                body["deviceId"] = Cfg.DeviceId;
                Dictionary<string, object> d;
                try { d = await Api.Anon(HttpMethod.Post, Cfg.Server.TrimEnd('/') + "/api/login", body, 20, CancellationToken.None, null); }
                catch (Exception ex) { Log.Write("Sign-in renewal: not now (" + Api.Describe(ex) + "); this PC keeps its sign-in and tries again at the next start"); return; }
                if (api != Api || mine != session || Cfg.Key != old) return; // changed meanwhile: the next start looks again
                string fresh = Json.Str(d, "key"), you = Json.Str(d, "you");
                if (string.IsNullOrEmpty(fresh) || fresh == old || you != Cfg.DeviceId)
                {
                    // Not a token of this same device (no key binding yet?): drop it, keep the current one.
                    if (!string.IsNullOrEmpty(fresh) && fresh != old) { try { await new Api(Cfg.Server, fresh, Cfg).Call(HttpMethod.Post, "/api/logout", null, 15, CancellationToken.None); } catch { } }
                    Log.Write("Sign-in renewal: the server didn't renew it for this device; this PC keeps its sign-in and tries again at the next start");
                    return;
                }
                Cfg.Key = fresh;
                Cfg.RotateToken = false;
                Cfg.RevokeKey = old; // until the server has revoked it
                Cfg.Save();
                if (main != null) main.IdentityChanged();
                foreach (var w in remoteViews.Values) w.CookieAgain();
                if (events != null) events.Kick(); // the stream again, with the new sign-in
                await RevokeOldKey(old);
            }
            catch (Exception ex) { Log.Error("Sign-in renewal", ex); }
            finally { renewing = false; }
        }

        async Task RevokeOldKey(string old)
        {
            try { await new Api(Cfg.Server, old, Cfg).Call(HttpMethod.Post, "/api/logout", null, 15, CancellationToken.None); }
            catch (ApiException ex) { if (ex.Status != 401) { Log.Write("Sign-in renewal: the old sign-in wasn't revoked yet (" + ex.Status + "); tried again at the next start"); return; } }
            catch (Exception ex) { Log.Write("Sign-in renewal: the old sign-in wasn't revoked yet (" + Api.Describe(ex) + "); tried again at the next start"); return; }
            if (Cfg.RevokeKey == old) { Cfg.RevokeKey = null; Cfg.Save(); }
            Log.Write("Sign-in renewed: this PC has a new sign-in bound to its device key, and the old one is revoked");
        }

        async void LoadReadMarkers()
        {
            if (Api == null || ServerApi < 3) return;
            try
            {
                var me = await Api.Me();
                var read = Json.Obj(Json.Get(me, "read"));
                bool changed = false;
                if (read != null)
                    foreach (var kv in read)
                    {
                        long ts;
                        try { ts = Convert.ToInt64(kv.Value); } catch { continue; }
                        changed |= St.SetLastRead(FromPageConv(kv.Key), ts);
                    }
                if (changed) MarkChanged();
            }
            catch (Exception ex) { Log.Error("Read markers", ex); }
        }

        public async void FetchServerInfo()
        {
            if (Api == null) return;
            try
            {
                ServerInfo = await Api.Info();
                if (ServerInfo != null)
                {
                    ServerVersion = Json.Str(ServerInfo, "version") ?? ServerVersion;
                    ServerApi = (int)Json.Long(ServerInfo, "api", ServerApi);
                    // (1.7.6, audit S-33) every address this Beam answers on, from the signed-in /api/info: a later
                    // server leaves them out of /api/hello, which answers anyone
                    var urls = Json.StrList(ServerInfo, "urls").Select(Api.NormalizeBase).Where(x => x != null).Distinct().ToList();
                    if (urls.Count > 0 && !urls.SequenceEqual(Cfg.KnownUrls)) { Cfg.KnownUrls = urls; Cfg.Save(); }
                    FamilyInfoArrived();
                }
                if (SettingsChanged != null) SettingsChanged();
            }
            catch (Exception ex) { Log.Error("Server info", ex); }
        }

        // ------------------------------------------------------------------ when the server moves

        // Learns the server's permanent id and API version (used to recognise it at a new address).
        async void LearnServer()
        {
            if (Api == null) return;
            try
            {
                var hello = await Api.Hello(Cfg.Server, 15, CancellationToken.None);
                ServerVersion = Json.Str(hello, "version");
                ServerApi = (int)Json.Long(hello, "api", 2);
                string id = Json.Str(hello, "serverId");
                if (!string.IsNullOrEmpty(id) && string.IsNullOrEmpty(Cfg.ServerId))
                {
                    Cfg.ServerId = id;
                    Cfg.Save();
                    Log.Write("Server id " + id);
                }
                if (!string.IsNullOrEmpty(id) && St.ServerId == null) { St.ServerId = id; St.SaveHandled(); }
                var urls = Json.StrList(hello, "urls").Select(Api.NormalizeBase).Where(u => u != null).Distinct().ToList();
                if (urls.Count > 0 && !urls.SequenceEqual(Cfg.KnownUrls)) { Cfg.KnownUrls = urls; Cfg.Save(); }
                string moved = Json.Str(hello, "movedTo");
                if (!string.IsNullOrEmpty(moved)) OnMoved(moved);
                FetchServerInfo();
            }
            catch (Exception ex) { Log.Error("Learning about the server", ex); }
        }

        // A 410 { movedTo } from any call, or a "moved" event: check the new address is the same Beam (and on API v3
        // that it can prove it knows our key), then switch to it.
        async void OnMoved(string movedTo)
        {
            if (switchingServer || !Cfg.Paired || string.IsNullOrEmpty(movedTo)) return;
            string target = Api.NormalizeBase(movedTo);
            if (target == null || Discovery.SameUrl(target, Cfg.Server)) return;
            switchingServer = true;
            try
            {
                string expected = Cfg.ServerId;
                if (string.IsNullOrEmpty(expected))
                {
                    try { expected = Json.Str(await Api.Hello(Cfg.Server, 10, CancellationToken.None), "serverId"); }
                    catch { }
                }
                for (int hop = 0; hop < 3; hop++)
                {
                    string nonce = Api.NewNonce();
                    var hello = await Api.Hello(target, 15, CancellationToken.None, nonce, Cfg.Key);
                    if (!Api.IsOurServer(hello, expected, Cfg.Key, nonce))
                    {
                        Log.Write("Server says it moved to " + target + ", but that isn't our Beam (or it can't prove it); staying");
                        return;
                    }
                    string further = Api.NormalizeBase(Json.Str(hello, "movedTo"));
                    if (further == null || Discovery.SameUrl(further, target)) break;
                    target = further; // moved again
                }
                SwitchServer(target, "Beam moved to " + HostOf(target));
            }
            catch (Exception ex) { Log.Write("Server moved to " + target + " but it isn't reachable yet: " + Api.Describe(ex)); }
            finally { switchingServer = false; }
        }

        void SwitchServer(string url, string message)
        {
            Log.Write("Server: switching from " + Cfg.Server + " to " + url);
            Cfg.Server = url;
            Cfg.Save();
            offlineSince = null;
            PageBridge = null;
            StartEvents();
            integrationTimer.Stop();
            integrationTimer.Start(); // refreshes the Send to shortcuts and outbox folders
            if (main != null) main.ServerChanged();
            notifier.Show(message, "Beam switched over by itself; nothing else to do.", () => ShowMain(null, null), "moved");
            MarkChanged();
        }

        public static string HostOf(string url)
        {
            Uri u;
            return Uri.TryCreate(url ?? "", UriKind.Absolute, out u) ? (u.IsDefaultPort ? u.Host : u.Host + ":" + u.Port) : url;
        }

        // Long offline (timeouts): look for our Beam (same serverId) on the tailnet every RediscoverSec.
        void MaybeRediscover()
        {
            if (!Cfg.Paired || Conn == Conn.Online || offlineSince == null || switchingServer) return;
            if (events != null && events.Unauthorized) return;
            var limit = TimeSpan.FromSeconds(Cfg.RediscoverSec);
            if (DateTime.Now - offlineSince.Value < limit || DateTime.Now - lastRediscovery < limit) return;
            Rediscover("unreachable for " + (int)(DateTime.Now - offlineSince.Value).TotalMinutes + " min");
        }

        async void Rediscover(string why)
        {
            if (switchingServer || string.IsNullOrEmpty(Cfg.ServerId) || !Discovery.CanSeeTailnet()) return;
            lastRediscovery = DateTime.Now;
            switchingServer = true;
            try
            {
                Log.Write("Looking for this Beam on the tailnet (" + why + ")");
                var found = await Discovery.FindOurs(Cfg.ServerId, Cfg.Key, Cfg.Server, Cfg.KnownUrls, CancellationToken.None);
                if (found != null) { switchingServer = false; SwitchServer(found.Url, "Found Beam at " + HostOf(found.Url)); }
                else Log.Write("Rediscovery: not found");
            }
            catch (Exception ex) { Log.Error("Rediscovery", ex); }
            finally { switchingServer = false; }
        }

        // ------------------------------------------------------------------ approving sign-ins

        async void CheckPendingLogins()
        {
            if (Api == null) return;
            try
            {
                foreach (var r in await Api.PendingLogins())
                    if (r.DeviceId == null || r.DeviceId != Me) OnLoginRequest(r, true);
            }
            catch (Exception ex) { Log.Error("Pending sign-ins", ex); }
        }

        void OnLoginRequest(LoginRequest r, bool automatic)
        {
            if (r == null || r.Id == null || approvals.ContainsKey(r.Id) || dismissedLogins.Contains(r.Id)) return;
            Log.Write("Sign-in request " + r.Id + " (" + r.Where + ")");
            var form = new ApproveForm(this, r, automatic);
            TrackApproval(form);
            form.ShowNearTray(approvals.Count - 1);
            if (main == null || !main.IsActive)
                notifier.Show(r.Name + " wants to sign in to Beam", "From " + r.Where + " · code " + r.Code, () => { if (!form.IsDisposed) { form.Activate(); Native.SetForegroundWindow(form.Handle); } }, "sign-in request");
        }

        public void TrackApproval(ApproveForm form)
        {
            string id = form.RequestId;
            if (id == null || approvals.ContainsKey(id)) return;
            approvals[id] = form;
            form.FormClosed += (s, e) =>
            {
                approvals.Remove(id);
                if (!form.Answered) dismissedLogins.Add(id); // closed without answering: don't pop up again
            };
        }

        public bool FocusApproval(string id)
        {
            ApproveForm f;
            if (id == null || !approvals.TryGetValue(id, out f) || f.IsDisposed) return false;
            f.Activate();
            Native.SetForegroundWindow(f.Handle);
            return true;
        }

        public void ShowApproveCode()
        {
            if (RcBlocks("approving a sign-in")) return;
            if (!Cfg.Paired || Api == null) { ShowPairing(PairMode.First); return; }
            var form = new ApproveForm(this, null, false);
            form.ShowNearTray(0);
        }

        public void Notify(string title, string text)
        {
            notifier.Show(title, text, null, title);
        }

        // ------------------------------------------------------------------ updates

        void SetUpdateState(string state, string version, string error)
        {
            UpdateState = state;
            if (version != null) UpdateVersion = version;
            UpdateError = error;
            if (UpdateChanged != null) UpdateChanged();
        }

        public async void CheckForUpdates(bool manual, Action<string> report)
        {
            if (Api == null) { if (report != null) report("Couldn't check: not signed in"); return; }
            try
            {
                var d = Json.Obj(await Api.Call(HttpMethod.Get, "/api/updates"));
                OnUpdateInfo(d, manual, report);
            }
            catch (Exception ex)
            {
                Log.Error("Update check", ex);
                if (report != null) report("Couldn't check for updates: " + Api.Describe(ex));
            }
        }

        void OnUpdateInfo(Dictionary<string, object> d, bool manual, Action<string> report)
        {
            if (BeamCmd != null) BeamCmd.UpdateIfOld(d); // (1.33) the beam command, when it's set up here
            var u = Updater.FromUpdates(d);
            if (!Updater.IsNewer(u))
            {
                SetUpdateState("none", null, null);
                if (report != null) report("Beam " + AppVersion.Text + " is up to date.");
                return;
            }
            if (u.Version == Cfg.BadUpdateVersion && !manual)
            {
                if (report != null) report("Beam " + u.Version + " didn't work on this PC before, so it's skipped.");
                return;
            }
            if (!manual && refusedOffer == u.Version + "|" + u.Sha256) return; // (each reconnect would fetch it again)
            Log.Write("Update available: " + u.Version + " (running " + AppVersion.Text + ")");
            SetUpdateState("available", u.Version, null);
            if (!Cfg.AutoUpdate && !manual)
            {
                if (updateOfferedVersion != u.Version)
                {
                    updateOfferedVersion = u.Version;
                    pendingUpdate = u;
                    notifier.Show("Beam " + u.Version + " is available", "Click to install it now.", InstallUpdateNow, "update available");
                }
                return;
            }
            pendingUpdate = u;
            if (report != null) report("Installing Beam " + u.Version + "…");
            TryInstallUpdate();
        }

        public void InstallUpdateNow()
        {
            if (pendingUpdate == null) { CheckForUpdates(true, null); return; }
            TryInstallUpdate();
        }

        // Early downloads waiting for their sender don't count: their partial file is picked up again after a restart.
        public bool TransfersBusy()
        {
            return Uploads.Any(j => j.Active) || Downloads.Values.Any(Busy);
        }

        async void TryInstallUpdate()
        {
            var u = pendingUpdate;
            if (u == null || updating || quitting || Api == null) return;
            if (TransfersBusy() || Rc.HoldsUpdate || Kvm.Away || remoteViews.Count > 0 || Commands.Running > 0)
            {
                string line = "Update " + u.Version + " waits until " + (Rc.HoldsUpdate ? (Rc.Kvm ? "the keyboard and mouse of " + Rc.ViewerName + " go back to it" : "the remote control session ends")
                    : Kvm.Away ? "this PC's keyboard and mouse are back from the PC beside it" : remoteViews.Count > 0 ? "the remote control windows close"
                    : Commands.Running > 0 ? "the commands from other devices end" : "transfers finish");
                if (line != updateWaitLogged) { Log.Write(line); updateWaitLogged = line; }
                SetUpdateState("waiting", u.Version, null);
                updateRetryTimer.Interval = 30000;
                updateRetryTimer.Start();
                return;
            }
            string exe = Application.ExecutablePath;
            if (!Updater.CanReplace(exe))
            {
                pendingUpdate = null;
                string link = Cfg.Server.TrimEnd('/') + "/download/windows";
                Log.Write("Update " + u.Version + ": can't write to " + Path.GetDirectoryName(exe));
                SetUpdateState("failed", u.Version, "Beam can't update itself in its folder");
                notifier.Show("Beam " + u.Version + " is available", "Beam can't update itself in this folder. Click to download the new version.", () => FileUtil.OpenUrl(link), "update available");
                return;
            }
            updating = true;
            if (updateWaitLogged != null) { Log.Write("Update " + u.Version + ": nothing to wait for now"); updateWaitLogged = null; }
            SetUpdateState("downloading", u.Version, null);
            try
            {
                Log.Write("Downloading update " + u.Version);
                await Updater.Download(Api, u, exe, CancellationToken.None);
                if (TransfersBusy() || Rc.HoldsUpdate || Kvm.Away || remoteViews.Count > 0 || Commands.Running > 0) { updating = false; SetUpdateState("waiting", u.Version, null); updateRetryTimer.Interval = 30000; updateRetryTimer.Start(); return; }
                string error;
                if (!Updater.Swap(exe, out error)) throw new IOException("the new version couldn't be put in place (" + error + ")");
                Log.Write("Update " + u.Version + " verified and in place; handing over");
                SetUpdateState("ready", u.Version, null);
                var h = new Handoff();
                h.Exe = exe;
                h.NewVersion = u.Version;
                h.OldVersion = AppVersion.Text;
                h.Show = main != null && main.Visible && main.WindowState != FormWindowState.Minimized;
                h.Family = FamilyOpen; // (1.10) the new version opens it again
                Program.Handoff = h;
                Quit(false);
            }
            catch (Exception ex)
            {
                updating = false;
                UpdateFailed(u, ex);
            }
        }

        void UpdateFailed(UpdateInfo u, Exception ex)
        {
            // A bad download is dropped; anything else (antivirus holding a file, network) is tried again later.
            bool retry = !(ex is InvalidDataException);
            if (!retry) { pendingUpdate = null; refusedOffer = u.Version + "|" + u.Sha256; }
            string why = ex is InvalidDataException || ex is IOException ? ex.Message : Api.Describe(ex);
            Log.Write("Update " + u.Version + " failed: " + why + (retry ? "; trying again in 10 minutes" : ""));
            SetUpdateState("failed", u.Version, why);
            if (updateFailVersion != u.Version) { updateFailVersion = u.Version; updateFailures = 0; }
            updateFailures++;
            bool network = Problems.Network(ex is AggregateException && ex.InnerException != null ? ex.InnerException : ex);
            if (!network) Problems.FromError("Update", ex); // (1.41) Beam's own problems
            // (1.41) The server restarting (Tailscale answers 502 meanwhile) or the network failing once isn't worth a
            // pop-up: it's tried again by itself and usually works (a PC on 2026-11-25: "Couldn't update Beam" for a
            // download that began as the server restarted; it updated 3 minutes later). The second failure in a row
            // says so; anything else at once, as before.
            if (updateFailNotified != u.Version && (!network || updateFailures >= 2))
            {
                updateFailNotified = u.Version;
                notifier.Show("Couldn't update Beam", "Update to " + u.Version + ": " + why + (retry ? "\nBeam tries again by itself." : ""), null, "update failed");
            }
            else if (updateFailNotified != u.Version) Log.Write("Update " + u.Version + ": no pop-up for a first failure of the network's");
            if (retry)
            {
                updateRetryTimer.Stop();
                updateRetryTimer.Interval = 10 * 60 * 1000;
                updateRetryTimer.Start();
            }
        }

        // (1.41) Tests (--test-rc updatefail:<status>|io[@<version>]): as if downloading that version (9.9.9) had just
        // failed that way.
        public void UpdateFailedForTest(string how)
        {
            var u = new UpdateInfo();
            how = how ?? "";
            int at = how.IndexOf('@');
            u.Version = at >= 0 ? how.Substring(at + 1) : "9.9.9";
            if (at >= 0) how = how.Substring(0, at);
            int status;
            Exception ex = int.TryParse(how ?? "", out status) ? (Exception)new ApiException(status, "HTTP " + status + " (a test)", null) : new IOException("a file is held (a test)");
            UpdateFailed(u, ex);
            updateRetryTimer.Stop();
        }

        void SyncIntegrations()
        {
            if (!Cfg.Paired || !devicesLoaded) return;
            SendToMenu.Sync(this);
            if (Cfg.Outbox)
            {
                if (outbox == null || outbox.Root != Cfg.OutboxFolderPath)
                {
                    if (outbox != null) outbox.Dispose();
                    outbox = new Outbox(this, Cfg.OutboxFolderPath);
                    outbox.Start();
                }
                else outbox.EnsureFolders();
            }
            else if (outbox != null)
            {
                outbox.Dispose();
                outbox = null;
            }
        }

        // ------------------------------------------------------------------ item store

        // A delta (1.11.1): the deleted ones go, the changed and new ones replace theirs. What's left equals the whole
        // list at that moment, plus what came in live since.
        void ApplyDelta(ItemsPage page, ICollection<string> gone)
        {
            var replaced = new HashSet<string>(page.Deleted);
            foreach (var it in page.Items) replaced.Add(it.Id);
            var list = Items.Where(i => !replaced.Contains(i.Id)).ToList();
            list.AddRange(page.Items);
            SetItems(list, null, gone);
        }

        // The server's whole list (a catch-up). Items that came in live while it was on its way stay: the list was made
        // before they existed. (1.11.1) Items deleted meanwhile (gone) don't come back with it.
        void SetItems(List<Item> list, ICollection<string> cameLive, ICollection<string> gone)
        {
            if (gone != null && gone.Count > 0) list = list.Where(i => !gone.Contains(i.Id)).ToList();
            var had = new Dictionary<string, Item>(byId);
            var listed = new HashSet<string>(list.Select(i => i.Id));
            if (cameLive != null)
                foreach (var id in cameLive)
                {
                    Item live;
                    if (!listed.Contains(id) && had.TryGetValue(id, out live)) { list.Add(live); listed.Add(id); }
                }
            Items = list.OrderByDescending(i => i.Ts).ToList();
            byId.Clear();
            foreach (var it in Items) byId[it.Id] = it;
            // An item that was here and isn't any more was deleted: its download stops. A download whose file isn't an
            // item yet (saved while it arrives, also after Retry) is never stopped here: it ends with its upload.
            foreach (var id in Downloads.Keys.ToList())
            {
                var job = Downloads[id];
                if (job.Active && had.ContainsKey(id) && !byId.ContainsKey(id)) { job.ItemDeleted = true; down.Cancel(job); }
            }
            MarkChanged();
        }

        void AddItem(Item it)
        {
            Item old;
            if (byId.TryGetValue(it.Id, out old))
            {
                old.Delivered = it.Delivered;
                // (audit X-2) its words too, unless what's here was edited later (an older copy arriving late)
                if (it.Edited >= old.Edited) { old.Text = it.Text; old.Truncated = it.Truncated; old.TextLength = it.TextLength; old.Edited = it.Edited; }
                MarkChanged();
                return;
            }
            byId[it.Id] = it;
            int idx = 0;
            while (idx < Items.Count && Items[idx].Ts > it.Ts) idx++;
            Items.Insert(idx, it);
            MarkChanged();
        }

        void RemoveItem(string id)
        {
            Item it;
            if (id == null || !byId.TryGetValue(id, out it)) return;
            byId.Remove(id);
            Items.Remove(it);
            DownloadJob job;
            if (Downloads.TryGetValue(id, out job))
            {
                job.ItemDeleted = true;
                down.Cancel(job);
                Downloads.Remove(id);
            }
            MarkChanged();
        }

        public Item ItemById(string id)
        {
            Item it;
            return id != null && byId.TryGetValue(id, out it) ? it : null;
        }

        // ------------------------------------------------------------------ devices & conversations

        public Device DeviceById(string id)
        {
            if (id == null) return null;
            foreach (var d in Devices) if (d.Id == id) return d;
            return null;
        }

        Device DeviceByName(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            foreach (var d in Devices) if (string.Equals(d.Name, name, StringComparison.OrdinalIgnoreCase)) return d;
            return null;
        }

        public string NameOf(string id)
        {
            if (id == "*") return "All devices";
            if (id == Me) return Cfg.DeviceName;
            var d = DeviceById(id);
            if (d != null) return d.Name;
            foreach (var it in Items) if (it.From == id) return it.DeviceName;
            return "Removed device";
        }

        public string NamesOf(List<string> to)
        {
            if (to == null || to.Count == 0) return "all devices";
            if (to.Count == 1 && to[0] == Me) return "Notes"; // (1.27.2) a message to this PC itself is a note
            var names = to.Select(NameOf).ToList();
            return names.Count <= 2 ? string.Join(" and ", names) : names[0] + ", " + names[1] + " +" + (names.Count - 2);
        }

        public string SenderName(Item it)
        {
            if (it.From == Me) return "You";
            var d = DeviceById(it.From);
            return d != null ? d.Name : it.DeviceName;
        }

        public bool IsForMe(Item it)
        {
            return (it.To.Count == 0 || it.To.Contains(Me)) && it.From != Me;
        }

        // Conversations an item belongs to (docs/API.md "Conversations"). "*" is All devices.
        public List<string> ConvsOf(Item it)
        {
            var list = new List<string>(2);
            string me = Me;
            if (it.To.Count == 0)
            {
                list.Add("*");
                if (it.From != null && it.From != me) list.Add(it.From);
                return list;
            }
            if (it.From == me)
            {
                foreach (var t in it.To) if (t != me && !list.Contains(t)) list.Add(t);
                return list;
            }
            if (it.From != null)
            {
                if (it.To.Contains(me)) list.Add(it.From);
                return list;
            }
            // Old item without a sender id: file it under the device(s) it targets.
            foreach (var t in it.To) if (t != me && !list.Contains(t)) list.Add(t);
            if (it.To.Contains(me))
            {
                var d = DeviceByName(it.DeviceName);
                string key = d != null && d.Id != me ? d.Id : "*";
                if (!list.Contains(key)) list.Add(key);
            }
            return list;
        }

        public Dictionary<string, ConvSummary> Summaries()
        {
            var map = new Dictionary<string, ConvSummary>();
            foreach (var it in Items) // newest first
            {
                bool forMe = IsForMe(it);
                foreach (var conv in ConvsOf(it))
                {
                    ConvSummary s;
                    if (!map.TryGetValue(conv, out s)) { s = new ConvSummary(); s.Last = it; map[conv] = s; }
                    if (forMe && it.Ts > St.GetLastRead(conv)) s.Unread++;
                }
            }
            return map;
        }

        // "all" (the web app's name for All devices) <-> "*".
        public static string FromPageConv(string conv) { return conv == null || conv == "all" ? "*" : conv; }
        public static string ToPageConv(string conv) { return conv == null || conv == "*" ? "all" : conv; }

        public void MarkRead(string conv, long ts)
        {
            if (St.SetLastRead(conv, ts)) MarkChanged();
        }

        // Pages that don't report what's read: everything counts as read once the window has been looked at.
        public void MarkAllRead()
        {
            bool changed = false;
            foreach (var kv in Summaries()) changed |= St.SetLastRead(kv.Key, kv.Value.Last.Ts);
            if (changed) MarkChanged();
        }

        public List<Device> OtherDevices()
        {
            return Devices.Where(d => d.Id != Me).OrderByDescending(d => d.Online).ThenBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase).ToList();
        }

        // ------------------------------------------------------------------ receiving

        void Consider(Item it)
        {
            if (!IsForMe(it) || !St.Initialized) return;
            DownloadJob job;
            bool saving = Downloads.TryGetValue(it.Id, out job) && job.Active;
            if (saving && job.Early) job.WakeUp(); // the sender finished: no need to wait out a pause
            if (St.IsHandled(it.Id))
            {
                // Handled but the server doesn't know yet: a file saved while it was still arriving (its receipt
                // went out before the item existed), or an ack lost while offline. Items from before signing in
                // aren't acked. A file still being saved (a retry) is acked once it's saved.
                if (!saving && !it.Delivered.ContainsKey(Me) && it.Ts > St.BaselineTs && !St.IsNotDelivered(it.Id)) Ack(it);
                return;
            }
            if (receiving.Contains(it.Id)) return;
            if (it.Ts > 0 && it.Ts <= St.HandledFloor) return; // (1.23.1) older than the ids kept: handled long ago
            receiving.Add(it.Id);
            if (it.IsText) ReceiveText(it);
            else ReceiveFile(it);
        }

        bool Watching(Item it)
        {
            return main != null && main.IsShowing(ConvsOf(it));
        }

        string unlockCopy, unlockCopyId; // (1.21.3) the newest text that came while this PC was locked
        int unlockCopySession;

        // (1.21.3) This PC was unlocked (RemoteControl.LockChanged): the text that came meanwhile goes on the clipboard, once
        // more 2 s later if Windows wasn't ready for it yet.
        public void Unlocked()
        {
            string text = unlockCopy, id = unlockCopyId;
            unlockCopy = unlockCopyId = null;
            if (text == null || !Cfg.AutoCopy || unlockCopySession != session) return;
            if (ClipPayload.SetText(text, Cfg.ClipboardHistory)) { Log.Write("Copied text " + id + " (it came while this PC was locked)"); return; }
            int mine = session;
            var again = new Timer();
            again.Interval = 2000;
            again.Tick += (s, e) =>
            {
                again.Stop();
                again.Dispose();
                if (mine == session && !Rc.Locked && ClipPayload.SetText(text, Cfg.ClipboardHistory)) Log.Write("Copied text " + id + " (it came while this PC was locked)");
            };
            again.Start();
        }

        // (1.23, the user's review M2) Copying a text, saving a file or opening a link by itself: only for one from this PC
        // or from a device that's approved ("Can control PCs and install apps"); the others get their notification, with
        // Copy and Save. A program that signed in by itself could otherwise put its text on every PC's clipboard.
        bool ActsOn(Item it)
        {
            if (it.From == Me) return true;
            var d = DeviceById(it.From);
            return d != null && d.Trusted;
        }

        // (1.23, the user's review M5) Room on the save folder's drive for one more automatic save: its size and what the
        // automatic saves already running still need, with max(5 GB, 5 %) left over. A share or an error: yes.
        bool RoomToSave(long size)
        {
            try
            {
                string root = Path.GetPathRoot(Path.GetFullPath(Cfg.SaveFolderPath));
                if (string.IsNullOrEmpty(root) || root.StartsWith(@"\\")) return true;
                var drive = new DriveInfo(root);
                long pending = 0;
                foreach (var j in Downloads.Values) if (j.Active && j.Auto) pending += Math.Max(0, j.Item.Size - j.Done);
                long keep = Math.Max(5L << 30, drive.TotalSize / 20);
                return drive.AvailableFreeSpace - pending >= size + keep;
            }
            catch { return true; }
        }

        async void ReceiveText(Item it)
        {
            string text = it.Text;
            int mine = session;
            if (it.Truncated)
            {
                // (1.23, the user's review M4) never the 16 KB preview as if it were the text: on a failure it waits for the
                // next catch-up (it used to be copied, marked handled and acknowledged as delivered)
                string full = null;
                try { full = await Api.FullText(it.Id); }
                catch (Exception ex) { Log.Error("Fetching full text", ex); }
                if (mine != session) return; // signed out meanwhile
                if (full == null) { receiving.Remove(it.Id); return; }
                text = full;
            }
            bool acts = ActsOn(it);
            // (1.21.3) Windows refuses the clipboard while this PC is locked (every text that came then, in the PCs' logs of
            // October): the newest one is copied when it's unlocked (Unlocked).
            bool copied = false, kept = false;
            if (Cfg.AutoCopy && acts)
            {
                if (!Rc.SessionLocked) copied = ClipPayload.SetText(text, Cfg.ClipboardHistory);
                kept = !copied && Rc.Locked;
                if (kept) { unlockCopy = text; unlockCopyId = it.Id; unlockCopySession = session; }
            }
            Log.Write("Received text " + it.Id + " from " + it.DeviceName + (copied ? " (copied)" : kept ? " (copied once this PC is unlocked)" : !acts ? " (not copied: that device isn't approved)" : ""));
            // "Open links sent to this PC automatically": only a link sent to this PC itself (not to all devices), and
            // only while it's fresh (not a week-old link found when the PC wakes up).
            if (Cfg.AutoOpenLinks && acts && Fmt.IsLink(text) && it.To.Contains(Me) && it.From != Me && Math.Abs(Fmt.NowMs() - it.Ts) < 10 * 60 * 1000)
            {
                FileUtil.OpenUrl(text.Trim());
                Log.Write("Opened the link in " + it.Id);
                if (!Watching(it)) notifier.ShowItem("Opened a link from " + SenderName(it), Fmt.OneLine(text, 180), null, "link opened " + it.Id, it.Id);
                St.MarkHandled(it.Id, it.Ts);
                receiving.Remove(it.Id);
                Ack(it);
                return;
            }
            if (!Watching(it))
            {
                string id = it.Id;
                bool link = Fmt.IsLink(text);
                string body = Fmt.OneLine(text, 180);
                Action click;
                string hint;
                if (link && Cfg.OpenLinks) { string url = text.Trim(); click = () => FileUtil.OpenUrl(url); hint = "Click to open the link"; }
                else if (!copied) { string full = text; click = () => { if (ClipPayload.SetText(full, Cfg.ClipboardHistory)) notifier.Show("Copied", Fmt.OneLine(full, 80), null, "copied"); }; hint = "Click to copy it"; }
                else { click = () => OpenItem(id); hint = "Copied to the clipboard"; }
                // (1.21) Windows' own: Reply to the sender, Copy (unless it's copied already), Open link
                var extras = ReplyExtras(it, copied ? body + "\nCopied to the clipboard" : body);
                string all = text;
                if (link) { string url = text.Trim(); extras.Buttons.Add(new ToastButton("Open link", () => FileUtil.OpenUrl(url))); }
                if (!copied) extras.Buttons.Add(new ToastButton("Copy", () => { if (ClipPayload.SetText(all, Cfg.ClipboardHistory)) Log.Write("Notification: copied " + id); }));
                notifier.ShowItem((link ? "Link from " : "Text from ") + SenderName(it), body + "\n" + hint, click, "text item " + id, id, extras);
            }
            St.MarkHandled(it.Id, it.Ts);
            receiving.Remove(it.Id);
            Ack(it);
        }

        // (1.21) A notification's Reply box goes to whoever sent the item (a device of this Beam's, not this PC), with `text`
        // (the notification's lines without a balloon's "Click to …").
        ToastExtras ReplyExtras(Item it, string text)
        {
            var x = new ToastExtras();
            x.Text = text;
            if (!string.IsNullOrEmpty(it.From) && it.From != Me && Config.ValidId(it.From)) { x.ReplyTo = it.From; x.ReplyName = SenderName(it); }
            return x;
        }

        void ReceiveFile(Item it)
        {
            if (it.Put) return; // (1.40, Beam 1.52) sent to be put in a folder here: its files-put fetches it, nothing else
            if (TakeRemote(it)) return; // (1.37) a remote control viewer's drop or paste: RcFiles has it
            // ...or one of its files that came before the viewer named it (a small one can): held until it does, or the
            // batch ends (then received as any other)
            if (Rc != null && Rc.ExpectsFilesFrom(it.From)) { parkedRemote[it.Id] = it; return; }
            string from = SenderName(it);
            bool acts = ActsOn(it), room = !Cfg.AutoSave || RoomToSave(it.Size);
            if (Cfg.AutoSave && acts && room && it.Size <= Cfg.MaxSaveBytes)
            {
                StartDownload(it, true, null, null);
                return;
            }
            string why = !Cfg.AutoSave ? "Click to save it."
                : !acts ? "It's from a device that isn't approved yet. Click to save it."
                : !room ? "There isn't enough free space to save it by itself. Click to save it."
                : "It's larger than " + Fmt.Size(Cfg.MaxSaveBytes) + ". Click to save it.";
            if (Cfg.AutoSave && (!acts || !room)) Log.Write("Not saving " + it.Id + " by itself: " + (!acts ? "its device isn't approved" : "not enough free space"));
            string id = it.Id;
            if (!Watching(it))
            {
                var extras = ReplyExtras(it, it.Name + " (" + Fmt.Size(it.Size) + ")");
                extras.Buttons.Add(new ToastButton("Open", () => OpenItemFile(id, "open")));
                extras.Buttons.Add(new ToastButton("Save", () => SaveItemById(id, "reveal", null)));
                notifier.ShowItem("File from " + from, it.Name + " (" + Fmt.Size(it.Size) + ")\n" + why, () => SaveItemById(id, "reveal", null), "file item " + id, id, extras);
            }
            St.MarkHandled(it.Id, it.Ts);
            receiving.Remove(it.Id);
            Ack(it);
        }

        DownloadJob StartDownload(Item it, bool auto, string then, string saveAs)
        {
            return StartDownload(it, auto, then, saveAs, false);
        }

        // ------------------------------------------------------------------ a remote control viewer's files (1.37)

        // Items a remote control viewer is sending this PC to drop or paste (RcFiles.cs), claimed by id as their uploads
        // start: each is saved quietly into its batch's folder ("Save files by themselves" or not, no pop-up), then
        // Done(path, error) runs on the UI thread. Only a file from the viewer's own device, for this PC, approved.
        class RemoteClaim { public string From, Folder; public Action<string, string> Done; }
        readonly Dictionary<string, RemoteClaim> remoteClaims = new Dictionary<string, RemoteClaim>();
        readonly Dictionary<string, Item> parkedRemote = new Dictionary<string, Item>(); // files from a viewer, before it named them

        // A batch is over: its viewer's files that it never named are received as any other.
        public void ReleaseParkedFiles(string from)
        {
            foreach (var it in parkedRemote.Values.Where(x => x.From == from).ToList())
            {
                parkedRemote.Remove(it.Id);
                receiving.Remove(it.Id);
                Consider(it);
            }
        }

        public void ClaimRemoteFile(string id, string from, string folder, Action<string, string> done)
        {
            var c = new RemoteClaim();
            c.From = from;
            c.Folder = folder;
            c.Done = done;
            remoteClaims[id] = c;
            Item it;
            if (parkedRemote.TryGetValue(id, out it)) { parkedRemote.Remove(id); TakeRemote(it); return; } // it came first
            if (byId.TryGetValue(id, out it) && it.IsFile) { TakeRemote(it); return; } // it came already
            DownloadJob job;
            if (Downloads.TryGetValue(id, out job) && job.Active && job.Item != null && job.Item.From == from)
            {
                // Being saved while it arrives (into the Beam folder, as any big file): taken from there.
                remoteClaims.Remove(id);
                job.Auto = false;
                job.RemoteDone = done;
            }
        }

        // The batch was given up: a file of it still being saved stops (it's received as any other when it next comes).
        public void UnclaimRemoteFile(string id)
        {
            remoteClaims.Remove(id);
            DownloadJob job;
            // (its RemoteDone kept, as nothing: OnDownloadChanged then lets go of it in `receiving`, unhandled)
            if (Downloads.TryGetValue(id, out job) && job.Active && job.RemoteDone != null) { job.RemoteDone = (p, e) => { }; job.Auto = false; down.Cancel(job); }
        }

        // An item (or, early, its upload) that a remote control batch claimed: saved for it. False: not claimed, or not
        // a file from the viewer's device for this PC (then received as any other; `early` leaves the claim for the item).
        bool TakeRemote(Item it, bool early = false)
        {
            RemoteClaim c;
            if (!remoteClaims.TryGetValue(it.Id, out c)) return false;
            bool fits = !it.IsText && it.From == c.From && IsForMe(it) && ActsOn(it);
            if (!fits)
            {
                if (early) return false;
                remoteClaims.Remove(it.Id);
                c.Done(null, "it isn't a file from the viewer");
                return false;
            }
            remoteClaims.Remove(it.Id);
            DownloadJob job;
            if (Downloads.TryGetValue(it.Id, out job) && job.Active) { job.Auto = false; job.RemoteDone = c.Done; return true; }
            string had = St.LocalPath(it.Id);
            if (had != null && File.Exists(had)) { c.Done(had, null); return true; }
            job = new DownloadJob();
            job.Session = session;
            job.Early = early;
            job.Item = it;
            job.Size = it.Size;
            job.Folder = c.Folder;
            job.Auto = false;
            job.RemoteDone = c.Done;
            job.Referrer = Cfg.Server.TrimEnd('/') + "/";
            job.Ts = Fmt.NowMs();
            Downloads[it.Id] = job;
            receiving.Add(it.Id);
            down.Enqueue(job);
            if (TransferChanged != null) TransferChanged(job);
            MarkChanged();
            return true;
        }

        DownloadJob StartDownload(Item it, bool auto, string then, string saveAs, bool early)
        {
            DownloadJob job;
            if (Downloads.TryGetValue(it.Id, out job) && job.Active)
            {
                if (then != null) job.Then = then;
                if (job.Early) job.WakeUp(); // e.g. its item came: no need to wait out a pause
                return job;
            }
            job = new DownloadJob();
            job.Session = session;
            job.Early = early;
            job.Item = it;
            job.Size = it.Size;
            job.Folder = Cfg.SaveFolderPath;
            job.SaveAs = saveAs;
            job.Then = then;
            job.Auto = auto;
            job.Referrer = Cfg.Server.TrimEnd('/') + "/";
            job.Ts = Fmt.NowMs();
            Downloads[it.Id] = job;
            if (!auto)
            {
                St.Downloads.RemoveAll(s => s.ItemId == it.Id);
                var saved = new SavedDownload();
                saved.ItemId = it.Id; saved.Folder = job.Folder; saved.SaveAs = saveAs; saved.Then = then;
                St.Downloads.Add(saved);
                St.Save();
            }
            down.Enqueue(job);
            if (TransferChanged != null) TransferChanged(job);
            MarkChanged();
            return job;
        }

        void OnDownloadChanged(DownloadJob job, JobState state)
        {
            if (job.Session != session) return; // from a sign-in session that ended (revoked, signed out)
            MarkChanged();
            if (TransferChanged != null) TransferChanged(job);
            bool final = state == JobState.Done || state == JobState.Failed || state == JobState.Cancelled || state == JobState.Gone;
            if (!final || job.FinalHandled) return;
            job.FinalHandled = true;
            if (pendingUpdate != null && !TransfersBusy()) updateRetryTimer.Start();
            var it = job.Item;
            DownloadJob current;
            bool isCurrent = Downloads.TryGetValue(it.Id, out current) && current == job;
            if (isCurrent && state != JobState.Failed) Downloads.Remove(it.Id);
            if (state != JobState.Failed && St.Downloads.RemoveAll(s => s.ItemId == it.Id) > 0) St.Save();
            if (state != JobState.Failed && TransferRemoved != null) TransferRemoved(job.TransferId, it.Id);
            // (1.37) A file of a remote control viewer's drop or paste (RcFiles.cs): no pop-up, nothing opened; handled and
            // acknowledged once saved. One that didn't come is received as any other file when it next comes.
            if (job.RemoteDone != null)
            {
                var done = job.RemoteDone;
                job.RemoteDone = null;
                receiving.Remove(it.Id);
                if (state == JobState.Done)
                {
                    St.SetLocalPath(it.Id, job.FinalPath);
                    St.MarkHandled(it.Id, it.Ts);
                    Ack(it);
                    if (LocalFileChanged != null) LocalFileChanged(it.Id, true);
                }
                try { done(state == JobState.Done ? job.FinalPath : null, state == JobState.Done ? null : job.Error ?? "it didn't arrive"); }
                catch (Exception ex) { Log.Error("Remote control: a viewer's file saved", ex); }
                return;
            }
            if (state == JobState.Done)
            {
                St.SetLocalPath(it.Id, job.FinalPath);
                if (St.IsNotDelivered(it.Id)) { St.SetNotDelivered(it.Id, false); Ack(it); } // (1.23: saved by hand after all)
                if (LocalFileChanged != null) LocalFileChanged(it.Id, true);
                if (job.Then == "open") FileUtil.Open(job.FinalPath);
                else if (job.Then == "reveal") FileUtil.ShowInFolder(job.FinalPath);
                if (job.Auto)
                {
                    string path = job.FinalPath;
                    string itemId = it.Id;
                    // A picture or a video opens in its conversation (where it can be seen, copied or dragged on, 1.7.1);
                    // other files show in their folder.
                    bool media = it.Mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase) || it.Mime.StartsWith("video/", StringComparison.OrdinalIgnoreCase);
                    if (!Watching(it))
                    {
                        var extras = ReplyExtras(it, Fmt.Size(it.Size));
                        extras.Buttons.Add(new ToastButton("Open", () => FileUtil.Open(path)));
                        extras.Buttons.Add(new ToastButton("Show in folder", () => FileUtil.ShowInFolder(path)));
                        notifier.ShowItem("Saved " + it.Name + " from " + SenderName(it), Fmt.Size(it.Size) + (media ? " · Click to see it in Beam" : " · Click to show it in the folder"),
                            media ? (Action)(() => OpenItem(itemId)) : () => FileUtil.ShowInFolder(path), "file item " + it.Id + " saved", it.Id, extras);
                    }
                    St.MarkHandled(it.Id, it.Ts);
                    Ack(it);
                }
            }
            else if (job.SenderCancelled) { } // there is no item to mark or ack
            else if (!job.ByUser && !job.ItemDeleted && (state == JobState.Cancelled || (job.Early && state == JobState.Gone)))
            {
                // Neither the user's decision nor deleted on the server: Beam stopped it (or an early download's
                // upload went away). The file may still come and is then saved as usual: nothing to mark or acknowledge.
            }
            else if (job.Auto && (state == JobState.Gone || state == JobState.Cancelled))
            {
                // Deleted on the server, or cancelled by the user.
                St.MarkHandled(it.Id, it.Ts);
                if (state == JobState.Cancelled) Ack(it);
            }
            else if (state == JobState.Failed)
            {
                if (job.Auto || !Watching(it)) notifier.ShowItem("Couldn't save " + it.Name, job.Error ?? "Download failed", () => OpenItem(it.Id), "download failed " + it.Id, it.Id);
                // Network trouble: left unhandled so the next catch-up resumes the partial file.
                // Local problems (folder not writable, disk full): the user was told; Save retries by hand.
                // A refused sign-in isn't about this file: it's saved after signing in again.
                if (job.Auto && job.Permanent && job.ErrorStatus != 401)
                {
                    St.MarkHandled(it.Id, it.Ts);
                    // (1.23, the user's review M5) a problem here (disk full, a folder it can't write) isn't "delivered": the
                    // sender's view said Delivered for a file that wasn't there, and the server cleared it first
                    if (job.ErrorStatus == 0) St.SetNotDelivered(it.Id, true);
                    else Ack(it);
                }
            }
            if (job.Auto) receiving.Remove(it.Id);
        }

        async void Ack(Item it)
        {
            if (acking.Contains(it.Id) || Api == null) return;
            acking.Add(it.Id);
            try
            {
                for (int i = 0; i < 3; i++)
                {
                    try
                    {
                        var delivered = await Api.Ack(it.Id);
                        it.Delivered = delivered;
                        MarkChanged();
                        return;
                    }
                    catch (ApiException ex)
                    {
                        if (ex.Status == 404) return;
                        Log.Error("Ack", ex);
                    }
                    catch (Exception ex) { Log.Error("Ack", ex); }
                    await Task.Delay(2000 * (i + 1));
                }
            }
            finally { acking.Remove(it.Id); }
        }

        // ------------------------------------------------------------------ sending

        public static List<string> TargetsOf(string conv)
        {
            var to = new List<string>();
            if (conv != null && conv != "*") to.Add(conv);
            return to;
        }

        public async Task<string> SendText(string text, List<string> to)
        {
            if (Api == null) return "Not signed in";
            try
            {
                var it = await Api.SendText(text.Replace("\r\n", "\n"), to);
                if (it != null) AddItem(it);
                return null;
            }
            catch (Exception ex)
            {
                Log.Error("Send text", ex);
                return Api.Describe(ex);
            }
        }

        // Files are uploaded natively (resumable, surviving restarts). Folders are zipped first. (1.18) mayDelete false:
        // never the outbox's delete-after-sending (a shared folder's copies: the original always stays). (1.20) zipper: how a
        // folder is zipped (a shared folder's: only what it shows), else Zip.Folder.
        public int SendFiles(IEnumerable<string> paths, List<string> to, bool notify, string origin, Action<UploadJob> finished, bool mayDelete = true, Func<string, string, string> zipper = null, List<UploadJob> jobs = null, string ticket = null)
        {
            int count = 0;
            foreach (var p in paths)
            {
                bool isDir = Directory.Exists(p);
                if (!isDir && !File.Exists(p)) continue;
                var job = new UploadJob();
                if (jobs != null) jobs.Add(job); // (1.37) the remote control window follows its own
                job.Session = session;
                job.LocalId = (++localIds).ToString() + "-" + Fmt.NowMs();
                job.To = to == null ? new List<string>() : new List<string>(to);
                job.Ts = Fmt.NowMs();
                job.NotifyWhenDone = notify;
                job.Finished = finished;
                job.Origin = origin;
                job.Ticket = ticket; // (1.40) PC to PC: the server's ticket (the file is put into a folder there)
                if (origin == "outbox") job.OutboxEntry = p;
                Uploads.Add(job);
                count++;
                if (isDir)
                {
                    job.SourceFolder = p;
                    job.Zipper = zipper;
                    job.Folder = ticket != null; // (1.40) unpacked there
                    job.Name = FileUtil.SafeName(Path.GetFileName(p.TrimEnd('\\'))) + ".zip";
                    job.State = JobState.Preparing;
                    job.Status = "Zipping the folder…";
                    if (TransferChanged != null) TransferChanged(job);
                    ZipAndSend(job);
                    continue;
                }
                job.Path = p;
                job.Name = Path.GetFileName(p);
                try { var fi = new FileInfo(p); job.Size = fi.Length; job.MtimeTicks = fi.LastWriteTimeUtc.Ticks; } catch { }
                job.Mime = FileUtil.MimeFor(p);
                job.DeleteWhenDone = mayDelete && p.StartsWith(Cfg.OutgoingFolder + "\\", StringComparison.OrdinalIgnoreCase);
                Persist(job);
                up.Enqueue(job);
                if (TransferChanged != null) TransferChanged(job);
            }
            MarkChanged();
            return count;
        }

        void ZipAndSend(UploadJob job)
        {
            string folder = job.SourceFolder, outDir = Cfg.OutgoingFolder;
            var zipper = job.Zipper ?? (Func<string, string, string>)Zip.Folder;
            Task.Run(() =>
            {
                string zip = null, error = null;
                try { zip = zipper(folder, outDir); }
                catch (Exception ex) { error = ex.Message; Log.Error("Zipping a folder", ex); }
                Post(() =>
                {
                    if (job.State == JobState.Cancelled) { FileUtil.TryDelete(zip); return; }
                    if (zip == null)
                    {
                        job.State = JobState.Failed;
                        job.Permanent = true;
                        job.Error = "Couldn't zip the folder: " + error;
                        OnUploadChanged(job, JobState.Failed);
                        return;
                    }
                    job.Path = zip;
                    job.Name = Path.GetFileName(zip);
                    try { var fi = new FileInfo(zip); job.Size = fi.Length; job.MtimeTicks = fi.LastWriteTimeUtc.Ticks; } catch { }
                    job.Mime = "application/zip";
                    job.DeleteWhenDone = true;
                    job.Status = null;
                    Persist(job);
                    up.Enqueue(job);
                    if (TransferChanged != null) TransferChanged(job);
                });
            });
        }

        void Persist(UploadJob job)
        {
            var s = St.Uploads.FirstOrDefault(x => x.LocalId == job.LocalId);
            if (s == null) { s = new SavedUpload(); s.LocalId = job.LocalId; St.Uploads.Add(s); }
            s.Path = job.Path; s.Name = job.Name; s.Mime = job.Mime; s.UploadId = job.UploadId; s.Origin = job.Origin;
            s.Size = job.Size; s.MtimeTicks = job.MtimeTicks; s.Ts = job.Ts; s.To = new List<string>(job.To);
            s.DeleteWhenDone = job.DeleteWhenDone; s.Notify = job.NotifyWhenDone; s.OutboxEntry = job.OutboxEntry;
            St.Save();
        }

        void Unpersist(UploadJob job)
        {
            if (St.Uploads.RemoveAll(x => x.LocalId == job.LocalId) > 0) St.Save();
        }

        void OnUploadChanged(UploadJob job, JobState state)
        {
            if (job.Session != session) return; // from a sign-in session that ended
            MarkChanged();
            if (TransferChanged != null) TransferChanged(job);
            if (job.UploadId != null)
            {
                var s = St.Uploads.FirstOrDefault(x => x.LocalId == job.LocalId);
                if (s != null && s.UploadId != job.UploadId) Persist(job);
            }
            bool final = state == JobState.Done || state == JobState.Failed || state == JobState.Cancelled;
            if (!final || job.FinalHandled) return;
            job.FinalHandled = true;
            if (pendingUpdate != null && !TransfersBusy()) updateRetryTimer.Start();
            string where = NamesOf(job.To);
            if (state == JobState.Done)
            {
                Uploads.Remove(job);
                Unpersist(job);
                if (job.Result != null)
                {
                    AddItem(job.Result);
                    if (job.Thumb != null && ServerApi >= 3) SendThumbBytes(job.Result.Id, job.Thumb); // (1.23.1: a copy already gone)
                    else if (Thumbnail.IsImage(job.Name) && job.Path != null && File.Exists(job.Path) && ServerApi >= 3) SendThumb(job.Result.Id, job.Path);
                    if (!job.DeleteWhenDone && job.SourceFolder == null && job.Path != null)
                    {
                        St.SetLocalPath(job.Result.Id, job.Path);
                        if (LocalFileChanged != null) LocalFileChanged(job.Result.Id, true);
                    }
                }
                if (TransferRemoved != null) TransferRemoved(job.TransferId, job.Result != null ? job.Result.Id : null);
                if (job.NotifyWhenDone && (main == null || !main.Visible))
                    notifier.Show("Sent " + job.Name, "To " + where, () => ShowMain(job.To.Count == 1 ? job.To[0] : "*", job.Result != null ? job.Result.Id : null), "sent", true);
            }
            else if (state == JobState.Cancelled)
            {
                Uploads.Remove(job);
                Unpersist(job);
                if (job.DeleteWhenDone) FileUtil.TryDelete(job.Path);
                if (TransferRemoved != null) TransferRemoved(job.TransferId, null);
            }
            else if (state == JobState.Failed)
            {
                Unpersist(job);
                if (main == null || !main.Visible)
                    notifier.Show("Couldn't send " + job.Name, job.Error ?? "Upload failed", () => ShowMain(job.To.Count == 1 ? job.To[0] : "*", null), "send failed");
            }
            if (job.Finished != null)
            {
                try { job.Finished(job); } catch (Exception ex) { Log.Error("Upload finished", ex); }
            }
        }

        // (1.23, the review's M26) An outbox entry with an upload still going (one resumed after a restart): the outbox
        // leaves it alone.
        public bool OutboxUploading(string entry)
        {
            foreach (var j in Uploads)
                if (j.OutboxEntry != null && !j.FinalHandled && string.Equals(j.OutboxEntry, entry, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        void OutboxUploadFinished(UploadJob job)
        {
            if (outbox != null) outbox.Finished(job.OutboxEntry, job);
            else if (job.State == JobState.Done) Outbox.MoveToSent(job.OutboxEntry); // finished before the outbox started
        }

        // Uploads and saves that were in progress when Beam last stopped carry on where the server has them.
        // (1.23.1, the user's review) Beam's own copies to send (clipboard pictures, zipped folders, long texts) that no
        // upload has any more, a day old or more: cancelled screenshots, dismissed zips and texts\*.txt stayed for good.
        void SweepOutgoing()
        {
            string dir = Cfg.OutgoingFolder;
            var keep = new HashSet<string>(St.Uploads.Select(s => s.Path).Concat(Uploads.Select(j => j.Path)).Where(p => p != null), StringComparer.OrdinalIgnoreCase);
            Task.Run(() =>
            {
                try
                {
                    if (!Directory.Exists(dir)) return;
                    int gone = 0;
                    var before = DateTime.UtcNow.AddDays(-1);
                    foreach (var f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                    {
                        if (keep.Contains(f)) continue;
                        try { if (File.GetLastWriteTimeUtc(f) < before) { File.Delete(f); gone++; } } catch { }
                    }
                    if (gone > 0) Log.Write("Removed " + gone + " leftover cop" + (gone == 1 ? "y" : "ies") + " of files to send (a day old, no upload has them)");
                }
                catch (Exception ex) { Log.Error("Outgoing folder", ex); }
            });
        }

        void RestoreTransfers()
        {
            foreach (var s in St.Uploads.ToList())
            {
                bool same = false;
                try { var fi = new FileInfo(s.Path); same = fi.Exists && fi.Length == s.Size && fi.LastWriteTimeUtc.Ticks == s.MtimeTicks; } catch { }
                if (!same)
                {
                    St.Uploads.Remove(s);
                    if (s.UploadId != null) DropUpload(s.UploadId);
                    Log.Write("Upload " + s.LocalId + " can't resume: the file changed or is gone");
                    notifier.Show("Couldn't finish sending " + s.Name, "The file changed or was removed while Beam was closed.", null, "resume failed");
                    continue;
                }
                var job = new UploadJob();
                job.Session = session;
                job.LocalId = s.LocalId; job.Path = s.Path; job.Name = s.Name; job.Mime = s.Mime; job.UploadId = s.UploadId;
                job.Origin = s.Origin; job.Size = s.Size; job.MtimeTicks = s.MtimeTicks; job.Ts = s.Ts; job.To = new List<string>(s.To);
                job.DeleteWhenDone = s.DeleteWhenDone; job.NotifyWhenDone = s.Notify; job.NeedsResync = s.UploadId != null;
                // (1.23, the review's M26) one from the outbox reports to it again: moved to Sent when it's done, and the
                // outbox doesn't send it a second time meanwhile (OutboxUploading). One saved by 1.22 or older has no
                // entry: a file it sent itself is its entry (a folder's .zip, deleted when done, isn't).
                job.OutboxEntry = s.OutboxEntry ?? (s.Origin == "outbox" && !s.DeleteWhenDone ? s.Path : null);
                if (job.OutboxEntry != null) job.Finished = OutboxUploadFinished;
                Uploads.Add(job);
                up.Enqueue(job);
                Log.Write("Resuming upload " + job.TransferId);
                if (TransferChanged != null) TransferChanged(job);
            }
            St.Save();
            foreach (var s in St.Downloads.ToList())
            {
                var it = ItemById(s.ItemId);
                if (it == null) { St.Downloads.Remove(s); continue; }
                StartDownload(it, false, s.Then, s.SaveAs);
            }
            St.Save();
            MarkChanged();
        }

        // A small JPEG preview of an image we sent, so every device can show it without downloading it (v3).
        void SendThumbBytes(string itemId, byte[] jpeg)
        {
            var api = Api;
            Task.Run(async () =>
            {
                try { await api.PutThumb(itemId, jpeg); }
                catch (Exception ex) { Log.Error("Thumbnail", ex); }
            });
        }

        void SendThumb(string itemId, string path)
        {
            var api = Api;
            Task.Run(async () =>
            {
                try
                {
                    var jpeg = Thumbnail.Jpeg(path, 640, 256 * 1024); // (1.17.2, audit: 320 was blurry on 2× screens)
                    if (jpeg != null) await api.PutThumb(itemId, jpeg);
                }
                catch (Exception ex) { Log.Error("Thumbnail", ex); }
            });
        }

        void DropUpload(string uploadId)
        {
            var api = Api;
            if (api == null) return;
            Task.Run(async () => { try { await api.Call(HttpMethod.Delete, "/api/uploads/" + uploadId); } catch { } });
        }

        public UploadJob UploadByTransferId(string id)
        {
            return Uploads.FirstOrDefault(u => u.TransferId == id);
        }

        public DownloadJob DownloadByTransferId(string id)
        {
            return Downloads.Values.FirstOrDefault(d => d.TransferId == id);
        }

        public bool TransferAction(string transferId, string action)
        {
            var u = UploadByTransferId(transferId);
            if (u != null)
            {
                if (action == "cancel")
                {
                    if (u.State == JobState.Preparing) { u.State = JobState.Cancelled; OnUploadChanged(u, JobState.Cancelled); }
                    else up.Cancel(u);
                }
                else if (action == "retry") { u.FinalHandled = false; up.Retry(u); if (u.Path != null) Persist(u); }
                else if (action == "dismiss" && !u.Active) { Uploads.Remove(u); if (TransferRemoved != null) TransferRemoved(u.TransferId, null); }
                MarkChanged();
                return true;
            }
            var d = DownloadByTransferId(transferId);
            if (d != null)
            {
                if (action == "cancel") { d.ByUser = true; down.Cancel(d); }
                else if (action == "retry" && !d.Active)
                {
                    // A file that isn't an item yet is still arriving: the retry trails its sender again (early).
                    var item = ItemById(d.Item.Id);
                    StartDownload(item ?? d.Item, d.Auto, d.Then, d.SaveAs, item == null && d.Early);
                }
                else if (action == "dismiss" && !d.Active) { Downloads.Remove(d.Item.Id); if (TransferRemoved != null) TransferRemoved(d.TransferId, null); }
                MarkChanged();
                return true;
            }
            return false;
        }

        public void SendPayload(ClipPayload p, List<string> to)
        {
            if (p.ImagePath != null) SendFiles(new[] { p.ImagePath }, to, true, "clipboard", null);
            else if (p.Files.Count > 0) SendFiles(p.Files, to, true, "clipboard", null);
            else if (!string.IsNullOrEmpty(p.Text)) SendTextNotify(p.Text, to);
        }

        async void SendTextNotify(string text, List<string> to)
        {
            string err = await SendText(text, to);
            if (err != null) notifier.Show("Couldn't send the text", err, () => ShowMain(null, null), "send failed");
            else if (main == null || !main.Visible) notifier.Show("Sent to " + NamesOf(to), Fmt.OneLine(text, 120), () => ShowMain(to.Count == 1 ? to[0] : "*", null), "sent", true);
        }

        public ClipPayload ReadClipboard()
        {
            return ClipPayload.Read(Cfg.OutgoingFolder);
        }

        // ------------------------------------------------------------------ item actions (from the page)

        public string LocalFile(string itemId)
        {
            string p = St.LocalPath(itemId);
            return p != null && File.Exists(p) ? p : null;
        }

        public Dictionary<string, object> LocalFiles()
        {
            var d = new Dictionary<string, object>();
            foreach (var kv in St.LocalPaths)
                if (byId.ContainsKey(kv.Key) && File.Exists(kv.Value)) d[kv.Key] = true;
            return d;
        }

        // Saves (if needed) and then opens or reveals a file item. Executables are only ever revealed.
        public string OpenItemFile(string itemId, string then)
        {
            string local = LocalFile(itemId);
            if (local != null)
            {
                if (then == "reveal") FileUtil.ShowInFolder(local); else FileUtil.Open(local);
                return null;
            }
            var it = ItemById(itemId);
            if (it == null || !it.IsFile) return "not-found";
            StartDownload(it, false, then, null);
            return null;
        }

        public string SaveItemById(string itemId, string then, string saveAs)
        {
            var it = ItemById(itemId);
            if (it == null || !it.IsFile) return "not-found";
            StartDownload(it, false, then, saveAs);
            return null;
        }

        public async Task<bool> CopyItemText(string itemId, string text)
        {
            if (itemId != null)
            {
                var it = ItemById(itemId);
                if (it == null || !it.IsText) return false;
                text = it.Text;
                if (it.Truncated)
                {
                    try { text = await Api.FullText(it.Id) ?? text; }
                    catch (Exception ex) { Log.Error("Fetching full text", ex); return false; }
                }
            }
            return ClipPayload.SetText(text, Cfg.ClipboardHistory);
        }

        // Copy image in the chat (1.6.2): an http page has no image clipboard, so the app copies the picture, fetched
        // from the server, or [png] from the page (a type Windows can't read, which the page turned into PNG). Null, or
        // why not: "not-found", "too-big", "unsupported" (the page then sends PNG), "failed".
        public async Task<string> CopyItemImage(string itemId, byte[] png)
        {
            byte[] bytes = png;
            if (bytes == null)
            {
                var it = ItemById(itemId);
                if (it == null || !it.IsFile || !it.Mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase)) return "not-found";
                if (it.Size > MaxCopyImageBytes) return "too-big";
                try { bytes = await Api.FileBytes(it.Id, MaxCopyImageBytes); }
                catch (ApiException ex) { return ex.Status == 404 ? "not-found" : ex.Status == 413 ? "too-big" : "failed"; }
                catch (Exception ex) { Log.Error("Fetching an image to copy", ex); return "failed"; }
            }
            byte[] withAlpha = null;
            string why = null;
            Bitmap bmp = await Task.Run(() => ClipPayload.DecodeImage(bytes, out withAlpha, out why));
            if (bmp == null) return why ?? "failed";
            using (bmp) return ClipPayload.SetImage(bmp, withAlpha, Cfg.ClipboardHistory) ? null : "failed";
        }

        public const long MaxCopyImageBytes = 64L << 20;

        // The full text of a long item, opened in the default text editor.
        public async void OpenFullText(string itemId)
        {
            try
            {
                string text = await Api.FullText(itemId);
                string dir = Path.Combine(Cfg.OutgoingFolder, "texts");
                Directory.CreateDirectory(dir);
                string path = Path.Combine(dir, itemId + ".txt");
                File.WriteAllText(path, text ?? "", new System.Text.UTF8Encoding(true));
                FileUtil.Open(path);
            }
            catch (Exception ex) { Log.Error("Opening the full text", ex); }
        }

        void OpenItem(string itemId)
        {
            var it = ItemById(itemId);
            string conv = it == null ? null : ConvsOf(it).FirstOrDefault(c => c != "*") ?? "*";
            ShowMain(conv, itemId);
        }

        // ------------------------------------------------------------------ settings (page or native fallback)

        public Dictionary<string, object> SettingsObject()
        {
            var s = new Dictionary<string, object>();
            s["deviceName"] = Cfg.DeviceName;
            s["autoCopy"] = Cfg.AutoCopy;
            s["clipboardHistory"] = Cfg.ClipboardHistory;
            s["autoSave"] = Cfg.AutoSave;
            s["maxSaveMB"] = Cfg.MaxSaveMB;
            s["saveFolder"] = Cfg.SaveFolderPath;
            s["openLinks"] = Cfg.OpenLinks;
            s["autoOpenLinks"] = Cfg.AutoOpenLinks;
            s["sendToMenu"] = Cfg.SendToMenu;
            s["outbox"] = Cfg.Outbox;
            s["outboxFolder"] = Cfg.OutboxFolderPath;
            s["autostart"] = Autostart.IsEnabled(Cfg);
            s["autoUpdate"] = Cfg.AutoUpdate;
            s["phoneNotifications"] = PhoneNotificationsOn; // null: the server doesn't have phone notifications (or no list yet)
            s["phonePopupText"] = Cfg.PhonePopupText;       // this PC only: balloons show the message, else app and count
            s["nativeToasts"] = Cfg.NativeToasts;           // (1.21) Windows' own notifications with buttons
            // Beam 1.6 (null: the server has no remote control). The page can turn it off, never on; the list is read-only.
            s["allowRemoteControl"] = ServerHas("remote-control") ? (object)Cfg.AllowRemoteControl : null;
            // (1.22) The input helper for administrator windows: set up or removed only here (Bridge `adminHelper`).
            s["adminHelper"] = ServerHas("remote-control") ? AdminHelper.StatusObject() : null;
            s["signInHelper"] = ServerHas("signin") ? SignInHelper.StatusObject(this) : null; // (1.45, Beam 1.57)
            // Beam 1.21 (null: the server has no apps). As for remote control: the page can turn it off, never on.
            s["appsAllowed"] = ServerHas("apps") ? (object)Cfg.AppsAllowed : null;
            // Beam 1.32 (app 1.25; null: the server has no commands). As for remote control: the page can turn it off, never on.
            s["commandsAllowed"] = ServerHas("commands") ? (object)Cfg.CommandsAllowed : null;
            s["commandsRunning"] = Commands != null ? Commands.Running : 0;
            // Beam 1.41 (app 1.32; null: the server can't collect). As for commands: the page can turn it off, never on; the
            // log folders are chosen only in the native window (bridge `logFolders`).
            s["collectAllowed"] = ServerHas("collect") ? (object)Cfg.CollectAllowed : null;
            s["collectFolders"] = ServerHas("collect") ? (object)Cfg.CollectFolders.Select(f => (object)f.ToJson()).ToArray() : null;
            s["collectAuto"] = ServerHas("collect") ? (object)Cfg.CollectAuto : null; // (1.34) Windows' and programs' own log folders too
            s["collectCommandLines"] = ServerHas("collect") ? (object)Cfg.CollectCommandLines : null; // (1.35) whole command lines in `processes`
            // (1.33) the beam command on this PC for Claude Code (set up, removed and its note in Settings here: bridge beamCommand)
            s["beamCommand"] = ServerHas("collect") && BeamCmd != null ? BeamCmd.StatusObject() : null;
            // (1.18, Beam 1.26; null: the server has none) The folders shared from here and who sees each: read-only (the
            // page opens SharedFoldersForm, bridge `sharedFolders`).
            s["sharedFolders"] = ServerHas("shared-folders") ? (object)Cfg.SharedFolders.Select(f =>
            {
                var o = new Dictionary<string, object>();
                o["name"] = f.Name;
                o["path"] = f.Path;
                o["devices"] = f.Devices.Select(ByName).Cast<object>().ToArray();
                return (object)o;
            }).ToArray() : null;
            // (1.16.1) Apps waiting for an answer here, oldest first: the page's bar (read-only; answered in the question).
            s["appAsks"] = ServerHas("apps") ? (object)Apps.Asks.OrderBy(a => a.At).Select(a =>
            {
                var o = new Dictionary<string, object>();
                o["id"] = a.Id;
                o["name"] = a.Name;
                o["version"] = a.Version;
                o["by"] = a.By;
                o["source"] = a.Source;
                return (object)o;
            }).ToArray() : null;
            s["remoteControlDevices"] = Cfg.RemoteControlDevices.Select(a =>
            {
                var o = new Dictionary<string, object>();
                o["id"] = a.Id;
                o["name"] = a.Name;
                o["machine"] = a.Machine;
                return (object)o;
            }).ToArray();
            var keys = new List<object>();
            foreach (var kv in new[] { new[] { "picker", "Send clipboard to…" }, new[] { "lastTarget", "Send clipboard to the last device" }, new[] { "copyLatest", "Copy the latest received text" }, new[] { "screenshot", "Send a screenshot" } })
            {
                var h = new Dictionary<string, object>();
                h["id"] = kv[0];
                h["keys"] = Cfg.Hotkeys[kv[0]];
                h["action"] = kv[1];
                h["registered"] = hotkeys.IsRegistered(kv[0]);
                keys.Add(h);
            }
            s["hotkeys"] = keys.ToArray();
            var server = new Dictionary<string, object>();
            server["url"] = Cfg.Server;
            server["version"] = ServerVersion;
            server["api"] = ServerApi;
            server["serverId"] = Cfg.ServerId;
            server["connected"] = Conn == Conn.Online;
            var storage = ServerInfo != null ? Json.Obj(Json.Get(ServerInfo, "storage")) : null;
            server["storage"] = storage;
            s["server"] = server;
            var app = new Dictionary<string, object>();
            app["version"] = AppVersion.Text;
            app["installed"] = Install.RunningInstalled(Cfg);
            app["path"] = Application.ExecutablePath;
            s["app"] = app;
            return s;
        }

        // Applies a partial settings object. Returns null, or what's wrong.
        public string ApplySettings(Dictionary<string, object> s)
        {
            if (s == null) return "Nothing to change";
            bool nameChanged = false, integrations = false;
            bool? phoneOn = null;
            if (s.ContainsKey("phoneNotifications"))
            {
                var v = Json.Get(s, "phoneNotifications");
                if (!(v is bool)) return "Show phone notifications must be on or off";
                if (!PhoneFeature) return "Phone notifications need Beam server 1.5";
                phoneOn = (bool)v;
            }
            bool rcOff = false;
            if (s.ContainsKey("allowRemoteControl"))
            {
                // Only off from here: it's turned on only at this PC, with the native confirmation (see Bridge).
                var v = Json.Get(s, "allowRemoteControl");
                if (!(v is bool) || (bool)v) return RemoteControl.OnlyHere;
                rcOff = true;
            }
            if (s.ContainsKey("remoteControlDevices")) return RemoteControl.OnlyHere;
            bool appsOff = false;
            if (s.ContainsKey("appsAllowed"))
            {
                // (1.16) Only off from here: on at this PC (the tray menu's confirmation, the question's Always allow).
                var v = Json.Get(s, "appsAllowed");
                if (!(v is bool) || (bool)v) return AppInstaller.OnlyHere;
                appsOff = true;
            }
            bool collectOff = false;
            if (s.ContainsKey("collectAllowed"))
            {
                // (1.32) Only off from here: on at this PC (Settings' question).
                var v = Json.Get(s, "collectAllowed");
                if (!(v is bool) || (bool)v) return LogCollector.OnlyHere;
                collectOff = true;
            }
            bool commandsOff = false;
            if (s.ContainsKey("commandsAllowed"))
            {
                // (1.25) Only off from here: on at this PC (the tray menu's or Settings' confirmation).
                var v = Json.Get(s, "commandsAllowed");
                if (!(v is bool) || (bool)v) return CommandRunner.OnlyHere;
                commandsOff = true;
            }
            if (s.ContainsKey("deviceName"))
            {
                string n = (Json.Str(s, "deviceName") ?? "").Trim();
                if (n.Length == 0) return "The name can't be empty";
                if (n.Length > 40) n = n.Substring(0, 40);
                if (n != Cfg.DeviceName) { Cfg.DeviceName = n; nameChanged = true; integrations = true; }
            }
            if (s.ContainsKey("maxSaveMB"))
            {
                long mb = Json.Long(s, "maxSaveMB", -1);
                if (mb < 1) return "The size limit must be at least 1 MB";
                Cfg.MaxSaveMB = mb;
            }
            if (s.ContainsKey("saveFolder"))
            {
                string f = (Json.Str(s, "saveFolder") ?? "").Trim();
                if (f.Length > 0 && !Path.IsPathRooted(f)) return "Choose a full folder path";
                Cfg.SaveFolder = f.Length == 0 ? null : f;
            }
            if (s.ContainsKey("outboxFolder"))
            {
                string f = (Json.Str(s, "outboxFolder") ?? "").Trim();
                if (f.Length > 0 && !Path.IsPathRooted(f)) return "Choose a full folder path";
                Cfg.OutboxFolder = f.Length == 0 ? null : f;
                integrations = true;
            }
            if (s.ContainsKey("autoCopy")) Cfg.AutoCopy = Json.Bool(s, "autoCopy", Cfg.AutoCopy);
            if (s.ContainsKey("clipboardHistory")) Cfg.ClipboardHistory = Json.Bool(s, "clipboardHistory", Cfg.ClipboardHistory);
            if (s.ContainsKey("autoSave")) Cfg.AutoSave = Json.Bool(s, "autoSave", Cfg.AutoSave);
            if (s.ContainsKey("openLinks")) Cfg.OpenLinks = Json.Bool(s, "openLinks", Cfg.OpenLinks);
            if (s.ContainsKey("autoOpenLinks")) Cfg.AutoOpenLinks = Json.Bool(s, "autoOpenLinks", Cfg.AutoOpenLinks);
            if (s.ContainsKey("phonePopupText")) Cfg.PhonePopupText = Json.Bool(s, "phonePopupText", Cfg.PhonePopupText);
            if (s.ContainsKey("nativeToasts")) { bool v = Json.Bool(s, "nativeToasts", Cfg.NativeToasts); if (v != Cfg.NativeToasts) { Cfg.NativeToasts = v; Toasts.Start(this); } }
            if (s.ContainsKey("autoUpdate")) Cfg.AutoUpdate = Json.Bool(s, "autoUpdate", Cfg.AutoUpdate);
            if (s.ContainsKey("sendToMenu")) { bool v = Json.Bool(s, "sendToMenu", Cfg.SendToMenu); integrations |= v != Cfg.SendToMenu; Cfg.SendToMenu = v; }
            if (s.ContainsKey("outbox")) { bool v = Json.Bool(s, "outbox", Cfg.Outbox); integrations |= v != Cfg.Outbox; Cfg.Outbox = v; }
            if (s.ContainsKey("autostart"))
            {
                bool v = Json.Bool(s, "autostart", false);
                if (v != Autostart.IsEnabled(Cfg)) Autostart.Set(v, Cfg);
                Cfg.AutostartInitialized = true;
                Cfg.AutostartWanted = v; // (1.12.7)
            }
            Cfg.Save();
            if (nameChanged && Api != null)
            {
                var api = Api;
                Task.Run(async () => { try { await api.Me(); } catch { } });
                if (events != null) events.Kick();
                if (main != null) main.IdentityChanged();
            }
            if (integrations) SyncIntegrations();
            if (phoneOn.HasValue) SetPhoneNotifications(phoneOn.Value, "settings");
            if (rcOff && Cfg.AllowRemoteControl) Rc.SetOff("settings");
            if (appsOff) Apps.SetAllowed(false, "settings");
            if (commandsOff) Commands.SetAllowed(false, "settings");
            if (collectOff) Collector.SetAllowed(false, "settings");
            if (SettingsChanged != null) SettingsChanged();
            if (Backups != null) Backups.Changed();
            MarkChanged();
            return null;
        }

        // ------------------------------------------------------------------ remote control (Beam 1.6)

        // The switch or the list changed (here, from another device, or a test): the server hears it at once.
        public void RcChanged(string what)
        {
            if (what != null) status.Now("remote control " + what);
            if (SettingsChanged != null) SettingsChanged();
            if (Backups != null) Backups.Changed();
            MarkChanged();
            SignInHelper.SendAllowed(this, what ?? "the devices changed"); // (1.45) the sign-in helper keeps the same list
        }

        // (1.45) what Settings shows changed outside a setting (the sign-in helper set up or removed)
        public void SettingsChangedNow() { if (SettingsChanged != null) SettingsChanged(); }

        public void StatusNow(string why) { status.Now(why); }

        // (1.25) "Allow commands too" changed, or a command started or ended: the server (the switch), the page and the tray.
        public void CommandsChanged(string what)
        {
            if (what != null) status.Now("commands " + what);
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        // (1.32) "Let approved devices collect logs" changed: the server (the switch), the page.
        public void CollectChanged(string what)
        {
            if (what != null) status.Now("collecting " + what);
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        // (1.33) The beam command's state changed (set up, updated, removed, its note): the page.
        public void CommandToolChanged()
        {
            if (marshal.InvokeRequired) { Post(CommandToolChanged); return; }
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        // (tests, a custom --config only) The beam command: setup, setup-nonote, note:on, note:off, remove, status.
        async void BeamCommandTest(string cmd)
        {
            string why = null;
            if (cmd == "setup" || cmd == "setup-nonote") why = await BeamCmd.SetUp(cmd == "setup");
            else if (cmd == "remove") why = await BeamCmd.Remove();
            else if (cmd == "note:on" || cmd == "note:off") why = BeamCmd.SetNote(cmd == "note:on");
            Log.Write("beam command (test): " + cmd + " " + (why ?? "ok") + ", " + Json.Stringify(BeamCmd.StatusObject()));
        }

        // (1.32) Settings → This PC → Log folders…: the native window (the folders are chosen only there).
        LogFoldersForm logFoldersForm;

        public void ShowLogFolders(Form owner)
        {
            if (!ServerHas("collect") || RcBlocks("changing log folders")) return;
            if (logFoldersForm != null && !logFoldersForm.IsDisposed) { logFoldersForm.Activate(); return; }
            logFoldersForm = new LogFoldersForm(this);
            Ui.PlaceForTest(logFoldersForm);
            logFoldersForm.FormClosed += (s2, e2) => logFoldersForm = null;
            if (owner != null) logFoldersForm.Show(owner); else logFoldersForm.Show();
            if (!Ui.TestOffscreen) { logFoldersForm.Activate(); Native.SetForegroundWindow(logFoldersForm.Handle); }
        }

        public void SetLogFolders(List<LogFolder> list, bool auto, bool commandLines, string from)
        {
            if (RcBlocks("changing log folders")) return;
            Cfg.CollectFolders = list.Where(f => !f.Auto && Shares.LogFolderRefusal(f.Path, Cfg) == null).ToList();
            Cfg.CollectAuto = auto;
            Cfg.CollectCommandLines = commandLines; // (1.35)
            Cfg.Save();
            if (auto && Cfg.CollectAllowed) { try { Shares.FoundLogFolders(Cfg, 0); } catch { } } // (1.35.1) looked for in the background
            Log.Write("Log folders (" + from + "): " + (Cfg.CollectFolders.Count == 0 ? "none chosen" : string.Join("; ", Cfg.CollectFolders.Select(f => f.Name + " (" + f.Path + ")")))
                + (auto ? "; Windows' and programs' own too" : "; not Windows' and programs' own")
                + (commandLines ? "; whole command lines" : ""));
            if (SettingsChanged != null) SettingsChanged();
            MarkChanged();
        }

        // (tests, a custom --config only) The Log folders window: open, add:<folder>, shot:<png>, save, close.
        void LogFoldersTest(string cmd)
        {
            if (cmd == "open") { ShowLogFolders(null); Log.Write("Log folders (test): " + (logFoldersForm != null ? "open, " + logFoldersForm.Describe() : "not opened")); return; }
            if (cmd == "picker-probe") { Log.Write("Log folders (test): picker " + (FolderPicker.Probe(Cfg.Dir) ?? "ok")); return; } // (1.34)
            if (cmd == "rescan" || cmd.StartsWith("rescan:")) { int ms; Shares.SearchAgain(Cfg, cmd.Length > 7 && int.TryParse(cmd.Substring(7), out ms) ? ms : 0); Log.Write("Log folders (test): searching again"); return; } // (1.35.1)
            if (logFoldersForm == null || logFoldersForm.IsDisposed) { Log.Write("Log folders (test): no window"); return; }
            if (cmd.StartsWith("add:")) { string why = logFoldersForm.Add(cmd.Substring(4)); Log.Write("Log folders (test): add " + (why ?? "ok") + ", " + logFoldersForm.Describe()); }
            else if (cmd == "auto:on" || cmd == "auto:off") { logFoldersForm.SetAuto(cmd == "auto:on"); Log.Write("Log folders (test): " + cmd + ", " + logFoldersForm.Describe()); }
            else if (cmd == "cmdlines:on" || cmd == "cmdlines:off") { logFoldersForm.SetCommandLines(cmd == "cmdlines:on"); Log.Write("Log folders (test): " + cmd + ", " + logFoldersForm.Describe()); }
            else if (cmd.StartsWith("patterns:")) { int eq = cmd.IndexOf('='); string why = eq > 9 ? logFoldersForm.SetPatterns(cmd.Substring(9, eq - 9), cmd.Substring(eq + 1)) : "patterns:<folder>=<patterns>"; Log.Write("Log folders (test): patterns " + (why ?? "ok") + ", " + logFoldersForm.Describe()); }
            else if (cmd.StartsWith("shot:")) { logFoldersForm.Shot(cmd.Substring(5)); Log.Write("Log folders (test): shot"); }
            else if (cmd == "save") logFoldersForm.SaveForTest();
            else if (cmd == "close") logFoldersForm.Close();
        }

        // "Allow remote control" in the tray menu or Settings → This PC: on only through the native confirmation, which
        // lists the devices (ticked: all of them but this PC and session-only sign-ins); off at once.
        public void ToggleRemoteControl(string from)
        {
            if (Cfg.AllowRemoteControl) { Rc.SetOff(from); return; }
            ShowRcAllow(null);
        }

        RcAllowForm rcForm;

        // While another device controls this PC, nothing here widens access to Beam: no remote control changes but
        // turning it off, no adding or approving devices, no switching servers, no controlling another PC from this one
        // (the pages' requests of that kind are refused too: WebGuard). True when `what` is refused.
        public bool RcBlocks(string what)
        {
            if (Rc == null || !Rc.Active) return false;
            Log.Write("Remote control: refused " + what + " while " + Rc.ViewerName + " controls this PC");
            notifier.Show("Stop the remote control session first", "While " + Rc.ViewerName + " controls this PC, " + what + " isn't possible here.", null, "refused during remote control");
            return true;
        }

        // The native confirmation (turning it on) or the device list (when it's on). owner: a window to center on.
        // ticked (1.8.1, a restored backup): the devices ticked at first, instead of all of them.
        public void ShowRcAllow(Form owner, ICollection<string> ticked = null)
        {
            if (!ServerHas("remote-control") || RcBlocks("changing who may control it")) return;
            if (rcForm != null && !rcForm.IsDisposed) { rcForm.Activate(); return; }
            rcForm = new RcAllowForm(this, !Cfg.AllowRemoteControl, ticked);
            Ui.PlaceForTest(rcForm);
            rcForm.FormClosed += (s2, e2) => rcForm = null;
            if (owner != null) rcForm.Show(owner); else rcForm.Show();
            if (!Ui.TestOffscreen) { rcForm.Activate(); Native.SetForegroundWindow(rcForm.Handle); }
        }

        SharedFoldersForm sharesForm;

        // (1.18) Settings → This PC → Shared folders…: chosen only here, never from the page, and not while this PC is
        // controlled (the viewer could tick itself).
        public void ShowSharedFolders(Form owner)
        {
            if (!ServerHas("shared-folders") || RcBlocks("changing shared folders")) return;
            if (sharesForm != null && !sharesForm.IsDisposed) { sharesForm.Activate(); return; }
            sharesForm = new SharedFoldersForm(this);
            Ui.PlaceForTest(sharesForm);
            sharesForm.FormClosed += (s2, e2) => sharesForm = null;
            if (owner != null) sharesForm.Show(owner); else sharesForm.Show();
            if (!Ui.TestOffscreen) { sharesForm.Activate(); Native.SetForegroundWindow(sharesForm.Handle); }
        }

        // (tests, a custom --config only) The Shared folders window: open, shot:<png>, save, close.
        // Tests (1.21): "on": notifications as Windows' own would be, described in beam.log; "click:<arguments>|<reply>": a click
        // on one as Windows would report it.
        void ToastsTest(string cmd)
        {
            if (cmd == "on") { Toasts.Simulate = true; Log.Write("Notifications (test): described, not shown"); return; }
            if (!cmd.StartsWith("click:")) return;
            string rest = cmd.Substring(6);
            int bar = rest.IndexOf('|');
            var input = new Dictionary<string, string>();
            if (bar >= 0) input["reply"] = rest.Substring(bar + 1);
            Toasts.Activated(bar >= 0 ? rest.Substring(0, bar) : rest, input);
        }

        // (1.21) A notification's Reply: the text to that device, as from the chat; a word here if it didn't go.
        public async void ReplyFromNotification(string to, string text)
        {
            string err = await SendText(text, new List<string> { to });
            Log.Write("Notification: a reply to " + NameOf(to) + (err == null ? " sent" : " not sent (" + err + ")"));
            if (err != null) notifier.Show("Couldn't send the reply", err, () => ShowMain(to, null), "reply failed");
        }

        public void OpenItemById(string itemId) { OpenItem(itemId); }

        void SharesTest(string cmd)
        {
            if (cmd == "open") { ShowSharedFolders(null); Log.Write("Shared folders (test): " + (sharesForm != null ? "open, " + sharesForm.Describe() : "not opened")); return; }
            if (sharesForm == null || sharesForm.IsDisposed) { Log.Write("Shared folders (test): no window"); return; }
            if (cmd.StartsWith("shot:")) { sharesForm.Shot(cmd.Substring(5)); Log.Write("Shared folders (test): shot"); }
            else if (cmd == "save") sharesForm.SaveForTest();
            else if (cmd == "close") sharesForm.Close();
        }

        // The folders as SharedFoldersForm saved them (one that can't be shared is left out), kept and logged.
        // (1.19) The look as this app's own stream tells it: the server's for all devices (the hello, `settings`) and this
        // PC's own (its entry in `devices`), which wins. Nothing until the server has said (an older one never does).
        bool serverLookKnown, ownLook;
        string serverLookTheme, serverLookAccent, ownLookTheme, ownLookAccent;

        void ServerLookSeen(object look)
        {
            var o = look as Dictionary<string, object>;
            serverLookTheme = o == null ? null : Json.Str(o, "theme");
            serverLookAccent = o == null ? null : Json.Str(o, "accent");
            serverLookKnown = true;
            ApplyStreamLook();
        }

        void OwnLookSeen(object list)
        {
            var items = list as System.Collections.IEnumerable;
            if (items == null) return;
            foreach (object x in items)
            {
                var dev = x as Dictionary<string, object>;
                if (dev == null || Json.Str(dev, "id") != Me) continue;
                var look = Json.Get(Json.Obj(Json.Get(dev, "settings")), "appearance") as Dictionary<string, object>;
                ownLook = look != null;
                ownLookTheme = look == null ? null : Json.Str(look, "theme");
                ownLookAccent = look == null ? null : Json.Str(look, "accent");
                ApplyStreamLook();
                return;
            }
        }

        void ApplyStreamLook()
        {
            if (ownLook) SetLook(ownLookTheme, ownLookAccent);
            else if (serverLookKnown) SetLook(serverLookTheme, serverLookAccent);
        }

        // (1.19) The page's look (Settings → Appearance, bridge `look`): this app's own windows, title bars and tray icon
        // follow it, and it's kept for the next start.
        public void SetLook(string theme, string accent)
        {
            string t = theme == "light" || theme == "dark" ? theme : null;
            string a = accent != null && System.Text.RegularExpressions.Regex.IsMatch(accent, "^#[0-9a-fA-F]{6}$") ? accent.ToLowerInvariant() : null;
            if (t == Cfg.LookTheme && a == Cfg.LookAccent) return;
            Cfg.LookTheme = t;
            Cfg.LookAccent = a;
            Cfg.Save();
            Theme.ForcedTheme = t;
            Theme.AccentHex = a;
            Theme.Reload();
            Log.Write("Look: " + (t ?? "like Windows") + (a != null ? ", accent " + a : ", Beam's accent"));
        }

        public void SetSharedFolders(List<SharedFolder> list, string from)
        {
            if (RcBlocks("changing shared folders")) return;
            Cfg.SharedFolders = list.Where(f => Shares.Refusal(f.Path, Cfg) == null).ToList();
            Cfg.Save();
            Log.Write("Shared folders (" + from + "): " + (Cfg.SharedFolders.Count == 0 ? "none" : string.Join("; ",
                Cfg.SharedFolders.Select(f => f.Name + " (" + f.Path + ") with " + (f.Devices.Count == 0 ? "no device" : string.Join(", ", f.Devices.Select(ByName)))))));
            MarkChanged();
        }

        // The page's "Control" (bridge openRemote): a window of its own on <server>/#remote=<id>. Null, or what's wrong.
        // (1.39) screen: a work PC's Remote Desktop session (its number; -1: the PC's own screen), a window of its own.
        public string OpenRemote(string device, int screen = -1)
        {
            if (!Config.ValidId(device) || device == Me) return "That isn't another of your devices";
            if (RcBlocks("controlling another PC from this one")) return "Not while another device controls this PC";
            var dev = DeviceById(device);
            if (dev == null) return "That isn't another of your devices";
            if (WebHost.RuntimeVersion(Cfg) == null) return "Remote control needs Microsoft Edge WebView2 Runtime";
            RemoteViewWindow w;
            string key = screen >= 0 ? device + "#" + screen : device;
            if (remoteViews.TryGetValue(key, out w) && !w.IsDisposed) { w.ShowAndActivate(); return null; }
            w = new RemoteViewWindow(this, device, dev.Name, screen);
            remoteViews[key] = w;
            w.FormClosed += (s2, e2) => { RemoteViewWindow cur; if (remoteViews.TryGetValue(key, out cur) && cur == w) remoteViews.Remove(key); };
            w.ShowAndActivate();
            Log.Write("Remote control: opened the viewer for " + dev.Name + (screen >= 0 ? " (a Remote Desktop session)" : ""));
            return null;
        }

        // Tests: the viewer windows close (as the user closing them).
        public void CloseRemoteViewsForTest()
        {
            foreach (var w in remoteViews.Values.ToList()) { try { w.CloseForGood(); } catch { } }
        }

        // Tests: a message to the viewer windows as if their page sent it, or their pages reloaded.
        public void RemoteViewsForTest(string json)
        {
            foreach (var w in remoteViews.Values.ToList()) { if (json == null) w.ReloadForTest(); else w.MessageForTest(json); }
        }

        // Tests: the chat window's page opens a panel (as the tray's Add a device would, past its own gate).
        public void OpenPanelForTest(string panel)
        {
            ShowMain(null, null, false);
            if (main != null && !main.IsDisposed) main.OpenPanel(panel);
        }

        // Signed out or revoked: viewer windows close, and their profile (it holds the sign-in cookie) goes.
        void CloseRemoteViews()
        {
            foreach (var w in remoteViews.Values.ToList()) { try { w.CloseForGood(); } catch { } }
            remoteViews.Clear();
            RemoteViewWindow.ForgetProfile(Cfg);
        }

        // (1.10) Beam Family's address, from the server's /api/info (its BEAM_FAMILY_URL), or null.
        public string FamilyUrl
        {
            get
            {
                string u = ServerInfo != null ? Json.Str(ServerInfo, "family") : null;
                Uri parsed;
                return u != null && Uri.TryCreate(u, UriKind.Absolute, out parsed) && (parsed.Scheme == Uri.UriSchemeHttps || parsed.Scheme == Uri.UriSchemeHttp) ? u : null;
            }
        }

        public bool FamilyOpen { get { return family != null && !family.IsDisposed && family.Visible; } }

        // (1.10) Beam Family in a window of its own (FamilyWindow): the chat's ♥ (bridge openFamily), the tray,
        // `Beam.exe --family`. quiet: shown without taking the focus (reopened after an update). Null, or what's wrong.
        public string OpenFamily(bool quiet)
        {
            string url = FamilyUrl;
            if (url == null) return ServerInfo == null ? "Beam's server hasn't said where Beam Family is yet" : "Beam Family isn't set up on this Beam server";
            if (WebHost.RuntimeVersion(Cfg) == null) { FileUtil.OpenUrl(url); return null; } // (no WebView2 on this PC: the browser)
            if (family == null || family.IsDisposed)
            {
                var w = new FamilyWindow(this, url);
                w.FormClosed += (s, e) => { if (family == w) { family = null; Log.Write("Beam Family: its window closed"); } };
                family = w;
                Log.Write("Beam Family: opened its window");
            }
            else family.UrlChanged(url);
            family.ShowAndActivate(!quiet);
            return null;
        }

        // (1.28, Beam 1.36) The chat's Weather row: LocalCast's page (the address Beam's server found: its page on the
        // tailnet) in a window of its own. The browser when this PC has no WebView2.
        public string OpenWeather(string address)
        {
            string url = WeatherWindow.CleanUrl(address);
            if (url == null) return "That isn't a web page's address";
            if (WebHost.RuntimeVersion(Cfg) == null) { FileUtil.OpenUrl(url); return null; }
            if (weather == null || weather.IsDisposed)
            {
                var w = new WeatherWindow(this, url);
                w.FormClosed += (s, e) => { if (weather == w) { weather = null; Log.Write("Weather: its window closed"); } };
                weather = w;
                Log.Write("Weather: opened its window (" + App.HostOf(url) + ")");
            }
            else weather.UrlChanged(url);
            weather.ShowAndActivate();
            return null;
        }

        // `--family` (an update's reopening too): now if the server has said where Family is, else once it has.
        void OpenFamilyWhenKnown(bool quiet)
        {
            if (ServerInfo == null) { familyPending = true; familyPendingQuiet = quiet; return; }
            string err = OpenFamily(quiet);
            if (err != null) Log.Write("Beam Family: " + err);
        }

        // /api/info arrived: a waiting --family opens; an open window follows a new address.
        void FamilyInfoArrived()
        {
            if (familyPending) { familyPending = false; OpenFamilyWhenKnown(familyPendingQuiet); return; }
            string url = FamilyUrl;
            if (url != null && family != null && !family.IsDisposed) family.UrlChanged(url);
        }

        // Signed out or revoked: the Family window closes and its profile (the Family sign-in made in it) goes.
        void CloseFamily()
        {
            familyPending = false;
            if (family != null && !family.IsDisposed) { try { family.CloseForGood(); } catch { } }
            family = null;
            FamilyWindow.ForgetProfile(Cfg);
        }

        // Tests: the Family window minimized, restored or closed, as the user would.
        void FamilyTest(string cmd)
        {
            if (family == null || family.IsDisposed) { Log.Write("Beam Family: (test) no window"); return; }
            if (cmd == "minimize") family.WindowState = FormWindowState.Minimized;
            else if (cmd == "restore") family.WindowState = FormWindowState.Normal;
            else if (cmd == "close") family.Close();
            else return;
            Log.Write("Beam Family: (test) " + cmd);
        }

        // ------------------------------------------------------------------ commands, windows, tray

        void HandleCommand(Options o)
        {
            if (o.Send || o.Quit) Log.Write("Command: " + (o.Quit ? "quit" : "send " + o.Files.Count + " path(s)"));
            if (o.Quit) { Quit(false); return; }
            if (o.Updated != null)
            {
                Log.Write("Updated to " + o.Updated + (o.UpdateFrom != null ? " from " + o.UpdateFrom : ""));
                if (o.Updated == AppVersion.Text) notifier.Show("Beam updated to " + o.Updated, "You're running the latest version.", null, "updated");
                SetUpdateState("none", null, null);
            }
            if (o.UpdateFailed != null)
            {
                Log.Write("Update to " + o.UpdateFailed + " failed; running " + AppVersion.Text);
                notifier.Show("Beam couldn't update to " + o.UpdateFailed, "It went back to " + AppVersion.Text + " and will try again when a newer version is out.", null, "update failed");
                SetUpdateState("failed", o.UpdateFailed, "The new version didn't start on this PC");
            }
            if (!Cfg.Paired)
            {
                pending = o;
                ShowPairing(PairMode.First);
                return;
            }
            if (o.Send && o.Files.Count > 0)
            {
                var files = o.Files.Where(f => File.Exists(f) || Directory.Exists(f)).ToList();
                if (files.Count == 0) { notifier.Show("Nothing to send", "The file wasn't found.", null, "nothing to send"); return; }
                if (o.To != null)
                {
                    var to = ResolveTargets(o.To);
                    if (to == null) { notifier.Show("Beam", "Unknown device: " + o.To, null, "unknown device"); return; }
                    SendFiles(files, to, true, "send to", null);
                    return;
                }
                string what = files.Count == 1 ? Path.GetFileName(files[0].TrimEnd('\\')) : files.Count + " files";
                TargetPicker.Show(this, "Send to…", what, targets => SendFiles(files, targets, true, "picker", null));
                return;
            }
            if (o.Show && o.Updated != null) ShowMain(null, null, false); // reopened after an update: don't take the focus
            else if (o.Show || o.Send) ShowMain(null, null);
            if (o.Hide && main != null && !main.IsDisposed) main.HideToTray();
            if (o.AddDevice) ShowAddDevice();
            if (o.Settings) ShowSettings();
            if (o.Approve) ShowApproveCode();
            if (o.PickClipboard) SendClipboardPicker();
            if (o.Screenshot) ScreenshotAndSend();
            if (o.CopyLatest) CopyLatestText();
            if (o.TestPoke && Cfg.CustomPath) CheckStream("a test poke");
            if ((o.TestMode == "foreground" || o.TestMode == "background") && Cfg.CustomPath) PokeMode(o.TestMode);
            if (o.TestTransfer != null && o.TestTransfer.IndexOf(':') > 0 && Cfg.CustomPath)
            {
                int colon = o.TestTransfer.IndexOf(':');
                TransferAction(o.TestTransfer.Substring(colon + 1), o.TestTransfer.Substring(0, colon));
            }
            if ((o.TestPhone == "on" || o.TestPhone == "off") && Cfg.CustomPath) SetPhoneNotifications(o.TestPhone == "on", "test");
            if (o.TestClickBalloon && Cfg.CustomPath) notifier.ClickLastForTest();
            if (o.TestEventName != null && Cfg.CustomPath) OnEvent(o.TestEventName, o.TestEventData ?? "{}");
            if (o.TestRc != null && Cfg.CustomPath) Rc.TestCommand(o.TestRc);
            if (o.TestKvm != null && Cfg.CustomPath) Kvm.TestCommand(o.TestKvm);
            if (o.TestBackups != null && Cfg.CustomPath) Backups.TestCommand(o.TestBackups);
            if (o.TestHistory != null && Cfg.CustomPath) History.TestCommand(o.TestHistory);
            if (o.TestBridge != null && Cfg.CustomPath) TestBridge(o.TestBridge);
            if (o.TestOpenRemote != null && Cfg.CustomPath) { string err = OpenRemote(o.TestOpenRemote); if (err != null) Log.Write("Remote control: (test) " + err); }
            if (o.Family) OpenFamilyWhenKnown(o.Updated != null || o.UpdateFailed != null); // (after an update: without the focus)
            if (o.TestFamily != null && Cfg.CustomPath) FamilyTest(o.TestFamily);
            if (o.TestApps != null && Cfg.CustomPath) Apps.TestCommand(o.TestApps);
            if (o.TestShares != null && Cfg.CustomPath) SharesTest(o.TestShares);
            if (o.TestLogFolders != null && Cfg.CustomPath) LogFoldersTest(o.TestLogFolders);
            if (o.TestBeamCommand != null && Cfg.CustomPath) BeamCommandTest(o.TestBeamCommand);
            if (o.TestToasts != null && Cfg.CustomPath) ToastsTest(o.TestToasts);
            if (o.RemoveApp != null) Apps.RemoveFromWindows(o.RemoveApp); // (1.16: Windows' Installed apps → Uninstall)
        }

        // Tests: a message as if the chat page sent it; the reply goes to beam.log.
        void TestBridge(string json)
        {
            ShowMain(null, null, false);
            if (main != null && !main.IsDisposed) main.TestBridge(json);
        }

        // "all", ids or names, comma-separated. Null if a name is unknown.
        List<string> ResolveTargets(string spec)
        {
            var to = new List<string>();
            foreach (var raw in spec.Split(','))
            {
                string t = raw.Trim();
                if (t.Length == 0) continue;
                if (t == "*" || t.Equals("all", StringComparison.OrdinalIgnoreCase) || t.Equals("everyone", StringComparison.OrdinalIgnoreCase)) return new List<string>();
                if (DeviceById(t) != null) { to.Add(t); continue; }
                var byName = DeviceByName(t);
                if (byName != null) { to.Add(byName.Id); continue; }
                // (1.27.2) "notes": this PC itself (a note), unless a device is named so (as the server reads it)
                if (t.Equals("notes", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(Me)) { to.Add(Me); continue; }
                // The device list may not be loaded yet; ids are accepted by the server as they are.
                if (Config.ValidId(t)) { to.Add(t); continue; }
                return null;
            }
            return to;
        }

        public void RememberTargets(List<string> targets)
        {
            Cfg.LastTargets = targets.Count == 0 ? new List<string> { "*" } : new List<string>(targets);
            SaveSoon();
        }

        // Last picked targets that still exist ([] = all devices), or null if there are none.
        public List<string> LastTargets()
        {
            if (Cfg.LastTargets == null || Cfg.LastTargets.Count == 0) return null;
            if (Cfg.LastTargets.Contains("*")) return new List<string>();
            var ok = Cfg.LastTargets.Where(t => DeviceById(t) != null).ToList();
            return ok.Count > 0 ? ok : null;
        }

        public void SendClipboardPicker()
        {
            if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
            var payload = ReadClipboard();
            if (payload.Empty)
            {
                notifier.Show("The clipboard is empty", "Copy some text, an image or files first.", null, "clipboard empty");
                return;
            }
            TargetPicker.Show(this, "Send clipboard to…", payload.Describe(), targets => SendPayload(payload, targets));
        }

        public void SendClipboardToLast()
        {
            if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
            var to = LastTargets();
            if (to == null) { SendClipboardPicker(); return; }
            var payload = ReadClipboard();
            if (payload.Empty) { notifier.Show("The clipboard is empty", "Copy some text, an image or files first.", null, "clipboard empty"); return; }
            SendPayload(payload, to);
        }

        void SendClipboardTo(List<string> to)
        {
            var payload = ReadClipboard();
            if (payload.Empty) { notifier.Show("The clipboard is empty", "Copy some text, an image or files first.", null, "clipboard empty"); return; }
            RememberTargets(to);
            SendPayload(payload, to);
        }

        public void CopyLatestText()
        {
            var it = Items.FirstOrDefault(i => i.IsText && IsForMe(i));
            if (it == null) { notifier.Show("Nothing to copy", "No text has been sent to this PC yet.", null, "copy latest"); return; }
            string from = SenderName(it);
            CopyItemText(it.Id, null).ContinueWith(t => Post(() =>
            {
                if (t.Status == TaskStatus.RanToCompletion && t.Result) notifier.Show("Copied the latest text from " + from, Fmt.OneLine(it.Text, 120), null, "copy latest");
                else notifier.Show("Couldn't copy the latest text", "Try again in a moment.", null, "copy latest");
            }));
        }

        // Opens the Snipping overlay, waits for the snip on the clipboard, then asks where to send it.
        public void ScreenshotAndSend()
        {
            if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
            uint before = ClipPayload.Sequence();
            try { System.Diagnostics.Process.Start("ms-screenclip:"); }
            catch (Exception ex) { Log.Error("Snipping", ex); notifier.Show("Couldn't start the screenshot", "Use Win+Shift+S, then Ctrl+Alt+B.", null, "screenshot"); return; }
            var poll = new Timer();
            poll.Interval = 300;
            var started = DateTime.Now;
            poll.Tick += (s, e) =>
            {
                bool timedOut = DateTime.Now - started > TimeSpan.FromSeconds(90);
                if (!timedOut && (ClipPayload.Sequence() == before || !ClipPayload.HasImage())) return;
                poll.Stop();
                poll.Dispose();
                if (timedOut) return;
                var payload = ReadClipboard();
                if (payload.ImagePath == null) return;
                TargetPicker.Show(this, "Send screenshot to…", "Screenshot", targets => SendPayload(payload, targets));
            };
            poll.Start();
        }

        void PickAndSendFiles(List<string> to)
        {
            using (var dlg = new OpenFileDialog())
            {
                dlg.Multiselect = true;
                dlg.Title = "Send files with Beam";
                if (dlg.ShowDialog() != DialogResult.OK || dlg.FileNames.Length == 0) return;
                var files = dlg.FileNames.ToList();
                if (to != null) { SendFiles(files, to, true, "pick", null); return; }
                string what = files.Count == 1 ? Path.GetFileName(files[0]) : files.Count + " files";
                TargetPicker.Show(this, "Send to…", what, targets => SendFiles(files, targets, true, "pick", null));
            }
        }

        public void ToggleMain()
        {
            if (main != null && main.Visible && main.WindowState != FormWindowState.Minimized && main.IsActive) main.HideToTray();
            else ShowMain(null, null);
        }

        public void ShowMain(string conv, string itemId)
        {
            ShowMain(conv, itemId, true);
        }

        public void ShowMain(string conv, string itemId, bool activate)
        {
            if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
            if (WebHost.RuntimeVersion(Cfg) == null)
            {
                if (activate) OpenInBrowser("");
                return;
            }
            if (main == null || main.IsDisposed) main = new WebWindow(this);
            main.ShowAndActivate(conv, itemId, activate);
        }

        // No WebView2 Runtime: the web app in the default browser (it signs in by itself: this PC's app is connected).
        async void OpenInBrowser(string hash)
        {
            // (audit S-1) A browser on this PC isn't signed in just because this app is connected: give it a pairing link.
            string key = null;
            var api = Api;
            if (api != null && Conn == Conn.Online && !Rc.Active)
            {
                try { key = await api.PairKey(); }
                catch (Exception ex) { Log.Write("Opening Beam in the browser without a pairing link: " + Api.Describe(ex)); }
            }
            FileUtil.OpenUrl(Cfg.Server.TrimEnd('/') + "/" + (string.IsNullOrEmpty(key) ? "" : "?key=" + Uri.EscapeDataString(key)) + hash);
            if (!Cfg.RuntimeHintShown)
            {
                Cfg.RuntimeHintShown = true;
                Cfg.Save();
                notifier.Show("Beam opened in your browser", "For Beam's own window, install Microsoft Edge WebView2 Runtime. Click for the download page.",
                    () => FileUtil.OpenUrl("https://developer.microsoft.com/microsoft-edge/webview2/"), "webview2 missing");
            }
        }

        // Settings live in the web page's panel (host mode). The native form is the fallback: no WebView2 Runtime,
        // not connected (it has Switch server / Sign in again), or a server whose page doesn't speak the bridge.
        public void ShowSettings()
        {
            bool web = Cfg.Paired && Conn == Conn.Online && WebHost.RuntimeVersion(Cfg) != null
                && (PageBridge ?? ServerApi >= 3);
            if (web)
            {
                ShowMain(null, null);
                if (main != null && !main.IsDisposed) { main.OpenPanel("settings"); return; }
            }
            ShowNativeSettings();
        }

        public void ShowNativeSettings()
        {
            if (settingsForm != null && !settingsForm.IsDisposed) { settingsForm.Activate(); return; }
            settingsForm = new SettingsForm(this);
            Ui.PlaceForTest(settingsForm);
            settingsForm.Show();
            settingsForm.Activate();
        }

        public void ShowAddDevice()
        {
            if (!Cfg.Paired) { ShowPairing(PairMode.First); return; }
            if (RcBlocks("adding a device")) return;
            if (WebHost.RuntimeVersion(Cfg) == null) { OpenInBrowser("#pair"); return; }
            ShowMain(null, null);
            main.OpenPanel("pair");
        }

        void ShowPairing(PairMode mode)
        {
            // Signed out by the server (revoked) but still knowing which Beam: "sign in again" there, no search.
            if (mode == PairMode.First && !string.IsNullOrEmpty(Cfg.Server) && !string.IsNullOrEmpty(Cfg.ServerId)) mode = PairMode.Again;
            if (pairForm != null && !pairForm.IsDisposed) { pairForm.Activate(); return; }
            pairForm = new PairForm(this, mode);
            Ui.PlaceForTest(pairForm);
            pairForm.FormClosed += (s, e) =>
            {
                pairForm = null;
                if (!Cfg.Paired && !quitting) Quit(false);
            };
            pairForm.Show();
            pairForm.Activate();
        }

        public void SignInAgain() { ShowPairing(PairMode.Again); }
        public void SwitchServerDialog() { if (!RcBlocks("switching servers")) ShowPairing(PairMode.Switch); }

        public void OnPageUnauthorized()
        {
            if (events != null && events.Unauthorized) OnUnauthorized();
            else if (Api != null)
            {
                var api = Api;
                Task.Run(async () =>
                {
                    try { await api.Me(); }
                    catch (ApiException ex)
                    {
                        string sid = Json.Str(ex.Body, "serverId");
                        if (ex.Status == 401) Post(() => { signInOffered = false; OnUnauthorized(sid); });
                    }
                    catch { }
                });
            }
        }

        public void PageMoved(string movedTo) { OnMoved(movedTo); }

        // Signed in (first time, again, or to another Beam). A different Beam starts with fresh local state.
        public void Paired(string server, string key, string name, string serverId, string via, string you)
        {
            if (Config.ValidId(you) && you != Cfg.DeviceId) { Log.Write("The server gave this PC the id " + you); Cfg.DeviceId = you; }
            bool otherServer = !string.IsNullOrEmpty(serverId) && serverId != St.ServerId && (St.ServerId != null || St.Initialized);
            if (otherServer || !St.Initialized && St.ServerId == null) St.Reset(serverId);
            Cfg.Server = server;
            Cfg.Key = key;
            Cfg.DeviceName = name;
            PageBridge = null;
            if (!string.IsNullOrEmpty(serverId)) Cfg.ServerId = serverId;
            Cfg.RotateToken = false; // a fresh sign-in, never kept in clear
            Cfg.RevokeKey = null;
            Cfg.Save();
            Log.Write("Signed in to " + server + " as " + name + (via != null ? " (" + via + ")" : ""));
            if (via == "tailscale") notifier.Show("Signed in as " + name, "via Tailscale · " + HostOf(server), null, "signed in");
            if (events == null) StartSession(); else StartEvents();
            if (main != null) main.ServerChanged();
            var o = pending;
            pending = null;
            if (o != null && o.Send) HandleCommand(o);
            else ShowMain(null, null);
        }

        public void Unpair()
        {
            var api = Api;
            if (api != null) Pending.Add(Task.Run(async () => { try { await api.Logout(); } catch { } })); // revokes this PC's token
            StopSession();
            SendToMenu.Remove(this);
            Cfg.Server = null;
            Cfg.Key = null;
            Cfg.ServerId = null;
            Cfg.RotateToken = false;
            Cfg.RevokeKey = null;
            Cfg.Save();
            St.Reset(null);
            Items.Clear();
            byId.Clear();
            Devices.Clear();
            Uploads.Clear();
            Downloads.Clear();
            devicesLoaded = false;
            restored = false;
            Log.Write("Signed out");
            // The window goes, then its whole profile folder (cookies, storage, HTTP cache): clearing inside a web view
            // that is being closed could be cut short.
            if (main != null && !main.IsDisposed) { main.Close(); main.Dispose(); main = null; }
            WebHost.ForgetProfile(Cfg);
            ShowPairing(PairMode.First);
        }

        public string BrowseFolder(string setting, IWin32Window owner)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.SelectedPath = setting == "outboxFolder" ? Cfg.OutboxFolderPath : Cfg.SaveFolderPath;
                dlg.Description = setting == "outboxFolder" ? "Where should Beam keep the outbox folders?" : "Where should Beam save received files?";
                dlg.ShowNewFolderButton = true;
                if (dlg.ShowDialog(owner) != DialogResult.OK) return null;
                var s = new Dictionary<string, object>();
                s[setting] = dlg.SelectedPath;
                string err = ApplySettings(s);
                return err == null ? dlg.SelectedPath : null;
            }
        }

        public void OpenFolderOf(string which)
        {
            if (which == "outbox") FileUtil.OpenFolder(Cfg.OutboxFolderPath);
            else if (which == "logs") FileUtil.OpenFolder(Cfg.Dir);
            else FileUtil.OpenFolder(Cfg.SaveFolderPath);
        }

        void BuildMenu()
        {
            foreach (ToolStripItem old in menu.Items.Cast<ToolStripItem>().ToList()) { menu.Items.Remove(old); DisposeItem(old); }
            if (!Cfg.Paired)
            {
                menu.Items.Add("Sign in…", null, (s, e) => ShowPairing(PairMode.First));
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Quit", null, (s, e) => Quit(true));
                MenuRenderer.Apply(menu);
                return;
            }
            var open = new ToolStripMenuItem("Open Beam", null, (s, e) => ShowMain(null, null));
            open.Font = Ui.Bold;
            menu.Items.Add(open);
            if (FamilyUrl != null) menu.Items.Add("Beam Family", null, (s, e) => { string err = OpenFamily(false); if (err != null) notifier.Show("Beam Family", err, null, "family"); });
            var clip = new ToolStripMenuItem("Send clipboard to");
            var last = LastTargets();
            clip.DropDownItems.Add(new ToolStripMenuItem("All devices", MenuRenderer.Dot(Theme.Accent), (s, e) => SendClipboardTo(new List<string>())));
            var others = OtherDevices();
            if (others.Count > 0) clip.DropDownItems.Add(new ToolStripSeparator());
            foreach (var d in others)
            {
                string id = d.Id;
                var mi = new ToolStripMenuItem(d.Name + (d.Online ? "" : "  (offline)"), MenuRenderer.Dot(d.Online ? Theme.Online : Theme.Offline), (s, e) => SendClipboardTo(new List<string> { id }));
                mi.Tag = id;
                clip.DropDownItems.Add(mi);
            }
            if (!string.IsNullOrEmpty(Me) && ServerHas("notes")) // (1.27.2) Notes: this PC itself
            {
                string self = Me;
                clip.DropDownItems.Add(new ToolStripSeparator());
                clip.DropDownItems.Add(new ToolStripMenuItem("Notes", null, (s, e) => SendClipboardTo(new List<string> { self })));
            }
            menu.Items.Add(clip);
            if (last != null)
            {
                var lastItem = new ToolStripMenuItem("Send clipboard to " + NamesOf(last), null, (s, e) => SendClipboardToLast());
                string keys = hotkeys.IsRegistered("lastTarget") ? Cfg.Hotkeys["lastTarget"] : null;
                if (keys != null) lastItem.ShortcutKeyDisplayString = keys;
                menu.Items.Add(lastItem);
            }
            menu.Items.Add("Send files…", null, (s, e) => PickAndSendFiles(null));
            menu.Items.Add("Send a screenshot…", null, (s, e) => ScreenshotAndSend());
            var copyLatest = new ToolStripMenuItem("Copy latest received text", null, (s, e) => CopyLatestText());
            if (hotkeys.IsRegistered("copyLatest")) copyLatest.ShortcutKeyDisplayString = Cfg.Hotkeys["copyLatest"];
            copyLatest.Enabled = Items.Any(i => i.IsText && IsForMe(i));
            menu.Items.Add(copyLatest);
            menu.Items.Add("Open received folder", null, (s, e) => FileUtil.OpenFolder(Cfg.SaveFolderPath));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Add a device…", null, (s, e) => ShowAddDevice());
            menu.Items.Add("Approve a sign-in…", null, (s, e) => ShowApproveCode());
            menu.Items.Add(new ToolStripSeparator());
            Color dotColor = Conn == Conn.Online ? Theme.Online : Conn == Conn.Unauthorized ? Theme.Danger : Theme.Warning;
            var status = new ToolStripMenuItem(ConnText + " · " + HostOf(Cfg.Server), MenuRenderer.Dot(dotColor));
            status.Tag = "status";
            if (Conn == Conn.Unauthorized) status.Click += (s, e) => SignInAgain();
            else status.Enabled = false;
            menu.Items.Add(status);
            if (UpdateState == "available" && !Cfg.AutoUpdate) menu.Items.Add("Install Beam " + UpdateVersion, null, (s, e) => InstallUpdateNow());
            if (ServerHas("remote-control"))
            {
                // Beam 1.6: on through the native confirmation (with the device list), off at once.
                var allow = new ToolStripMenuItem(Cfg.AllowRemoteControl ? "Allow remote control" : "Allow remote control…", null, (s, e) => ToggleRemoteControl("tray menu"));
                allow.Checked = Cfg.AllowRemoteControl;
                allow.Tag = "rc";
                menu.Items.Add(allow);
                if (Cfg.AllowRemoteControl) menu.Items.Add("Remote control devices…", null, (s, e) => ShowRcAllow(null));
                if (Cfg.AllowRemoteControl && ServerHas("commands"))
                {
                    // (1.25, Beam 1.32) the devices that may control this PC may run commands on it: on through a confirmation
                    int running = Commands.Running;
                    var cmds = new ToolStripMenuItem(Cfg.CommandsAllowed ? "Allow commands too" + (running > 0 ? " (" + running + " running)" : "") : "Allow commands too…", null, (s, e) => Commands.Toggle("tray menu"));
                    cmds.Checked = Cfg.CommandsAllowed;
                    cmds.Tag = "commands";
                    menu.Items.Add(cmds);
                }
                if (Rc.Active && Rc.Kvm)
                {
                    // (1.12) Another PC's keyboard and mouse can reach this one: back to it, the banner, Stop.
                    if (Rc.KvmHere) menu.Items.Add("Back to " + Rc.ViewerName, null, (s, e) => Rc.KvmBack("the tray menu"));
                    menu.Items.Add(Rc.KvmBannerShown ? "Hide the banner" : "Show the banner", null, (s, e) => Rc.KvmBanner(!Rc.KvmBannerShown, "the tray menu", !InputSource.Injected()));
                    menu.Items.Add("Stop " + Rc.ViewerName + "'s keyboard and mouse", null, (s, e) => Rc.Stop("the tray menu"));
                }
                else if (Rc.Active) menu.Items.Add("Stop remote control (" + Rc.ViewerName + ")", null, (s, e) => Rc.Stop("the tray menu"));
                if (Cfg.AllowRemoteControl && RemoteControl.InRemoteDesktop)
                {
                    // Beam 1.7.5: hand a Remote Desktop session back to this PC's own screen, for Beam's control.
                    var back = new ToolStripMenuItem("Back to this PC's screen", null, (s, e) => Rc.BackToScreen());
                    back.ToolTipText = "Moves this session onto the PC's own screen so Beam's remote control can take over. Windows asks for administrator rights; Remote Desktop closes.";
                    menu.Items.Add(back);
                }
            }
            if (ServerHas("kvm"))
            {
                // (1.12) This PC's keyboard and mouse on the PCs beside it: on or off, how each one is, which ones.
                var kvm = new ToolStripMenuItem("Keyboard and mouse across PCs");
                kvm.Tag = "kvm";
                var kvmOn = new ToolStripMenuItem("On", null, (s, e) => Kvm.Toggle("tray menu"));
                kvmOn.Checked = Cfg.KvmOn;
                kvm.DropDownItems.Add(kvmOn);
                var states = Kvm.LinkStates();
                if (states.Count > 0) kvm.DropDownItems.Add(new ToolStripSeparator());
                foreach (var kv in states) kvm.DropDownItems.Add(new ToolStripMenuItem(kv.Key + " · " + kv.Value) { Enabled = false });
                kvm.DropDownItems.Add(new ToolStripSeparator());
                kvm.DropDownItems.Add(new ToolStripMenuItem("Arrange the PCs…", null, (s, e) => Kvm.ShowSettings()));
                menu.Items.Add(kvm);
            }
            if (ServerHas("apps"))
            {
                // (1.16) Apps waiting for an answer here, and the switch (on through a confirmation, off at once).
                foreach (var ask in Apps.Asks.ToList())
                {
                    string askId = ask.Id;
                    menu.Items.Add("Install " + ask.Name + "?" + (ask.By != null ? " (asked by " + ask.By + ")" : "") + "…", null, (s, e) => Apps.ShowAsk(askId));
                }
                var allowApps = new ToolStripMenuItem(Cfg.AppsAllowed ? "Let Beam install apps" : "Let Beam install apps…", null, (s, e) => Apps.Toggle("tray menu"));
                allowApps.Checked = Cfg.AppsAllowed;
                allowApps.Tag = "apps";
                menu.Items.Add(allowApps);
            }
            var phoneOn = PhoneNotificationsOn;
            if (phoneOn.HasValue)
            {
                // Beam 1.5: one click turns this PC's "Show phone notifications" on or off (the phone picks the apps).
                var showPhone = new ToolStripMenuItem("Show phone notifications", null, (s, e) => SetPhoneNotifications(!(PhoneNotificationsOn ?? false), "tray menu"));
                showPhone.Checked = phoneOn.Value;
                showPhone.Tag = "phone";
                menu.Items.Add(showPhone);
            }
            menu.Items.Add("Settings", null, (s, e) => ShowSettings());
            menu.Items.Add("Quit", null, (s, e) => Quit(true));
            MenuRenderer.Apply(menu);
        }

        static void DisposeItem(ToolStripItem item)
        {
            var mi = item as ToolStripMenuItem;
            if (mi != null)
            {
                foreach (ToolStripItem child in mi.DropDownItems.Cast<ToolStripItem>().ToList()) DisposeItem(child);
                if (mi.Image != null) { var img = mi.Image; mi.Image = null; img.Dispose(); }
            }
            item.Dispose();
        }

        // userInitiated: from the tray menu (asks first while transfers run; they resume at the next start).
        public void Quit(bool userInitiated)
        {
            if (quitting) return;
            if (userInitiated && TransfersBusy())
            {
                int n = Uploads.Count(j => j.Active) + Downloads.Values.Count(Busy);
                var answer = MessageBox.Show(n + (n == 1 ? " file is" : " files are") + " still being sent or saved. Beam carries on with " + (n == 1 ? "it" : "them") + " the next time it starts.\n\nQuit anyway?",
                    "Quit Beam", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                if (answer != DialogResult.OK) return;
            }
            quitting = true;
            if (saveSoonTimer.Enabled) { saveSoonTimer.Stop(); Cfg.Save(); } // (1.23.1: a save still waiting)
            Log.Write(Program.Handoff != null ? "Quitting for the update" : "Quitting");
            try
            {
                if (main != null && !main.IsDisposed) main.SaveBounds();
                ringer.Stop("quitting");
                Kvm.Quit();
                Commands.StopAll("Beam is quitting"); // (1.25: their output would have nowhere to go)
                Commands.WaitIdle(3000); // (...and the askers hear that they were stopped)
                Rc.Quit();
                foreach (var w in remoteViews.Values.ToList()) { try { w.CloseForGood(); } catch { } }
                status.Stop();
                if (events != null) events.Stop();
                hotkeys.Dispose();
                ipc.Stop();
                if (outbox != null) outbox.Dispose();
                uiTimer.Stop();
            }
            catch (Exception ex) { Log.Error("Quit", ex); }
            tray.Visible = false;
            tray.Dispose();
            foreach (Form f in Application.OpenForms.Cast<Form>().ToList())
            {
                try { if (f is PairForm) f.Close(); } catch { } // closing takes back its sign-in request
                try { f.Dispose(); } catch { }
            }
            ExitThread();
        }
    }

    // Balloon notifications (shown as Windows toasts), coalesced when several arrive at once. A click acts on the
    // balloon that is showing; once it has closed, a late click (from the notification center) just opens Beam.
    class Notifier
    {
        readonly NotifyIcon icon;
        readonly Action openMain;
        readonly Timer timer;
        readonly bool quiet;
        readonly List<Note> pending = new List<Note>();
        Action click, lastClick;
        // Opens an item's conversation at that item: a click on several merged notifications about items that came
        // (Beam 1.7.1; it used to just bring Beam up, wherever it was).
        public Action<string> OpenItem;
        // (1.38, Beam 1.48) This PC's notifications setting (all | alerts | none), asked as they're about to show: set
        // here or from another device, it counts from the next one.
        public Func<string> Level;

        class Note
        {
            public string Title, Text, LogLine;
            public Action Click;
            public bool Sent;
            public bool Phone;    // a phone notification's balloon (Beam 1.5)
            public long Newest;   // ...and how new its newest notification is (higher: newer)
            public ToolTipIcon Icon;
            public string ItemId; // about an item that came (1.7.1)
            public ToastExtras Extras; // (1.21) its buttons and Reply box, for Windows' own notifications
            public bool Alert;    // (1.38) Beam's alert or an app's: still shown when the PC shows only alerts
        }

        // (1.38) An alert (Beam's, or an app's from the alerts inbox).
        public void ShowAlert(string title, string text, Action onClick, string logLine, ToolTipIcon icon)
        {
            Show(title, text, onClick, logLine, false, icon);
            pending[pending.Count - 1].Alert = true;
        }

        // A phone notification's balloon. Merged with others due at the same time, a click still opens the Phone panel
        // when every one of them is a phone notification: on the newest notification among them.
        public void ShowPhone(string title, string text, Action onClick, string logLine, long newest)
        {
            Show(title, text, onClick, logLine, false, ToolTipIcon.None);
            pending[pending.Count - 1].Phone = true;
            pending[pending.Count - 1].Newest = newest;
        }

        // Phone notifications were switched off (or signed out): balloons about to show for them don't.
        public void DropPhone()
        {
            pending.RemoveAll(p => p.Phone);
            if (pending.Count == 0) timer.Stop();
        }

        public Notifier(NotifyIcon icon, Action openMain, bool quiet)
        {
            this.icon = icon;
            this.openMain = openMain;
            this.quiet = quiet;
            timer = new Timer();
            timer.Interval = 600;
            timer.Tick += (s, e) => Flush();
            icon.BalloonTipClicked += (s, e) =>
            {
                var a = click ?? openMain;
                click = null;
                if (a != null) a();
            };
            icon.BalloonTipClosed += (s, e) => click = null;
        }

        // Tests (custom --config only): what a click on the last balloon does, also when quiet (nothing was shown).
        public void ClickLastForTest()
        {
            var a = lastClick ?? openMain;
            if (a != null) a();
        }

        // logLine describes the notification for beam.log without any message content.
        public void Show(string title, string text, Action onClick, string logLine)
        {
            Show(title, text, onClick, logLine, false);
        }

        public void Show(string title, string text, Action onClick, string logLine, ToolTipIcon icon)
        {
            Show(title, text, onClick, logLine, false, icon);
        }

        public void Show(string title, string text, Action onClick, string logLine, bool sent)
        {
            Show(title, text, onClick, logLine, sent, ToolTipIcon.None);
        }

        public void Show(string title, string text, Action onClick, string logLine, bool sent, ToolTipIcon icon)
        {
            var n = new Note();
            n.Icon = icon;
            n.Title = title;
            n.Text = text;
            n.Click = onClick;
            n.LogLine = logLine ?? "notification";
            n.Sent = sent;
            if (pending.Count == 0) firstPending = DateTime.UtcNow;
            pending.Add(n);
            // (1.23.1, the user's review) The wait starts again at each one, to show them together, but never past 2 s from
            // the first waiting: a steady stream (one under every 600 ms) held every one back.
            if (pending.Count > 1 && (DateTime.UtcNow - firstPending).TotalMilliseconds >= 1400) return;
            timer.Stop();
            timer.Start();
        }
        DateTime firstPending;

        // About an item that came: on its own it does onClick; merged with others, a click opens the newest such item.
        public void ShowItem(string title, string text, Action onClick, string logLine, string itemId)
        {
            ShowItem(title, text, onClick, logLine, itemId, null);
        }

        public void ShowItem(string title, string text, Action onClick, string logLine, string itemId, ToastExtras extras)
        {
            Show(title, text, onClick, logLine, false, ToolTipIcon.None);
            pending[pending.Count - 1].ItemId = itemId;
            pending[pending.Count - 1].Extras = extras;
        }

        void Flush()
        {
            timer.Stop();
            if (pending.Count == 0) return;
            // (1.38) This PC's setting: none shows nothing, alerts only the alerts (beam.log says what wasn't shown).
            string level = Level != null ? Level() : "all";
            if (level == "none" || level == "alerts")
            {
                var held = pending.Where(p => level == "none" || !p.Alert).ToList();
                if (held.Count > 0)
                {
                    Log.Write("Notification not shown (this PC shows " + (level == "none" ? "none" : "only alerts") + "): " + string.Join(", ", held.Select(p => p.LogLine)));
                    pending.RemoveAll(p => held.Contains(p));
                }
                if (pending.Count == 0) return;
            }
            string title, text;
            var tipIcon = ToolTipIcon.None;
            ToastExtras extras = null;
            string itemOf = null;
            if (pending.Count == 1)
            {
                title = pending[0].Title;
                text = pending[0].Text;
                click = pending[0].Click;
                tipIcon = pending[0].Icon;
                extras = pending[0].Extras;
                itemOf = pending[0].ItemId;
            }
            else if (pending.All(p => p.Phone))
            {
                title = "New on your phone";
                text = string.Join("\n", pending.Take(4).Select(p => p.Title)) + (pending.Count > 4 ? "\n…" : "");
                click = pending.OrderBy(p => p.Newest).Last().Click; // the Phone panel, on the newest notification
            }
            else
            {
                int sent = pending.Count(p => p.Sent);
                title = sent == pending.Count ? "Sent " + sent + " items" : sent == 0 ? pending.Count + " new items" : pending.Count + " updates";
                text = string.Join("\n", pending.Take(4).Select(p => p.Title)) + (pending.Count > 4 ? "\n…" : "");
                // Items that came (photos sent from the phone, say): their conversation, at the newest of them.
                var newest = pending.LastOrDefault(p => p.ItemId != null);
                if (newest != null && OpenItem != null) { string itemId = newest.ItemId; click = () => OpenItem(itemId); }
                else click = openMain;
            }
            Log.Write("Notification: " + string.Join(", ", pending.Select(p => p.LogLine)));
            if (itemOf == null && pending.Count > 1) itemOf = pending.LastOrDefault(p => p.ItemId != null) != null ? pending.Last(p => p.ItemId != null).ItemId : null;
            pending.Clear();
            lastClick = click;
            // (1.21) Windows' own notification when it's in use (its click remembered with it); else the balloon
            if (Toasts.Simulate || (!quiet && Toasts.Available))
            {
                var a = click;
                click = null;
                if (Toasts.Show(title, text, a, extras, itemOf)) return;
                click = a;
            }
            if (quiet) { click = null; return; }
            if (title.Length > 63) title = title.Substring(0, 62) + "…";
            if (string.IsNullOrEmpty(text)) text = " ";
            if (text.Length > 250) text = text.Substring(0, 249) + "…";
            try { icon.ShowBalloonTip(6000, title, text, tipIcon); }
            catch (Exception ex) { Log.Error("Notification", ex); }
        }
    }
}
