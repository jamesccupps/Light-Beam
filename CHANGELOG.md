# Changelog

What changed in each release, newest first. Beam's parts are versioned separately:

| Part | Where its version is set |
|---|---|
| Server (and Beam Family) | `package.json` |
| Windows tray app | `windows/src/Version.cs` |
| Android app | `android/app/build.gradle.kts` (`versionName`; `versionCode` always goes up) |
| Beam for Linux / the `beam` command | `cli/beam.js` (`VERSION`) |

Each release is tagged with the server's version (`v1.29.5`), or, when one app moved alone, with that app's
(`android-v1.16.0`). An entry says which other parts moved.

## 1.60.0 (2026-12-23): your own PCs in the monitor feed's audit list

**Versions:** server 1.60.0; the Windows app 1.46.0, the Android app 1.30.0, the sign-in helper 1.0.2, the work agent
1.8.1 and the `beam` command 1.10.0 unchanged.

- **A PC of your own can be in the monitor feed's audit list too**, not only work PCs: **Send its audit entries to
  the hub** in its Device info (shown once there's a feed key). The entries are the same as a work PC's: who, what and
  when, never a command's text. `auditScope.pcs` in the feed names every PC it covers.
- **Taking a PC off that list doesn't hide what was done before.** When it's switched off, made one of your own PCs
  again or removed from Beam, the feed still gets that day's entries up to the one that says so. Until now a work PC's
  entries left the feed with it.

## 1.59.2 (2026-12-23): the monitor feed says what its audit list leaves out

**Versions:** server 1.59.2; the Windows app 1.46.0, the Android app 1.30.0, the sign-in helper 1.0.2, the work agent
1.8.1 and the `beam` command 1.10.0 unchanged.

- **The monitor feed's `audit` now says what it covers.** It lists only work PCs' entries, while `auditSeq` counts
  every device's, so a hub reading the feed saw the number rise beside an empty list and took it for entries lost.
  The feed now adds `auditScope` (`pcs`, the ids of the PCs it covers, `since`, and `cut` or `error` when the list
  is short for that reason) and `auditLeftOut`, how many of that day's entries it left out on purpose. A record that
  can't be read says so instead of looking like a quiet day.

## 1.59.1 (2026-12-17): Control that doesn't freeze

**Versions:** server 1.59.1; the sign-in helper 1.0.2; the Windows app 1.46.0, the Android app 1.30.0, the work agent
1.8.1 and the `beam` command 1.10.0 unchanged.

- **Control on a PC with signing in from afar on is Control as usual again.** The sign-in helper (1.0.0 and 1.0.1)
  read the wrong field of Windows' session information and said the PC was at its lock screen whenever anyone was
  signed in, so Control went through it instead of the PC's own Beam app. The helper 1.0.2 reads it right (it updates
  itself), and the server takes an older helper's word only when the PC's app says it's locked or isn't there. It
  also stops trying to reach Beam every second while Beam is away.
- **The VNC viewer's picture no longer freezes while your mouse and keys still go through.** noVNC draws in order and
  waits for each H.264 picture: one the browser's decoder kept back or failed on held up everything after it, and
  noVNC stopped reading the computer's pictures meanwhile. The viewer now decodes H.264 in software where the browser
  can (each picture out at once), passes over a picture that isn't out in 300 ms (the computer sends that part sharp as
  JPEG a moment later), and after a decoder failure asks for JPEG for the rest of the session. For work PCs, Linux
  computers and signing in from afar.
- **The screen helper (the sign-in helper's and the work agent's) logs a viewer that stops answering** for 5 s, once a
  session, so a frozen picture reads as the viewer's in its log.

## 1.59.0 (2026-12-17): the audit record

**Versions:** server 1.59.0; the Windows app 1.46.0, the Android app 1.30.0, the sign-in helper 1.0.1, the work agent
1.8.1 and the `beam` command 1.10.0 unchanged (the record is kept by the server: every device's actions go through it).

- **What was done, by whom, from where:** Beam keeps a record of everything done through it to your devices: commands
  (the command as it was typed, and what it printed), remote control sessions (and signing in from afar), files put on,
  opened, copied, renamed or deleted on a PC, apps installed or removed, restarts, shutdowns, locks, wakes and rings,
  logs collected (also by Claude Code through the `beam` command), the phone's notifications answered from elsewhere,
  sign-ins approved, devices trusted or removed, keys made, Beam's settings, and a PC's own switches turned on or off.
  Each entry says which device did it, from which machine and Tailscale account, to which device, and when.
- **Settings → Audit, and Device info → Audit:** newest first, by device, by kind, or by words (a command's text too);
  open an entry for its details, a command's whole text and what it printed. Kept a year (a command's output up to
  1 MB, outputs over 500 MB in all go first, the oldest first).
- **It can't be changed quietly:** each entry is chained to the one before by its SHA-256 (and a command's end to its
  output's), so an entry changed, taken out or put in later shows: "Check the record" goes through all of it and says
  where. The record is in backups and exports.
- **The monitor feed** (`GET /api/monitor`) has the last day's entries for work PCs: who did what and when, never a
  command's text, its output or a path. API: `GET /api/audit`, `/api/audit/{seq}/output`, `/api/audit/verify`.
- Beam's own log is as before: it never holds a command or what it printed.

## 1.58.0 (2026-12-16): the UPS HW Blackbox reads

**Versions:** server 1.58.0; the Windows app 1.46.0; the Android app 1.30.0, the sign-in helper 1.0.1, the work agent
1.8.1 and the `beam` command 1.10.0 unchanged.

- **The UPS on a PC's page and in the monitor feed:** where [HW Blackbox](https://github.com/jamesccupps/HW-Blackbox)
  reads a UPS over USB, the PC's Beam app sends it along with HW Blackbox's findings: on wall power, on battery or not
  answering (and since when), the wall voltage, output, load, charge, runtime, battery voltage, its ratings, its last
  self-test, its warnings, its last event, its runtime against its best day, and the wall voltage's last 24 hours. Its
  serial number stays on the PC. Device info shows it as a row in the HW Blackbox section; the monitor feed
  (`GET /api/monitor`) has it all.
- **A switch to battery goes out within a minute:** where there's a UPS, the app looks again every minute and reports
  at once when it switches, raises a warning, finishes a self-test or the wall voltage leaves its range (on battery,
  each 10 % of charge); its numbers go with the regular check when they moved. The server's log notes each switch.

## Sign-in helper 1.0.1 (2026-12-16)

**Versions:** Beam's sign-in helper 1.0.1; the server 1.57.0, the Windows app 1.45.0, the Android app 1.30.0, the work
agent 1.8.1 and the `beam` command 1.10.0 unchanged. Helpers already set up update themselves.

- **The "Tailscale doesn't run unattended" warning now shows.** Tailscale leaves its unattended setting out of its
  settings when it's off, and 1.0.0 took that as "can't tell", so a PC's Settings never warned that it wouldn't be
  reachable after a restart. A missing setting now counts as off, Tailscale's policy setting
  (`TS_UNATTENDEDMODE=always`) counts as on, and the helper's log says when it can't read either, and why.

## 1.57.0 (2026-12-15): sign in from afar

**Versions:** server 1.57.0; the Windows app 1.45.0; the Android app 1.30.0; Beam's sign-in helper 1.0.0 (new); the
work agent 1.8.1 and the `beam` command 1.10.0 unchanged.

- **Sign in from afar:** a PC of yours that's locked, or at its sign-in screen after a restart, can now be signed in to
  from your other devices. Turn it on once at that PC (Settings → This PC → Sign in from afar; Windows asks for
  administrator rights): it sets up Beam's sign-in helper, a small Windows service. The PC's Device info then shows
  **Sign in…** while it's at that screen: you type its PIN or password (Ctrl+Alt+Del is there too), and once you're in,
  Control carries on with the PC's own Beam app by itself.
  - Only the devices on the PC's list (the same as for Control) can use it; any of your devices can turn it off for a
    PC, and only the PC itself can turn it on.
  - The helper shows the screen only while the PC is locked or nobody is signed in, and it's part of the PC's own
    device in Beam, not a device of its own.
  - After a restart the PC needs Tailscale to run unattended; Settings on that PC says so when it doesn't.
- **Android:** **Sign in…** in a PC's menu when it's at its sign-in screen.

## 1.56.1 (2026-12-12): the hosts check ignores Tailscale's own entries

**Versions:** server 1.56.1; the work agent 1.8.1; the Windows app 1.44.1; the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **Hosts file:** Tailscale rewrites its MagicDNS section of the hosts file on every PC whenever a device joins the
  tailnet, which changed every PC's hosts hash at once. The hash and line count now leave out that section's comments and
  the entries shaped like Tailscale's own (a 100.64.0.0/10 or fd7a:115c:a1e0::/48 address with a `*.ts.net` name). Any
  other line between its markers still counts. `health.security.hosts.tailscale` says how many entries were left out, and
  Device info shows it.

## 1.56.0 (2026-12-11): who remotes in

**Versions:** server 1.56.0; the work agent 1.8.0; the Windows app 1.44.0; the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **Remote Desktop sessions say where they come from:** a PC's `screens` (the work agent's, and now the Windows app's
  too) give each Remote Desktop session's client computer, its name and address. A sign-in or a session coming, going or
  reconnecting is reported within a minute (the app) or 30 seconds (the agent), not with the next regular report.
- **Sessions in through remote tools** (`health.remoteSessions`, the last 24 hours): AnyDesk's connection trace,
  TeamViewer's incoming connections, Chrome Remote Desktop's events (the Google account and the client's address) and
  Remote Utilities' host log, each from the tool's own record; and a remote-service VPN connected now (cRSP).
  Device info lists them.
- **Remote-access tools:** cRSP and SINEMA RC are recognised.

## 1.55.1 (2026-12-11): sign-ins on every work PC; update offers survive an unreadable build

**Versions:** server 1.55.1; the work agent 1.7.1; the Windows app 1.43.0, the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **The work agent's sign-ins:** a failed sign-in's status code came as a negative number on some PCs and stopped the
  whole read there (three of four had no sign-ins at all); it reads now, and one value that won't read is left empty
  instead of losing the rest.
- **Update offers:** a build in the server's dist folder that can't be read (an antivirus holding it) is left out of
  `GET /api/updates` with a line in the log; it used to fail the whole answer, so no app heard of its own update.

## 1.55.0 (2026-12-11): sign-ins, network, autostart, accounts, programs and hardening in a PC's health

**Versions:** server 1.55.0; the work agent 1.7.0; the Windows app 1.43.0; the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **Windows sign-ins** (the work agent, from the Security log, which needs an administrator): successful and failed
  sign-ins grouped by account, logon type, address, workstation, logon process and program, plus lockouts, new
  accounts, accounts added to groups and a cleared log. Read from where the last read stopped; reported as a rolling
  24-hour window (14 days for the first day), so a monitor that misses a report misses nothing. Services, machine
  accounts and Windows' own accounts are left out.
- **Network settings:** each connected adapter's addresses, gateway, DNS servers, DHCP or typed in, Wi-Fi network,
  and the WinHTTP and each user's proxy.
- **What starts by itself** beyond services and tasks: Run and RunOnce keys (the machine's and each signed-in user's),
  Winlogon's shell and Userinit when they aren't Windows' own, the Startup folders, WMI event consumers. Like services:
  new and removed ones for 30 days, each one's program and flags, never its arguments.
- **Accounts:** local users (on or off, last sign-in, password set), the Administrators and Remote Desktop Users
  groups, Remote Desktop and Network Level Authentication, LAPS.
- **Installed programs** (name, publisher, version, install date), the whole list only when it changes or once a day;
  the server keeps the last list in between. New and removed ones for 30 days.
- **Hardening:** Windows Firewall per profile, SMBv1 (server and client), the hosts file's SHA-256 and line count, and
  trusted root certificates (new and removed ones for 30 days, the total and a hash).
- The Windows app sends the parts it can read as the signed-in user (not sign-ins; not WMI's consumers). Device info
  shows them all; the monitor feed carries them. Data only: no Beam alerts.

## 1.54.1 (2026-12-09): the same health and checks from every Windows PC's own app

**Versions:** server 1.54.1; the Windows app 1.42.0; the work agent 1.6.1; the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **The Windows app reports its PC's health and the building monitor's checks** as a work PC's agent does (the
  agent's own readers, built into the app): processor, memory, drives, disks, the antivirus, a restart waiting, 7 days
  of the System log, remote-access tools, new services and scheduled tasks, Windows Update, BitLocker. It runs as the
  signed-in user, so a disk's temperature, wear and SMART prediction are left out, scheduled tasks come from Task
  Scheduler's list (those the account may see) and BitLocker from the drive property Explorer shows. Read every 15
  minutes at below-normal priority and sent only when something in it changed. Device info shows it; the monitor feed
  carries it.
- **No second alert where HW Blackbox runs:** a PC whose status has HW Blackbox's report gets its health findings on
  its page and in the server's log; HW Blackbox's own findings still alert.
- **The work agent 1.6.1:** the same readings (its readers now also work without administrator rights, for the app).

## 1.54.0 (2026-12-09): a building monitor's checks on every work PC

**Versions:** server 1.54.0; the work agent 1.6.0; the Windows app 1.41.1; the Android app 1.29.0 and the `beam`
command 1.10.0 unchanged.

- **The work agent reads what a building's monitor checks on its own server**, for every work PC, and sends it with
  its health (Device info, and the monitor feed, `GET /api/monitor`): remote-access tools installed or running
  (TeamViewer, AnyDesk, ScreenConnect, the VNCs, RMM agents and about 45 more; a viewer alone isn't one), services and
  scheduled tasks that are new since the agent's first look (for 30 days: each one's program, the account it runs as,
  and whether its arguments are encoded, download something, decode a script or hide a window; the arguments
  themselves never leave the PC), Windows Update (updates waiting and since when, the last install, a restart waiting
  for them; from Windows Update's own last search, every 6 hours) and BitLocker on each fixed drive. Data only: the
  monitor judges it, so Beam raises no alert of its own for it. `BeamWork.exe security` prints what it would send.
- **Windows:** answering two stream checks close together (after waking up, a network change) no longer throws
  "Collection was modified" (a laptop logged it 27 times on the first day Beam counted its own problems), and the
  second check gets its answer instead of reconnecting.

## 1.53.0 (2026-12-08): Beam tells you about its own problems

**Versions:** server 1.53.0; the Windows app 1.41.0; the Android app 1.29.0; the `beam` command 1.10.0 (Beam for
Linux); the work agent 1.5.0 unchanged.

- **Beam's own problems:** each Beam app counts the errors it runs into by kind (where, and the error's type) and
  sends them to the server once a minute when there are any (`POST /api/devices/me/problems`); the server's own errors
  count too. Network trouble (the server restarting, Tailscale, a timeout) is left out. The server keeps 14 days of
  them, a day at a time, and alerts (Settings → Alerts → "Beam itself runs into a problem", on by default) when a
  device runs into a kind it hasn't had in 14 days, or into a known one far more often than usual: at most 3 alerts a
  device a day. A device's Device info lists its own and Settings → Alerts everyone's (approved sign-ins), with Clear
  once fixed (`GET`/`DELETE /api/problems`); `beam problems [<device>|server] [--json] [--clear]` prints them.
- **The Android app keeps a log** (`beam.log` in its files, 512 KB and one old copy; never message text, keys or
  tokens): its crashes, connections, failed transfers, texts and updates. Another device reads it as it does a PC's
  (Device info → Beam log, `beam collect "<phone>" beam-log`; Android 1.29 and later). A crash's count goes to the
  server after the next start.
- **No "Couldn't update Beam" for a blip (Windows 1.41):** an update's download that fails once because of the network
  (the server restarting meanwhile) tries again quietly; the pop-up comes if it fails again, or at once for anything
  else.
- **Restarts and remote control:** the server writes how many remote control sessions go on into `data/alive.json`
  (`controlling`), so a restart can wait for them (the server forgets its sessions when it restarts).

## 1.52.0 (2026-12-08): files on every PC, a better browser and previews

**Versions:** server 1.52.0; the Windows app 1.40.0; the work agent 1.5.0; the Android app 1.28.0 and Beam for Linux
1.9.0 unchanged (the Android app's Files screen shows the new browser).

- **Files on every PC:** a device that may control a Windows PC (remote control's list, checked at that PC from the
  asker's Tailscale facts) sees its drives next to its shared folders, and may change files there: upload (or drop),
  new folder, new file, rename, delete to the Recycle Bin, never over an existing file. Other devices keep the shared
  folders, read only.
- **A window of its own:** places down the side, a clickable path, back and forward, list or pictures, sort, picking
  with Ctrl and Shift, keys (Enter, Backspace, Delete, F2, Ctrl+A), and a preview beside the list. Loaded the first
  time it's opened: the app's first open is 10 KB smaller.
- **Real previews:** videos and music play from the PC with seeking, pictures zoom, whole texts, PDFs of any size
  (`GET /api/devices/{id}/files/stream`, Range), Word/Excel/PowerPoint as PDFs made by Office on that PC.
- **PC to PC:** Send to… copies picked files straight into a folder on another PC (`POST …/files/send`, a ticket,
  `files-sent`); never between two work PCs.
- The work agent 1.5: pieces of a file, sending to another PC, unpacking a folder sent from one; its own update
  restarts no longer count as crashing services in its health.
- **A busy PC (Windows 1.40):** the remote control window tries again for about a minute while Windows' web view
  is updating itself (it used to say "Class not registered" and close); a PC short on memory (under 15 % free) gives
  back the capture host it keeps ready for remote control (~150 MB) until 25 % is free again.

## 1.51.1 (2026-12-04): a work PC's picture stayed black

**Versions:** the web app only (no server restart); the server stays 1.51.0, the work agent 1.4.1, the Windows app
1.39.0, the Android app 1.28.0 and Beam for Linux 1.9.0.

- Controlling a work PC showed a black screen once its agent sent H.264 (1.50's faster picture). Windows' encoder
  splits each picture into slices (one per processor core); noVNC's parser gave the decoder each slice as a frame of
  its own, the decoder made nothing of them, and the screen waited for good for a picture that never came (the
  sharp JPEG pictures behind it too). The viewer now gives noVNC a picture's slices together (noVNC itself is
  unchanged).

## 1.51.0 (2026-12-04): the Building row

**Versions:** server 1.51.0; the work agent 1.4.1, the Windows app 1.39.0, the Android app 1.28.0 and Beam for Linux
1.9.0 unchanged (the Windows app shows the web app's row; the Android app's Work PCs screen shows it on top).

- **The Building row:** a building's monitoring hub that gives a read-only status feed (`Authorization: Bearer
  <key>`) shows in Beam as a row under All devices: the hub's overall state and what's waiting on you, opening its
  tiles (each opens its page on the hub). Connected in Settings → Work PCs → Building (the feed's address and key,
  checked once with the hub). Beam reads the feed only while someone looks, keeps only the fields it knows, keeps
  links only to the hub's own machine, and never sends the key to a device or writes it in its log. Trusted sign-ins
  only; never a work PC. `GET/PUT/DELETE /api/building`, the `building` event.

## 1.50.1 (2026-12-04): work agents that waited for their update

**Versions:** server 1.50.1; the work agent 1.4.1; the Windows app 1.39.0, the Android app 1.28.0 and Beam for Linux
1.9.0 unchanged.

- **The work agent 1.4.1** opens up to 16 connections to Beam (as the Windows app does). Before, .NET Framework's
  default of 2 applied: its event stream held one, and a request made while both were busy (right after it
  reconnected, when it reports, checks for updates and sends its history at once) could be sent down the event
  stream's own connection, behind the stream, and wait there until the stream ended. An update's download did, so
  agents stayed on their version. A download's answer now has to start within a minute, and no piece may take longer.
- **The server** gets older agents out of it: one told about its update that hasn't started downloading it 20 seconds
  later has its event stream ended once, so the request waiting behind it goes through (it reconnects at once).

## 1.50.0 (2026-12-04): work PCs: logs, apps, the clipboard, a faster picture, Remote Desktop sessions

**Versions:** server 1.50.0; the work agent 1.4.0; the Windows app 1.39.0; the Android app 1.28.0; Beam for Linux 1.9.0
unchanged.

- **A faster picture** when controlling a work PC: its screen is read through the graphics card (Windows' Desktop
  Duplication: only when something changed, nothing to do when nothing did; GDI where it can't, as at the sign-in screen
  or in a Remote Desktop session), and a big change or the whole screen goes as **H.264** (Windows' own encoder, low
  latency) to a viewer that decodes it (the browser's WebCodecs: Edge, Chrome, the Android app); once still for a
  second the screen is sent sharp again as JPEG, as before. A PC without the encoder (Windows Server without its Media
  Foundation feature) or a viewer without H.264 stays with JPEG.
- **The clipboard** in a work PC's viewer: **Paste there** puts what you copied on the PC's clipboard (UTF-8, through
  RFB's Extended Clipboard), and what's copied on the PC shows **Copy** in the viewer.
- **Remote Desktop sessions** on a work PC (a server's users): its status lists who is at its own screen and who is in
  it through Remote Desktop (Device info: **Signed in**; its card), and **Control <user>'s Remote Desktop** shows that
  session's screen instead of the PC's own (`POST /api/rc/sessions { screen }`; `#vnc=<id>&screen=<n>`). The Windows
  app 1.39 opens it in its own viewer window; the Android app 1.28 from a work PC's menu and the Work PCs page.
- **Collecting from a work PC** (`beam collect`, read only): its event logs, the log folders it finds (Windows' own and
  every `log`/`logs` folder in ProgramData and Program Files) and every drive, a file's end filtered there, its
  processes (their flags, never whole command lines), services, performance counters and system; always answered (a
  work PC is looked after from your Beam).
- **Apps on work PCs** (Settings → Apps): the work agent installs them for every user, as SYSTEM, without asking there:
  an .msi silently, a setup program with the app's switches (one without them is refused: it would wait for clicks no
  one sees), a program or a .zip into Program Files with a Start menu shortcut for everyone, winget for the machine.
  A work PC sees only the apps asked of it.
- **Services crashing** names the services ("8 unexpected service stops in 7 days: exacqVision Server (5), ..."), and
  the health's last 7 days list them (`health.events.services`).
- **Restart or shut down…** on the phone: the Android app's menu for a work PC has its own list (restart or shut down now
  or in a minute, sign out, lock, cancel).
- A work agent that reports an older version than the one in dist is told again (at most every 10 minutes): two agents
  that reconnected just as a new build was published stayed on the old one until their 6-hour check.

## 1.49.3 (2026-12-03): health in the log only when it changes

**Versions:** server 1.49.3; the work agent 1.3.4; the Windows app 1.38.0, the Android app 1.27.0 and Beam for Linux 1.9.0
unchanged.

- A work PC's health list goes into the server's log when a finding appears, goes or changes level, not when only its
  numbers move (a drive's free space changed every report: the same long line every 5 minutes).
- The work agent 1.3.4: a disk's drive letters from both of Windows' partition lists, merged; a disk with none says "no
  drive letter".

## 1.49.2 (2026-12-03): the disk behind the errors

**Versions:** server 1.49.2; the work agent 1.3.2 / 1.3.3; the Windows app 1.38.0, the Android app 1.27.0 and Beam for Linux
1.9.0 unchanged.

- A work PC's disk findings name the disk: its model, Windows' disk number and its drive letters ("WDC WD20PURZ (disk
  3: G:): 700 retried reads or controller errors in 7 days"), one finding per disk; a disk port's resets (the
  controller's) on their own. Status `health.disks[]` adds `number`, `letters`, `resets`, `badBlocks`; Device info shows
  them on the disk's line. (Agent 1.3.3) The drive letters also through Windows' older partition mapping when the newer
  one gives none.

## 1.49.1 (2026-12-03): Control from the phone; health tuned

**Versions:** server 1.49.1; the work agent 1.3.1; the Windows app 1.38.0, the Android app 1.27.0 and Beam for Linux 1.9.0
unchanged.

- **Control from the phone** opens a work PC (or a Linux computer) again: the app's viewer screen closed at once when the
  page moved to its VNC viewer (`#vnc=<id>&remote=<id>` now).
- **Health findings tuned** after the first real reports (a camera server: 8 problems at once): only the system drive's
  free space is a problem (another drive nearly full is worth a look: recording drives are kept full on purpose);
  SMART's prediction marks the disk whose model it names, else one finding for the PC; records below a warning (Windows'
  "this volume is healthy") aren't counted.
- A work PC's health is in the server's log with its words: a new problem's alert, and the whole list when it changes.

## 1.49.0 (2026-12-03): a work PC's health

**Versions:** server 1.49.0; the work agent 1.3.0; the Windows app 1.38.0, the Android app 1.27.0 and Beam for Linux 1.9.0
unchanged.

- **A work PC's health** (the work agent 1.3, read as SYSTEM with each status report): processor load, memory, every
  drive's free space, each disk's health (Windows' storage check, SMART's failure prediction, temperature, wear, hours,
  errors), a laptop battery's wear, the antivirus Windows knows, a restart waiting, and the last 7 days of hardware
  (WHEA), disk and service-crash records; then its findings (problems, warnings, worth a look). In the PC's Device info
  (Health) and on its Work PCs card (the worst finding). A new problem raises the `health` alert (the same switch as HW
  Blackbox's; "Health" in the inbox). Status `health`, feature `work-health`; the monitor feed has it too.
- The enrollment key's second look at Tailscale (1.48) asks Tailscale itself, past the client's cached answer (Light
  Beam's CI caught it refusing a machine tagged a moment before).
- The work agent: a pointer that draws nothing (an app's invisible one) is sent as Windows' arrow.

## 1.48.0 (2026-12-03): quiet PCs, a read-only feed, smoother work PC control

**Versions:** server 1.48.0; the work agent 1.2.0; the Windows app 1.38.0; the Android app 1.27.0; Beam for Linux 1.9.0
unchanged.

- **Which notifications a PC shows** (Windows app 1.38): All notifications, Only alerts (Beam's own and your apps'), or
  None, for each PC: in its Device info on any of your devices, on the PC itself (Settings → Notifications), or from the
  phone (Android 1.27: Settings → Devices → the PC). The PC follows at once. A server setting of the device:
  `PUT /api/devices/{id}/settings { "notifications": "all"|"alerts"|"none" }` (a trusted sign-in), feature
  `device-notifications`.
- **Read-only feeds** for a program that watches your PCs (a building or network monitor): Settings → Work PCs → New feed
  key… makes a key (shown once) that reads `GET /api/monitor` and nothing else: every device's state, its whole status
  (storage, battery, health findings, Windows), MACs, hostname, Tailscale name, address and state, 7 days of restarts
  and crashes, remote control sessions, and links that open it in Beam. Feature `monitor-feed`. `index.html#device=<id>`
  opens a device's Device info.
- **The alerts inbox speaks more ntfy:** sequence ids (`X-Sequence-ID`, `SID`, `?sid=`, JSON `sequence_id`, or
  `/notify/<key>/<id>`): an update replaces the alert; `PUT /notify/<key>/<id>/clear` marks it done, `DELETE` removes it.
  **`http` actions** become buttons: Beam's server sends the request when one is pressed on a trusted device, only to the
  machine the app posts from (`clear` marks the alert done when it's answered). Feature `inbox-sequence`.
- **The work agent 1.2:** control lags less (the viewer draws the pointer itself; frames come as they're ready, never
  more than two waiting; a big change goes softer, then sharp a second later; Sharp / Fast set the picture's quality);
  Windows' own records of its restarts, sign-ins and crashes in its history; its hostname. An enrollment key from a
  machine tagged a moment ago works the first time (Beam asks Tailscale again before refusing).
- Status `hostname` (the Windows app 1.38 and the work agent 1.2).

## 1.47.0 (2026-12-03): a work PC's files; Work PCs on the phone

**Versions:** server 1.47.0; the work agent 1.1.0; the Android app 1.26.0; the Windows app 1.37.0 and Beam for Linux 1.9.0
unchanged.

- **Files** on a work PC's card: its drives in the files window (as Shared folders shows a PC's folders): look around,
  search, preview, copy files here (they download as they arrive: a work PC has no conversation), and, for a work PC
  only, **Upload files…** (or drop them on the list), **New folder…**, **New text file…**, **Rename…** and **Delete…** (to
  its Recycle Bin). `POST /api/devices/{id}/files/put|mkdir|new|rename|delete`, `can.write`, feature `work-files`.
- **Work PCs on the phone** (Android 1.26): a Work PCs row opens their cards (the server's `#work` page): Files, Run a
  command, Restart or shut down…, its log, Details; Control opens the app's own viewer. A work PC's conversation shows
  on the phone once something came from it (files copied from it).
- **The work agent 1.0.2 / 1.1.0:** Tailscale's tray icon hidden once Tailscale runs unattended (its service keeps the PC
  connected; a Tailscale update's shortcut is removed again every 6 hours); the files above, as SYSTEM.
- The log's label for the agent's downloads ("work agent", was "undefined").

## 1.46.2 (2026-12-03): work PCs where the chat goes; the work agent 1.0.1

- The **Work PCs** row opens them in place of a conversation (like the Alerts list): a card per PC with its state, Windows,
  hardware and free space, and every action on it (Control, Remote Desktop, Run a command, Restart or shut down…, its log,
  Details). Settings → Work PCs keeps the keys and the Tailscale tag. A work agent's own icon (a server) and name.
- **The work agent 1.0.1** (updates itself from Beam): the PC's whole name (Windows' short name stops at 15 characters:
  an agent installed under it takes the whole one), and no board maker's placeholder ("To Be Filled By O.E.M.") in its
  hardware.

## 1.46.1 (2026-12-03): adding a work PC is one command

- **Add work PCs** makes one command for every PC (an administrator's PowerShell, or one line for ESET PROTECT's Run
  Command or a Command Prompt: `powershell -EncodedCommand …`, the same script). With Tailscale's auth key (optional,
  typed in the dialog and put only into the command, never sent to Beam) it installs Tailscale and joins your tailnet
  tagged; then it downloads the work agent from Beam and installs it with the enrollment key.
- `GET /install/work/BeamWork.exe`: the work agent without a sign-in (as Beam for Linux's app), only through https or a
  Tailscale address.

## 1.46.0 (2026-12-03): work PCs and Beam's work agent

**Versions:** server 1.46.0; the work agent 1.0.0 (new, `BeamWork.exe`); the Windows app 1.37.0, the Android app
1.25.0 (work PCs out of the conversations), Beam for Linux 1.9.0.

- **Work PCs:** PCs you look after that see nothing of your Beam. A sign-in from a machine tagged `tag:work` in
  Tailscale, made with a work enrollment key or a work pairing link, approved as a work PC, or a PC you make one in its
  Device info, is a work PC's: only its own reports and answers (403 `work` for everything else), only itself in the
  devices list, only what's sent to it alone, never trusted, never controls; no automatic sign-in from its machine; files
  back only to a device that asked for them. Settings → Work PCs: the PCs, **Add work PCs…** (enrollment keys: reusable,
  expiring, `tag:work` machines only unless made for any), Tailscale's tag. A Work PCs row under All devices.
- **Beam's work agent** (`work-agent/`, platform `work`): a Windows service (LocalSystem) installed with
  `BeamWork.exe install --server … --key …` (by hand or through ESET PROTECT). Control through the VNC relay at the
  sign-in and lock screens and over UAC prompts (an RFB server of its own following the input desktop; Ctrl+Alt+Del
  through SendSAS), restart / shut down / sign out / lock (`POST /api/devices/{id}/power`), commands as SYSTEM or as the
  signed-in user, its log, status (Windows, hardware, storage, network cards, Remote Desktop, start time), updates
  signed over `beam-work-update`.
- USING.md: "Work PCs", with the Tailscale rules and the ESET steps.

## 1.45.0 (2026-12-02): a phone's health

**Versions:** server 1.45.0; the Android app 1.24.0; the Windows app 1.37.0 and Beam for Linux 1.9.0 unchanged.

- **Phone health** (in a phone's Device info, on any of your devices): what HW Blackbox shows for a PC, for a phone. Its
  battery (level, charging and from what, how fast it's going down or up and the time left, temperature in °C and °F,
  health, charge cycles, what it holds when full), Android's heat step, battery saver and Doze, memory, Android's
  version and security update, the network (Wi-Fi signal, band, link speed, standard; mobile signal) and the data used
  since it started; how fast it goes down with the screen on and off. A chart of the last 24 hours: the battery's level, when it was charging and when the screen was on.
- **What's worth a look**, as with HW Blackbox: a hot battery, Android slowing the phone down for heat, a battery
  Android calls failing, a phone plugged in for 20 minutes without charging (a weak charger, a worn cable, a pad it isn't
  seated on), the battery going down with the screen off, weak Wi-Fi, low memory, an old security update. A problem
  (a hot or failing battery, heat slowdown, a charger that isn't charging) raises an alert on your other devices, under
  the alert switch for a device's health.
- **Apps used today** with Android's Usage access turned on for Beam (the phone's Beam: Settings → Phone health): how
  long each app was on screen today and the data it used. Which app uses the battery only Android itself knows: the
  phone's Settings → Battery → Battery usage.
- **Android 1.24:** sends its health every 5 minutes while Beam runs, and at once when it's plugged in or unplugged;
  Settings → **Phone health** turns it off (and takes it out of the device list) and opens Usage access. Two new
  permissions: Wi-Fi state (granted without asking: the signal and link speed) and usage stats (nothing until you turn
  Usage access on for Beam in Android's settings).

## 1.44.0 (2026-12-02): files into and out of a PC you control

**Versions:** server 1.44.0 (the web viewer); the Windows app 1.37.0; the Android app 1.23.0; Beam for Linux 1.9.0
unchanged.

- **Files both ways from any viewer, the phone too** (the bar's **Files**, the phone's ⋯): **Send files to <PC>…**
  picks files on this device and puts them on the PC's clipboard (press Ctrl+V where they go); **Get the files copied on
  <PC>** sends the files selected and copied (Ctrl+C) in its File Explorer to this device, where they show in Beam's
  conversation with that PC (folders zipped). Without the Windows app (a browser, the phone) the page uploads them
  itself, with that device's own sign-in; a drop works there too (files, not folders).
- **Android 1.23:** the remote control screen opens Android's file picker for **Send files to <PC>…**, and the session
  stays while the picker is in front (5 minutes at most; out of sight otherwise it still ends after 10 seconds).

- **Drag files onto the picture** (the Windows app's remote control window, Windows 1.37 on both PCs). Dropped on a
  File Explorer window (the tab in front) or the desktop, they're copied into that folder; dropped on an app, they go
  onto the PC's clipboard and the viewer says to press Ctrl+V there. Before, the window showed Copy for a file dragged
  over it and then did nothing.
- **Paste files you copied** with Clipboard on: Ctrl+V in the viewer sends the files your File Explorer copied, and
  they're pasted where the PC's cursor is, as with Remote Desktop. A paste that takes longer than 2 seconds lets the
  keys go on and pastes once the files are there (if nothing was pressed since); the same files again send nothing.
- **How they travel:** as Beam files from the viewer's device to the PC (resumable, SHA-256 checked, folders zipped and
  unpacked again), with a line over the picture (progress, **Cancel**). The PC takes only files from the device
  controlling it, saves them quietly into a folder of Beam's own first (no pop-up), never replaces a file of the same
  name, and refuses a folder whose .zip would reach outside it.

## Windows 1.36.1 + Android 1.22.1 (2026-12-02): remote control from a phone on Wi-Fi

**Versions:** the Windows app 1.36.1; the Android app 1.22.1; server 1.43.0 and Beam for Linux 1.9.0 unchanged.

- **Android 1.22.1: the phone's Wi-Fi stays awake while it controls a PC.** A phone's Wi-Fi dozes between packets to
  save power, and the access point holds what comes for it until it wakes: on the same network as the PC, round trips
  went anywhere from 1 to 900 ms, Tailscale gave up on the direct path for its relay, and the session failed. While
  the viewer is on screen, Beam now asks Android for its low-latency Wi-Fi mode (a Wi-Fi lock, let go as soon as the
  viewer is out of sight). It needs Android's `WAKE_LOCK` permission, a normal one: nothing is asked.
- **Windows 1.36.1: a bad session no longer slows the next one's start.** The first picture starts a little under the
  network this viewer had last time; that was the session's last estimate, so a session that ended on a failing
  network (30 kbps) made the next start at 300 kbps. It's now the session's best estimate.

## 1.43.0 (2026-12-01): the PC's sound in remote control; the Android app catches up

**Versions:** server 1.43.0 (the web viewer); the Windows app 1.36.0; the Android app 1.22.0; Beam for Linux 1.9.0
unchanged.

- **The PC's sound in remote control (Windows 1.36, web viewer).** Picture → "Sound from <PC>" (off by default): the
  PC reads what its speakers play and sends it on the same connection, Opus in stereo at up to 128 kbps.
- **Android 1.22.** A PC that's on while its Beam app isn't shows an amber dot and "On, nobody signed in" / "On, Beam
  not running" (Remote Desktop first, no Wake), as the web app does since 1.42.1; Settings → Alerts has the switch for
  "HW Blackbox finds a problem on a PC"; uploads carry their SHA-256 and downloads are checked against the server's
  (since server 1.40), each sent or fetched again once when the bytes don't match.
- **Windows 1.36: the start line in beam.log** says how many windows were open, to find why the capture sometimes takes
  0.4 s longer.

## 1.42.2 (2026-12-01): a program's new version; an address check in linear time

**Versions:** server 1.42.2; the Windows app 1.35.2; the Android app 1.21.2 and Beam for Linux 1.9.0 unchanged.

- **Windows 1.35.2: a program that updates itself shows its new version.** `beam collect <PC> processes` (and
  `services`) read each program file's version once and kept it for as long as Beam ran, so an app that updated
  itself in place still showed the version from before. It's read again whenever the file's time or size changes.
- **Server: an address's IPv6 zone is cut in linear time.** The check of a connection's address dropped a zone
  (`%eth0`) with a pattern that could take long on a string of many `%` before a line break (code scanning). The same
  answer for every input, now with `indexOf`.

## 1.42.1 (2026-11-25): a PC that's on while Beam isn't

**Versions:** server 1.42.1 (the web app); the Windows app 1.35.1, the Android app 1.21.2 and Beam for Linux 1.9.0
unchanged.

- **"On, nobody signed in" instead of "Last seen":** a PC that's on while its Beam app isn't running (after a restart,
  before anyone signs in: the app starts at sign-in) gets an amber dot and says so. For the PC Beam's server runs on,
  the server knows it from Windows' own records (since when it's been up, and whether anyone has signed in since,
  looked at again every 2 minutes); for the others, when Tailscale still sees them (after 4 minutes, as before).
- **Its menu offers Remote Desktop first** (Windows' own: it signs in from the sign-in screen, then Beam starts there),
  and no Wake (it's on). The Android app shows it with its next build.

## Windows 1.35.1 (2026-11-25): log folders found on a busy PC

**Versions:** Windows app 1.35.1; server 1.42.0, Android app 1.21.2, Beam for Linux 1.9.0 (all unchanged).

- **Programs' log folders found by themselves on a busy PC:** the search had 4 seconds for ProgramData, Program Files
  and AppData together and kept what it had found by then, so on a PC working hard it could stop partway (one stopped at
  "ESET" in ProgramData and missed HW Blackbox's logs) and say nothing. It now runs in the background at low priority
  (two minutes at most), the first request waits for it, and a folder found before stays while it's still there.
  beam.log says what it found; `folders` says `searching` while a new search runs, and a folder not found yet says
  Beam is still looking.

## 1.42.0 (2026-11-23): collecting, round two

**Versions:** server 1.42.0, the Windows app 1.35.0, Beam for Linux 1.9.0 (the `beam` command); the Android app 1.21.2
unchanged. The new kinds and options need the Windows app 1.35 on the PC asked.

- **`processes --sample 30s`:** each process's CPU over that time, as a share of one core (60 s at most), with its
  parent, threads, private memory and working set, its exe's version and, for Chromium and Electron programs, which
  kind of process it is (`--type=gpu-process`). Command lines: only their flags, never their values, unless "Whole
  command lines of running programs" is ticked in Log folders… at that PC (off by default: they can hold passwords).
- **`pull "<folder>/<path>"`:** a whole file from a log folder, here, in 2 MB pieces, checked against its SHA-256
  (512 MB at most).
- **`file` picks lines at the PC:** `--grep <regex>`, `--since 2h` (lines that start with a time, and the ones under
  them), `--after <byte>` (only what was written since; it says where to go on from, and starts over if the file was
  rotated), `--max <lines>`, and a `.gz` unpacked.
- **`counters`:** Windows' performance counters, read twice a few seconds apart: any path like
  `"\Memory\Available MBytes"`, or `gpu` (GPU memory and engine use per process), `memory`, `cpu`.
- **`services`** show their exe and its version; **every answer** says the PC's offset from UTC (`--utc` shows the times
  in UTC); **`beam status`** says the command's own version, apart from the server's.
- **Log folders… at the PC:** each chosen folder can be limited to some files (`*.log; *.log.1`); the others can't be
  listed, read or pulled.
- **Fixed:** a PC (or phone) whose connection to Beam came back just as a big file to it began saved it only once it
  was whole, not while it arrived: a device that connects now hears of the files already on their way to it.

## 1.41.2 (2026-11-23): logs found by themselves, folders anywhere in AppData

**Versions:** server 1.41.2 (the web app), the Windows app 1.34.0; the Android app 1.21.2 and Beam for Linux 1.8.0
unchanged.

- **Log folders found by themselves:** with "Let approved devices collect logs" on, Windows' own log folders (Logs,
  setup's Panther, crash reports) and every program's folder named "log" or "logs" (up to three folders down in
  ProgramData, Program Files and AppData; not in apps' packages, temp files, caches or browsers' profiles) can be read
  too, each named for where it is ("exacqVision Server logs"). Log folders… has the switch (on by default); Windows'
  event logs were always included.
- **Picking a folder:** Log folders… and Shared folders… use Windows' own folder picker, with an address bar where a
  path like `%APPDATA%\edvrclient` can be typed or pasted, and hidden folders such as AppData shown.
- **Shared folders inside AppData, ProgramData, Program Files or Windows** can be shared now (those folders themselves
  still can't, nor a whole drive, your whole user folder, or Beam's own folders, where its sign-in is).
- **The sidebar's header:** with Beam Family's heart and Sites' globe both there, the buttons covered the connection
  dot; the dot sits on the logo's corner now, and the buttons are a little narrower on wide screens.

## 1.41.1 (2026-11-23): set it all up in the app

**Versions:** server 1.41.1 (the web app), the Windows app 1.33.0; the Android app 1.21.2 and Beam for Linux 1.8.0
unchanged.

- **Settings → Security → "Logs and Claude Code"** in the Windows app's window, on each PC: "Let approved devices
  collect logs" and Log folders… (moved here), and **the beam command for Claude Code: Set up**. One click installs it
  from your Beam (checked against its SHA-256 and your update key), signs it in as its own approved device ("<PC>
  (beam command)": no password or code), puts it on your PATH, and, if you like, adds a short note to
  Claude Code's own CLAUDE.md saying how a session uses it. Needs Node.js 20 or later. Beam keeps it up to date with its builds; Remove
  takes all of it away again (its device too).
- **Fixed (Windows 1.31–1.32):** a big file saved while it was still arriving could be thrown away at the very end, as
  if the server had refused it, when it became its item in the moment between two of the app's checks (the app now
  asks in the order that can't miss it).

## 1.41.0 (2026-11-23): collect logs from a PC (read only)

**Versions:** server 1.41.0, the Windows app 1.32.0, Beam for Linux 1.8.0 (the `beam` command); the Android app 1.21.2
unchanged.

- **`beam collect <PC> …`** reads from another of your PCs, read only: Windows' event logs (`events --log System
  --since 2h --level error`), the files in log folders chosen at that PC (`folders`, `files`, `file "<folder>/<path>"
  --tail 200`), what runs (`processes`, `services`), `system`, and its Beam log (`beam-log`). For you, or a script or
  an AI assistant on your computer that needs a program's log from the PC it runs on. Never code, nothing changed.
- **Off on every PC until turned on there:** Settings → This PC → "Let approved devices collect logs" (Beam asks at
  that PC), and Log folders… for the folders whose files may be read (never a whole drive, your whole user folder,
  Windows' or all apps' own folders, or Beam's own; inside one: no hidden files, nothing starting with ".", no links
  followed). Only approved, lasting sign-ins may ask; the server keeps nothing and logs only who collected what kind.
  Device info says whether a PC allows it.

## 1.40.0 (2026-11-23): a SHA-256 for every file

**Versions:** server 1.40.0, the Windows app 1.31.0, Beam for Linux 1.7.0; the Android app 1.21.2 unchanged.

- **The server keeps every upload's SHA-256** as its bytes arrive (no second read of the file), and the file's item has
  it. A sender can give its own (`sha256` when the upload starts, or on a `PUT`): if the bytes that reached the server
  aren't those, the upload is refused (`422`, code `checksum`) and never becomes an item. The Windows app and the
  `beam` command send theirs (read from the file beside the upload) and send the file again once if it's refused.
- **Downloads are checked:** `GET /api/file` says the file's SHA-256 (`Repr-Digest`). The Windows app and `beam` check
  what they saved against it, and download again once if it isn't the same; a file saved while it still arrives is
  checked against its item once it is one. The Windows app's log says "SHA-256 checked" for each saved file.
- Not yet: the Android app (its next build), and browsers (their downloads go to the browser's own folder; the server
  still keeps the SHA-256 of what a browser sends).

## 1.39.0 (2026-11-22): Control wakes a sleeping PC; alerts for HW Blackbox's problems

**Versions:** server 1.39.0; the Windows app 1.30.0, the Android app 1.21.2 and Beam for Linux 1.6.0 unchanged.

- **Control on a PC that isn't connected** and that Beam can wake (Wake-on-LAN: its Beam app has told Beam its
  network cards) sends the wake-up signal itself, says so, and connects once the PC is back (3 minutes at most;
  Cancel stops waiting). A PC that doesn't come in time, or a wake that couldn't be sent, says why.
- **Health alerts:** on a PC that runs HW Blackbox, a new "Problem" among its findings raises a Beam alert (on every
  device, in Alerts and through ntfy) with the finding's title and summary. The same finding alerts again only once it
  has been gone 6 hours; findings a PC already showed before this release aren't alerted. Settings → Alerts → "HW
  Blackbox finds a problem on a PC" turns it off (`alerts.health`); the log says only how many, not the words.

## 1.38.1 (2026-11-22): fixes: sign-in codes, a new browser's unread count, the phone's header at large text

**Versions:** server 1.38.1, Android app 1.21.2; the Windows app 1.30.0 and Beam for Linux 1.6.0 unchanged.

- **Sign-in codes:** every character is now equally likely (`crypto.randomInt`; before, 8 of the 31 characters came
  slightly more often: code scanning alert #17).
- **A browser signed in for the first time** no longer counts what was already in All devices as unread (on a
  phone's layout it stayed unread until All devices was opened).
- **Android at large text sizes:** the header's second line ("Online") has room under it instead of touching the
  messages; at normal sizes nothing moves.
- **Android:** signing out while a download was just finishing could stop the app (a copy of the running transfers that
  could fail when the last one ended at that moment); the same kind of copy fixed in five other places.

## 1.38.0 (2026-11-22): Remote Desktop, explained; losses in remote control's details

**Versions:** server 1.38.0, Windows app 1.30.0; the Android app 1.21.1 and Beam for Linux 1.6.0 unchanged.

- **Control or Remote Desktop:** each has a line under it in a device's menu. Control shows the PC's screen as it is
  and signs nobody out; Remote Desktop is Windows' own: it signs in to a session of its own and the PC's screen locks.
- **What decides Remote Desktop's speed:** a PC's Device info shows how its Remote Desktop picture is set up there
  (the graphics card, H.264/AVC 444, hardware encoding, the frame-rate limit) and where each is set. Beam only reads
  them.
- **A better Remote Desktop file** from a browser: it reconnects by itself after a blip, follows the window's size,
  detects the network and shares the clipboard.
- **Losses in remote control's details:** the packets lost on the way, how many forward error correction repaired,
  how many were sent again, and whether the picture froze, since the connection started.

## 1.37.0 (2026-11-22): remote control starts sooner and keeps big changes quick

**Versions:** server 1.37.0 (the viewer), Windows app 1.29.0; the Android app 1.21.1 and Beam for Linux 1.6.0 unchanged.

- **A picture at once:** right after the two sides are connected and checked, the PC sends a still of its screen, shown
  until the live picture arrives (that took about 0.6 s more: half of a start). The details' start line shows it.
  Never for keyboard-and-mouse sessions, never while the PC is locked or shows a security prompt.
- **Big changes stay quick in Auto:** while the screen is busy (scrolling, a video), Auto keeps treating the picture
  as a screen and only raises the frame rate; a window opening during that took about three times as long before.
- **A higher bandwidth floor:** on a fast link the picture may use up to 30 Mbps on the same network (was 12) and up
  to 40 across the internet (half the speed tests' link; was 20), so a big change leaves sooner. A still screen sends
  no more for it. A data limit you set still applies.

## Android 1.21.1 (2026-11-22): LocalCast's page opens on the phone

**Versions:** the Android app 1.21.1; the server (1.36.0), the Windows app (1.28.0) and Beam for Linux unchanged.

- **The Weather screen** said "net::ERR_CLEARTEXT_NOT_PERMITTED": the app allows only https to Tailscale's `*.ts.net`
  names, and LocalCast's page is plain http on the tailnet. It now opens LocalCast by the PC's short tailnet name (the
  same PC), and the WebView's own error page no longer shows behind Beam's message when a page doesn't answer.

## 1.36.0 (2026-11-21): the weather from LocalCast

**Versions:** server 1.36.0, Windows app 1.28.0, Android app 1.21.0; Beam for Linux 1.6.0 and Beam Family unchanged.

- **A Weather row** under Alerts on every device, from LocalCast (a forecaster that
  runs on one of your PCs and serves its page on your tailnet): the temperature now, today's high and low and chance of
  rain, its warnings first (in °F when its page shows imperial). Tapping it opens LocalCast's own page: in a window of
  its own in the Windows app, on a screen of its own on the phone, in a new tab in a browser. Beam finds it among your
  Sites (a site titled LocalCast); Settings → Server → Weather says where it comes from, takes another address, or turns
  it off; `BEAM_WEATHER_URL` sets it on the server. Beam only reads LocalCast's page data; nothing of Beam's goes to it.

## 1.35.2 (2026-11-21): fixes from a review; Notes from Windows' Send to; the phone's Alerts row

**Versions:** server 1.35.2, Windows app 1.27.2, Android app 1.20.2; Beam for Linux 1.6.0 and Beam Family's server
unchanged (its text sizes are named as Beam's).

- **The server no longer stops a minute after a machine is refused automatic sign-in twice** (a log line about the
  refusals was missing its words and threw; the supervisor restarted Beam).
- **One Beam per data folder:** a second `node server.js` on a data folder already in use stops at once, before it
  touches anything (it used to cut an upload in progress short and lose a one-shot upload's file before it noticed
  the port was taken). `pair`, `export`, `backup` and `stop` wait for a busy Beam on that folder instead of deciding
  none is running.
- **A file queued while offline and then cancelled stays cancelled** (it was sent after the next reload of the web
  app), and one retried after a failure is sent once.
- **An upload finished just as Beam stopped is kept:** its item is saved before its upload record goes.
- **Updates of the Windows app go one PC at a time even when the first PC goes away:** another PC is picked when it
  has been offline 5 minutes (it held every other PC until it came back), a PC in a remote control session isn't
  picked first (its app waits for the session to end), and a PC that already runs the build counts as the first.
  The waiting app says so once in its log, not every 30 seconds.
- **Beam's own alerts carry a title** in the Alerts list (Low battery, Server disk, Power loss, Setup check…), and
  the setup check's alert says what is wrong first.
- **Windows: Notes in the Send to picker** (Explorer's Send to, the hotkey, a dragged file) and in Explorer's
  Send to > Beam folder, and under the tray's Send clipboard to.
- **Android:**
  - an upload whose file can't be read any more (deleted or moved before it was read, a cloud file its app can't
    supply, a removed card) stops at once with "Can't read this file any more", and the next upload goes. It said
    "Connection lost, retrying..." for about ten minutes and held every upload behind it.
  - a long text whose whole words can't be fetched waits for the next sync; it was copied and notified cut at 16 KB.
  - one sound for a burst of items: seven at once turned on Android 16's "Notification cooldown", and an urgent
    alert right after was quiet.
  - an Alerts row on the main list, with how many came since the phone last looked, as on the web and Windows.
  - Settings > Alerts has every switch the server has (Tailscale sign-in, power loss, the setup check, a Pi's
    hardware, the server was down); it had three.
  - a photo from the system photo picker is named from when it was taken ("IMG 2026-11-21 16.39.05.jpg"), not by
    its number in the picker ("23.jpg").
- **The web app:** thin scrollbars in the look's colours (the Windows app's window showed Windows' classic ones);
  Settings' list of pages fits the Windows app's default window; the message box says just "Message…" when its whole
  placeholder would wrap (a phone) and is sized right after a first sign-in; a conversation opens at its newest message
  while its pictures load (one could stop a few pictures short); Settings > Shortcuts lines its descriptions up; an app's
  row in Settings > Alerts is no longer indented; a HW Blackbox problem has a red icon (a warning stays yellow); the
  Alerts page has one way to close it.
- **Tests:** two servers on one data folder, a second refused automatic sign-in, an outbox upload cancelled and
  reloaded, the phone's unreadable upload, Notes from Windows. `windows-files` no longer assumes %TEMP% is in
  AppData, and `windows-stream-modes` counts connections after the app's start settles. The first open's size
  budget was raised on purpose (195 KB compressed), and the release run includes both benchmarks.

## 1.35.1 (2026-11-20): HW Blackbox's report in the power-loss alert; steadier tests

**Versions:** server 1.35.1, Windows app 1.27.1; the Android app 1.20.1, Beam for Linux 1.6.0 and Beam Family
unchanged.

- **A power loss's alert says what HW Blackbox saw:** on a PC that runs HW Blackbox, the alert ends with the last
  reading before the PC went down and the power supply's last voltages. While the PC's Beam app is running, the alert
  waits up to 5 minutes for that report; when nobody has signed in yet, the alert goes at once and the report follows
  as a second, shorter one. The Windows app looks for HW Blackbox every minute after it starts until its dashboard
  answers, so the report comes within a minute or two.
- **A file still arriving goes on right after a blip:** the Windows app, saving a big file while its sender is still
  sending, wakes its download when its connection to Beam is back, instead of waiting out a 15-second pause.
- **Apps:** an install answered at the PC while the request came again (after a reconnect) no longer asks a second
  time, and an app found or installed just as the PC reconnected keeps its state on the Apps page.
- **Tailscale's identity check is asked once more** when tailscaled doesn't answer, and a miss is kept 5 seconds
  instead of a minute (it held back automatic sign-in from that device meanwhile).
- **`node server.js stop` waits for a busy Beam:** 2 seconds, then 8 and 20 while something listens on its port.
- **Tests:** the web runner starts a new browser when the one it had went away (and runs that test once more), instead
  of failing every test after it.

## Dependencies (2026-11-18), after 1.35.0

**Versions:** unchanged (server 1.35.0, Windows app 1.27.0, Android app 1.20.1, Beam for Linux 1.6.0); no new release.

- node-datachannel 0.33.6 (Beam Family's direct connections) and eslint 10.15.0, which brings minimatch 11.0.9 (past
  GHSA-g3hv-75wg-m249; a development dependency only). Dependabot's pull request #4 asked for both.
- This repository's Dependabot (`.github/dependabot.yml`: the actions and the npm packages, once a month) and the
  README's screenshot near the top stay.

## 1.35.0 (2026-11-17): HW Blackbox on a PC's page; no second copy of an app

**Versions:** server 1.35.0, Windows app 1.27.0; the Android app 1.20.1, Beam for Linux 1.6.0 and Beam Family
unchanged.

- **HW Blackbox on a PC's page:** where a PC runs [HW Blackbox](https://github.com/jamesccupps/HW-Blackbox) (a
  hardware monitor for Windows), its Beam app reads HW Blackbox's dashboard on that PC (read only, at most every 10
  minutes) and the PC's Device info shows what its Diagnose found: the findings that aren't fine, most serious first,
  and the last time the PC went off without shutting down, with the power supply's last readings before it. On that PC
  itself, a link opens HW Blackbox. The server's log gets its version and counts, never the findings' words.
- **No second copy of an app:** before installing an app from Settings → Apps, a PC looks for one it has already,
  installed some other way (Windows' Installed apps by name, App Paths, a folder of that name in its Programs folder).
  Then nothing is installed and nobody there is asked; the Apps page says "already on it, not from Beam", and Beam never
  updates or uninstalls that one. Before, Beam put its own beside it ("Slate (Beam)" next to Slate), with a second
  Start menu entry. Where that already happened, the Apps page now says the app is also installed outside Beam (and
  Uninstall removes only Beam's copy).
- **A setup program inside a .zip:** a release that ships as a .zip with a setup program at its top (HW Blackbox's
  `Setup.exe`) is installed by running that program (Windows asks for administrator rights at the PC), not unpacked as
  the app.

## 1.34.1 (2026-11-15): fixes from an outside review

**Versions:** server 1.34.1 (and Beam Family), Windows app 1.26.2, Android app 1.20.1; Beam for Linux 1.6.0 unchanged.

- **A sign-in for this session only stays one:** a browser signed in with "Remember me" off could trade its
  sign-in for one that lasted. A sign-in made from a session-only one is now session-only too.
- **Pictures that say they're huge:** Beam Family refuses previews and profile pictures whose header says more than
  2048 pixels a side, as Beam already did for thumbnails (a small file like that takes hundreds of MB to draw). The
  Sites list keeps a site's icon only when it's at most 512 pixels a side and comes from the site's own machine, and
  the Android app draws site icons at the size it shows them, without holding up the list.
- **While another device controls a PC (Windows):** "Let Beam install apps" and the question's "Always allow" can't
  be turned on until that session ends, as with commands. A keyboard-and-mouse banner hidden by the other device's own
  click is hidden for that session only; hidden with the PC's own mouse or keyboard, it stays hidden as before.
- **Windows app:** it no longer follows redirects from the server, looks for Tailscale in Program Files before the
  PATH, and ignores an item whose id isn't one.
- **Building:** docs/BUILDING.md says what the two signing keys can do and where to keep them.
- **Tests:** Beam Family's direct-connection tests skip, saying why, where there's no network address.

## Windows 1.26.1 (2026-11-15): out of a game that holds the mouse

**Versions:** Windows app 1.26.1; server 1.34.0, Android app 1.20.0, Beam for Linux 1.6.0 (all unchanged).

- **Remote control gets out of a game:** a game playing in a window (Minecraft, for one) keeps the mouse inside its
  window, and Windows kept the viewer's taps and clicks in there too, so nothing outside the game could be reached
  (the taskbar, another window). A tap or click outside the game's window now lands where it was aimed: that window
  comes to the front and the game lets go of the mouse, as with a touch screen. Inside the game's window everything
  still goes to the game.

## 1.34.0 (2026-11-14): Notes

**Versions:** server 1.34.0, Android app 1.20.0 (the Windows app and Beam for Linux are unchanged).

- **Notes:** a conversation with yourself under All devices, for anything to keep for later: write, paste or drop
  text, links, pictures and files there. A note is a message to the device it was sent from, so every device shows
  every note and none of them buzzes or acts on one; the server keeps notes until they're deleted (the clean-ups
  skip them, as they skip pinned items) and never pushes them to ntfy. A note's menu has Done (it's struck
  through), Edit, Send to… and Delete; every other message has Save to Notes. On Android the share sheet and the
  clipboard tile can save to Notes; so can `beam send --to notes "…"` and the target name `notes` in the API.
  `note` and `done` on items, `PATCH /api/items/{id} {"done"}`, feature `notes` (docs/API.md, "Conversations").
- **Fixed:** in the web app, the Alerts or Phone row going away from the sidebar could leave the next row with
  nowhere to go (an error, and a sidebar drawn only partly).

## 1.33.0 (2026-11-10): Alerts from your other programs

**Versions:** server 1.33.0, Windows app 1.26.0, Android app 1.19.0.

- **The alerts inbox:** your other programs send their alerts to Beam the way they'd send them to ntfy (JSON to
  `<Beam>/notify/`, text and headers to `<Beam>/notify/<key>`, `…/trigger` by GET, an access token), or as any webhook's
  JSON; each program gets its own key in Settings → Alerts (shown once, kept hashed, it sends alerts and nothing else).
  They show up under Alerts (a row in the sidebar, in place of a conversation; the Android app's menu) with Beam's own
  alerts: newest first, a chip per program, title (with its tags' emojis), text, Open and its link buttons, High and
  Urgent marked. Priority 3 and up pops up on every device (Windows' notifications, Android's, the browser's), 1-2
  are only listed, and a program can be muted or snoozed. Approved devices only; never an alert's words in a log.
  `/notify`, `/api/inbox`, `/api/inbox/senders`, `/api/inbox/alerts`, the `inbox` events (docs/API.md "The alerts
  inbox"). The emoji names are gemoji's (MIT, Copyright (c) 2019 GitHub, Inc.: `lib/emoji.js`).

## 1.32.0 (2026-11-07): Commands on a PC

**Versions:** server 1.32.0, Windows app 1.25.0, Android app 1.18.0.

- **Commands on a PC:** Device info → Run a command (the web app, the Windows app's window, the Android app): a
  PowerShell or Command Prompt command on one of your PCs, its output (errors in their own colour) while it runs, Stop
  (the whole process tree), the exit code, Copy, recent commands kept in that browser. Only the devices that may
  control that PC can, and only once "Allow commands too" is on at that PC (its tray menu or Settings → Security);
  turning remote control off turns it off too. It runs as the PC's signed-in user in a hidden window, never as
  administrator; PowerShell gets the command on its input (never on its command line). The logs say who ran one and
  how it ended, never the command or its output. `POST /api/devices/{id}/commands` (answered with an event stream),
  `GET /api/commands/{run}`, `POST /api/commands/{run}/stop`, status `commands` (docs/API.md "Commands on a PC").

## 1.31.0 (2026-11-06): Sites

**Versions:** server 1.31.0, Windows app 1.24.0, Android app 1.17.0.

- **Sites:** the web pages your machines serve over Tailscale, in one list on every device: the globe at the top of
  the web app (and the Windows app's window), Sites in the Android app's menu. Each PC's Beam app finds the pages that
  PC serves to the tailnet (programs listening on every address or the Tailscale one, on the ports web pages use,
  whose front page is a web page), listed at its Tailscale name. Pages on machines without the Windows app are added
  by address. When the list opens, the server checks each one: whether it answers (with the reason when it doesn't),
  its title and its icon. A site can be renamed; a found one hidden, an added one removed. Approved devices only.
  `GET/POST /api/sites`, `PATCH/DELETE /api/sites/{id}`, `POST /api/sites/check`, the `sites` event, status `sites`
  (docs/API.md "Sites").

## 1.30.2 (2026-11-06): a review's last rounds, Beam for Linux, speed, polish and CI

**Versions:** server 1.30.2 (Beam Family with it), Windows app 1.23.1, Android app 1.16.1, Beam for Linux 1.6.0.

- **Beam for Linux:** a big file being saved no longer holds the agent up (it went offline for minutes, and what came
  meanwhile was lost); a file too big for the disk waits instead of filling it; an update must run on that computer's
  Node.js before it takes over, and one that keeps stopping goes back to the version before (and is never taken again);
  Wake-on-LAN is relayed once per device in 30 seconds; notifications show `<`, `&` and backslashes and work in any
  locale; remote control's screen sharing starts once however many ask, and stops when a session ends while starting;
  the log is readable by its own account only; an ARMv6 Pi gets a clear message from the installer.
- **Speed:** finding an item by id no longer scans the list (acks and deletes of many at once were slow on a big Beam);
  an ack of many writes one log line; in the web app many removals draw once, and Select all in a big gallery is quick;
  a very long text shows its start in the conversation and the whole in a window of its own; the Windows app's folder
  scans, settings saves and helper checks no longer run on its window's thread; the Android conversation reuses the rows
  that didn't change during a transfer.
- **Sent once:** a text whose answer was lost on the way and was sent again is the same message (web, Android, Beam
  Family).
- **Storage:** a forwarded file counts once; uploads still arriving are counted against the disk; an upload of unknown
  length stops at the room there is; a full storage limit says what holds it ("800 KB waits for Shelf PC"); an upload
  finished just before Beam stopped is kept; a log that can't be rotated (a viewer holds it) no longer grows without end.
- **Windows:** notifications wait 2 seconds at most; a file that can't be moved into place at once (an antivirus
  holding it, a name taken) tries again; "Save as" replaces in one step; leftovers of files to send are cleared after a
  day; a sent screenshot gets its thumbnail; text boxes, the send picker and the keyboard-and-mouse arrangement work with
  a screen reader and the keyboard.
- **Apps:** a GitHub app's chosen file is found again in a release whose file names carry the new version.
- **Beam Family:** search for short words is quick; the downloads panel no longer loses a click on Stop; text sizes
  follow the browser's setting, with a Text size choice in Appearance.
- **CI:** actions pinned to commits (kept current by Dependabot), read-only permissions, `npm audit` of what ships, the
  Linux installer test required, and Beam for Linux tested on Node.js 20 and 22; the Gradle wrapper's download checked
  against its published checksum.

## Android 1.16.0 (2026-11-06): a review's fixes, the Android app

**Versions:** Android app 1.16.0; server 1.30.1, Windows app 1.23.0, Beam for Linux 1.5.1 (all unchanged).

- **Only approved devices make the phone act by itself:** texts are copied and files downloaded automatically only
  from approved devices (the others still notify, with Copy and Download). Restore settings lists only approved phones'
  backups, and never points the Quick Settings tile or automatic copying at a device that isn't approved.
- **Sending files:** Cancel and pause work while a file is still being prepared (it went anyway). A file is measured
  itself, not by the size its app lists (an edited photo went cut short), and one that turns out longer than it said
  goes again, whole. A shared file that has to wait for a connection is kept by Beam when there's room, so the retry no
  longer fails with "Beam no longer has access to that file".
- **"Wi-Fi only" follows the network:** an automatic download pauses on mobile data and carries on on Wi-Fi (also
  behind Tailscale, where the network doesn't seem to change); one restarted after Beam was stopped waits too.
- **Smaller:** a picture preview from the server can't crash the app however large it says it is; dropped or pasted
  `file://` links are refused, like shared ones; the update screen never starts a second install when it's turned or
  made again; the alarm volume comes back if Beam stopped while ringing; another device's accent change no longer ends
  a remote control session or reloads Shared folders, which isn't kept as a recent-apps snapshot; the viewer pages'
  sign-ins are kept sealed; a full phone is reported as such, not as a connection problem.

## 1.30.1 (2026-11-05): a review's fixes, the Windows app

**Versions:** server 1.30.1, Windows app 1.23.0, Android app 1.15.0, Beam for Linux 1.5.1 (unchanged).

- **Only approved devices make a PC act by itself:** copying a text, opening a link and saving a file automatically
  happen only for this PC's own items or an approved device's (the others still show their notification, with Copy and
  Save). Restore settings lists only approved PCs and never takes another PC's folders. On the server, a sign-in that
  isn't approved can change only its own messages and can't delete everything.
- **Receiving:** a long text whose full copy can't be fetched is never copied as its cut-off preview; an automatic save
  needs room on the drive; a save that fails on the PC isn't reported to the sender as delivered; a saved file is on the
  disk before it's renamed.
- **Outbox:** an entry whose upload a restart interrupted is sent once (it went twice) and then moved to Sent.
- **Apps:** an app never takes over another program's folder of the same name ("Python" goes to "Python (Beam)"), and
  an uninstall removes only the files Beam put there.
- **Remote control and KVM:** "Answer Windows' prompts (UAC)" says what it costs (any program on the PC could answer
  them) and Device info shows the PCs where it's on; the keyboard and mouse link no longer reads a big clipboard at
  every crossing; "Allow remote control" lists only devices that can control a PC and ticks only approved ones.
- **Smaller:** previews only from pictures up to 100 megapixels; names Windows treats as devices are renamed and long
  names keep their extension; shared folders are judged by where they really are (links, subst and network drives); the
  delay probe can't take Beam down; Device info → Beam log → Save works in the app's window; the elevated input-helper
  setup writes only its own result file.

## 1.30.0 (2026-11-05): a review's fixes, server, web app and Beam Family

**Versions:** server 1.30.0 (Beam Family with it; its database moves to version 7), Windows app 1.22.1, Android app
1.15.0, Beam for Linux 1.5.1 (unchanged).

- **Sign-in and trust:** a sign-in that isn't approved can no longer take the id of a device that already has a sign-in
  (approving that device used to approve both); the approval switch says when a device has more than one sign-in.
  Automatic (Tailscale) sign-ins are limited per machine and check the request's own Host header too; a removed or
  unapproved device's pairing links stop working; Wake-on-LAN only for PCs whose Beam app proves itself, a few a minute;
  the setup check and turning down a sign-in need an approved, lasting sign-in.
- **No more stalls from long names or messages:** trimming is linear (a name or message with a very long run of dots,
  spaces or blank lines held the server for seconds).
- **Data:** a move stays paused for as long as its copy runs; a failed import leaves a marker so the server doesn't
  start on half a data folder; static files only by their names on disk; an edited long text isn't served from an old
  copy; thumbnails bigger than 2048 px a side are refused.
- **Web app:** a link that asks to paste shows the paste preview first; a share shows what it holds before you choose
  where it goes; a file queued offline is kept until its upload finishes; messages show above open dialogs; dangerous
  confirmations start on Cancel.
- **Beam Family:** sign-in limits apply before a request's body is read; browser notifications stop when the sign-in
  that turned them on ends (each browser registers again when Family is next opened there); an invite stops working when
  the admin who made it is turned off or made a member.
- **Packaging:** `.dockerignore` keeps backups and Family's data out of images.

## 1.29.5 (2026-11-05): where things stand

**Versions:** server 1.29.5, Windows app 1.22.1, Android app 1.15.0, Beam for Linux 1.5.1.

- **Server:** the web app (chat, files of any size, the gallery, shared folders, Settings), sign-ins (Tailscale,
  pairing links, approvals, a password), each device's status, history and alerts, app updates one PC at a time,
  remote control's signalling and the relay for Linux computers, daily backups. **Beam Family** runs beside it.
- **Windows app:** the tray, hotkeys, Send to, Windows' own notifications with Reply, transfers that carry on after a
  blip, remote control of the PC (and, once set up on that PC, of its administrator windows and Windows' prompts), the
  keyboard and mouse shared across PCs, shared folders, apps installed on every PC.
- **Android app:** the share sheet, the phone's notifications on your PCs, ringing, remote control of a PC from the
  phone, shared folders, the home-screen widget.
- **Beam for Linux:** the `beam` agent on a Raspberry Pi or other Linux computer (status, temperature, Beam in the
  menu, control of its screen through VNC).

Recent changes:

- **1.29.5:** Measure the delay finishes in a viewer that draws the frames itself (big changes waited out their 3
  seconds). The tests and `docs/API.md` use made-up addresses and device names only. The README has screenshots
  (`docs/images/`, made-up devices on a test server).
- **1.29.4 / Windows 1.22.1:** Measure the delay also times a big change (a window's worth of new text). The picture's
  bandwidth floor works across the internet too, sized from the Connections speed tests of both ends.
- **1.29.3 / Windows 1.22.0:** remote control reaches administrator windows and Windows' prompts on a PC set up for it
  (Settings → Security → This PC → Administrator windows: a small input helper signed with your own certificate).
- **1.29.2 / Windows 1.21.2–1.21.3:** a full review's fixes (app updates on PCs with an older copy still open, clicks on
  notifications from before a restart, Select all in big folders); a text that arrives while a PC is locked is copied
  when it's unlocked.
- **1.29.0–1.29.1 / Windows 1.21.1 / Beam for Linux 1.5.0:** a text size setting; Windows' own notifications with
  Reply, Copy and Open; `beam <folder>` sends a folder as a .zip.
