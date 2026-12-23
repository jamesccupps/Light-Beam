# Beam API (v3)

Every Beam client (web app, Windows app, Android app, CLI) talks to the Beam server with this API.
The server is a hub: items (text or files) are sent *to* one or more devices, stored on the server,
and picked up by the target devices, even if they were offline when the item was sent.

**What's new in v3** is marked **(v3)**, and what server 1.3 added on top is marked **(1.3)**. Everything from v2 still
works unchanged: clients that hold the master key keep working. `GET /api/hello` and `GET /api/info` report `api: 3`
and a `features` list; check those before relying on something new. 1.3 adds the features `device-status`, `ring`,
`wake`, `remote-desktop` and `alerts`. Server 1.4 marks its additions **(1.4)** and adds the features `stream-modes`
(background event streams and poke), `items-since` (delta sync), `gzip` (compressed JSON), `live-download` (downloads
of files still arriving), `big-chunks` (upload chunks of any size) and `clear-cache` (`POST /api/clear-cache`), plus
`GET /api/metrics`. Server 1.5 marks its additions **(1.5)** and adds the feature `phone-notifications` (a phone's
notifications on your PCs). Server 1.6 marks its additions **(1.6)** and adds the feature `remote-control` (see and
control a PC's screen from another device). Server 1.8.1 adds `backups` (the apps' settings, the server's own backups)
and 1.13 `fast-links` (a fast link for a file, made by Beam Family on the same machine; listed when `BEAM_FAMILY_URL`
is set), 1.14 `replies`, `reactions` and `edit` (Beam's chat), 1.16 `kvm` (keyboard and mouse across PCs) and 1.17
`connections` (how the server reaches each device over Tailscale, the devices' Tailscale state and `tailscaleKey`
alerts) and 1.18 `history` (each device's history, `powerLoss` alerts) and `speed-test` (speed tests between a
device and the server), and 1.19 `staged-updates` (a Windows build goes to one PC first), 1.20 `setup-check` and
`device-logs` (shipped with 1.19's in Beam 1.20.0), 1.21 `apps`, 1.22 `linux` (Beam for Linux) and 1.23 `vnc` (control
of a Linux computer, relayed) and 1.24 `wake-relay` (Wake-on-LAN through Beam for Linux too), and 1.25 `trust` (trusted sign-ins: see Credentials), and 1.26 `shared-folders` (a PC's folders shared with some devices), and 1.27 `appearance` (the look: see Appearance), and 1.27.1 `control-here` (Beam for Linux's window switches its own remote control), and 1.28 `shared-folders-2` (shared folders like Explorer: icons, thumbnails, previews, search, whole folders), and 1.28.1 `shared-folders-page` (`index.html#files=<PC id>`: a PC's shared folders alone, for an app to show). Use each one only when its flag is there; everything older keeps working.
**(1.35.2, the 2026-11-21 audit)** v3's own flags, there since v3: `tokens` (devices' own tokens), `tailscale-sign-in`
(a device on the tailnet signs in by itself: Signing in a new device), `settings` (`GET`/`PATCH /api/settings`), `move`
(When the server moves), `handoff`, `export`, `forward`, `bulk-delete` (`POST /api/items/delete` with several ids),
`pin`, `read-markers` (each device's read markers: the `read` event, Conversations), `logs`, `text-files` (a long text
kept apart: `truncated` and `textLength` in lists, the whole text at `GET /api/items/{id}/text`), `thumbnails`,
`sessions`, `upload-progress` (the `upload` event while a file arrives) and `proof`. Later ones are named in their
sections: 1.29 `text-size`, 1.30.1 `uac-status`, 1.31 `sites`, 1.32 `commands`, 1.33 `inbox`, 1.34 `notes`, 1.35
`hw-blackbox` and `apps-found`.

## Credentials

There are three kinds of secrets. Clients treat all of them as opaque strings and store whatever they are
handed as their `key`.

| Secret | Looks like | What it is |
|---|---|---|
| **Device token** (v3) | `bt_…` | Belongs to one device. Every sign-in hands out one of these. It can be revoked on its own. |
| **Pairing token** (v3) | `bp_…` | Goes in pairing links and QR codes. It works **once**, within **15 minutes**, and then becomes the device token of the device that used it. |
| **Master key** | anything else | The original shared key, in `data/key`. It still works everywhere (legacy clients, admin), but no sign-in path hands it out any more. |

Send the secret as `Authorization: Bearer <secret>` (apps, CLI) or in a cookie (browsers; the server sets it,
`HttpOnly`): over https `__Host-beam_key` (host-only, `Secure`, `Path=/`: no other machine of the tailnet can plant
it; audit S-10), over plain http `beam_key`. The server reads `__Host-beam_key` first (since 1.7.6), then `beam_key`
over plain http only: since 1.11.1 `beam_key` over https isn't read (1.7.7 had moved every page's sign-in over: every
sign-in over https sets `__Host-beam_key` and clears `beam_key`). The Windows app's pages still set both; harmless.

- **A device token speaks for its device (v3).** Once a token is bound to a device, the server uses that device's id
  whatever `X-Beam-Device-Id` says. A token issued without a device id is bound to the first id it is used with.
- **Trusted sign-ins (1.25, feature `trust`; the security review of 2026-10-13).** A sign-in is *trusted* when it was
  made on purpose: with the password or the master key, with a pairing link or a sign-in approval from a trusted sign-in
  (each passes its maker's trust on; a link that a device's own token makes, that token's), or when a trusted device
  approves it (`PUT /api/devices/{id}/trust`). Tailscale's automatic sign-in (`POST /api/autopair`) never is, whatever
  app it says it is: any program on any of the owner's machines (another Windows account, a process on a Pi, any app
  on a phone, whose traffic Tailscale carries) gets one. The exception is the very first device of a brand-new Beam:
  someone has to approve the rest. Sign-ins from before 1.25 kept what remote control allowed them: the Windows app's
  key-bound one, the Android app's, anything made with the password, a link, an approval or the key; not a Linux
  computer's, nor a browser's made by Tailscale.
  - Needs a trusted sign-in, else `403 { "reason": "trusted" }`: starting remote control or keyboard and mouse; every
    change to apps; phone notifications (sharing them, turning them on for a device, seeing and acting on them);
    setting the first password, and changing or removing one without `current`; signing the others out; removing
    another device; approving a move (and a move sign-in's export); moving (`POST`/`DELETE /api/move`); approving
    devices; letting a blocked machine back in. **(1.25.4, the owner's audit of 2026-10-14)** Also offering a Windows
    build to every PC (`POST /api/updates/release`, and `stagedUpdates: false`), the server's log, a PC's log and
    history, the server's backups (seeing them, making one) and the metrics; **(1.26)** a PC's shared folders (looking,
    copying). Widening who signs in automatically and
    Beam's address (`publicUrl`) answer `403 { "reason": "sign-in" }` as before.
  - A sign-in that isn't trusted, naming the id of a device without a device key that has a trusted sign-in, gets a
    device of its own (as a sign-in without the key does for a keyed device).
  - `GET /api/me` says `auth.trusted`; each device in `GET /api/devices` says `trusted` (it has a trusted sign-in of
    its own kind: an app's own, or a browser's own). A Linux computer may be trusted, but never starts a session
    (`403 { "reason": "linux" }`).
- **Moving off the master key (v3):**
  - A request authenticated with the master key and carrying a device id gets back an `X-Beam-Token: bt_…` response
    header. Browsers get a `Set-Cookie` instead. It is the same token every time for that device.
  - Clients that understand the header should **replace their stored key with it**, and drop the master key.
  - Old clients just ignore it.
- **Revocation (v3):**
  - `DELETE /api/devices/{id}` revokes that device's tokens and closes its event streams. Its next request gets `401`.
  - It also **blocks the device's Tailscale machine** from signing in automatically, so a lost phone that is still on
    your tailnet can't just sign back in (see `blockedNodes` under Settings).
  - The password and approval still work for a blocked machine; the owner decides those.
  - `POST /api/security/sign-out-others` also changes the master key and blocks every other device's machine.
    `{ "disableTailscaleSignIn": true }` also turns automatic Tailscale sign-in off, for "my phone was stolen".
    **(1.25)** Only from a trusted sign-in (a borrowed computer signed in with the password still can); a session-only
    one gets a session-only token back.
  - A device that still holds the master key can come back until the master key changes.
  - **The real kill switch for a lost device is removing it from your Tailscale account** (admin console). Beam can
    only block the machines it has seen.
- **Sessions (v3):** a sign-in with `remember: false` gets a token that expires after **12 hours without use**. The
  browser gets a cookie without `Max-Age`. Its device is marked `temporary: true` and is forgotten when the session
  ends. Use this for borrowed computers.
- **Other expiry (1.7.3):** a browser's sign-in (platform `web`) ends after **180 days without use** (on the tailnet a
  browser signs itself back in); one approved for a move **48 hours** after it was made, and sooner when the move is
  done or called off. A Beam app's sign-in doesn't expire. Once a device's migration token (the one offered to a
  client still on the master key) is revoked, its next one is a different value.
- **Reserved fields (v3):**
  - Token records and devices carry `user: "owner"`, tokens also `role: "owner"`, and `/api/me` reports them.
  - Everyone is the owner today. The fields are there for a future multi-user version: ignore them, don't depend on
    their values.

Clients generate a **device id** once: a random string of 8–64 characters from `[A-Za-z0-9_-]`, for example a
UUID without dashes. Store it forever; it is the device's identity.

## Pairing links

A pairing link looks like `https://beam.example.ts.net/?key=bp_…`.

- **Server base URL** = the link's origin (scheme + host + port). **Key** = the `key` query parameter.
- **Apps** use the key as their Bearer secret. On first use a pairing token turns into that app's device token
  (same secret), so they can keep it. Check it with `GET /api/me`. (Apps also take an older link with the master key:
  it goes in the Bearer header, never in a URL the server sees.)
- **Browsers** opening `/?key=bp_…` are redirected to `/` with a cookie holding a **new** device token, and the key
  disappears from the address bar.
  - **(1.7.3)** Only an unused pairing key signs a browser in there. A link with the master key or a device's own
    token no longer does (it would stay in the browser's history and in a proxy's logs): the page says the link
    didn't work, and the server logs it once. Those secrets still sign in on the sign-in page (`POST /api/login`).
  - A page that acts as a device gets a sign-in of its own with `POST /api/login` and that device's token in the
    body: the Android remote-control viewer does. (The Windows app gives its WebView the app's token as a cookie.)
- `GET /api/pair` creates a fresh pairing token for building links and QR codes (see Other). **(v3)**

## Signing in a new device

Here are the ways in, from most to least seamless.

**0. Automatically (v3).** `POST /api/autopair` with an optional JSON body
`{ "client": "app" | "web", "deviceId", "name", "platform" }`. **(1.30)** At most 10 in 10 minutes from one Tailscale
machine (`429 { reason: 'rate' }`); the request's own Host header must be one of this Beam's names too; a `deviceId` of
a device that already has a sign-in gets a device of its own. It succeeds when:
- **Tailscale vouches for an owner.** This means the request came through `tailscale serve` on the Beam machine, with
  the `Tailscale-User-Login` header. It must come from a Tailscale address and not through Funnel. `tailscale whois`
  must confirm that address belongs to that login (since 1.7.2 no answer counts as no: while tailscaled can't be
  reached, automatic sign-in waits), the login must be one of this Beam's owners, and the `tailscaleSignIn` setting
  must be on. Owners are:
  - `BEAM_TAILSCALE_OWNERS`;
  - accounts learned automatically when a signed-in device makes a request through tailscale serve;
  - the first account to sign in to a brand-new Beam.
- (Until 1.14.3 also a browser while a Beam app was connected from its machine. With Beam on 127.0.0.1 that was any
  local process or account, so such a browser now signs in like any other: the password, a pairing link, or approval,
  which the Beam app on that machine can give.)

Either way only at **this Beam's own address** (1.7.2): the `Host` (or a trusted proxy's `X-Forwarded-Host`) must be
an IP address, `localhost`, this machine's name (or `<name>.local`), its Tailscale name, the public address, or an
address Beam has seen through tailscale serve. A page on another name pointed at the server (DNS rebinding) gets no
sign-in. Behind your own reverse proxy with its own name, set `BEAM_PUBLIC_URL`.

Answers:
- apps: `200 { "key": "bt_…", "server", "via": "tailscale", "you": "<device id>" }` (the server makes up a device
  id if you sent none);
- browsers: `200 { "device", "via" }` plus a cookie;
- otherwise `403 { "error", "reason" }`. `reason` is one of `no-identity`, `not-owner`, `disabled`,
  `whois-mismatch`, `whois-unavailable` (tailscaled couldn't confirm it), `host` (not this Beam's own address), `no-app`,
  `blocked` (the machine was removed; see Revocation).

Apps should try this first when they reach Beam over its `https://…ts.net` address.

**1. Approve from a device that's already signed in (Steam-style).**
1. The new device calls `POST /api/login-requests` with
   `{ "name": "Work Laptop", "platform": "windows", "deviceId": "…", "remember": true }`.
   - No key is needed.
   - `deviceId` (v3, optional) binds the resulting token to that id. It also lets the device recognise its own request
     in lists and events.
   - `remember: false` (v3) asks for a session sign-in.
   - The answer is `201 { "id", "code": "K7QM-4R2X", "secret", "approveUrl", "qrSvg", "expiresAt" }`.
   - Limits: at most **3 pending** requests per address and **30** in total (v3); settled requests don't count.
2. It shows the QR code (`qrSvg` is ready-made SVG of `approveUrl`) and the `code`.
3. It long-polls `GET /api/login-requests/{id}?wait` with header `X-Beam-Login-Secret: <secret>`. Each call returns
   within 20 s:
   - `{ "status": "pending" | "denied" | "expired" | "withdrawn" }`, or
   - `{ "status": "approved", "key": "bt_…", "server", "approvedBy" }`. Browsers also get the cookie, but only when the
     request comes from Beam's own page.

   The key is a **device token** (v3) and is handed out once. Requests expire after 5 minutes; create a fresh one when
   that happens. If the user closes the sign-in screen, withdraw the request with `DELETE /api/login-requests/{id}` and
   the same header.
4. Signed-in devices are told live with the SSE event `login-request`:
   - Payload: `{ id, code, name, platform, where, createdAt, expiresAt, deviceId, tailscale, purpose, remember }`.
   - v3 adds `tailscale: { node, user }` (the requester's Tailscale machine and account, when known) and
     `purpose: "sign-in" | "move"`.
   - `where` is e.g. `"work-laptop (100.64.0.50) · alice@example.com"`.
   - When the request is settled anywhere, `login-request-done { id, status }` follows.
   - If a pending request's `deviceId` makes any signed-in request (it got in another way), the request is settled as
     `withdrawn`.
   - Answer with `POST /api/login-requests/approve` or `/deny`, body `{ "code" }`. Always show the requester's name,
     `where` and code before approving.
   - A request with `purpose: "move"` asks for a **full copy of this Beam** (`node server.js import-from`, see
     Moving). Warn clearly before approving it. **(1.23.3, audit 2026-10-11 S-3)** Such a request is announced to no
     one (no `login-request` event) and isn't in `GET /api/login-requests`: only its code finds it
     (`GET /api/login-requests?code=…`, the QR code's link). The web app asks for the code to be typed in from the new
     server's screen, never showing it.
   - **(1.23.3, S-2)** Approving needs a device signed in for good: a session-only sign-in gets `403` reason
     `temporary` (denying is fine).

   The QR code encodes `https://<server>/?approve=<CODE>`. Scanning it with a signed-in phone should open the approval
   prompt.

**2. Password.** `POST /api/login` with JSON `{ "secret": "<password>", "client": "app", "deviceId", "remember" }`.
- Apps (`client: "app"`) get `200 { "key": "bt_…", "server" }`, **(1.6)** plus `you` (the device id the sign-in got).
  Browsers omit `client` and get a cookie (`204`).
- A pairing link, pairing token, device token or the master key also works in `secret`. An app's web view signs in
  with its own device token this way (the Android remote viewer, for one). **(1.34.1)** A device token for this
  session only gives one for this session only, whatever `remember` says.
- Limits (v3):
  - 5 attempts per address per 5 minutes, then `429` until the lock ends, even for the right password;
  - 30 attempts in total per 10 minutes;
  - attempts count as soon as they start.
  - **(1.6)** Only password attempts and wrong secrets count. A valid pairing link, device token, master key or
    handoff never touches these limits and isn't held up by them.
- `{ "handoff": "…" }` instead of `secret` signs a browser in after a move (see Moving). **(v3)**

**3. Pairing link.** See above.

**Finding the server.** `GET /api/hello` answers without a key:
`{ "beam": true, "version", "serverId", "api": 3, "movedTo"?, "proof"? }`.
- Every address this Beam is known by is in the signed-in `GET /api/info` (`urls`). Remember them for finding it
  again after a move. Servers before 1.7.7 also listed them here, to anyone (audit S-33).
- An app on a new computer can find Beam by running `tailscale status --json` and probing
  `https://<peer DNSName>/api/hello` on each online peer (strip the trailing dot from `DNSName`).

**Proving it's really your Beam (v3).** `GET /api/hello?nonce=N&tid=T` adds
`proof = hex(HMAC-SHA256(key = sha256(secret), serverId + ":" + N))`.
- `N` is 8–128 characters `[A-Za-z0-9_-]`.
- `T` is the first 16 hex characters of `sha256(sha256(secret))`, where `secret` is your stored key (token or master
  key).
- The server answers only when it holds that secret, and never sees it.
- Check it before following a move or trusting a server found by `serverId`. The `serverId` alone is public.

## Browsers: what the page must send (v3)

Every `*.ts.net` machine of a tailnet counts as the same *site* for browsers. So cookie-authenticated requests that
change something (any method except GET/HEAD) are accepted only when one of these is true:
- `Sec-Fetch-Site` is `same-origin` or `none` (every current browser sends this for same-origin `fetch`/XHR);
- or `Origin` matches the request's own origin: scheme, host and port, a port the Host leaves out (behind
  `tailscale serve`) being the request's own scheme's (1.23.3, audit 2026-10-11 S-1: another port of the same name,
  such as Beam Family's `:8443`, used to pass);
- or, when neither header is there, the request carries `X-Beam-Device-Id`.

Anything else gets `403 { "reason": "csrf" }`.

Cookie-authenticated requests with a JSON body must say `Content-Type: application/json` (`415` otherwise). This
includes `POST /api/text` from browsers.

`/api/login`, `/api/autopair`, `/api/logout` and the sign-in poll need no credentials. They refuse only what a
browser marks as cross-site (`Sec-Fetch-Site` other than same-origin/none, or a foreign `Origin`). Native apps send
neither header and are unaffected. Bearer requests are never affected.

## When the server moves

Beam can be moved to another machine with its data folder (`node server.js export` / `import`, or
`import-from`; see README). The key, items, devices, sign-ins and `serverId` travel with it.

- **(v3)** `POST /api/move { "to": "https://new-address" }` (any signed-in device; **(1.25)** a trusted one):
  - The old server checks that `to/api/hello` answers with the same `serverId` and a valid **proof** for the master
    key.
  - It then remembers the new address in `data/settings.json`, sends the SSE event **`moved { movedTo }`** to every
    connected client, and closes the streams.
  - Answers `200 { movedTo }`, or `409 { error }` when the target doesn't check out. **(1.7.3)** Nothing answering
    and something that isn't Beam get the same `error` ("No Beam server answered at …"); the details go to the log.
  - `{ "wait": true }`: when the target isn't answering yet, the server answers `202` and keeps checking every 5 s for
    up to 30 minutes. Meanwhile it refuses changes with `503` so nothing is lost.
  - `{ "force": true }` skips the check (master key only; also `node server.js moved-to <url> --force`).
  - `DELETE /api/move` cancels a pending move. After a move it needs the master key; it undoes the move.
  - **(1.7.3)** Sign-ins approved for a move (`import-from`) are revoked when the move is done, undone or called off
    (`import-from --no-redirect` calls it off at its end), and expire 48 hours after they were made anyway.
  - `BEAM_MOVED_TO` still works and overrides the setting.
- From then on **every** `/api/*` call answers `410 { "error", "movedTo" }`, and `/api/hello` includes `movedTo`.
- On a `410` or a `moved` event:
  1. Check `GET <movedTo>/api/hello?nonce&tid`. It must be `beam: true` with the same `serverId`, and **its `proof`
     must verify** (v3).
  2. Then save `movedTo` as the new server address (the key stays the same), reconnect, and tell the user
     "Beam moved to …".
- **Browsers (v3):** the old address serves a small page that goes straight to the new address. If the browser was
  signed in there, it carries a one-time **handoff** in the fragment:
  `https://new/#handoff=<exp>.<kind>.<mac>&device=<id>&name=<name>` (1.25; before, `<exp>.<mac>`).
  - `device` and `name` come from the old origin's `localStorage` (`beam.deviceId`, `beam.device`).
  - The new page should adopt them, then call `POST /api/login { "handoff": "…" }` (same-origin), the handoff as it
    came. That sets the cookie (`204`) for the device in `X-Beam-Device-Id` / the `beam_device_id` cookie.
  - Handoffs last 10 minutes and work once.
  - **(1.25)** `<kind>` is what the sign-in it was made for was, `t`rusted or `u`ntrusted and `l`asting or for this
    `s`ession only (the MAC covers it): the new sign-in is the same. A handoff without one (from an older server) signs
    in as not trusted, and like any sign-in that isn't trusted, it can't take the id of a device that has a trusted
    sign-in: that browser gets a device of its own.
- If the server simply stops answering for a long time, apps may look for their Beam again among the remembered
  `urls` and the tailnet peers. Verify `serverId` **and** `proof`.

## App updates

Apps update themselves from the Beam server.
- Each build writes a sidecar next to the app in `dist/`:
  - `beam.apk.json`: `{ "version": "<versionName>", "versionCode": 7 }`
  - `Beam.exe.json`: `{ "version": "1.7.3", "sha256", "size", "sig" }` (1.7.3: signed by the build; below)
  - `beam-linux.js.json` **(1.22)**: the same for Beam for Linux (`linux/build.mjs`; see Beam for Linux)
- `GET /api/updates` answers `{ "android": { "version", "versionCode", "url", "size", "sha256" }, "windows": { … }, "linux": { … } }`.
  An app only appears there when both the file and a readable sidecar exist. The sidecar's fields are passed on;
  `size` and `sha256` are always the server's own, from the file.
- **Signed Windows updates (1.7.3):** `windows\build.cmd` signs every build with its builder's key (ECDSA P-256 with
  SHA-256; `windows/update-key.mjs`; the private key stays on the building computer, by default
  `~/.beam/windows-update-key.pem`), and the app carries the public half. `sig` is base64 of r‖s over the UTF-8 text
  `beam-windows-update\n<version>\n<sha256, lowercase hex>\n<size>`. The app checks it before downloading (and the
  download's SHA-256 and size after) and installs nothing else: a Beam.exe in `dist/` that its builder didn't sign,
  an older signed one offered as new, or one changed on the way is refused (and not downloaded again until offered
  anew). A build made without a key checks only `sha256`, as before. The Android app has this from Android itself:
  an update must be signed with the same key as the installed app. **(1.22)** Beam for Linux's builds are signed with
  the same key over `beam-linux-update\n<version>\n<sha256>\n<size>` (so neither app's build passes for the other's).
- When `dist/` changes, the server broadcasts the SSE event `app-update` with the same object.
  - It is sent once per real change.
  - The server re-watches `dist/` if it is deleted and recreated, and also checks every minute (network shares).
- Apps check on launch, every 6 hours and on `app-update`. When a newer build is available, they download
  `url` (with the key), **verify `sha256`** and install:
  - **Android:** compare `versionCode`, then ask with a notification; Android always shows its own confirmation.
  - **Windows:** compare `version` and swap the exe automatically.
- **One PC first (1.19, feature `staged-updates`):** a new Windows build goes to one PC first: the pilot, this server's
  own PC when its Beam app is online, else the Windows app seen last (a rollout without one takes the first Windows
  app that connects). Meanwhile the other Windows apps aren't offered it: `GET /api/updates` and `app-update` leave out
  `windows` for them (browsers, the command line and the master key still see it). Once the pilot runs it (its
  `X-Beam-App-Version`) and has for 10 minutes and is connected, everyone gets `app-update`. A pilot that reports the
  build didn't install (its status `update.problem` for that version) stops it there: an `update` alert, and the others
  keep their version until `POST /api/updates/release` offers it to every PC anyway (**1.25.4:** also when they ask or
  connect later; before, only the announcement at the stop was held back). A pilot that hasn't installed it
  within 30 minutes hands over to another online PC. **(1.35.2, the 2026-11-21 audit)** A PC in a remote control
  session (either side) goes first only when no other PC is online (its app waits for the session's end: on 11-20 the
  build went back and forth between two PCs controlling each other for 2 h 40 min); another Windows app that runs the
  build already (it took it meanwhile) counts as the first PC; and a first PC that runs it but goes offline for 5
  minutes before its 10 minutes (a laptop asleep) hands over to another online PC; a day after it took it, the build is
  offered to every PC. Only when more than one Windows app is known. The setting
  `stagedUpdates` (true unless turned off; `BEAM_STAGED_UPDATES=0` overrides) turns it off; turning it off on the way
  offers a build still on its pilot to every PC (not one stopped there), so it takes a trusted sign-in (1.25.4).
  `GET /api/settings` → `rollout`: `{ "version", "pilot", "pilotName", "since", "installedAt",
  "releaseAt", "released", "halted": { "at", "problem" } | null, "running", "pcs" }`, or `null`.
- **Appearance (1.27, feature `appearance`).** The look: `{ "theme": "auto"|"light"|"dark", "accent": "#rrggbb"|null }` (`theme` defaults to `auto`, like the device; `accent`
  **(1.29, feature `text-size`)** and `"text": "small"|"normal"|"large"|"larger"` (the web app's text size; `normal` when
  left out, and left out when it's normal);
  null is Beam's own; colours come back in lower case). The look for all devices is the setting `appearance` (`PATCH
  /api/settings { "appearance": {…}|null }`, any signed-in device; in `GET /api/settings` and the `hello`; its
  `settings` event goes out at once, background streams too). A device's own, which wins, is its `settings.appearance`
  (`PUT /api/devices/me/settings { "appearance": {…}|null }`: only that device itself, else `403`; null drops it; the
  device gets the new list at once). `400` for an unknown theme, a colour that isn't `#rrggbb`, an unknown text size, or
  another field.
  Clients work out their colours from the accent (readable on their light and dark surfaces).

## Every request

| Header | Required | Value |
|---|---|---|
| `Authorization` | yes (apps) | `Bearer <key>` (browsers use the cookie) |
| `X-Beam-Device-Id` | yes (for apps) | the device id |
| `X-Beam-Device` | yes (for apps) | display name, **URI-encoded** (`encodeURIComponent`) |
| `X-Beam-Platform` | yes (for apps) | `windows`, `android`, `ios`, `mac`, `linux`, `web` or `cli`. Without it: `web` for browsers (cookie login), otherwise `other` |
| `X-Beam-App-Version` | optional (apps) | the app's own version, e.g. `1.3.0` (`version=` on `/api/events`). Shown as the device's `appVersion` and in the server log |
| `X-Beam-Profile` | optional (apps, v3) | 8–64 hex chars identifying the OS user account the app runs under, stable across reinstalls (Windows: a hash of the user SID and MachineGuid). `profile=` on `/api/events`. Keeps two accounts on one shared PC from being merged as a "reinstall" |
| `X-Beam-Device-Key` | the Windows app 1.6+ | **(1.6)** the app's device key: base64url of 32 random bytes, one per installation and Windows account, kept DPAPI-protected. On every native request (bearer) and the event stream. See Device keys |

- Device names are cut to 40 characters. Control characters and text-direction overrides are removed.
- A request without a name keeps the device's current name (v3).
- Any request carrying these headers registers or updates the device in the server's device list.
- A request with platform `web` never renames or re-platforms a device that is an app (the Windows app's WebView sends
  `windows`).

**Response header `X-Beam-You` (v3)**: sent when the effective device id differs from the one you sent (after a
merge). Adopt it. `GET /api/me` and `GET /api/devices` also return `you`. **(1.23.1)** Both say the same id, even in
the answer to the very request that merged the device (a browser joining the app on its machine); before, that
answer's body still named the old id.

**Same-machine linking.**
- The server works out which machine each device talks from, but only where an address pins down one machine:
  - a **Tailscale address** (a machine's IPv4 and IPv6 count as one when Tailscale status is available);
  - **the server itself**: a loopback request for `localhost`/`127.0.0.1`, or one of the server's own addresses.

  LAN, Docker and reverse-proxy addresses are never used for linking or automatic sign-in (v3).
- A browser (`platform: web`) on the same machine as a Beam app (any other platform) is merged into that app:
  - Installed apps are preferred over the CLI.
  - The browser's id becomes an alias of the app's id.
  - Items, pending uploads, tokens and read markers move to the app's id (v3).
  - A `refresh` event is broadcast.
  - Browsers signed in for a session only (`temporary`) are never merged.
- A **reinstalled app** comes back with a new id from the same machine and platform. Any older app of that platform on
  that machine whose *app* isn't connected is merged into the new one, so its history carries over.
  - This applies to installed apps only, never the CLI.
  - A browser tab still open as the old app doesn't block it (v3).
  - Apps that report different `X-Beam-Profile` values are different user accounts and are never merged (v3), and
    (1.14.3) only apps that **both** report one, the same, are: an older app that never said which account it's for
    stays a device of its own (the server logs the near miss once).
- Browsers can't set headers on `EventSource`, so `/api/events` also accepts them as query parameters (`device`,
  `name`, `platform`). The web app sends the key as a cookie.
- **Behind a reverse proxy (v3):** the server believes `X-Forwarded-For/-Proto/-Host` only from loopback plus
  `BEAM_TRUSTED_PROXIES`, and takes the right-most address that isn't a trusted proxy.

Errors are JSON `{"error": "message"}` with a 4xx/5xx status, sometimes with more fields (`offset`, `reason`,
`movedTo`, `retryAfter`).

**Device keys (1.6).** A Windows PC may have several Windows accounts on one Tailscale machine (personal and work,
say). The device key lets the Beam app of one account prove it is that installation, so a program in another account
can't pass for it.
- **Trust on first use.** The server keeps only `keyHash` = SHA-256 of the header value, with the device. It is set
  by the first request that meets all of these:
  - it is bearer, with `X-Beam-Platform: windows`;
  - it uses that Windows app's own sign-in (a token made for `windows`, or the master key);
  - it shows a key while the device has none.

  A Tailscale-identity sign-in that named an **existing** device which had no key yet can't set it: another account on
  that machine could otherwise get there first.
- **Then every bearer request acting as that device must carry the key**, the event stream included. Otherwise:
  `403 { "reason": "device-key" }`. The app should then sign in again; without the key it gets a new device id.
- **A sign-in that names a keyed device without its key gets a device id of its own:** automatic, password, pairing
  link, approved request, link or key alike. With the key (in `X-Beam-Device-Key` on the sign-in request, or on the
  sign-in request's creation for approvals), it keeps the id. The new id comes back as `you` (autopair, `/api/login`
  for apps, `/api/me`) and in `X-Beam-You`.
- **Key-bound sign-ins.** A token made or used with the device's current key is key-bound. Remote control takes
  Windows sign-ins only when key-bound.
- **On every `/api/rc/…` route**, a Windows sign-in must show the matching `X-Beam-Device-Key`, cookie requests
  included. Otherwise: `403 { "reason": "device-key" }`. So a copied sign-in (a token from a copied config) controls
  nothing.
  - The app's own pages (the viewer window) use its token as their cookie. The app adds the header to their `/api/`
    requests itself, and the page never sees the key.
  - The viewer's events go only to streams that showed the key as well.
  - Android and browser sign-ins are unaffected; CSRF is unchanged.
- **Reinstalls, merges and sign-outs:**
  - A reinstall with a fresh config has a new key and a new device id. The reinstall merge keeps the new device's
    key, never the old one's: the old installation's tokens aren't bound to it.
  - A move carries keys with the data.
  - `sign-out-others` keeps the keys; the caller's new token stays key-bound if the old one was.
  - Removing a device forgets its key.
- **Android** has no device key yet (a follow-up).

## Data model

**Device**
```json
{ "id": "a1b2c3d4e5f6", "name": "Pixel 9", "platform": "android", "online": true, "lastSeen": 1790723000000,
  "user": "owner", "signedIn": true, "temporary": false, "appVersion": "1.3.0",
  "status": { "battery": { "level": 64, "charging": false }, "storage": { "free": 51200000000, "total": 256000000000 },
              "os": "Android 16", "at": 1790723000000 },
  "tailscale": { "name": "pixel-9", "dns": "pixel-9.tail1234.ts.net", "ip": "100.80.0.8", "online": true, "keyExpiry": 1806278692000 },
  "can": { "ring": true, "wake": false, "remoteDesktop": false, "remoteControl": false, "log": false, "apps": false, "files": false },
  "settings": { "phoneNotifications": false } }
```
- `online` is true while the device holds an open `/api/events` connection.
- `signedIn` (v3): the device holds at least one device token.
- `temporary` (v3): only present when true (a session sign-in).
- `appVersion`: the version of the Beam app on it, when the app reports one (`X-Beam-App-Version`).
- `status` (1.3): what the device last reported about itself (see Device status). Only present once it has reported.
  `at` is when.
- `tailscale` (1.3): its Tailscale machine, when known:
  - `name`: the machine name;
  - `dns`: its MagicDNS name (may be `null`);
  - `ip`: its Tailscale IPv4 address.
  - **(1.17)** what tailscaled on the server says about that machine, when it says (absent without Tailscale):
    - `online`: Tailscale's own online state, apart from Beam's `online`;
    - `lastSeen`: while it's offline, when Tailscale last saw it (absent when it doesn't know);
    - `keyExpiry`: when its Tailscale key runs out (ms), `null` when it doesn't (key expiry turned off);
    - `expired: true` once it has run out: the machine is off Tailscale until someone signs in there again.

    Why an app is offline, then: `tailscale.online` true means the machine is on but Beam isn't running or connected
    there; `false` means it's off, asleep or without internet; `expired`, its Tailscale sign-in ran out. Tailscale
    notices a machine that lost power or network only after a few minutes, so the web app says "still on" only once
    Beam has missed the device for 4 minutes.
- **(1.42.1)** `host: true`: the PC the server runs on (its Beam app connects from this machine). While its Beam app is
  away, `pcOn: { since?, signedIn }`: it's on all the same; `since` when Windows last started (ms), `signedIn` whether
  anyone has signed in since (Windows' records on this PC, read at start and every 2 minutes while the app is away;
  `null` when they can't be read here). The web app says "On, nobody signed in" (at once) or "On, Beam not running"
  (after a minute), with Remote Desktop first.
- `can` (1.3): what the device can do:
  - `ring`: an Android or Windows app at version 1.3.0 or later, as reported with `X-Beam-App-Version` (an unknown
    version counts as older);
  - `wake`: it has reported its network adapters. Show "Wake" while it is offline;
  - `remoteDesktop`: a Windows PC that accepts Remote Desktop and has a Tailscale name or address;
  - `remoteControl` **(1.6)**: a Windows PC with the Beam app 1.6.0 or later whose "Allow remote control" switch is
    on (`status.remoteControl`) and tied to its app on a Tailscale machine, that isn't locked (`status.locked`) and
    wasn't turned off from another device since (see Remote control).
  - `log` **(1.20)**: a Windows PC with the Beam app 1.14 or later, which sends its log when asked (see A PC's log).
  - `files` **(1.26)**: a Windows PC with the Beam app 1.18 or later, which can share folders (see Shared folders; what it
    shares with whom is only known by asking it).
- **MAC addresses are never sent to clients.** Devices report them, but only the server uses them, to wake the device.
- `settings` (1.5): the device's own settings, which any signed-in device may change (`PUT /api/devices/{id}/settings`):
  - `phoneNotifications`: it shows phone notifications (see Phone notifications). Always present, `false` by default.
  - `notifications` (1.48, feature `device-notifications`): `"alerts"` (its Beam app pops up only alerts: Beam's own and
    the inbox's) or `"none"` (none); absent: all. Set by any trusted sign-in, for any device; the Windows app 1.38
    follows it at once.
  - `appearance` **(1.27)**: its own look, when it has one (see Appearance).
- `user`: reserved.

**Item**
```json
{
  "id": "0123456789abcdef",
  "kind": "text",
  "text": "hello",
  "from": "a1b2c3d4e5f6",
  "device": "Pixel 9",
  "to": ["f00dfeedbeef1234"],
  "delivered": { "f00dfeedbeef1234": 1790723001000 },
  "ts": 1790723000000,
  "pinned": false,
  "thumb": false
}
```
- `kind` is `"text"` or `"file"`. File items have `name`, `size` (bytes) and `mime` instead of `text`. Image and video
  items may have `w`, `h` (pixels, from the sender) (v3).
- `from` is the sender's device id (`null` for old clients). `device` is the sender's name at send time.
- `to` holds the target device ids. **An empty array means every device.**
- `delivered` maps each device id to the time that device acknowledged the item.
- `pinned` (v3): retention and the item limit never remove it.
- `thumb` (v3): a thumbnail exists at `/api/items/{id}/thumb`.
- `forwardedFrom` (v3): the item it was forwarded from.
- `reply` (1.14): what a reply answers, as it was when the reply was sent: `{ "id", "kind", "from", "device", "text" }`
  (the first 140 characters) or `"name"` for a file; only `{ "id" }` when that item was gone already.
- `reactions` (1.14): `{ "👍": ["<device id>", …] }`, each emoji with the devices that chose it (absent when none).
- `edited` (1.14): when a text's words were last changed.
- `note` **(1.34, feature `notes`)**: `true` on a note, an item whose `to` is exactly its sender's own device (see
  Conversations → Notes); absent otherwise. `done` **(1.34)**: on notes only, whether it's ticked off.
- **Long texts (v3):**
  - In lists and live events, texts over **16 KB** are cut short (`"truncated": true, "textLength": N`). This was
    64 KB in v2.
  - The full text is at `GET /api/items/{id}/text`; `GET /api/items/{id}` also returns it in full.
  - Texts over 64 KB are stored in a file on the server.

**An item is for me** when `(to is empty OR to contains my id) AND from != my id`.
Show items that are for me or from me. Auto-actions (copy, save, notify) apply only to items for me.

## Conversations (how apps present items)

Apps present Beam like a messenger whose contacts are your devices. There is one conversation per other device, plus
an **All devices** conversation for broadcasts.

- **Conversation with device X** (me = my device id):
  `(from == me AND to contains X)` OR `(from == X AND (to contains me OR to is empty))`
- **All devices**: items where `to` is empty (from anyone, including me).
- An item sent to several devices appears in each of those conversations.
- The conversation list shows each device's online dot, last message preview + time, and an unread count: items for
  me in that conversation newer than the time I last opened it. Sort by most recent activity, with All devices pinned
  first.
- **Read markers (v3):** keep "last opened" on the server so a browser tab and the app sharing one identity agree:
  - Write it with `PUT /api/read { "conversation": "<device id>" | "all", "ts": <ms> }`. It only ever moves forward.
  - Read it from `GET /api/me` → `read: { "<conversation>": ts }`.
  - Follow it live with the `read { device, conversation, ts }` event (apply it when `device` is you).
- In a thread, my items are on the right and theirs on the left (chat bubbles). The compose box sends to that
  conversation's device (or to all, in All devices). Dropping files onto the thread, or onto a device in the list,
  sends them to that device.
- Items without `from` (sent by curl, iOS Shortcuts or old clients) appear in All devices when they are for me. Apps
  may instead file them under a device whose name matches the item's `device`.
- **Notes (1.34, feature `notes`):** an item sent to the sending device itself and only to it (`to` = `[from]`) is a
  note (`note: true`). Every device shows every note, whoever wrote it, in a **Notes** conversation of its own (under
  All devices) and nowhere else. Nothing is unread there and no auto-action applies (a note is never "for me": it's
  from me, or for another device), so no read markers are kept for it (`PUT /api/read` takes device ids and `all`).
  Send into Notes with `to: [<my id>]`, or the target name `notes`; never `[]` (that's every device). Older apps show
  none (they never list a conversation with themselves). The server keeps notes until they're deleted (the age
  clean-up, the item limit and room under the storage limit skip them, as they skip pinned items), never pushes
  them to ntfy, and logs "Noted …" without their words.

## Endpoints

### Devices
| Method & path | Result |
|---|---|
| `GET /api/devices` | `{ "devices": [Device...], "you": "<your device id or null>" }`, online first |
| `DELETE /api/devices/{id}` | Forget a device, **revoke its sign-ins and block its Tailscale machine from automatic sign-in** (v3) → `204`. A device still holding the master key comes back when it next connects. **(1.25)** Another device than the caller's own: a trusted sign-in (`403 reason "trusted"`) |
| `PUT /api/devices/{id}/trust` | **(1.25, feature `trust`)** `{ "trusted": true\|false }`, from a trusted sign-in signed in for good → `200 { "device", "trusted" }`; event `devices`. True: that device's own sign-ins (its app's, or a browser's own; not a browser merged into an app on its machine) become trusted; `409` when it has none. False: all its sign-ins stop being trusted, and the remote control sessions they started end (`revoked`) |
| `PUT /api/devices/me/status` | **(1.3)** the calling device reports its status (see below) → `204`; event `devices` |
| `GET /api/devices/{id}/phone` | **(1.45, feature `phone-health`)** a phone's health over the last 48 hours: `{ "device", "samples": [{ "at", "l"? (battery %), "c"? (1 charging, 0 not), "t"? (battery °C), "p"? (watts, + into the battery), "s"? (1 screen on, 0 off), "w"? (Wi-Fi dBm), "h"? (Android's heat step, 0 none … 6 shutdown) }...] (oldest first: one every 4 minutes, and at once when it's plugged in or unplugged or its screen goes on or off; 800 at most), "findings": [{ "id", "level": "bad" \| "warn", "title", "summary"? }...] (what's worth a look now, most serious first), "at" }`. A trusted sign-in signed in for good (`403`; reason `trusted` for one that isn't trusted). `samples` is empty for a device that never sent `phone` |
| `PUT /api/devices/me/name` | **(1.23.2)** `{ "name" }`: a Beam for Linux computer renamed from its window (see Beam for Linux) → `200 { "name" }`; event `devices`, and `rename` to its app |
| `PUT /api/devices/me/control` | **(1.27.1, feature `control-here`)** `{ "on": true\|false }`: a Beam for Linux computer's remote control switched from its own window (only its own sign-ins: the window, the app) → `202 { "on" }`, and `control-set { "on" }` to its app, which does what `beam control on\|off` does (Beam for Linux 1.4) and reports it in its status (`remoteControl`, or `controlProblem` when it can't). `400` for another kind of device or a body without `on`, `409` when its app isn't connected |
| `PUT /api/devices/{id}/settings`, `PUT /api/devices/me/settings` | **(1.5)** `{ "phoneNotifications": true\|false }` and/or **(1.27)** `{ "appearance": {…}\|null }` (only the device itself) → `204`; event `devices`. When the value changes, the device itself gets the new list at once (see Phone notifications); switched off, also `notification-removed { "all": true }`. Any signed-in device may change any device's settings; **(1.25)** turning `phoneNotifications` on takes a trusted sign-in (`403 reason "trusted"`). `400` for unknown keys or a non-boolean, `404` unknown device. **(1.48)** `{ "notifications": "all"\|"alerts"\|"none" }` (a trusted sign-in; `400` for another value): the device itself gets the new list at once |
| `PUT /api/devices/me/backup` | **(1.8.1, feature `backups`)** an app keeps a copy of its own settings here: `{ "install": "<its id, 8–64 of A–Z a–z 0–9 _ ->", "app": "windows"\|"android", "version", "settings": {…} }` → `204`; event `devices`. Never a sign-in or a key. One per install (the same install replaces its own), the newest three per device; when a reinstall's new device is linked to the old one, they go along. `settings` is an object of at most 32 KB (`413` above). `403` for a session-only sign-in. What the apps keep: Windows (1.8.1) its Settings, hotkeys and remote control's devices; Android (1.8.2) `deviceName`, `stayConnected`, `autoCopy`, `autoDownload`, `wifiOnlyDownloads`, `maxDownloadMb`, `tileTarget` (`""` = ask), `mutedDevices`, `autoCopyDevices`, `shareNotifications`, `sharedApps` (package names), sent only when they changed. A reinstalled phone comes back with the same device id (from ANDROID_ID), so it finds its earlier install's here |
| `GET /api/devices/{id}/backups`, `GET /api/devices/me/backups` | **(1.8.1)** `{ "device", "name", "backups": [{ "install", "app", "version", "at", "settings" }] }`, newest first: for an app to offer them back after a reinstall, or to set up a new PC like another. Any of the owner's devices signed in for good (`403` for a session-only sign-in). The device list says only when: `backup: { "at", "app" }` |
| `POST /api/devices/{id}/ring` | **(1.3)** body `{ "stop"?: true }` → `202 { "online" }`; event `ring`. `404` unknown device, `409` a device that can't ring (`can.ring` is false) |
| `POST /api/devices/{id}/wake` | **(1.3)** Wake-on-LAN → `200 { "sent": <packets>, "macs": <number of adapters>, "relays": [names] }` (**(1.24)** `relays`: the Beam for Linux computers also asked to send it, event `wake-relay`). `409` when the device hasn't reported any adapters, or **(1.30)** isn't a PC whose Beam app proves itself with its device key; `429` after 6 a minute from one device |
| `GET /api/devices/{id}/remote-desktop.rdp` | **(1.3)** a Remote Desktop connection file (`application/x-rdp`, attachment `<name>.rdp`). `404` when no Tailscale name or address is known |

### Device status, ring, Wake-on-LAN, Remote Desktop (1.3)
**Status.** Apps send `PUT /api/devices/me/status` on connect, every 15 minutes, and when something really changes
(battery ±5 %, charging starts or stops, crossing 20 % or 15 %). Every field is optional; the ones you leave out keep
their last value, and `null` clears one. Unknown fields or bad values are `400`.
```json
{ "battery": { "level": 0-100, "charging": true },
  "storage": { "free": 51200000000, "total": 256000000000 },
  "os": "Windows 11 Pro 24H2",
  "macs": ["aa:bb:cc:dd:ee:ff"],
  "remoteDesktop": true,
  "remoteControl": false, "locked": false }
```
- `os`: 1–60 characters.
- `macs`: up to 8 physical Ethernet and Wi-Fi adapters, never virtual, VPN, Tailscale or loopback ones. `-` separators
  are accepted.
- `remoteDesktop` (Windows): true when this PC accepts Remote Desktop, i.e. not a Home edition and
  `fDenyTSConnections` = 0.
- `remoteControl` **(1.6, Windows)**: the PC's "Allow remote control" switch. Only the PC turns it on. Reporting
  `false` ends its remote control sessions.
  - The first `true` from the app itself (bearer, `X-Beam-Profile`, through Tailscale) ties remote control to that
    machine and Windows account.
  - From then on, a report with `remoteControl` or `locked` from anywhere else gets `403 { "reason": "machine" }`.
- `locked` **(1.6, Windows)**: the PC's session is locked (or signed out to the lock screen). A locked PC can't be
  controlled (use Remote Desktop).
- `update` **(1.6.2)**: `{ "version": "1.6.3", "problem": "…" }`, an app update that didn't install there, in the
  system's words (1–300 characters; Beam for Android sends it when Android refuses an install). The server log says
  "<device> couldn't install Beam <version>: <problem>" (again only when it changes). It goes away by itself once
  the device runs that version or a later one. Older servers answer `400` (send it on its own, not with other fields).
- `startsWithWindows`, `startWanted` **(1.20, Windows, feature `setup-check`)**: whether Windows' own startup list has
  the app, and whether its user wants it there (the setup check flags a PC where it's wanted and missing). Shown in the
  device list's `status`. Older servers answer `400`: send them only when the server lists `setup-check`.
- Both show in `status` in the device list.
- **(1.22, Beam for Linux, feature `linux`)** Older servers answer `400`: send these only when the server lists `linux`.
  - `model`: the hardware, 1–60 characters ("Raspberry Pi 5 Model B Rev 1.0"; a PC's maker and model).
  - `bootedAt`: when the computer last started, in ms (its "Up since").
  - `temperature`: the processor's, in °C (-50 to 150; kept to one decimal).
  - `throttled`: what a Raspberry Pi's firmware says (`vcgencmd get_throttled`): `{ "now": [...], "sinceBoot": [...] }`,
    each a list of `undervoltage` (its power supply is too weak), `capped` (its speed is capped), `throttled` (it's
    slowing itself down), `softLimit` (it's near its temperature limit).
- **(1.27.1, Beam for Linux 1.4, feature `control-here`)** `controlProblem`: why its remote control can't be turned on
  there, 1–200 characters ("x11vnc isn't installed (this desktop runs on X11: sudo apt install x11vnc)"); `null` when
  nothing is in the way. Beam's window shows it under the switch.
- **(1.30.1, Windows app 1.23, feature `uac-status`)** `uacOnScreen`: `true` when Windows shows its prompts (UAC) on that
  PC's normal screen instead of its secure one (`PromptOnSecureDesktop` 0: Settings → Security → "Answer Windows’
  prompts (UAC) from other devices"). Then your devices can answer them through remote control, and so could any program
  on that PC: Device info shows it as a warning. The app sends it only to a server that lists the feature.
- **(1.31, Windows app 1.24, feature `sites`)** `sites`: the web pages this PC serves to the tailnet, `[{ "port", "title"
  (1 to 80 characters), "https"? }]`, 24 at most (see Sites). Not in the device list.
- **(1.32, Windows app 1.25, feature `commands`)** `commands`: "Allow commands too" is on there (see Commands on a PC);
  only from the PC's own app once its remote control is tied to it, like `remoteControl`.
- **(1.35, Windows app 1.27, feature `hw-blackbox`)** `hwBlackbox`: what HW Blackbox (a hardware monitor for Windows,
  HW-Blackbox on GitHub) says on that PC, where it runs. The app reads its dashboard on 127.0.0.1 (the port
  in `%ProgramData%\HWBlackbox\config.json`; only its `/api/ping`, `/api/diagnose` and `/api/overview`) with its status
  check, at most every 10 minutes: `{ "version", "counts"?: { "bad", "warn", "info", "ok" }, "checks"?: [{ "id"?,
  "level": "bad" | "warn" | "info", "title" (1–80), "summary"? (≤ 300) }] (the Diagnose findings that aren't fine, most
  serious first, 12 at most), "powerOff"?: { "up", "down"?, "why"? (≤ 200), "rails"?: { "v12", "v5", "v33" } } (the last
  time the PC went off without shutting down: when it went down and came back, ms, and the power supply's last readings,
  volts), "port"? (its dashboard's: that PC's own window links to it), "at"? (when Diagnose looked, ms) }`; keys the
  server doesn't know are left out. `null` when it's gone (after 30 minutes without an answer: a moment without one, as
  while it updates, keeps the last). The log gets its version and counts only, never the findings' words.
  **(1.58, Windows app 1.46, feature `hw-blackbox-ups`)** `hwBlackbox.ups`: the UPS HW Blackbox (1.3+) reads there over
  USB, from its overview's `service.ups` and `ups_wall`: `{ "state": "on wall power" | "on battery" | "not answering" |
  "not connected" (a laptop's, undocked), "model"? (maker and model, ≤ 80; never its serial number), "inputV"?, "outputV"?,
  "batteryV"?, "loadPct"?, "loadW"?, "chargePct"?, "runtimeMin"?, "ratedVA"?, "ratedW"?, "nominalV"?, "transferLowV"?,
  "transferHighV"?, "batteryNominalV"? (numbers ≥ 0, to 0.1), "since"? (on battery, or not answering, since: ms),
  "readAt"? (ms), "test"? (its last self-test: "passed", "warning", "error", "none run", …), "flags"? (≤ 12: "fully
  charged", "charging", "overload", "replace battery", "low battery", …), "lastEvent"?: { "at", "text" } ("on battery",
  "wall voltage low", …), "wallSpell"?: { "kind": "low" | "high", "since", "lowestV"?, "highestV"? } (the wall voltage
  outside its range now), "runtime"?: { "pct", "nowMin", "bestMin", "bestDay": "YYYY-MM-DD", "days", "bandW"?: [low, high]
  } (its runtime at a full charge at this load against its best day: the battery's health), "wall"?: { "medianV",
  "usualV": [5th, 95th percentile], "lowestV", "lowestAt"?, "highestV", "highestAt"?, "dips", "rises", "outside",
  "rangeV"? } (the wall voltage's last 24 hours) }`. Each field is checked (a bad one: 400); unknown keys are left out; an
  older server drops `ups` unread. Where there's a UPS, the app reads the overview again every minute and reports at once
  when the state, a warning flag, the self-test or the wall voltage's range changes (on battery: each 10 % of charge);
  its numbers go with the 15-minute check when they moved (load 5 points, voltage 3 V, charge 5 %, runtime a fifth). The
  log gets the state's switches only ("Shop Desktop's UPS: on battery (was on wall power), battery 87 %, about 32 min
  left"). The monitor feed has it all (as every status field).
- **(1.45, Android 1.24, feature `phone-health`)** `phone`: a phone's health, in a status report of its own (with
  `bootedAt`), on connect, every 5 minutes while Beam runs and at once when it's plugged in or unplugged, while
  "Send this phone’s health to Beam" is on in its Settings (on unless turned off; turned off, it sends `phone: null`).
  `{ "at" (ms), "battery"?: { "level" (0–100), "charging", "plug"? ("ac" | "usb" | "wireless" | "dock"), "tempC"?
  (-40 to 100, one decimal), "voltageMv"?, "currentMa"? (+ into the battery, − out of it), "cycles"?, "fullMah"? (what it
  holds when full, from what's left and the level), "health"? ("good" | "overheat" | "dead" | "over-voltage" | "cold" |
  "failure" | "unknown") }, "thermal"? (Android's heat step: "none" | "light" | "moderate" | "severe" | "critical" |
  "emergency" | "shutdown"), "headroom"? (0–10: how near it is to slowing down for heat, 1 = there), "saver"?, "idle"?
  (Doze), "screen"?, "memory"?: { "avail", "total", "low"? }, "android"?: { "release", "sdk"?, "patch"? (its security
  update, "2026-11-05") }, "net"?: { "type" ("wifi" | "cellular" | "ethernet" | "vpn" | "none"), "metered"?, "downKbps"?,
  "upKbps"? (Android's estimate), "wifi"?: { "rssi" (dBm), "linkMbps"?, "freqMhz"?, "std"? ("ax", "be", …) }, "cell"?: {
  "level" (0–4) } }, "data"?: { "rx", "tx", "mobileRx", "mobileTx" } (bytes since it started), "usage"? ("on" | "off":
  Android's Usage access for Beam), "apps"?: [{ "name" (1–60), "fgMin" (minutes on screen today), "rx"?, "tx"? (bytes
  today) }] (12 at most, only with Usage access) }`. Keys the server doesn't know are left out; a wrong value is `400`
  (`phone: …`). The server keeps a sample from each (see `GET /api/devices/{id}/phone`) and finds what's worth a look:
  a hot battery (40 °C a warning, 45 °C a problem), Android slowing it down for heat (moderate a warning, severe or more
  a problem), a battery Android calls overheating, dead, over-voltage, too cold or failing (a problem), plugged in 20
  minutes or more without the level going up (a problem), 3 % an hour or more with the screen off for an hour or more,
  Wi-Fi at -78 dBm or weaker, low memory, a security update over 90 days old (warnings). Others see `phone` in the
  device list's `status`; the app sends it only to a server that lists the feature.
- Others see `status` (without the MACs), `tailscale` and `can` in the device list; the `devices` event goes out at
  most every 5 s for status changes. Low battery or storage, and (1.22) a hot or under-powered Pi can raise alerts
  (see Alerts).

**Ring.**
- `POST /api/devices/{id}/ring` sends the event `ring { "device", "by", "from", "stop", "at" }` to every client:
  - `device` is the target id;
  - `by` is the name of the device that rang, `from` its id.
- Only the device whose id is `device` reacts. It rings loudly for up to 60 s with a "Ringing from `by`" notice and a
  Stop button. It stops on Stop, when Beam is opened, or on a `ring` event with `stop: true` (`{ "stop": true }` in the
  request).

**Wake-on-LAN.** `POST /api/devices/{id}/wake` sends magic packets for each reported adapter (UDP ports 9 and 7) to
`255.255.255.255` and to the directed broadcast address of each of the server's LAN interfaces, three times, 300 ms
apart. It only works when:
- the Beam server is on the same local network as the PC (in Docker it needs host networking, not the Tailscale
  sidecar);
- Wake-on-LAN is enabled on that PC and its network card.

**(1.24, feature `wake-relay`)** or when a Beam for Linux 1.3+ computer on the PC's network is connected: each
connected one gets the event `wake-relay` `{ "device", "name", "macs", "by" }` on one of its streams (only these
relays ever see a device's MAC addresses, for that wake) and sends the same packets on its own networks. The answer's
`relays` names them.

`BEAM_WOL_TARGETS` (`address[:port]`, comma-separated) on the server replaces the list of destinations.

**Remote Desktop.** `GET /api/devices/{id}/remote-desktop.rdp` returns
```
full address:s:<MagicDNS name, or the Tailscale address>
prompt for credentials:i:1
screen mode id:i:2
```
In the Windows app's WebView, ask the app to run `mstsc.exe /v:<host>` instead (host = `tailscale.dns || tailscale.ip`);
in a browser, link to the file.

### Alerts (1.3)
The server watches for trouble and tells every client:
- **battery:** a device's battery at or below 15 % and not charging. It fires once, and re-arms above 25 % or when
  charging.
- **storage:** a device's free storage below max(2 GB, 5 % of its total). It fires once, and re-arms once free space is
  20 % above that.
- **offline:** a device listed in `alerts.offline` has been offline for 10 minutes. A `kind: "online"`, `level: "info"`
  alert follows when it comes back. Dropping out for less than that is not reported.
- **serverDisk:** the server's own disk has less than max(5 GB, 5 %) free. It is repeated at most every 12 hours while
  it lasts.
- **tailscaleKey (1.17):** a machine's Tailscale key runs out within 14 days, within 3 days, and once it has: one alert
  per stage and key (a renewed key, or expiry turned off, starts over). `device` is the device's Beam app (one per
  machine), or `null` for the server's own machine: when that one runs out, no device can reach Beam until it's
  renewed. Checked whenever the server looks at tailscaled (every 5 minutes).
- **powerLoss (1.18):** a PC came back on after a power loss or a freeze, a blue screen or a forced power-off (see
  Each PC's history): once per start of Windows, and only when the server learns of it within a day. The text says when
  it went down and came back, and when nobody has signed in on it since (its Beam app isn't running yet).
  **(1.35.1)** On a PC that runs HW Blackbox (its status has `hwBlackbox`), the text ends with HW Blackbox's report of
  that power-off (its `powerOff` whose `up` is within 3 minutes of Windows' start): "HW Blackbox's last reading before
  it went down was at 10:24:22 PM; the power supply then: 12 V rail 12.17 V, 5 V 5.07 V, 3.3 V 3.35 V." While the PC's
  app is connected and someone has signed in, the alert waits for that report up to 5 minutes (the Windows app 1.27.1
  sends it within a minute or two of starting), then goes without it. When nobody has signed in yet (the server's own
  PC at boot), it goes at once, and the report follows as a second `powerLoss` alert, level `info`, when it comes
  (within 12 hours): "Desktop, back since 7:15 AM: HW Blackbox's last reading …".
- **(1.17)** An offline alert says why when tailscaled knows ("…: the PC is still on Tailscale, so Beam itself isn't
  running there", "…: Tailscale can't reach it either (off, asleep or without internet)", "…: its Tailscale sign-in has
  run out").
- **hardware (1.22):** from a device's status (Beam for Linux): its processor at 80 °C or more (once; again only after
  it was below 70 °C), and a power supply too weak for it (`throttled` has `undervoltage`, now or since it started: once
  per start, by `bootedAt`).
- **down (1.27.2):** Beam itself was down. The server writes `data/alive.json` (`{ at, version, node }`) every minute
  and marks it `stopped` when it stops on purpose (`node server.js stop`, a signal); a start more than 2 minutes after
  an unmarked one alerts 45 s in (once the devices are back): for how long, and why when it can tell (Node.js's
  version changed meanwhile, the computer started after Beam's last minute). `device` null. While `data/importing`
  names a running process (`node server.js import`), the server doesn't start (exit 0).

Each alert is the event `alert { "id", "kind", "device", "level": "warn" | "info", "text", "at" }`:
- `kind` is one of `battery`, `storage`, `offline`, `online`, `serverDisk`, `tailscaleKey` (1.17), `powerLoss` (1.18), `update` (1.19: a Windows build that didn't work on the PC that tried it first; `device` null), `setup` (1.20: a setup
  check that went wrong; `device` null), `hardware` (1.22), `down` (1.27.2: Beam was down; `device` null), `health` (1.39: a new
  "Problem", level `bad`, among HW Blackbox's findings in the PC's status `hwBlackbox`: once per finding id, again after
  it has been gone 6 hours; findings already reported before 1.39 are taken as known; the log says only how many),
  `phone` (1.45: a new problem in a phone's health (see `phone` in Status): the new ones in one alert, each again after
  it has been gone 6 hours; under the `health` setting), `problems` (1.53: Beam itself ran into something new on a
  device, or something known far more often than usual; `device` null for the server's own; see Beam's own problems);
- `device` is the device it is about (`null` for `serverDisk` and the server's own `tailscaleKey`);
- `text` is ready to show.

The last 100 are kept (`GET /api/alerts` → `{ "alerts": [...] }`, newest first). They are also written to the server
log and pushed through ntfy when that is configured. **Clients ignore alerts about themselves** (`alert.device === me`),
except `serverDisk`, `tailscaleKey` (the apps don't watch their own Tailscale key) and `powerLoss` (1.18: why this PC
restarted).

The settings are `alerts: { "battery": true, "storage": true, "serverDisk": true, "tailscaleKey": true (1.17), "powerLoss": true (1.18), "setup": true (1.20), "hardware": true (1.22), "down": true (1.27.2), "health": true (1.39), "problems": true (1.53), "offline": ["<device id>", …] }`,
changed with `PATCH /api/settings`; see Settings. Crossings are logged even when that kind of alert is turned off.

### Each PC's history (1.18)
Feature `history`. What happened to a device, newest first: a PC's restarts and shutdowns and who asked, power losses,
blue screens, when someone signed in after, and Beam's own crashes, from Windows' own records; and the spells Beam saw
a device offline for 10 minutes or more.

| Method & path | Result |
|---|---|
| `GET /api/devices/me/history/since` | `{ "System": "<ISO>" \| null, "Application": "<ISO>" \| null }`: the newest record the server keeps from the calling PC, per log. Report from a minute before it (the server keeps each record once); with `null`, from 30 days back |
| `POST /api/devices/me/history` | `{ "events": [Record...] }` (600 at most, body 4 MB at most) → `{ "added", "since" }`. Records of other kinds, older than 120 days or in the future are skipped. A new power loss, blue screen or forced power-off raises a `powerLoss` alert (see Alerts) |
| `GET /api/devices/{id}/history?days=30` | `{ "device", "name", "entries": [Entry...], "up", "at" }`: 1–120 days (30 unless asked). `up`: `{ "since", "kind", "text" }`, the latest start of Windows, or `null`. **(1.25.4)** A trusted sign-in signed in for good (`403`; reason `trusted` for one that isn't trusted) |

A **Record** is one of Windows' event records as the PC read it: `{ "log": "System" | "Application", "id": <event id>,
"provider": "<provider name>", "time": "<ISO>", "rec": <record number>, "data": ["<each value as text>", ...] }`: dates
as ISO in UTC, byte arrays as `"hex:…"` (the first 64 bytes). The kinds the server takes (`WANTED` in lib/history.js):
- System: `User32` 1074 (a restart or shutdown asked for: the program, the reason, the type), `Microsoft-Windows-Kernel-Power`
  41 (started again without a clean shutdown), `EventLog` 6008 (Windows' estimate of when it went down: the second
  SYSTEMTIME of its binary value), `Microsoft-Windows-Kernel-General` 12 and 13 (Windows started, shut down),
  `Microsoft-Windows-WER-SystemErrorReporting` 1001 (a blue screen's stop code), `Microsoft-Windows-Winlogon` 7001
  (someone signed in);
- Application: `Application Error` 1000, `.NET Runtime` 1026 and `Application Hang` 1002, only the app's own
  (Beam.exe at the app's own path; a 1026 only with a 1000 of its own from the same moment).

An **Entry**: `{ "at", "kind", "text", "detail"?, "by"?, "down"?, "downEstimate"?, "up"?, "signedIn"?, "count"?,
"until"?, "ongoing"? }`, times in ms:
- `restart`, `shutdown` (`by`: `update`, `antivirus`, `you`, `program`, `unknown`), `power-loss`, `crash` (a blue
  screen; `detail`: its stop code), `forced-off`, `start` (nothing known before it): one start of Windows each: how it
  went down (`down`; with `downEstimate`, Windows' last note of it running, so "after"), when it was back (`up`) and the
  first sign-in after (`signedIn`). Restarts for one Windows update, one after another within 20 minutes, are one entry
  with `count`;
- `app-crash` (`detail`: the .NET exception, else the error code), `app-hang`: Beam itself;
- `offline`: Beam saw it offline from `at` to `until` (`ongoing` while it still is).

The server's own PC (a Windows server with Tailscale on, unless `BEAM_OWN_HISTORY=off`) reads its own System log at
start (PowerShell's Get-WinEvent, as the server's account), for its Beam app's device (the Windows app on this machine):
a power loss there is known, and alerted, before anyone signs in. `BEAM_TEST_OWN_EVENTS` (a JSON file of records)
stands in for Windows in tests.

### The setup check (1.20)
Feature `setup-check`. The server looks at its own setup two minutes after it starts and every 6 hours (a real
install: Tailscale on and not a test; `BEAM_SETUP_CHECK=on|off` decides otherwise), and when asked:

| Method & path | Result |
|---|---|
| `GET /api/setup?refresh=1` | `{ "checks": [{ "id", "title", "ok": true \| false \| null, "detail", "fix"? }], "at" }`: without `refresh`, the last results (the first ask runs them); with it, a new look (at most every 10 s). `ok: null` is "can't tell yet"; `fix` (only when `ok` is false) says what to do. **(1.30)** a trusted sign-in only (`403 trusted`) |

The checks (each only where it applies):
- `boot`: the servers start when Windows does (a Windows server: a scheduled task with a boot trigger runs this
  server.js, and Beam Family's when `BEAM_FAMILY_URL` is set; PowerShell's Get-ScheduledTask; `BEAM_TEST_BOOT_TASKS`
  stands in for tests);
- `unattended`: Tailscale runs before anyone signs in (Windows: tailscaled's `ForceDaemon`);
- `https`: the address devices use is https;
- `backups`: the last backup is younger than twice `BEAM_BACKUP_HOURS` (false when backups are off);
- `disk`: at least max(5 GB, 5 %) free;
- `versions`: every Windows PC seen in the last 14 days runs the build in dist (or later);
- `autostart`: every PC that says (Beam for Windows 1.14+, status `startsWithWindows`) has its Beam app in Windows' own
  startup list, unless its user turned that off (`startWanted: false`);
- `keys`: no Tailscale sign-in of this server's or the devices' machines runs out within 30 days;
- `family`: Beam Family answers on its local address.

A check that turns `false` raises a `setup` alert once; it alerts again only after it was right in between.
**(1.35.2)** Its text says what is wrong first: `Setup check: <detail> (“<title>”). <fix>` (it was the check's title,
then "isn't so", then the detail).

### A PC's log (1.20)
Feature `device-logs`. A device asks a PC's Beam app (Windows 1.14 or later, or (1.22) Beam for Linux, or **(1.53)**
the Android app 1.29 or later; online: its `can.log`) for the end of its beam.log; the server passes the request on
(the event `log-request { id }`, to that device's streams only) and the answer back, and keeps nothing.

| Method & path | Result |
|---|---|
| `POST /api/devices/{id}/log` | `{ "name", "text", "size", "at" }` (`Cache-Control: no-store`), within 30 s. `409` when it can't (too old, offline, no answer in time); `403` for a session-only sign-in, and **(1.25.4)** `403 reason "trusted"` for one that isn't trusted |
| `POST /api/devices/me/log` | the PC's answer: `{ "id", "name", "text" }` (1 MB at most is passed on, the end of it) → `204`; `404` for a request that isn't for this device or timed out |

### Beam's own problems (1.53)
Feature `problems`. Each Beam app (Windows 1.41, Android 1.29) counts the errors it runs into by kind and reports what
it counted since its last report, at most once a minute and only when there is something; the server's own errors
(what it logs as `ERROR`) count too, as `server`. A kind is where it happened and the error's type
(`"Catch-up: InvalidOperationException"`), numbers as `N` and hex ids of 8 or more characters as `H`, one line, 120
characters at most. Apps leave out the network's errors (the server out of reach or restarting, its proxy's 502/503/504,
408, 429, timeouts, dropped connections): they come with every restart and nothing on the device can fix them. The
server keeps 14 days of them per device and kind, counted a day at a time (`data/problems.json`; the 60 kinds seen last
per device), and raises the alert `problems` (level `info`, setting `alerts.problems`) when a device reports a kind it
has had none of in 14 days, or when a known kind reaches 30 in a day and 5 times its usual day (once a day): at most 3
such alerts a device a day, the third saying so; the rest only go to the server's log.

| Method & path | Result |
|---|---|
| `POST /api/devices/me/problems` | `{ "problems": [{ "kind", "count": 1-1000000, "sample"?: "the last one's message (300 characters at most)", "at"?: <ms> }] }` (50 at most) → `204`. Only from a Beam app (`403` for a browser); `400` for anything else; `429` past 20 a minute. An `at` ahead of the server's clock or before the days kept counts as now |
| `GET /api/problems[?of=<device id>\|server]` | `{ "days": 14, "devices": [{ "id", "name", "platform", "online", "appVersion"?, "problems": [...] }], "server": [...] }`, each list the most recent first: `{ "kind", "total", "today", "days": [["2026-12-08", 3], …] (the server's calendar days, oldest first), "first", "last", "sample"? }`. `?of=` one device's (`404` when there's no such device) or the server's. **Trusted sign-ins only** (`403 reason "trusted"`): an error's words can name a file or a folder there |
| `DELETE /api/problems?of=<device id>\|server[&kind=<kind>]` | forgets them (fixed): a kind seen again then alerts as new → `204`; `400` without `of`. Trusted sign-ins only |

**(1.53)** `data/alive.json` (see the `down` alert) also says `controlling`: the remote control sessions going on,
written as one starts or ends too, for a restart to wait for (the server forgets its sessions when it restarts).

### Collecting from a PC, read only (1.41)
Feature `collect`. Fixed read-only requests a PC's Beam app answers (Windows 1.32 or later), never code: Windows' event
logs, the files in the log folders chosen at that PC, its processes, services and system. Off until "Let approved devices
collect logs" is turned on at that PC (status `collect`, `can.collect`); the log folders are chosen there too. Who may
ask: a trusted, lasting sign-in, the `beam` command included (`beam collect`); `403` for a session-only one or
`403 reason "trusted"`. The server passes the request on (`collect-request { id, what, params, by: { id, name } }`, to
that PC's streams only) and the answer back, and keeps nothing; its log says who collected what kind from which PC.
240 requests a minute per asking device (`429`; **1.42**: 60 before, a pull comes in pieces). **(1.42, Windows 1.35)**
Every answer has `tz: { name, offset }` (the PC's time zone; `offset` in minutes east of UTC); `pull`, `counters` and
the new fields need Windows 1.35 (an older app answers `409 unknown` or leaves them out).

| Method & path | Result |
|---|---|
| `POST /api/devices/{id}/collect` | `{ "what", … }` (below) → the PC's answer `{ …, "what", "pc": { "id", "name" }, "at" }` (`Cache-Control: no-store`), within 45 s (plus `sample`'s seconds). `400` for fields that aren't valid; `409 { reason }`: `not-windows`, `old-app`, `off`, `offline`, `no-answer`, or the PC's own (`not-found`, `denied`, `bad`, `failed`, `unknown`) with its words after its name |
| `POST /api/devices/me/collect` | the PC's answer: `{ "id", "data": { … } }` or `{ "id", "error", "reason" }` (4 MB at most) → `204`; `404` for a request that isn't for this device or timed out |

What can be asked (`what`, and its fields):
- `events`: `log` (default `System`; letters, digits, spaces and `.-/_`, e.g. `Application`,
  `Microsoft-Windows-Windows Defender/Operational`), `since` (minutes, 1–43200, default 60), `level` (`critical`,
  `error`, `warning` (default: warnings and worse), `info`, `all`), `source` (a provider's name), `event` (an event
  id), `max` (1–1000, default 200) → `{ log, since, level, events: [{ at, level, source, id, message }], more, cut }`,
  newest first (`more`: there were more than `max`; `cut`: it stopped after 25 s). A log that needs administrator
  rights (Security) → `409 denied`.
- `folders` → `{ folders: [{ name, path, auto }] }`: the log folders chosen at that PC, then **(Windows 1.34)** the ones
  found by themselves (`auto: true`: Windows' Logs, Panther and crash reports, and programs' folders named log/logs),
  unless that's switched off there. **(Windows 1.35.1)** That search runs in the background (again after 10 minutes);
  the first request waits for it (20 s at most); `searching: true` while a new one runs (the last list is answered
  meanwhile; folders found before stay while they're still there).
- `files`: `folder` (a name from `folders`), `path` (a folder inside it) → `{ folder, path, entries: [{ name, dir,
  size, modified }], more }`, newest first, 500 at most. As in shared folders: nothing hidden, starting with `.`, or a
  link, and never outside the folder.
- `file`: `folder`, `path`, `tail` (lines, 1–20000, default 200) → `{ folder, path, size, modified, text, lines, cut }`:
  the last lines from the file's last 1 MB at most (UTF-16 when it starts with that mark, else UTF-8); `cut`: there's
  more before it. **(1.42, Windows 1.35)** Picked at the PC: `grep` (a .NET regex, ≤300 characters, case matters: `(?i)` for not),
  `since` (minutes: lines that start with a time in that window, and the lines under them), `after` (a byte offset:
  only what comes after it; `end` in the answer is where to go on from, `rotated: true` when the file is now shorter and
  was read from its start), `max` (lines, as `tail`; default 1000 with `grep`), `gunzip` (a `.gz` is unpacked anyway:
  `gunzipped: true`). With any of them it looks through 512 MB at most (a .gz: 256 MB unpacked), and says `matched`
  (lines that matched), `read` (lines looked at), `noTimes` (no line said its time).
- `pull` **(1.42, Windows 1.35)**: `folder`, `path`, `offset` (default 0), `length` (≤ 2 MB, the default) → `{ folder,
  path, size, modified, offset, data, length, sha256 }`: `data` base64; `sha256` (of the whole file) only with offset
  0. Files up to 512 MB (`409 too-big`). `beam collect … pull` asks piece by piece and checks the SHA-256.
- `processes`: `name` (a part of it) → `{ processes: [{ name, pid, memory, cpu, started, path, title, session }] }`, the
  most memory first (`memory`: private bytes; `cpu`: seconds; no command lines: they can hold passwords). **(1.42,
  Windows 1.35)** `sample` (seconds, 1–60): `cpuPercent` (of one core over that time; the most first) and `sample`,
  `threads` (the PC's) in the answer; each process also has `parent`, `threads`, `workingSet`, `version` (its exe's) and
  `flags` (its command line's `--flags`, never their values; `--type`'s kept); `commandLine` (≤ 4000 characters) only
  when "Whole command lines of running programs" is ticked at that PC (`commandLines: true` in the answer).
- `services`: `name` (a part of its name or display name) → `{ services: [{ name, display, status, start }] }`.
  **(1.42, Windows 1.35)** with `path` (its exe) and `version`.
- `counters` **(1.42, Windows 1.35)**: `paths` (1–20, like `\Memory\Available MBytes` or `\GPU Engine(*)\Utilization
  Percentage`; `*` or an instance in brackets), `sample` (seconds, 1–10, default 1) → `{ sample, counters: [{ path,
  values: [{ instance, value, pid?, process? }] } | { path, error }] }`: read twice `sample` seconds apart (rates as
  Windows calculates them); instances as Windows gives them (lower case); `pid`/`process` for `pid_N_…` instances (GPU
  counters); 3000 values at most.
- `system` → `{ computer, user, os: { name, version, build }, bootedAt, cpu: { name, threads }, memory: { total, free },
  disks: [{ name, label, format, total, free }], timeZone, beam }`.

### Shared folders (1.26)
Feature `shared-folders`. A PC's folders that some of the owner's devices may look in and copy files from, chosen only at
that PC (Beam for Windows 1.18: Settings → Control & sharing → Shared folders…, the folders and for each the devices that see it);
read-only. The server relays, for a trusted sign-in made to last, and says who asks; the PC decides and answers; nothing is
kept on the server. A copy is an ordinary send from the PC to the device that asked (items from it, `to` that device).
Devices' `can.files`: a Windows app 1.18 or later. What a PC never shows or sends: anything outside the folder, hidden or
system entries, names starting with `.`, links and junctions (of reparse points only OneDrive's placeholders and Windows'
compressed or deduplicated files); a folder can't be a whole drive, the profile folder or above it, a network folder, or
inside AppData, Windows or Program Files.

| Method & path | Result |
|---|---|
| `POST /api/devices/{id}/files` | `{ "share"?, "path"? }` (the folder's id, and a folder inside it: steps joined with `/`) → without `share`: `{ "shares": [{ "id", "name" }] }`, the folders shared with this device; with it: `{ "share", "name", "path", "entries": [{ "n", "dir"?, "s", "m" }], "more"? }` (folders first; 2000 at most; `path` as the folders are named on disk; `s` bytes, `m` ms; **(1.28)** `c`: when it was made, ms). `Cache-Control: no-store`. A trusted sign-in made to last (`403` reason `trusted` / `temporary`); `409` too old, offline, no answer within 15 s, or asking about itself; `429` while 4 of this device's requests to that PC wait; the PC's no: `403 { reason: "not-shared" }`, `404 { reason: "not-found" }` (no such folder, or one it doesn't show), `409 { reason: "error" }`, with its words in `error` |
| `POST /api/devices/{id}/files/copy` | `{ "share", "path", "names": [...] }` (1–100 names in that folder) → `{ "sending", "skipped": [{ "n", "why" }] }`: the PC sends those it can (files only) to this device; the same errors. **(1.28, `can.files2`)** A name may be inside a folder of it (`"2026/a.jpg"`, from a search) or a folder, sent as a .zip of what it shows (10,000 files and 8 GB at most) |
| `POST /api/devices/{id}/files/icons` | **(1.28, `can.files2`)** `{ "exts": [".pdf", "/", …] }` (1–64 file types, `"/"` a folder) → `{ "icons": { ".pdf": "<PNG, base64>" }, "types": { ".pdf": "PDF Document" } }`: the PC's own icon (48 px) and name for each type. `409 { reason: "old-app" }` from a PC before Beam for Windows 1.20; else the errors above |
| `POST /api/devices/{id}/files/thumbs` | **(1.28)** `{ "share", "path", "names": [...], "px"? }` (1–24 names, px 32–256, 160 when left out) → `{ "thumbs": { "<name>": "<JPEG, base64>" }, "none": [...] }`: Windows' own thumbnails (pictures, videos, PDFs when Windows draws them; never downloading a file that's only in the cloud); a name in neither list wasn't reached in time: ask again |
| `POST /api/devices/{id}/files/preview` | **(1.28)** `{ "share", "path", "name" }` → the file to look at before copying it, as bytes: `Content-Type` one of image/jpeg, image/png, image/gif, image/webp, text/plain, application/pdf (never html or svg); `X-Beam-Preview: picture` (as it is up to 4 MB, else a 2048 px JPEG), `text` (the first 256 KB; `X-Beam-Truncated: 1` when there's more), `pdf` (10 MB at most) or `video` (a frame); `X-Beam-Size`: the file's size. `415 { reason: "no-preview" }` for any other kind of file; waits 45 s |
| `POST /api/devices/{id}/files/search` | **(1.28)** `{ "share", "path", "q" }` (1–100 characters) → `{ "results": [{ "p", "n", "dir"?, "s", "m" }], "more"? }`: names with `q` in them (case not counting) in that folder and every folder below it (`p`: the folder inside `path`); 300 at most, the PC stops after 50,000 entries or about 8 s (`more`) |
| `POST /api/devices/me/files` | the PC's answer: `{ "id", "ok": true, … }` as above, or `{ "id", "ok": false, "reason", "error" }` (1 MB at most, **(1.28)** 16 MB while a preview from it is waited for; names cleaned of control and bidi characters) → `204`; `404` for a request that isn't for this device or timed out |

**(1.52, Beam for Windows 1.40, the work agent 1.5) Files on every PC.** Features `pc-files`, `files-stream`, `files-send`.
A request to a Windows PC 1.40 that allows remote control carries the asker's Tailscale facts (`viewer`: `ip`, `ip4`,
`ip6`, `node`, `user`, `platform`, as a command's); the PC checks them as a remote control request (on its list, from the
machine it was pinned to). An asker that passes sees the PC's drives too (shares with `"drive": true`, ids from the
letter: `00000043` is C:) and a folder's answer says `"write": true`: it may change files there (put, mkdir, new,
rename, delete: as a work PC's, below, to the Recycle Bin). Inside a drive the same rules as a shared folder (nothing
hidden or system, no names starting with `.`, no links). Devices' `can.write` (a Windows PC 1.40 with remote control on;
a work PC) and `can.stream` (a Windows PC 1.40; the work agent 1.5).
- **Items and uploads with `put`** (`PUT /api/file?…&put=1`, `POST /api/uploads { …, put: true }`; only to one PC whose
  files Beam can change): sent to be put into a folder there; its Beam app never saves them by themselves (`put` is in
  the item, the `upload` event and its items). `/files/put` to a Windows PC takes only such items (`400 reason item`).
- **`GET /api/devices/{id}/files/stream?share&path&name`**: the file in pieces. With `Range: bytes=a-b` (or `a-`): one
  piece of 2 MB at most, `206` with `Content-Range`; without: the whole file, piece by piece (`200`). `Content-Type`
  from the name (video, audio, pictures, PDF; text types as `text/plain`, html and svg too; anything else
  `application/octet-stream` with `Content-Disposition: attachment`), `nosniff`, a sandboxing CSP (not on a PDF:
  Chrome shows none sandboxed), `Accept-Ranges: bytes`, never cached. A cookie's request only from Beam's own page
  (`Sec-Fetch-Site: same-origin`, else `403 csrf`). Each piece is a `files-range` `{ id, by, share, path, name, start,
  length, viewer? }` to the PC, which POSTs the bytes to **`/api/devices/me/files/range?id=<ask>`** (raw, 4 MB at most,
  `X-Beam-Size`: the file's size) or answers an error through `/api/devices/me/files`. 8 pieces may wait at once.
- **`POST /api/devices/{id}/files/send { share, path, names, to: { device, share, path } }`**: PC to PC. The asker may
  read them here and change files there (a work PC: a trusted, lasting sign-in; a Windows PC: its Tailscale facts,
  kept with a ticket of 30 minutes and checked there); never between two work PCs (`409 work`). The PC hears
  `files-copy` with `dest: { device, ticket }` and sends them to that PC (`?ticket=` / `ticket` on the upload, `folder`
  for a folder's .zip: the items get `put`, `ticket`, `folder`); as each arrives the server asks that PC to put it
  (`files-put` with `by` the asker, `unzip: [id]` for a folder: unpacked into a new folder of its name), the item goes,
  and the asker hears **`files-sent`** `{ ticket, name, from, to, ok, saved, why? }`. → `{ sending, skipped, ticket }`.

### Beam for Linux (1.22)
Feature `linux`. A Raspberry Pi (or another Linux computer that stays on) as a device of its own: the command-line client
(`cli/beam.js`) run as a service, `beam agent`. `linux/build.mjs` makes it into `dist/beam-linux.js` (the client with
the public update key filled in) + `beam-linux.js.json`, signed (see App updates).

| Method & path | Result |
|---|---|
| `GET /install/linux` | **No sign-in.** The install script (`linux/install.sh`, `text/plain`) with this Beam's address in it: the one the request came to (through `tailscale serve`, the name it was asked for); only a plain host name, else the known public address, else `400`. **(1.23.3, audit 2026-10-11 S-9)** Both this and `beam.js` only over https or to a Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) or loopback address: plain http on a local network gets `403` (the script refuses such an address too, and Add a device shows no command then). On the computer: `curl -fsSL <Beam>/install/linux \| bash [-s -- --name "…" \| --uninstall]` |
| `GET /install/linux/beam.js` | **No sign-in.** The app the script installs (dist's `beam-linux.js`); `404` until it's built |
| `GET /download/linux` | Its updates (signed in), like `/download/windows` |

The script: Linux only, never as root; Node.js 20 or later from the system, else the newest 24 (22 on 32-bit ARM) from
nodejs.org, checked against its SHASUMS256.txt, in `~/.local/share/beam/node`; the app in `~/.local/share/beam/beam.js`;
the `beam` command in `~/.local/bin`; `beam login` (Tailscale sign-in, else a code to approve on another device) with
the device's platform `linux`; a systemd user service `beam.service` (`Restart=always`) and `loginctl enable-linger`
so it starts with the computer. Run again, it updates; `--uninstall` takes away the app and the service.

The app (`beam agent`; the config `~/.beam.json` says `"app": "linux"`, and then every `beam` command there is that
device): every request has `X-Beam-Platform: linux`, `X-Beam-App-Version` and `X-Beam-Profile` (a hash of
`/etc/machine-id` and the user id, so a reinstall merges); it listens like `beam listen` (files to `~/Downloads/Beam`;
text to the clipboard and a notification only with a desktop: it finds the user's Wayland or X session itself); it
sends its status (os, model, storage, bootedAt, temperature, throttled) on each connect (after `hello`), every 15
minutes and when it changes (a start, the firmware's flags, 5 °C either way or across 70 or 80 °C); it answers
`log-request` with its own log (`~/.local/state/beam/beam.log`, never a message's text); and on each connect, each
`app-update` and every 6 hours it takes a newer `linux` update signed with its key, checks it with `node --check`,
replaces its own file and exits (the service starts it again). Only the installed copy updates itself.

**(Beam for Linux 1.1)** On a computer with a desktop (a session in `/usr/share/wayland-sessions` or `xsessions`), the
installed app puts Beam in the menu: `~/.local/share/applications/beam.desktop` (Internet → Beam; Beam's icon in
`~/.local/share/beam/beam.svg`), which runs `beam window`: Beam's pages in a Chromium-family browser's app window with
a profile of its own (`~/.local/share/beam/window`; no such browser: the default browser). The first time (or with
`--sign-in`) the window opens a pairing link (`GET /api/pair`, as `beam open` does), and Beam takes the window for this
computer's device, like any browser on the same machine as a Beam app. Such a page leaves notifications to the app,
which shows them itself (`notify-send`, else the desktop's notification service through `gdbus`). An entry taken out of
the menu by hand isn't put back; `--uninstall` removes it.

**(Beam for Linux 1.2)** Remote control of its screen, turned on only at the computer (`beam control on|off`, or
(1.27.1, Beam for Linux 1.4) the switch in Settings → Security of Beam's window there: `PUT /api/devices/me/control`; status
`remoteControl` when the server lists `vnc`): see "Control for a Linux computer (1.23)".

**(1.23.2, Beam for Linux 1.2.1) Renaming it from its window.** A page that's part of an app (the window, or any browser
linked to the app on its machine) never renames that device by its requests. `PUT /api/devices/me/name { "name" }`
renames a Beam for Linux computer from any of its own sign-ins (the window, the app) → `200 { "name" }` (cleaned like
any device name); event `devices`; `400` for another kind of device or an empty name. The name is the computer's at
once, over the one its app still sends, until the app sends the new one: the app's streams get `rename { "name" }` now
and on each connect until then, and Beam for Linux 1.2.1 keeps it in `~/.beam.json` (`device`) and sends it from then
on (an older app never does: the name set here stays). The web app's Settings → General shows such a page's app's
name (and the footer's "This device"): Beam for Linux's is changed there, another app's only in that app.
`~/.beam.json` is written whole beside itself and then renamed into place (1.2.1).

### Apps on every PC (1.21)
Feature `apps`. The user's own apps, which Beam installs on their PCs (the Windows app 1.16 or later: `can.apps`). An
app comes from a GitHub repository's latest published release, from a file sent here, or from winget. Each PC installs
it for its signed-in user, never raising itself to administrator (an installer that needs that gets Windows' own prompt
there), and only once someone at that PC has allowed it: until then a request makes the PC ask (Install / Always allow /
Not now; the app's `appsAllowed`, turned on only at the PC, see HOST-BRIDGE; from the Windows app 1.16.1 the question
opens there by itself, near the clock, and the app's window shows a bar until it's answered). Adding, changing, installing and
removing need a device signed in for good (`403 { reason: "temporary" }` for a session-only one), and **(1.25)** a trusted
sign-in (`403 { reason: "trusted" }`: an app runs a program on every PC that allows apps). `data/apps.json`, the
files in `data/app-files/<id>/` (both in exports and backups).

App: `{ id (8 hex), kind: "github" | "file" | "winget", name, source ("owner/repo", the winget id, or null), version,
file: { name, size, sha256, type: "exe" | "msi" | "zip" } | null, state: "ready" | "fetching" | "failed", error?,
checkError? (a GitHub check that failed while an earlier version stays), checksum? (GitHub: the release's checksum file,
or null when it publishes none), asset? (the release file chosen), choices? (the release's Windows files when there are
several), run? (a .zip's program), args? (an installer's switches), addedAt, addedBy, checkedAt, updatedAt,
on: { <device id>: { state, version?, error?, where?, also?, at } } }`. A PC's state: `pending` (asked; an offline PC is
asked when it connects), `asked` (waiting for someone at the PC), `installing`, `installed`, `failed`, `declined` (Not now
at the PC), `removing`, **(1.35, Windows app 1.27, feature `apps-found`)** `found`: the PC has the app already, installed
some other way (its own setup, winget; `where`: its folder, or its name in Installed apps), so nothing was installed and
nobody there was asked. Beam never uninstalls or updates a found one (`POST …/uninstall` leaves it out; a new version
isn't offered to it). An `installed` one may say `also`: the app is installed a second time there, outside Beam (where),
and Uninstall removes only Beam's copy. The PC looks before installing: Installed apps (that user's and the PC's, by the
app's name with a version or "(x64)" after it left out), App Paths for a portable .exe, and a folder of the app's name in
its Programs folder that isn't Beam's.

A .zip whose top (or only folder) holds one setup program and no other .exe (named like an installer, not an
uninstaller: HW Blackbox's `HWBlackbox\Setup.exe`), or whose `run` names one, is run rather than unpacked as the app
(1.35, Windows app 1.27): unpacked aside, that program started through Windows (which asks for administrator rights at the
PC when it needs them), the folder deleted after; the PC then counts it as a setup (Windows' Installed apps removes it).

| Method & path | Result |
|---|---|
| `GET /api/apps` | `{ "apps": [App...] }` |
| `POST /api/apps` | `{ "github": "owner/repo" or a github.com address, "asset"?, "name"? }` → `201 { app }` in state `fetching` (the server gets the release in the background: the Windows .exe/.msi/.zip named like the repository first, never other systems' builds; when the release has `<file>.sha256` or a sums file, the file must match it); or `{ "winget": "Publisher.App", "name"? }` → `201`. `409` for one that's there already, or 50 apps |
| `PUT /api/apps/file?name=&label=&version=` | the body is the file (.exe, .msi or .zip, 2 GB at most; no 30 s limit, 60 s without data ends it) → `201 { app }`; `&app=<id>`: a new version of that file app (`200`) |
| `PATCH /api/apps/{id}` | `{ "name"?, "run"? (an .exe path inside the .zip), "args"? (one line), "asset"? (GitHub: another file of the release, fetched again) }` → `{ app }` |
| `DELETE /api/apps/{id}` | `204`; its file goes from the server (the PCs keep what they installed) |
| `POST /api/apps/{id}/check` | GitHub: the latest release now → `{ app }`. A new version goes to the PCs that have it |
| `GET /api/apps/{id}/file` | the file (ranges, `no-cache`) |
| `POST /api/apps/{id}/install` | `{ "devices": [ids] or "all" }` → `{ app, asked: [names], cannot: [names] }` and `app-install { id }` to each (`409` when none can) |
| `POST /api/apps/{id}/uninstall` | `{ "devices": [ids] or "all" }` → `{ app, asked }` and `app-uninstall { id }` (`409` when it isn't installed there through Beam) |
| `POST /api/devices/me/apps` | the PC: `{ "id", "state": "asked" \| "installing" \| "installed" \| "failed" \| "declined" \| "removed" \| "found" (1.35), "version"?, "error"?, "where"? (found) }` → `204` |
| `PUT /api/devices/me/apps` | the PC, after each connect: `{ "apps": [{ "id", "version", "found"?: true, "where"?, "also"? }] }`, what Beam installed and is still there (its own version now: Slate updates itself), (1.35) what it found there instead (`found`, `where`), and another install beside Beam's copy (`also`); one not listed any more is forgotten there → `204` |

Events: `apps { at }` (to every stream: read the list again), `app-install { id, update? }` and `app-uninstall { id }`
(only to that PC's streams). GitHub releases are looked for 3 minutes after a start and every 6 hours (`BEAM_GITHUB_API`
points the server at a stand-in for tests); downloads only from github.com and its download hosts, at every redirect.

### The alerts inbox (1.33)
Feature `inbox`. The user's other programs send their alerts to Beam the way they'd send them to ntfy, and every device
has them in one place (the web app's Alerts row; Android: Alerts in the menu and notifications). Each program ("app")
gets a key in Settings → Alerts (`bn_` and 32 base64url characters: ntfy's topic rule): it posts alerts and nothing
else. Beam's own alerts are in it too (sender `beam`; they pop up as `alert` events, as before). **(1.35.2)** Each
carries a title by its kind: Battery, Storage, Server disk, Tailscale sign-in, Power loss, Setup check, Hardware, Beam
was down, Offline, Back online, Update ("Beam" for any other). The Android app 1.20.2 shows an Alerts row on its main
list too (the newest alert, and how many since the phone's read marker), kept up by `inbox`, `inbox-read` and
`inbox-changed`.

**Posting (no Beam sign-in: the key), as ntfy publishes** (https://docs.ntfy.sh/publish/): the server is
`<Beam's address>/notify`, the topic the key.
- JSON at the root: `POST /notify/` (or `/notify`) `{ topic, message, title?, priority?, tags?, click?, actions?,
  attach?, filename? }`.
- Text: `POST|PUT /notify/<key>` with the message as the body, the rest in headers (`X-Title`, `Title`, `t`;
  `X-Priority`, `Priority`, `prio`, `p`; `X-Tags`, `Tags`, `Tag`, `ta`; `X-Click`, `Click`; `X-Actions`, `Actions`,
  `Action`; `X-Attach`, `Attach`, `a`; `X-Filename`, `Filename`, `file`, `f`; any case; raw UTF-8 or RFC 2047) or the
  same as lowercase query parameters (`m`/`message` for the message).
- GET `/notify/<key>/publish|send|trigger?…`: the query parameters (no body: "triggered").
- A webhook's JSON at `/notify/<key>`: read for its title (title, subject, summary, Discord's embeds), text (message,
  text, body, content, description), link (click, url, link, href) and priority (priority; else level, severity,
  status, event, state words: critical → 5, alert/error/warning/down/firing → 4, info/ok/resolved/clear → 3, low/debug
  → 2); with none of those, the JSON itself is the text.
- The key may also come as `Authorization: Bearer <key>`, Basic with the key as the password, or `?auth=` (base64 of
  either header), the topic then being any name.
- Priorities 1-5 (`min`, `low`, `default`, `high`, `max`/`urgent`): 1-2 are only listed, 3 and up pop up on every
  device (not for a muted or snoozed app). Tags that are emoji names (gemoji's, as ntfy's) become `emojis`, shown
  before the title; the rest stay `tags`. `view` actions (3 at most, http(s)) are kept; an attachment's link is kept,
  never fetched; icons, Markdown, delays, e-mail and calls aren't.
- **(1.48, feature `inbox-sequence`) Sequence ids** (`[-_A-Za-z0-9]{1,64}`): `X-Sequence-ID`, `Sequence-ID` or `SID`
  (header or `?sid=`), JSON `sequence_id`, or the path `POST|PUT /notify/<key>/<seq>`. The same app's alerts with that id
  are replaced by the new one (`inbox { …, replaces: [ids] }`, then `inbox-changed`); the answer says `sequence_id`.
  `PUT|POST|GET /notify/<key>/<seq>/clear` (or `/read`): those alerts get `cleared` (time); `DELETE /notify/<key>/<seq>`:
  they go. Both answer `200 { id, time, event: "message_clear"|"message_delete", topic, sequence_id }` (also when none
  matched). `/json`, `/sse`, `/raw`, `/ws`, `/auth` stay `404` (nothing to subscribe to).
- **(1.48) `http` actions** (JSON `{ action: "http", label, url, method? (POST; GET, PUT, PATCH, DELETE), headers?,
  body?, clear? }`, or the header format's `http, <label>, <url>, method=…, headers.<name>=…, body=…, clear=true`): kept
  with the alert; devices see only `{ label, http: true, clear? }`. 10 headers (Host and framing ones dropped), a body
  up to 4 KB; an action with another method is dropped.
- Limits: the message 4,096 bytes (cut, with "…"), the title 250 characters, tags 512 bytes, a body 64 KB (413); 60
  alerts a minute an app (429 `42908`); 20 posts with a key that isn't one from an address in 10 minutes (429 `42901`).
- Answers as ntfy: `200 { id, time, expires, event: "message", topic, message, title?, priority?, tags?, click? }`;
  errors `{ code, http, error }` (`40301` not a key of this Beam's, `40000` bad input, `40024` bad JSON at the root,
  `40401`, `40501`, `41301`).

Alert: `{ id (16 hex), sender, at, title?, text, priority, emojis?, tags?, click?, actions? [{ label, url } | { label,
http: true, clear? }], attach? { url, name? }, from? (the Tailscale machine, or the server's own computer's name), seq?,
cleared? (ms), pressed? { n, at, by, ok, status } }`. Sender: `{ id (8 hex, or
"beam"), name, builtIn? (Beam's), at, by?, muted, snoozeUntil, lastAt, count, lastFrom? }` (never its key). Kept in
`data/inbox.json` (in exports and backups): 30 days, 300 an app, 2000 in all. The log names the app that posted and
from where, never an alert's words or a key.

| Method & path | Result |
|---|---|
| `GET /api/inbox` | `{ senders (Beam's first), alerts (newest first, 500), read }` (`read`: when this device last looked) |
| `PUT /api/inbox/read` | `{ at }` → `{ read }`: this device has looked up to `at` (its other streams hear `inbox-read`) |
| `POST /api/inbox/senders` | `{ name }` (1-60 characters, its own) → `201 { sender, key, server, url, localServer, localUrl, topic }`: the key only now (kept hashed); `server`/`url` at Beam's tailnet address (https), `local…` at this PC's own (`http://127.0.0.1:<port>`); 50 apps at most |
| `PATCH /api/inbox/senders/{id}` | `{ name?, muted?, snoozeUntil? (ms, within 7 days; 0: not) }` → `{ sender }` |
| `POST /api/inbox/senders/{id}/key` | a new key (the old one stops at once) → as when added |
| `DELETE /api/inbox/senders/{id}` | `204`: the app and its alerts go |
| `DELETE /api/inbox/alerts/{id}` | `{ deleted: 1 }` |
| `DELETE /api/inbox/alerts?sender=<id>` | all of that app's (`beam`: Beam's own) → `{ deleted }` |
| `POST /api/inbox/alerts/{id}/actions/{n}` | **(1.48)** one of its `http` actions (n 0-2), sent by Beam's server only to the machine the app posted it from (its Tailscale name, MagicDNS name or address; `localhost` for an app on the server's own PC; else `409 reason "host"`), no redirects, 15 s → `{ ok, status, cleared }` (`502` when it answers otherwise or not at all: `reason "unreachable"`); `clear` and 2xx: the alert's `cleared`; 30 a minute a device; the log never has its address, headers or body |

All need a trusted sign-in (`403 { reason: "trusted" }`); changes one made to last. Events (trusted streams only):
`inbox { alert, notify, sender }` (urgent for a background stream when `notify`), `inbox-changed { at }` (apps added,
changed or removed; alerts deleted: read the list again), `inbox-read { at }` (the device's own streams).

### Commands on a PC (1.32)
Feature `commands`. A PowerShell or Command Prompt command on one of the user's PCs (Beam for Windows 1.25+), its output
back while it runs. Who may: a device that may control that PC (remote control's rules: a sign-in for good, trusted,
not the CLI or a Linux computer, of one of this Beam's Tailscale owners: `403 { reason }` as `POST /api/rc/sessions`,
the Windows app's window with its device key), and only once "Allow commands too" is on at that PC (status `commands`,
below; `can.commands`). The PC checks the asker again (its own remote control list, the Tailscale machine each device was
pinned to) and may refuse. It runs as the PC's signed-in user, in a hidden window, never as administrator. The output
goes to the sign-in that asked; the server's log says who ran one where and how it ended, never the command or its
output. **(1.59)** The audit record (below) keeps the command's text and what it printed.

| Method & path | Result |
|---|---|
| `POST /api/devices/{id}/commands` | `{ "shell": "powershell" or "cmd", "command" }` (8000 characters at most; Command Prompt takes one line). Before it starts: `400`, `403`, `409 { reason: "off" | "not-allowed" | "old-app" | "offline" | "self" | "no-tailscale" }`, `429` (30 a minute; `reason: "busy"`: 4 running on that PC). Else `200` with `text/event-stream`: the command's own events (below), until it ends |
| `GET /api/commands/{run}?from=<seq>` | the same sign-in watches it again from the event after `seq` (its connection dropped): the last 1 MB of events is held, a minute after the end too; `event: gap { from, to }` first when more came meanwhile. Nobody watching for a minute: the command is stopped. `404` for anyone else |
| `POST /api/commands/{run}/stop` | `202`: the PC stops it (the whole process tree); the stream then ends with `stopped` |

Its events, each with `seq` (a ping comment every 20 s): `start { id, pc: { id, name }, shell, at }`, `running {}` (the
PC took it), `out { out: [{ s: "o" (standard output) or "e" (errors), t }] }`, then `end { code, ms, stopped?, cut? }` or
`end { error, reason }` (refused or lost: `not-listed`, `declined`, `off`, `busy`, `no-answer`, `lost`, `revoked`,
`server`). Closing the page's panel stops what still runs.

To the PC (its own app's streams only): `command-run { id, from, by, at, shell, command, viewer: { ip, ip4, ip6, node,
user, platform } }`, `command-stop { id }`. From the PC: `POST /api/devices/me/commands { id, seq (1, 2, … : one sent
again is ignored), running?, out?, end?: { code, ms, stopped?, cut? }, error?, reason? }` → `{ stop }` (stop it now), or
`404 { reason: "gone" }` (stopped, or Beam restarted: stop it). It posts at least every 30 s while one runs; 90 s of
nothing ends it as `lost`.

### The audit record (1.59)
Feature `audit`. Everything done through Beam to the devices, kept a year in `data/audit` (in backups and exports): who
did it (`by`: the device, or `{ name }` for the master key), from where (`from: { ip, node, user }`: the address, and the
Tailscale machine and account behind it), to which device (`pc`), what (`what`: words; never a command's text, its
output, a path or a file's name) and the details (`d`). Kinds: `command` (`run` with `d: { shell, as, chars, text }`,
then `ended` with `d: { code, ms, stopped?, cut? } or { error, reason }` and `out: { bytes, sha256?, cut? }`), `control`
(`start`, `ended`, `rdp`), `files` (`copy`, `open`, `put`, `mkdir`, `new`, `rename`, `delete`, `send`), `apps` (`add`,
`change`, `remove`, `install`, `uninstall`), `power` (`restart`, `shutdown`, `signout`, `lock`, `cancel`, `wake`, `ring`,
`ring-stop`), `collect` (the kind asked for, `beam-log`), `phone` (`reply`, `action`, `dismiss`), `access` (sign-ins
approved or denied, trust, devices removed, work PCs, keys made or removed, the password, signing out the others),
`settings` (`beam`, `device`), `switch` (`on`, `off`: a PC's own switches as it reports them, or turned off from
another device), `beam` (`export`, `stop`, `release`). A command's output is kept as it comes (1 MB at most; outputs
over 500 MB in all go, the oldest first: their entries stay).

Each entry: `{ seq, at, kind, act, by?, from?, pc?, what, d?, ref? (the entry it ends), p, h }`: `h` is the SHA-256 of
the entry's line before its `h`, `p` the entry before's `h`, so a line changed, taken out or put in breaks the chain.
Read by a trusted sign-in made to last (never a session-only one, never a work PC: `403`), as the activity log.

| Method & path | Result |
|---|---|
| `GET /api/audit?pc=&by=&kind=&q=&before=<seq>&since=<ms>&limit=` | `{ entries, more, kinds, seq }`: newest first (100 by default, 500 at most); `pc`/`by` a device id, `q` words anywhere in an entry (a command's text too), `before` for the next page. A `run` or `start` entry has its `ended` one in `end` when both are listed |
| `GET /api/audit/{seq}/output` | a command's kept output (`text/plain; charset=utf-8`), or `404` (it printed nothing, or it was taken away as older) |
| `GET /api/audit/verify` | `{ ok, checked, first?, last?, outputs, broken?: { month, line, seq?, why } }`: the whole chain, and each kept output against its entry's SHA-256 |

### Sites (1.31)
Feature `sites`. The web pages the user's machines serve over Tailscale, in one list on every device (the web app's
globe, Android's Sites). **Found** ones: each Beam for Windows (1.24) reports the pages its own PC serves to the tailnet
(status `sites`, below), listed at that PC's Tailscale name (`http://<its MagicDNS name>:<port>/`); only a device with a
trusted sign-in of its own counts. **Added** ones: an address the user typed (a Raspberry Pi's page, a NAS's), at most
50. The server checks each site that isn't hidden when the list is read and the last check is over 2 minutes old (all at
once, 5 s each; nothing runs while nobody looks): whether it answers (any HTTP answer under 500), its `<title>` (one
redirect on the same machine followed: a sign-in page's title), and its icon (a PNG, ICO, GIF, JPEG or WebP it links,
or `/favicon.ico`; 32 KB at most, never SVG; kept 6 hours; **(1.34.1)** only on the page's own machine, and at most
512 px a side by its header). The check sends no cookies or sign-ins. Reading and changing
need a trusted sign-in (`403 { reason: "trusted" }`: the list is a map of the tailnet's services); changing needs one for
good (`403 { reason: "temporary" }`). `data/sites.json` holds the added ones and found ones' names and hiding (in
exports and backups); a removed device's go with it.

Site: `{ id, kind: "found" | "added", url, host (what to show: "shop-pc:8000"), name (the user's, else the page's title,
else host), renamed?, title?, hidden? (found only), alsoFound? (added, and a PC lists it too), device?, deviceName?,
deviceOnline? (found: its PC's Beam), up? (true/false once checked), status?, problem? (why it didn't answer, in words),
ms?, checkedAt?, icon? (a data: URL) }`. A found one's id is `<device id>.<port>`, an added one's 8 hex characters.

| Method & path | Result |
|---|---|
| `GET /api/sites` | `{ "sites": [Site...], "checking", "checkedAt" }`, by name (hidden ones last). Starts a check when the last one is over 2 minutes old |
| `POST /api/sites/check` | `202 { checking }`: every site again now (at most every 10 s) |
| `POST /api/sites` | `{ "url", "name"? }` → `201 { site }` once it's been checked. `url` is http(s) (`my-pi:8080` means `http://my-pi:8080/`), no user name or password; `409` when it's in the list already or there are 50; a hidden found one with that address is shown again (`200`) |
| `PATCH /api/sites/{id}` | `{ "name"? (null or "": the page's title again), "url"? (added only), "hidden"? (found only) }` → `{ site }` |
| `DELETE /api/sites/{id}` | an added one: `204`. A found one is hidden instead (`400`) |

Events: `sites { at }` (to every stream) when the list changed or a check finished: read it again.

### Weather (1.36)
Feature `weather`. LocalCast (the user's own forecaster: a web page on the tailnet, as Sites finds it) as a Weather row
on every device, opening LocalCast's own page as it is. Beam doesn't change LocalCast: it reads its page data
(`<its page>api/dashboard`) for the row. Where it is: `BEAM_WEATHER_URL` (`off`: none), else the setting `weather`
(`{ "url" }`, or `false`: none), else the first Site titled LocalCast (found or added, not hidden).

| Method & path | Result |
|---|---|
| `GET /api/weather` | `{ "url", "how": "found"\|"set"\|"env", "at", "summaryAt", "name", "locale", "units": "imperial"\|"metric", "now": { "temp", "feels", "text", "kind", "day", "age" }, "today": { "hi", "lo", "pop" }, "hazards": [{ "title", "kind", "official"? }], "error"? }`; `{ "url": null, "off" }` when there's none. Temperatures in °C as LocalCast gives them (`units` says how its page shows them); read at most once a minute (one read for many asks); a read that fails keeps the last summary, with `error` (in words). Trusted sign-ins (`403 trusted`), as the Sites list |
| `PATCH /api/settings { "weather": { "url" } \| false \| null }` | Trusted sign-ins; `url` http(s) without a user name or password (`400`); `null` finds it among the Sites again; `409` when `BEAM_WEATHER_URL` sets it. `GET /api/settings` → `weather: { url, how, off, fixed }` |

### The Building row (1.51)
Feature `building`. A building's monitoring hub (its own web page on the tailnet) can give a read-only status feed:
`GET <its address>` with `Authorization: Bearer <its key>`. Beam reads it for the Building row while someone looks
(at most every 30 s, one read for many asks) and keeps only the known fields: `hub`, `site_label` (or `site`),
`link`, `generated_at`, `overall { state, title, summary }`, `counts { attention, acknowledged_or_snoozed, digest,
notes }`, `tiles [{ key, label, word, detail, state, link }]` (24 at most) and `attention` (50 at most: `title`, or
`label`/`name`/`summary`/`text`; `detail`/`message`/`body`; `where`/`system`/`source`/`site`; `state`/`level`/
`severity`; `link`/`url`; `at`/`since`/`raised_at`/`created_at`/`time`). States become `ok` (ok, green, good, up,
clear), `warn` (amber, yellow, warning, check, degraded…), `bad` (red, critical, error, alarm, down, failed…) or
`unknown`; an attention item is never `ok`. Text is one line, cut to size; a link is kept only on the hub's own
machine (http or https).

| Method & path | Result |
|---|---|
| `GET /api/building` | `{ "set": false }`, or `{ "set": true, "url", "key" (8 hex: the key's fingerprint, never the key), "since", "by", "checkedAt", "statusAt", "status": { "hub", "site", "link", "at", "overall", "tiles", "attention", "counts": { "attention", "snoozed", "digest", "notes" } } \| null, "error"?, "reason"? }`. A read that fails keeps the last status, with `error` (in words) and `reason` (`key`: the hub refused it, `down`: no answer, `answer`: not a status). Trusted sign-ins (`403 trusted`); never a work PC |
| `PUT /api/building { "url", "key"? }` | Trusted, lasting sign-ins. `url` http(s) without a user name or password; `key` printable, 8-200 characters, no spaces (left out: the one set stays). Read once first: `400` with `reason` `key`, `down` or `answer` when that fails, and nothing is kept. `200` as GET; the `building` event to trusted sign-ins |
| `DELETE /api/building` | Forgets the address and the key (`204`); the `building` event |

The key stays on the server (settings.json): never in an answer, an event or the log.

### Items
| Method & path | Result |
|---|---|
| `GET /api/items` | `{ "items": [Item...], "cursor" }`, newest first (`cursor` is 1.4) |
| `GET /api/items?since=<cursor>` | **(1.4)** only what changed since that cursor: `{ "items", "deleted", "cursor", "delta": true }`, or the full list with `"delta": false` (see Delta sync) |
| `GET /api/items/{id}` | the full Item; **(1.40, feature `sha256`)** a file's has `sha256` (its SHA-256 in hex; lists and events leave it out) |
| `GET /api/items/{id}/text` | full text as `text/plain`. Sends `ETag`/`Last-Modified` (`304` with `If-None-Match`) (v3) |
| `POST /api/items/{id}/ack` | Mark as delivered to the calling device → `{ "id", "delivered" }` |
| `PATCH /api/items/{id}` | **(v3)** `{ "pinned": true|false }` and **(1.14, feature `edit`)** `{ "text": "…" }` (a text's new words: its sender's device, or **(1.30.1)** an approved sign-in, else `403 {reason: "trusted"}`; `edited` is set; a long one goes to data/texts as when it was sent; `400` for a file or nothing left); **(1.34, feature `notes`)** `{ "done": true|false }` (a note ticked off: notes only,
else `400`; any device) → the Item; event `update` (a note's always carries `done`) |
| `PUT /api/items/{id}/reactions/{emoji}`, `DELETE …` | **(1.14, feature `reactions`)** this device's reaction (one emoji, at most 16 characters, URL-encoded in the path) on or off → `200` + the Item; at most 20 kinds on an item (`409`); event `update` |
| `POST /api/items/{id}/forward` | **(v3)** `{ "to": [...] }` → `201` + a new Item from the caller with the same content (files are hard-linked, not copied) |
| `POST /api/items/{id}/fastlink` | **(1.13, feature `fast-links`)** `{ "hours": 1–720 }` (default 24; **1.15:** also `"maxDownloads": 1–1000` and `"removeLocation": true`, Beam Family's choices: see docs/FAMILY.md) → `201 { "link": { "id", "url", "expires", "created", "downloads", "by", "maxDownloads", "removeLocation" } }`: a link anyone can download this file with, without Beam or signing in, until it runs out. Beam Family on the same machine makes it (its local admin API, with the control.key in `BEAM_FAMILY_DATA`; docs/FAMILY.md), from the file itself: a hard link on the same drive, else a copy the link follows as it arrives. `400` not a file, or hours out of range; `404` not on the server any more; `503` Beam Family isn't set up, answering, or new enough; Family's own errors pass on (`409` no owner yet, `429` 50 links working, `507` storage full) |
| `POST /api/items/delete` | **(v3)** `{ "ids": [...] }` (up to 1000) → `{ "deleted": n }`; events `delete` |
| `POST /api/items/ack` | **(1.23.4)** `{ "ids": [...] }` (up to 1000): several marked as delivered to the calling device at once (the web app sends what it has seen in one request) → `{ "delivered": { id: { device: time } } }` for the items that exist; an event `update` for each one that changed |
| `PUT /api/items/{id}/thumb` | **(v3)** body = a JPEG or WebP thumbnail (`Content-Type: image/jpeg|image/webp`, ≤ 256 KB; Beam's apps make them 640 px on the longest side since 1.23.4, 320 before; **(1.24.1)** a device that showed a picture from its original makes one when it has none), only for image/video items → `204`; event `update` with `thumb: true`. **(1.30)** its header must say its size, at most 2048 px a side (`400` otherwise) |
| `GET /api/items/{id}/thumb` | **(v3)** the thumbnail, or `404` |
| `DELETE /api/items/{id}` | Delete one → `204` |
| `DELETE /api/items` | Delete all → `{ "deleted": n }`. **(1.30.1)** An approved (`403 trusted`), lasting (`403 temporary`) sign-in only |
| `GET /api/latest/text` | Newest text *for the calling device* (or any, without a device id), `text/plain`. `404` if none |
| `GET /api/latest?kind=text|file` | Newest item for the calling device → the full Item, `404` if none |

### Delta sync (1.4)
`GET /api/items?since=<cursor>` (feature `items-since`), with a `cursor` from an earlier `GET /api/items` of this
server:
- `{ "items": [Item...], "deleted": ["<id>", ...], "cursor": "<new cursor>", "delta": true }`:
  - `items`: every item created or changed in any way since the cursor (delivered, pinned, thumbnail …), cut like the
    list (texts over 16 KB are truncated), newest first;
  - `deleted`: the ids removed since then (it may include ids you never saw; ignore those).
- To update a cached list: drop the `deleted` ids, then replace or add each of `items` by id. The result equals a full
  `GET /api/items` at that moment. Keep the new `cursor` with the list.
- When the server can't answer exactly it sends the full list with `"delta": false` (replace your cache). That happens
  for a cursor that is unknown, garbled or from another server, after the server restarted (cursors live as long as
  the server process), after an import or restore, after a device merge (`refresh` event) since the cursor, and for a
  cursor older than the last 10,000 deletions.
- Clients: store the cursor with the cached list; after every (re)connect fetch with `since`; fetch the full list when
  `delta` is false, on a `refresh` event, or when the cache is empty.

### Sending text
`POST /api/text` with JSON `{ "text": "hello", "to": ["<device id>", ...] }` → `201` + Item.
- **(1.14, feature `replies`)** `"reply": "<item id>"` makes it a reply: the item gets `reply` (see the Item's fields),
  a preview of what it answers as it was then. `400` for something that isn't an item id.
- **(1.30.2)** `"nonce": "<8–64 of A–Z a–z 0–9 _ ->"`: the client's own id for this text, the same on each try. The same
  device sending the same nonce again within 15 minutes (its answer was lost on the way) gets `200` + the first item,
  and nothing new is made. The web app and the Android app (1.16.1) send one; older servers ignore it.
- Omit `to`, or pass `[]` or `null`, to send to all devices.
- **(v3)** `to` must be a list of strings or a comma-separated string. Anything else is `400` (it used to silently
  mean "everyone").
- Plain-text bodies also work (not from browsers), with targets in the `X-Beam-To: id1,id2` header or the
  `?to=id1,id2` query.
- **Targets may be device ids (merged-away ids are followed, v3) or device names** (matched case-insensitively). An
  unknown target returns `400`.
- **(1.34)** The target name `notes` (any case; a device or alias of that name comes first) is the caller's own
  device: a note. Without a device id (the master key alone) it's `400`. The same for files and forwards.
- Up to 5 MB. **(1.7.3)** All texts on their way in together hold at most 64 MB of the server's memory; beyond that
  a sender gets `503` with `Retry-After` and tries again.

### Sending files: simple (small files, curl, Shortcuts)
`PUT /api/file?name=<url-encoded name>&to=<ids or names, comma-separated>` (v3: optional `&w=&h=`). The body is the
raw file bytes (not multipart) → `201` + Item. **(1.40)** Optional `&sha256=<hex>`: the file's SHA-256; other bytes
arriving → `422 { "code": "checksum" }` and no item.

### Sending files: resumable (use this in apps, required for large files)
1. `POST /api/uploads` with JSON `{ "name": "video.mp4", "size": 123456789, "mime": "video/mp4", "to": [...], "w", "h" }`
   → `201 { "id", "name", "size", "offset": 0, "chunkSize": 8388608, "maxChunkSize" }` (`maxChunkSize` is 1.4).
   - `507` (v3) when the server hasn't room for it: less than the size plus 100 MB free, or the storage limit is
     reached.
2. Repeat `PUT /api/uploads/{id}?offset={offset}` with the next chunk (up to `chunkSize` bytes; **(1.4)** up to
   `maxChunkSize` when the server has the feature `big-chunks`) as the raw body (`Content-Type: application/octet-stream`):
   - → `200 { "offset": <new offset>, "done": false }`, then keep going
   - → `201 { "done": true, "item": Item }` after the last byte
   - A zero-byte file completes on a single `PUT ?offset=0` with an empty body.
3. After a network error, `GET /api/uploads/{id}` → `{ "id", "name", "size", "offset", "received" }` and resume from
   `offset`. **(1.15.1)** `received` is what has reached the server, a chunk still arriving included (`offset` moves
   only when a chunk ends): for downloads of a file still arriving, below.
   - A `PUT` with the wrong offset returns `409 { "error", "offset": <actual> }`. Resume from that.
   - **(1.4)** The server fsyncs an upload every 64 MB or 4 s, when a `PUT` breaks off and before it finishes, and
     after a crash or power cut it goes on from the last fsynced point (never from bytes that may not have reached
     its disk). So the offset can be earlier than the last reply said: the next `PUT` then gets the `409` above.
   - **(1.4)** A `PUT` refused before its body is read (`409`, `413`, `507`, or `401`/`403`) is answered with
     `Connection: close`, and the server closes the connection once the answer is sent instead of reading the rest.
     Stop sending. If the connection breaks before you see the answer, ask `GET /api/uploads/{id}` for the offset.
   - A `409` "still being written" means another `PUT` for this upload is in progress. **(v3)** A chunk that has
     received nothing for 30 s is taken over by the next `PUT`, and one with no data for 60 s is cut off. So retry
     after a short wait; the upload never stays stuck.
4. Cancel with `DELETE /api/uploads/{id}` → `204` (also while a chunk is in flight). Unfinished uploads are deleted
   after 24 hours idle. **(1.35.2)** An upload that finished while its cancel waited for the chunk in flight answers
   `409 { "error": "It had finished already", "id" }` (the item stays; before, an `upload-cancelled` went out for it).
5. The finished item has the same id as the upload. If the final response was lost, `GET /api/items/{id}` returns it.

**A SHA-256 for every upload (1.40, feature `sha256`).** The server keeps each upload's SHA-256 while its bytes are
written (no second read; after a restart it reads the partial file once, at the next `PUT`), and the finished item has
it (`sha256`: `GET /api/items/{id}`, the finishing `201`; `GET /api/file`'s `Repr-Digest`, below).
- Send the file's own SHA-256 (hex): `"sha256"` in `POST /api/uploads`, or `&sha256=<hex>` on any `PUT` (the
  Windows app and `beam` put it on the last one, read from the file beside the upload). Not 64 hex digits → `400`.
- If the bytes the server has aren't those, the last `PUT` gets `422 { "error", "code": "checksum" }`: the upload is
  dropped (`upload-cancelled` with `"damaged": true`) and never becomes an item. Send it again from the start (the
  apps do, once). Without one from the sender, the item's `sha256` is that of what reached the server.

**Big chunks (1.4, feature `big-chunks`).** Each chunk waits a full round trip for its reply before the next one
starts: with 8 MB chunks at 25 ms and 50 MB/s that leaves the link idle about 20 % of the time.
- `maxChunkSize` (in `POST /api/uploads`, `GET /api/uploads/{id}` and `GET /api/info`) is the largest body one `PUT`
  may carry. It equals `maxUpload`.
- An interrupted `PUT` keeps every byte that reached the server. `GET /api/uploads/{id}` gives the offset to go on from,
  so a big chunk risks nothing.
- **Recommended: adaptive chunks.** Size each `PUT` to about 4 s at the rate the previous chunks reached, at least
  64 MB, at most `maxChunkSize` and the rest of the file. Start with 64 MB. Stream each chunk from disk (never read a
  chunk into memory).
- A single `PUT` for the whole rest of the file is allowed but not recommended: apps reach the server through
  `tailscale serve` (a reverse proxy), and requests that run for many minutes haven't been verified there.
- Skip `Expect: 100-continue`: it costs another round trip per chunk.

### Downloading files
`GET /api/file/{id}` returns the bytes with `Content-Disposition: attachment`, `Content-Length` and **Range support**,
so interrupted downloads can resume with `Range: bytes=N-`.
- **(v3)** It also sends `ETag` and `Last-Modified`, and honours `If-Range` and `If-None-Match`.
- An invalid range such as `bytes=5-2` is ignored (`200`).
- A zero-byte file always answers `200`.
- Add `?inline` to view images, video or audio in a browser (never SVG or HTML).
- **(1.40, feature `sha256`)** `Repr-Digest: sha-256=:<base64>:` (RFC 9530): the whole file's SHA-256, on a `206`
  too. Check what you saved against it; not the same → delete it and download again. A file still arriving (below)
  has none until it is an item: then `GET /api/items/{id}` has `sha256` (no item and no upload any more: the server
  refused the sender's copy, or it was cancelled). Items from before 1.40 have none.

**Downloads while the upload is still running (1.4, feature `live-download`).** `GET /api/file/{id}` also works with
the id of an upload that is still arriving (from the `upload` event), with the same sign-in rules as a finished file:
- The answer is `200` (or `206` for a range) with `Content-Length` = the final size, sent at once; the bytes follow as
  they reach the server. A range beyond what has arrived waits for it.
- It is cut off (the body ends short) when no new bytes arrive for 60 s, or when the upload is cancelled. Resume as
  after any broken download: `Range: bytes=N-` with `If-Range: <ETag>`. On `upload-cancelled`, give up and delete the
  partial file.
- The `ETag` (`"f-<id>-<size>"`) is the same before and after the upload finishes, so `If-Range` resumes across the
  finish. There is no `Last-Modified` until it finishes, so use the ETag.
- The server reads what arrived from its disk, so a slow download never slows the upload.
- Apps that save received files automatically may start on the first `upload` event for them (the Windows app does for
  files of 32 MB or more).
- **(1.15.1)** After a broken download of such a file, `GET /api/uploads/{id}` says how far the upload has got:
  `received` past what you have means the sender is still sending, so go on at once; otherwise wait for the next
  `upload` event (in background mode only the first one is urgent, so also look again now and then).

### Live events
`GET /api/events?device=<id>&name=<uri-encoded name>&platform=<platform>` is a Server-Sent Events stream:

| event | data |
|---|---|
| `hello` | **(v3)** always first: `{ "serverId", "version", "api", "web" }`. `web` is a short hash of the web app's files: a page can reload when it changes. **(1.4)** Also `"features"` (as in `GET /api/info`), `"stream"` (this stream's id, for poke), `"mode"` and `"ping"` (the effective heartbeat in seconds). **(1.5)** Also `"instance"`: a new value means the server restarted (as in `GET /api/hello`). **(1.27)** Also `"appearance"`: the look for all devices, or `null` |
| `ping` | **(v3)** `{}` after 25 s without other data (it was a `: ping` comment). **(1.4)** After `ping` seconds; `{ "poke": true }` answers a poke |
| `item` | an Item (new item) |
| `delete` | `{ "id" }` |
| `update` | `{ "id", "delivered", "pinned", "thumb" }`. The item's delivery receipts, pin or thumbnail changed. `delivered` is always the complete map (v3 adds `pinned`, `thumb`). **(1.14)** Also `reactions` (always the complete map: `{}` when none are left) and, once a text was edited, `edited`, `text` (cut as in lists) and `truncated` (with `textLength`) |
| `devices` | `{ "devices": [Device...] }` (someone came online, went offline or was renamed) |
| `refresh` | `{ "reason" }`. Devices were linked, so item senders/targets changed: re-fetch `GET /api/items` |
| `read` | **(v3)** `{ "device", "conversation", "ts" }`: a read marker moved (see Conversations) |
| `upload` | **(v3)** `{ "id", "name", "size", "offset", "mime", "from", "device", "to" }`: an upload started or progressed (at most once a second per upload), for "incoming 35%" |
| `upload-done` | **(v3)** `{ "id" }`, followed by the `item` event |
| `upload-cancelled` | **(v3)** `{ "id" }` (cancelled or expired); **(1.40)** `"damaged": true` when the server refused it (its SHA-256 isn't the sender's) |
| `settings` | **(v3)** the settings object, after a change |
| `moved` | **(v3)** `{ "movedTo" }`: Beam moved (see above); the stream closes |
| `ring` | **(1.3)** `{ "device", "by", "from", "stop", "at" }`: ring (or stop ringing) the device `device`; everyone else ignores it |
| `alert` | **(1.3)** `{ "id", "kind", "device", "level", "text", "at" }` (see Alerts); ignore ones where `device` is you, except `serverDisk`, `tailscaleKey` (1.17) and `powerLoss` (1.18) |
| `speed-test` | **(1.18)** `{ "id" }`, to the asked device's own streams only (at once): run a speed test (see Speed tests) and send the result with this `id` |
| `sites` | **(1.31)** `{ "at" }`: the Sites list changed or a check finished (see Sites) |
| `inbox` | **(1.33)** `{ "alert", "notify", "sender" }`: an alert in the alerts inbox (trusted streams; see The alerts inbox) |
| `inbox-changed` | **(1.33)** `{ "at" }`: its apps or alerts changed: read it again |
| `inbox-read` | **(1.33)** `{ "at" }`: this device looked at the alerts up to `at` (its own streams) |
| `log-request` | **(1.20)** `{ "id" }`, to the asked PC's (or (1.53) phone's) own streams only (at once): send the end of its log with this `id` (see A PC's log) |
| `files-request`, `files-copy` | **(1.26)** `{ "id", "by", "byName", "share", "path" }` (+ `"names"` for a copy), to the asked PC's own streams only (at once): answer with this `id` if `by` is one of the folder's devices (see Shared folders) |
| `files-icons`, `files-thumbs`, `files-preview`, `files-search` | **(1.28)** the same, with `"exts"`, `"names"` + `"px"`, `"name"` or `"q"`: to a PC with Beam for Windows 1.20 or later only |
| `wake-relay` | **(1.24)** `{ "device", "name", "macs", "by" }`, to one stream of each connected Beam for Linux 1.3+ (not the device itself): send Wake-on-LAN for those MAC addresses on this computer's networks |
| `notification`, `notification-removed`, `notification-request`, `notification-request-done` | **(1.5)** see Phone notifications; only the devices concerned get them, urgent on background streams |
| `rc-request`, `rc-signal`, `rc-end`, `rc-disable` | **(1.6)** see Remote control; only the devices named get them, urgent on background streams |
| `rc-sessions` | **(1.6)** the remote control sessions going on, to everyone (not urgent) |
| `login-request`, `login-request-done` | see Signing in |
| `app-update` | see App updates |

Other notes on the stream:
- If nothing arrives for about 70 seconds, treat the connection as dead and reconnect. **(1.4)** With the feature
  `stream-modes`: after `2 × ping + 20` seconds (`ping` from `hello`). Reconnect with backoff (1s, 2s, 4s … up to 30s).
- After every (re)connect, call `GET /api/items` and process anything for you that you haven't handled yet (track
  handled item ids): events sent while you were disconnected are not replayed.
- A client that stops reading (over 1 MB unread) is disconnected (v3).
- `HEAD /api/events` is refused (`405`).

### Background streams (1.4)
With the feature `stream-modes`, `GET /api/events` takes `mode=foreground|background` and `ping=<seconds>`:

| | `foreground` (the default) | `background` |
|---|---|---|
| Heartbeat (`ping`) | 25 s | 180 s |
| Events | sent at once | urgent ones at once; the rest are held until the next heartbeat |

- `ping=` sets the heartbeat explicitly: 15–300 s (clamped).
- **Urgent** (sent at once, after anything held, so the order is kept):
  - an `item` for this device (`to` empty or containing it, `from` not it);
  - the first `upload` event of an upload for this device (the one sent when it is created; same rule on `to` and
    `from`), so apps can start a live download;
  - a `ring` for this device;
  - an `alert` that isn't about this device (and `serverDisk`);
  - `login-request`, `login-request-done` and `moved`;
  - **(1.5)** the `notification…` events (only the devices concerned get them), and a `devices` event sent when this
    device's `settings` change (any older `devices` event the stream holds is dropped);
  - **(1.6)** `rc-request`, `rc-signal`, `rc-end` and `rc-disable` (only the devices named get them).
- **Everything else is held** and goes out, in order, when the heartbeat is due, instead of the `ping`: any data counts
  as the heartbeat. Held events that only describe the latest state are merged: only the latest `devices` (and
  **(1.6)** `rc-sessions`), the latest `upload` per upload id (progress) and the latest `update` per item are kept. Past
  100 held events they go out early.
- Presence is unchanged: a device stays `online` while its stream is open. With 180 s heartbeats a phone that vanished
  may look online a few minutes longer.
- The server closes a stream after `2 × ping + 30` seconds without any traffic.

**Poke.** `POST /api/events/poke { "stream": "<id from hello>", "mode"?: "foreground"|"background", "ping"?: <seconds> }`:
- The stream is open and yours (same sign-in, or with the master key the same device) → `200 { "alive": true, "mode",
  "ping" }`. The stream gets anything held at once, then `ping { "poke": true }`. `mode` and `ping` change on the open
  stream without reconnecting (a new `mode` without `ping` takes that mode's default heartbeat).
- Otherwise → `200 { "alive": false }`: reconnect now.
- `400` for anything else in the body, an unknown `mode` or a `ping` that isn't a number.
- When to poke: when the app comes on screen (switch to `foreground`), when it leaves the screen (switch to
  `background`), and after a network change or waking from sleep. If `alive` is false, or the poke's ping doesn't
  arrive within about 5 s, reconnect.

### Phone notifications (1.5)
A phone shares the notifications of the apps its user picked; devices with `settings.phoneNotifications` on show
them and can reply, run an action or dismiss, which the phone then does. Feature `phone-notifications`.

- **Audience** of a phone's notifications: every device with `phoneNotifications: true`, except that phone.
- **(1.25) Trusted only.** The phone's sign-in that shares them, the audience's that see or act on them, and the one
  that turns `phoneNotifications` on must be trusted (`403 { "reason": "trusted" }`); `notification`,
  `notification-request` and `notification-request-done` go only to trusted sign-ins' streams (a browser that
  same-machine linking merged into a PC shares the PC's id, not its trust).
- **Privacy:** the content (titles, texts, lines, replies) lives only in the server's memory: never in a file, never in
  the log (log lines name the app at most). Only the audience gets it. Clients keep it in memory too. A server
  restart forgets every notification; its stream `hello` then has a new `instance`, and phones send their active
  notifications again.
- **Events** about notifications go only to the devices concerned and are urgent: a background stream gets them at
  once, and no other stream is written to.
- **A device's own switch**, changed on any device (that one included): when the value changes, that device's
  streams get a `devices` event with the new list at once. Any older `devices` event they still hold is dropped
  first, so nothing from before the change arrives after it. Other devices get the usual `devices` event (held on
  background streams). Switched off, the device first gets `notification-removed { "all": true }` (without `device`):
  drop every notification shown, of every phone.

**Notification**
```json
{ "id": "<phone device id>/<key>", "device": "<phone device id>", "deviceName": "Robin Phone",
  "app": "com.whatsapp", "appName": "WhatsApp", "icon": "<sha256 of the icon PNG>" | null,
  "title": "Mom", "text": "Dinner at 7?", "lines": ["Mom: Dinner at 7?", "Dad: 👍"], "conversation": "Family" | null,
  "when": 1790723000000, "posted": 1790723000050 | null, "silent": false, "resent": false,
  "actions": [ { "id": "a0", "title": "Reply", "reply": true }, { "id": "a1", "title": "Mark as read" } ],
  "at": 1790723000123 }
```
- `when` is the app's own time for it, which can be much older (an e-mail's sent time).
- `posted` is when the phone posted it (Android's `postTime`), or `null` if the phone didn't say.
- `resent: true` means the phone sent it again, not because it changed: after a server restart (a new `instance`) or
  a reconnect. Clients use `resent` and `posted` to decide whether to alert. A re-sent notification posted long ago
  shouldn't pop up again; a new one should, however old its `when`.
- `at` is when the server got it (or its last update).

**From the sharing phone** (its `X-Beam-Device-Id` is the phone):

| Method & path | Result |
|---|---|
| `PUT /api/phone/notifications/{key}` | body: a Notification's `app`, `appName`, `icon`, `title`, `text`, `lines`, `conversation`, `when`, `posted`, `silent`, `resent`, `actions` → `204`; event `notification` (the Notification) to the audience. `key`: 1–200 of `A-Z a-z 0-9 . _ ~ -`, chosen by the phone (e.g. a hash of the notification's key). The same key again replaces it (an update) |
| `DELETE /api/phone/notifications/{key}` | gone on the phone → `204` (also for a key the server doesn't have); event `notification-removed { "id" }` to the audience |
| `DELETE /api/phone/notifications` | all of this phone's (its switch went off, or it lost notification access) → `204`; event `notification-removed { "device", "all": true }` |
| `HEAD /api/phone/icons/{sha256}` | `200` if the server has that icon, else `404`: then upload it |
| `PUT /api/phone/icons/{sha256}` | the app icon: `Content-Type: image/png`, at most 32 KB, its SHA-256 (lowercase hex) must be `{sha256}` → `204`. `400` for a wrong hash or not a PNG, `413` too big, `415` another type |
| `POST /api/phone/requests/{request}` | the answer to a `notification-request`: `{ "ok": true }` or `{ "ok": false, "error": "Open it on the phone" }` → `204`; event `notification-request-done` to the device that asked. `404` for an unknown, answered or timed-out request, or one meant for another phone |

- `app` is the package name (`[A-Za-z0-9_.]`, at most 200, required). `appName` defaults to `app`. `icon` is `null`
  or 64 lowercase hex digits.
- `when` and `posted` are times in milliseconds, or `null`. A missing `when` becomes the server's time; a missing
  `posted` stays `null`.
- `silent` and `resent` are `true` or `false` (`false` when left out).
- Limits:
  - `title` at most 200 characters, `text` 4096, `conversation` 200;
  - `lines` at most 10 of 500 (the last ten are kept);
  - `actions` at most 3 (the first three are kept), each `{ "id", "title", "reply"? }`, with ids of at most 40 of
    `A-Z a-z 0-9 . _ -`, unique, and titles of at most 40;
  - longer values are cut; wrong types get `400`; unknown fields are dropped;
  - the whole body at most 16 KB, else `413`.
- Text is cleaned:
  - bidi overrides, embeddings and isolates (U+202A–U+202E, U+2066–U+2069) are removed from every text;
  - `appName` and action titles become one line without control characters or bidi marks (like device names);
  - `title` and `conversation` become one line (line breaks and tabs turn into spaces);
  - `text` and `lines` keep line breaks (as `\n`) and tabs; other control characters are removed.
- About 20 changes a second per phone (PUT and DELETE of single notifications); more get `429` with `Retry-After: 1`.
- At most 100 per phone: a new one beyond that drops the oldest (`notification-removed`). Notifications are dropped a
  day after their last update.

**For the audience:**

| Method & path | Result |
|---|---|
| `GET /api/phone/notifications` | `{ "notifications": [Notification...] }`, newest first (by `at`); other phones' only. `403 { "reason": "off" }` for a device that doesn't show phone notifications |
| `GET /api/phone/icons/{sha256}` | the PNG, `Cache-Control: private, max-age=31536000, immutable`, or `404` (any signed-in device) |
| `POST /api/phone/notifications/{id}/reply` | `{ "action": "<an action with reply: true>", "text": "On my way" }` (text 1–4096 characters) → `202 { "request" }` |
| `POST /api/phone/notifications/{id}/action` | `{ "action": "<an action without reply>" }` → `202 { "request" }` |
| `POST /api/phone/notifications/{id}/dismiss` | no body → `202 { "request" }` |
| `POST /api/phone/notifications/dismiss` | `{ "ids": [...] }`, 1–100 ids of **one** phone → `202 { "request" }`. Ids that are already gone are left out; `404` when none is left, `400` for ids of several phones |

- `{id}` is the Notification's id. Either form works in the path: `<phone>/<key>`, or `<phone>%2F<key>`.
- Errors:
  - `403 { "reason": "off" }`: the caller doesn't show phone notifications;
  - `404`: the notification is gone;
  - `409 { "reason": "offline" }`: the phone has no open event stream;
  - `400`: a wrong `action` or an empty `text`;
  - `429` with `Retry-After`: this device sent more than 10 requests in 2 s (about 5 a second), or, with
    `{ "reason": "busy" }`, 20 requests are already waiting for that phone's answer.

**A request's way:**
1. The phone (only that phone) gets event `notification-request` (urgent):
   `{ "request", "kind": "reply"|"action"|"dismiss", "keys": ["<key>"...], "action"?, "text"?, "from": "<device id>", "by": "<device name>" }`.
2. The phone does it for its own keys and answers `POST /api/phone/requests/{request}`.
3. The device that asked (only that device) gets event `notification-request-done`:
   `{ "request", "ok": true }` or `{ "request", "ok": false, "error" }`.
   - Without an answer within 60 s, the server sends `{ "ok": false, "error": "timeout" }` itself; a later answer
     gets `404`.
4. A dismissed notification disappears everywhere when the phone's own removal sends `DELETE` (not when the request
   is made).

The activity log records only:
- sharing switched on or off ("Robin Phone shares notifications with Desktop, Robin Laptop");
- each device's switch;
- each request, with the app name only ("Desktop replied to a WhatsApp notification on Robin Phone");
- failures and timeouts;
- an hourly count.

Requests, failures and timeouts are logged at most twice a minute per kind and pair of devices. The first line
comes at once; the rest are summed up in one line ("Desktop sent Robin Phone 9 more replies in the last minute").

`GET /api/metrics` gains `phone`: counters only.

### Remote control (1.6)
See and control a PC's own signed-in screen from another PC, a browser or the phone. Feature `remote-control`.

Media and input go directly between the two devices over Tailscale (WebRTC). The server only introduces them:
- it relays their signalling;
- it keeps a table of sessions **in memory only**: never on disk, and a restart forgets them;
- it logs who controlled which PC, from which machine, when, for how long and how it ended, never what was sent.

The PC enforces every rule itself: its switch, its banner, the lease, and the peer's Tailscale address.

**Who takes part**
- **Every route** needs a device signed in for good: a session-only sign-in (a borrowed computer) gets
  `403 { "reason": "temporary" }`. Browsers need same-origin proof (CSRF), as everywhere. Every answer is
  `Cache-Control: no-store`.
- **Which sign-ins.** The sign-in (its token) decides, never the device id it names.
  - **(1.25) To start a session (the viewer):** a trusted sign-in (see Credentials) of the Windows app (key-bound, see
    Device keys), the Android app or a browser, or the master key. Not trusted: `403 { "reason": "trusted" }` (approve
    the device on a trusted one: Settings → Devices). Never the CLI (`403 { "reason": "sign-in" }`), nor a Linux
    computer, trusted or not (`403 { "reason": "linux" }`: the user's choice, a Beam for Linux computer is only ever
    controlled). Until 1.25 "a Beam app's own sign-in" was what the client said it was, so Tailscale's automatic
    sign-in naming the Android app could control PCs; a browser's could get there through a pairing link or an
    approval it made itself.
  - **To be or act as the PC:** a key-bound Windows app sign-in, Beam for Linux's own sign-in, or the master key, as
    before (trust isn't needed to be controlled).
  - The apps' own pages use the app's sign-in as their cookie, so the Windows viewer window qualifies; so does the
    Android activity's cookie from `POST /api/login` with the app's token (a token made from another keeps its
    platform, origin and trust).

  More:
  - The PC itself must be a key-bound Windows app sign-in (or the master key).
  - A Beam app's own requests (`Authorization: Bearer` with `X-Beam-Platform` of an app) must send `X-Beam-Profile`
    (`403 { "reason": "profile" }`).
  - Tokens from before 1.6 don't record their platform. They count as a browser's until the app they belong to uses
    one for its own requests (bearer, its platform); then it counts as that app's.
- **Owners' machines.** With Tailscale, when the server knows its owners (`BEAM_TAILSCALE_OWNERS`, or learned from
  sign-ins through `tailscale serve`):
  - a viewer whose machine's whois login isn't an owner gets `403 { "reason": "not-owner" }`;
  - a PC on such a machine is never tied to its app (below) and can't be controlled.
- **The PC** is a Windows PC with `can.remoteControl`: the Beam app 1.6+, "Allow remote control" on, tied to its app,
  not locked. Only the PC itself turns its switch on; any device can turn it off (`POST /api/rc/disable`).
- **The PC's app ("tied").** The first `remoteControl: true` that the PC's own app reports ties remote control to
  that app's Tailscale machine (or the server's own machine) and Windows account (`X-Beam-Profile`). It must come
  through Tailscale, from a sign-in that qualifies.
  - From then on, only requests from there may act as the PC: lease, signal, end with a PC reason, and report
    `remoteControl` or `locked` in its status. Anything else gets `403 { "reason": "machine" }`.
  - The PC's address is attested from there, and the PC's events go only to its streams from there.
  - The same Tailscale node at a new address (the same whois StableID) is followed.
  - Otherwise the tie is kept until the device is removed. To tie a PC to a new machine or account, remove it in
    Settings and sign it in again.
- **The viewer is the sign-in that started the session.** Its signals must use that sign-in (another sign-in naming
  the same device gets `404`), and the viewer's events go only to that sign-in's streams.
- **One session per PC.** A viewer may control several PCs at once.
- **Addresses are attested.** The server tells each side the other's Tailscale addresses as it saw them (through
  `tailscale serve`, plus `tailscale whois`), never what a client claims.
  - The viewer's come from the request that starts the session.
  - The PC's come from the machine its app is tied to.
  - A PC on the server's own machine has the server's addresses.
  - A device that reaches Beam without Tailscale can't take part (`no-tailscale`).

| Method & path | Who | Result |
|---|---|---|
| `POST /api/rc/sessions` | the viewer | `{ "device": "<PC id>", "kind"? }` → `201 { "id", "host": { "id", "name", "ip4", "ip6" }, "you": { "ip4", "ip6" } }`; event `rc-request` to the PC. `kind` (1.16): `view` (the default) or `kvm` (below; another value is `400`). Other fields in the body are ignored |
| `POST /api/rc/sessions/{id}/signal` | either party | `{ "kind": "offer"\|"answer"\|"candidates"\|"restart", "sdp"?, "candidates"? }` → `204`; event `rc-signal` to the other party only |
| `POST /api/rc/sessions/{id}/lease` | the PC | → `200 { "ok": true }`. `410 { "reason" }` once the session has ended, `404` when the server doesn't know it (it restarted): end the session then |
| `POST /api/rc/sessions/{id}/end` | either party, or any other signed-in device | `{ "reason"?, "detail"? }` → `204` (also for a session that has just ended); event `rc-end` to both parties. `detail` (1.7.3, from a party only): why its own check hung up, for the server's log, as kinds only (anything shaped like an address is left out), e.g. "the connection went to no address (prflx candidate)" |
| `GET /api/rc/sessions` | any signed-in device | `{ "sessions": [{ "id", "host", "viewer", "since", "state", "kind" }] }` (`kind` 1.16) |
| `POST /api/rc/disable` | any signed-in device | `{ "device": "<PC id>" }` → `202`; event `rc-disable` to the PC; its sessions end (`revoked`) |

- **Sessions:**
  - `id` is 16 hex digits;
  - `host` and `viewer` are device ids;
  - `since` is when it was asked for;
  - `state` is `requested` until the PC's first lease or signal, then `live`.
- **Starting.** Errors, in this order:
  1. `403 { "reason" }`: `temporary`, `sign-in` or `profile`;
  2. `429` with `Retry-After`: more than 10 requests a minute from this device;
  3. `400` without `device`; `404` for an unknown device;
  4. `409 { "reason" }`, one of:
     - `self`: it's the device itself;
     - `not-allowed`: not a Windows PC with Beam 1.6+, its switch is off or not tied to its app, or it was turned
       off from elsewhere;
     - `old-app` (1.16, kind `kvm`): the PC's app is older than 1.12;
     - `locked`;
     - `offline`: the PC's app has no open event stream;
     - `busy`: another device controls it;
  5. `401`: the viewer was signed out or removed while the server looked up the addresses;
  6. `409 no-tailscale`, `403 not-owner` (this device's machine) or `409 not-owner` (the PC's).

  The same viewer asking again (after a reload) replaces its own session of the same kind; the old one ends `stopped`.
- **Keyboard and mouse (kind `kvm`, 1.16; feature `kvm`).** Another PC's own keyboard and mouse work this PC: its
  pointer comes over the edge of its own screen (the Windows app 1.12's "Keyboard and mouse across PCs"). The same
  rules as above, the same signalling and channels (with `clip`, Windows 1.12.4: clipboard pictures), and **no
  picture**: the PC captures nothing. Its banner can be folded into its tray there.
  - The PC needs the Beam app 1.12 or later (`409 old-app`). `rc-request` carries `"kind": "kvm"`.
  - A kvm session never takes the place of someone viewing the PC: it gets `409 busy`. Someone asking to view the PC
    ends a kvm session (`rc-end` reason `busy`, `from`/`by` the one viewing); the viewer's app asks again later. The
    same viewer's kvm request again replaces its own kvm session.
  - The log says "… asked to share its keyboard and mouse with …", "…'s keyboard and mouse can reach …" and "…'s keyboard
    and mouse stopped reaching … after …".
- **Signals:** the PC offers (`offer`) and the viewer answers (`answer`). Both trickle `candidates` and may ask for an
  ICE restart (`restart`, no payload).
  - The viewer sends nothing before the PC has accepted (its first lease or signal): `409 { "reason": "waiting" }`.
  - `sdp` is required for offer and answer, at most 64 KB (`413`).
  - `candidates`: 1–20 `RTCIceCandidateInit` objects, `{ "candidate", "sdpMid", "sdpMLineIndex",
    "usernameFragment"? }`. `candidate` is at most 256 characters, and `""` means the end of candidates. Other
    fields are dropped.
  - A session carries at most 300 signals and 512 KB of SDPs and candidates (`429 { "reason": "signals" }`).
  - A wrong kind or role gets `400`, a device or sign-in that isn't a party `404`, an ended session `410`, and the PC
    from another machine or account `403 machine`.
  - Signals aren't stored or replayed. A side that missed one (its stream reconnected) asks for a `restart`.
- **Lease:** the PC leases as soon as it has accepted (its banner is up), then every 30 s. The server ends a session
  whose lease is 90 s late (`rc-end`, reason `lease`).
- **End reasons:**
  - either party may give `stopped` (the default), `declined`, `busy`, `locked` or `failed`;
  - only the PC (its own app) may give `not-listed`: the viewer isn't on the PC's "Who can control this PC" list. The
    viewer then shows "This PC doesn't allow control from <device>; add it on the PC";
  - anyone else, or a party giving a reason it may not, ends it as `stopped`;
  - an unknown reason is `400`;
  - the server's own are `revoked`, `lease` and `server`.
- **What ends sessions:**
  - `/end` (both parties hear `rc-end` at once);
  - a lease that is 90 s late (`lease`);
  - removing either device, `sign-out-others` or a device merge: all of that device's sessions (`revoked`);
  - signing out (revoking) one sign-in: only the sessions it takes part in (`revoked`). That's a session it started as
    the viewer, or one where it is the PC app's own sign-in. Before the PC has acted, that means any Windows sign-in
    of the PC;
  - the PC reporting `remoteControl: false`, or `POST /api/rc/disable` (`revoked`);
  - a move or a shutdown (`server`).

  A restart forgets every session without events: the PC's next lease gets `404`.

| Event | To | Data |
|---|---|---|
| `rc-request` | the PC | `{ "id", "from": "<viewer id>", "by": "<viewer name>", "viewer": { "ip", "ip4", "ip6", "node", "user", "platform" }, "at", "link"? }` |
| `rc-signal` | the other party | `{ "id", "from", "kind", "sdp"?, "candidates"? }` |
| `rc-end` | both parties | `{ "id", "reason", "from", "by" }`: the device that ended it (`from` its id, `by` its name), both `null` when the server did |
| `rc-disable` | the PC | `{ "from", "by" }`: turn "Allow remote control" off and end every session |
| `rc-sessions` | everyone signed in for good | `{ "sessions": [...] }`, as `GET /api/rc/sessions` |

- **`rc-request`, `rc-signal` and `rc-end`** are urgent (a background stream gets them at once).
  - The PC's go only to its app's streams from the machine and account it's tied to.
  - The viewer's go only to the streams of the sign-in that started the session.
- **`rc-disable`** goes to every stream of the PC's device.
- **What `rc-request` confirms:**
  - `by` is the name the viewer chose for itself;
  - `viewer.node` (the Tailscale machine name), `viewer.user` (its Tailscale login, an owner when the server knows its
    owners) and `viewer.ip` (the Tailscale address the request came from) are confirmed by Tailscale and the request:
    lead with those;
  - `ip4` and `ip6` are the machine's addresses (either may be `null`); `platform` is its Beam platform.
  - **(1.30)** a session can't be started by a viewer whose trust was taken away while it was being set up.
  - **(1.29.4)** `link`, when known: the link between them in Mbit/s, the smaller of the PC's upload and the viewer's
    download in their latest speed tests to this Beam (this server's own machine: no limit of its own), each from the
    last 30 days and taken where the device is now (the same direct Tailscale path's address, kept only as a hash).
    The Windows app 1.22.1 sizes the picture's bandwidth floor across the internet from it.
- **`rc-sessions`** isn't urgent (background streams hold only the latest) and never reaches session-only sign-ins.
- **A PC's app that connects again** hears `rc-request` for sessions still waiting for it, and a pending `rc-disable`.
- **A pending disable:** `POST /api/rc/disable` for a PC whose switch is on keeps it out of reach (`can.remoteControl`
  false, `not-allowed`) until its own app reports `remoteControl: false`.
  - It repeats `rc-disable` whenever that PC's app connects or reports the switch on.
  - It also moves with a reinstalled app (a device merge). The new app reports its own switch and lock; they are
    never inherited.
- **On disk, with the device:** the pending disable `{ at, from }` and the tie `{ machine, profile, node, at }`. That's
  the only remote control state on disk.

The activity log records only:
- "Desktop's remote control is tied to its Beam app on desk (100.64.0.1)";
- "Robin Laptop asked to control Desktop (from robin-laptop, 100.64.0.2, robin@example.com)";
- "Robin Laptop is controlling Desktop";
- "Robin Laptop stopped controlling Desktop after 14 min (stopped, by Robin Laptop)";
- refusals, summed up per minute;
- "Pixel turned off remote control on Desktop" and "Desktop allows remote control now".

`GET /api/metrics` gains `rc`: `{ "sessions", "live", "started", "refused", "ended": { "<reason>": count } }`.

### Control for a Linux computer (1.23)
Feature `vnc`. A computer with Beam for Linux 1.2 or later (a Raspberry Pi first) shares its own screen through its
desktop's VNC server, [wayvnc](https://github.com/any1/wayvnc), and the server relays the bytes between it and the
viewer. Unlike a PC's, nothing goes directly between the two devices. Everything above holds, with these differences:
- **The session's kind is `vnc`** (`POST /api/rc/sessions { "device", "kind": "vnc" }`), only for a `linux` device. A
  `view` request for one gets `409 { "reason": "vnc" }` (the PCs' viewer then opens the VNC one), and `vnc` for
  anything else `400`. `rc-request` carries `"kind": "vnc"`.
- **The computer** is its Beam for Linux: `can.remoteControl` needs 1.2 or later (else `not-allowed`, "needs Beam for
  Linux 1.2.0 or later"), `remoteControl: true` in its status (turned on only there: `beam control on`, kept in its
  `~/.beam.json`), and the tie to its machine and account (`X-Beam-Profile`). Its own sign-in counts like the Android
  app's (made for `linux`, not automatically); it leases as a PC does and may end with a PC's reasons.
- **The relay:** `GET /api/rc/sessions/{id}/vnc` with `Upgrade: websocket` (RFC 6455; a `binary` subprotocol is echoed),
  from each party:
  - the viewer, with the sign-in that started the session (`404` for any other); with a cookie, only from Beam's own
    pages (the `Origin` must be this Beam's: `403 { "reason": "csrf" }`);
  - the computer's own Beam for Linux (as for a lease: `403 { "reason": "machine" }` from elsewhere).
  
  `401` without a sign-in, `404`/`410` as for the session, `400` for any other path or a request that isn't a WebSocket
  upgrade. The server pings each side every 30 s; one that doesn't answer is let go. Data frames (binary or text) are a
  byte stream either way: what one side sends, the other gets, in order, each side waiting for the other when it's
  behind. Up to 1 MB that one side sends before the other has joined is kept for it; the other side has 30 s to join.
- **Either side closing its WebSocket ends the session** (`stopped`, by that side), and the session ending closes both
  (close code 1000 for `stopped`, 4000 otherwise, with the reason as its text). The other side not joining in time ends it
  `failed` ("the computer didn't join"; "the viewer didn't join").
- **`rc-end` for a vnc session carries `detail`**: the computer's own words when it ended it with one ("wayvnc isn't
  installed (sudo apt install wayvnc)"), or the server's.
- **Beam for Linux's side:** on `rc-request` (kind `vnc`) it checks its switch, starts wayvnc on a socket only its user
  can open (`$XDG_RUNTIME_DIR/beam/vnc.sock`, the folder 0700; `-u <path>`, or `unix:<path>` for newer wayvnc;
  `--render-cursor`; the keyboard layout from `/etc/default/keyboard`), leases, opens the relay and joins the two;
  wayvnc stops a minute after the last session. A notification on the computer says who is controlling it. `rc-disable`
  turns its switch off there too. It needs a desktop that's on; otherwise it ends the session `failed` with why.
  **(Beam for Linux 1.4) An X11 desktop** (Raspberry Pi OS before Bookworm): x11vnc instead, on the same socket
  (`-display :0 -auth guess -unixsock <path> -rfbport 0 -forever -shared -nopw -quiet`: no network port, no password
  since only its user can open the socket), stopped the same way; `beam control on` and `controlProblem` name the
  package to install for that desktop.
- **The viewer** is `index.html#vnc=<device id>` (`public/vnc.js`, with noVNC 1.7 in `public/novnc/`, unchanged,
  MPL-2.0): Fit (shrinks a screen bigger than the window, never enlarges one; 1.23.1) or 1:1 (scrolls), JPEG quality 9
  (sharp text; 1.23.1) or (2026-10-21) Fast (quality 5, more compression: far less data per change across the internet;
  kept per computer in that browser), mouse, keyboard and touch through noVNC, "Paste there" (this device's clipboard to the
  computer's) and Copy (what was copied on the computer), full screen, Disconnect. `#remote=<id>` for a Linux computer
  moves to it.

### Sign in from afar (1.57)
Feature `signin`. A Windows PC of the owner's may run **Beam's sign-in helper** (`BeamSignIn.exe`, a LocalSystem
service, Windows app 1.45 turns it on): it shows the PC's lock or sign-in screen (also after a restart, nobody signed in)
through the VNC relay, as part of the PC's own device (never a device of its own), until someone is signed in.

| Route | Who | |
|---|---|---|
| `POST /api/devices/me/signin` | the PC's own app (its machine and Windows account, `rcFromPc`), trusted, Allow remote control on, app 1.45+ | `201 { token }`: the helper's sign-in (scope `signin`, platform `signin`); an older one is revoked. `409 not-allowed`/`old-app`, `403 machine` |
| `GET /api/devices/me/signin/helper` | the PC's own app | dist's `BeamSignIn.exe`, with `X-Beam-Version`, `X-Beam-Sha256`, `X-Beam-Sig` (signed over `beam-signin-update\n…`) |
| `DELETE /api/devices/{id\|me}/signin` | any trusted device | `204`: the helper's sign-in revoked, its stream closed, its sessions end |

- **The helper's sign-in** (scope `signin`) is handed to `signinRoute` before any other route: only `GET
  /api/signin/events` (SSE: `hello { device, name, allowed, update? }`, `rc-request`, `rc-end`; pinged every 25 s),
  `PUT /api/signin/status { version, desktop: winlogon|default|other|none, user?, unattended? }` (→ `{ update? }`),
  `GET /api/signin/update`, `GET /api/signin/download`, `POST /api/rc/sessions/{id}/lease|end` for its own sessions
  (end reasons `stopped`, `failed`, `signed-in`, `not-listed`), and the VNC relay's PC side. Anything else: `403 signin`.
  Only from the PC's own machine (its app's `rcMachine`, or the same Tailscale StableID): else `403 machine`.
- **Devices:** a Windows PC with a live helper sign-in has `signIn: { on, online, version?, desktop?, unattended? }` and
  `can.signIn`: Allow remote control on and the helper serving (its `desktop` is `winlogon`; or, before it has said,
  the PC's app says locked or isn't connected; never while the helper sees `default`).
- **Starting control** of such a PC: kind `view` → `409 vnc` (the viewers move to the VNC one); kind `vnc` → a session
  with `helper: true`, its `rc-request` (`signin: true`, `viewer.stableId`) on the helper's stream only; kind `kvm` →
  `409 locked`. A Windows PC signed in and unlocked with its helper online: kind `vnc` → `409 unlocked`.
- **Revoked** with the device (removed), with "Sign out all other devices", or turned off; the helper then stays off
  until it's turned on again at the PC.
- **Viewers:** `#remote=<id>` of a PC with `can.signIn` moves to `#vnc=<id>&remote=<id>`; the VNC viewer shows
  Ctrl+Alt+Del; on `signed-in` (or `409 unlocked`) it waits for `can.remoteControl` (up to two minutes) and goes on with
  `#remote=<id>`. Android 1.30: **Sign in…** in the PC's menu (`can.signIn`, online or not), the same viewer page.

### Work PCs and the work agent (1.46)
Features `work-pcs` and `work-agent`. A **work PC** is looked after from the owner's devices but sees nothing of Beam.
- **What makes a request a work PC's** (decided before any route): its sign-in is a work one (`work` on the token: made
  with an enrollment key, a work pairing link, an approval as a work PC, a link from a work sign-in), its device is a work
  PC (`devices[id].work`), or it comes from a work machine: a Tailscale machine tagged `tag:work` (settings `workTag`), or
  the machine a work device last used. Never the server's own. Such a request is never trusted (the token's `trusted`
  goes false for good), the master key is refused, and only these routes answer (else `403 { "reason": "work" }`):
  `GET /api/me` (`work: true`), `GET /api/info` (only what an app needs: version, api, features, sizes, addresses, apps,
  `settings.appearance`, `work: true`), `GET /api/devices` (itself only), status, its own settings and backups, history,
  its log, collect / command / shared-folder answers, apps' reports and files, the rc PC routes (list, signal, lease,
  end), speed tests, items (only those sent to it alone, or by it), uploads, `GET /api/events`, poke, updates, downloads.
  A device becomes a work PC at its first work request unless it also has sign-ins that aren't work ones.
- **Items:** no `to` ("every device") never reaches a work PC (lists, `item` events, `isFor`). A work PC is sent to only
  alone (`to` with it and another: `400 { "reason": "work" }`). A work PC sends only to one device that asked it in the
  last 10 minutes (a session's viewer, a shared-folders copy, a collect), else `403 { "reason": "work" }`.
- **Its stream** hears: events for its own device, `devices` (itself), `rc-sessions` (its own), items and uploads to or
  from it, `app-update`, `refresh`, `moved`. Never alerts, sign-in requests, the phone's notifications, the inbox,
  settings, sites.
- **It controls nothing:** `POST /api/rc/sessions` and commands from a work sign-in: not among its routes; the viewer check
  says `work`.
- **(1.60, feature `audit-feed`)** `PUT /api/devices/{id}/audit-feed { "on": true|false }` (a trusted sign-in made to
  last) → `200 { "device", "on" }`: the monitor feeds' `audit` lists one of your own computers too, as it does a work
  PC (`409 { "reason": "work" }` for one: always there; `400` for anything but `windows` and `linux`). Devices list:
  `auditFeed: true`. A PC that leaves the list (switched off here, no work PC any more, removed) still has its entries
  of that day up to the one that says so (`access`: `audit-feed-off`, `work-off`, `remove`), though `auditScope.pcs` no
  longer names it: taking a PC out doesn't hide what was done before.
- `PUT /api/devices/{id}/work { "work": true|false }` (trusted): make a PC a work PC (its sign-ins become work ones, its
  sessions as a viewer end) or one of yours again (`409 { "reason": "tagged" }` while its machine has the tag). Not the
  device asking, not the server's own PC. Devices list: `work: true`.
- `GET /api/pair?work=1` (trusted): a pairing link that adds a work PC. Sign-in requests from a work machine say
  `work: true` and are approved only as one; `POST /api/login-requests/approve { "code", "work": true }` approves any
  as a work PC.
- **Enrollment keys** (trusted, lasting): `GET /api/work` → `{ "tag", "enroll": [{ "id", "created", "expires", "used",
  "max", "anyMachine", "by" }] }`; `POST /api/work/enroll { "days"?: 1-30 (7), "max"?: 1-100 (10), "anyMachine"?: bool }`
  → `201 { "key": "be_…", …the same fields }` (the key only here; kept hashed); `DELETE /api/work/enroll/{id}` → `204`.
  `POST /api/login { "secret": "be_…", "client": "app" }` with the device's headers signs in a work PC while the key
  has uses left and hasn't run out, from a `tag:work` machine unless it was made for any (`403 { "reason": "work" }`
  says why not). (1.48) From a machine Beam doesn't know as tagged yet, a live key for tagged machines makes it ask
  Tailscale again (up to 5 s) before refusing.
- **Monitor feeds (1.48, feature `monitor-feed`):** `GET /api/work` also lists `feeds: [{ id, name, created, by,
  lastUsed, lastFrom? }]`; `POST /api/work/feeds { name }` (trusted, lasting) → `201 { key: "bm_…", … }` (only here;
  kept hashed; 10 at most); `DELETE /api/work/feeds/{id}` → `204`. `GET /api/monitor` with `Authorization: Bearer bm_…`
  (no other route takes it; `401` without one of the keys, `429` after 20 wrong ones from an address in 10 minutes or 30
  reads a minute) → `{ at, version, devices: [{ id, name, platform, work, online, lastSeen, appVersion?, hostname,
  macs, tailscale: { name, dns, ip, online, lastSeen, keyExpiry, expired } | null, status (all of it as reported and
  checked, a phone's app names left out), history (7 days, as `GET /api/devices/{id}/history`'s entries), up?, rc
  (session ids), link? (`<Beam>/#device=<id>`: its Device info), control? (`#remote=<id>` or `#vnc=<id>` when it allows
  control) }], sessions: [{ id, kind, host, viewer, state, since, liveSince? }] }`. Temporary sign-ins left out.
  **(1.59)** Also `audit`: the audit record's entries of the last 24 hours for work PCs, newest first (500 at most),
  who/what/when only: `[{ seq, at, kind, act, what, by: { id?, name, platform? }, from: { node?, user? }, pc: { id, name },
  end?: { seq, at, what } }]` (never `d`: no command's text, output, path or address), and `auditSeq`, the newest entry's
  seq (a seq that goes back means entries were taken off the end). `auditSeq` counts every device's entries, `audit`
  holds only work PCs', so the seq can rise while the list stays empty. **(1.59.2)** So the feed also says what the
  list covers: `auditScope: { pcs (the device ids its list covers: the devices with `work: true`, and **(1.60)** the
  ones added below), since (ms: the list's start), cut?: true
  (more than 500: the oldest left out), error?: true (the record couldn't be read: the list is empty for that
  reason) }`, and `auditLeftOut`, how many entries of that time it left out on purpose (other devices', or none's; an
  `ended` one counted alone; missing when `error`). Listed (an `end` counts as one more) plus `auditLeftOut` = every
  entry since `since`.
- **The work agent** (`work-agent/`, `BeamWork.exe`, a Windows service): platform `work`, its device key and
  `X-Beam-Profile` like the Windows app's (key-bound: it may be the PC). Its status: `os`, `model`, `storage`, `battery`,
  `macs`, `remoteDesktop`, `bootedAt`, `commands: true`, `remoteControl: true`, (1.2) `hostname`; (1.2) its history
  (`/api/devices/me/history`, as the Windows app's: the System log's kinds) at connecting and hourly; (1.3, feature
  `work-health`) `health`: `{ at, cpu?: { load 0-100 }, memory?: { used, total }, drives?: [{ name, label?, free,
  total }] (26), disks?: [{ model, media: SSD|HDD|unknown, health: healthy|warning|unhealthy|unknown, failing?: true
  (SMART), size?, temp? (°C), wear? (%), hours?, readErrors?, writeErrors?, (1.49.2) number? (Windows' disk number),
  letters? ["G:"], resets? / badBlocks? (7 days of its System log records) }] (16), battery?: { health (% of design),
  cycles? }, antivirus?: [{ name, on, current }] (Security Center; not on Windows Server), restartPending?: true,
  events?: { days, hardware, hardwareFatal, disk, badBlocks, diskResets, corruption, unexpected, serviceCrashes },
  checks: [{ id?, level: bad|warn|info, title, summary? }] (12), (1.54, the agent 1.6: the building hub's checks, data
  only: no findings or alerts of Beam's) remoteTools?: [{ name, version?, running }] (30; installed programs, services
  and running programs matched against a list of remote-access tools; a viewer only isn't one), services? / tasks?:
  { total, added: [{ name (a task: its path), display?, start? (auto|delayed|manual|disabled|boot|system; a task: its
  first trigger's kind or disabled), run (its program's path, never its arguments; a shared svchost service: its DLL; a
  COM handler task: its DLL), flags?: encoded|download|script|hidden (worked out from the arguments on the PC), account?,
  at }] (20: new since the agent's first look, for 30 days, the ones outside Windows and Program Files or flagged first),
  more? }, updates?: { pending (not the antivirus's definitions or Store apps), pendingSince? (when the agent first saw
  the oldest still waiting), lastInstalled?, rebootRequired, checkedAt, searchedAt? (Windows Update's own last search:
  the agent reads its results every 6 hours and never searches itself) }, bitlocker?: [{ drive, protection:
  on|off|suspended|unknown, encrypted (%) }] (fixed drives; off on every drive where Windows has no BitLocker) }`:
  unknown fields dropped, the rest checked and cut. (1.54.1, Windows app 1.42) The Windows app sends the same `health`
  for its own PC (as the signed-in user: no disk temperature, wear or SMART; tasks from Task Scheduler's list; BitLocker
  from the drive property, `encrypted` 100 or 0), only when it changed; where its status has `hwBlackbox`, a new `bad`
  health finding is logged, not alerted (HW Blackbox's own alert covers the PC). (1.55, the agent 1.7 / Windows 1.43)
  More parts, each left out when it doesn't check (never a 400): `services`/`tasks` gain `removed: [{ name, at }]`;
  `autostart` (the same shape, entries with `where`: HKLM Run/RunOnce (32-bit), HKCU Run/RunOnce + `account`, Winlogon,
  Startup (all users)/Startup, WMI); `network: { adapters: [{ name, description?, mac?, dhcp, ipv4: ["a.b.c.d/nn"],
  gateway, dns, ssid? }] (16), proxy: { winhttp?, users: [{ user, enabled, server?, autoConfig? }] } }`; `accounts: {
  users: [{ name, enabled, lastLogon?, passwordSet? }] (200), admins, rdpUsers: [{ name, sid? }], rdp?: { enabled, nla },
  laps: windows|legacy|none }`; `programs: { total, hash (SHA-256 hex), items?: [{ name, publisher?, version?, installed?
  (yyyy-mm-dd) }] (1000), added, removed, more? }` (a report with the same hash and no `items` keeps the last list);
  `security: { firewall: { domain?, private?, public? }, smb1: { server?, client? }, hosts?: { sha256, lines, tailscale? }, roots?: {
  total, hash, added: [{ thumbprint, store: Root|AuthRoot, subject?, at }], removed, more? } }`; `logons` (agents only:
  `{ since, until (ISO UTC), first, ok: [{ user, type, ip, workstation, via, process, n, first, last }], failed: [... +
  status, subStatus (0x…)], other: [{ id: 4740|4720|4728|4732|4756|1102, at, user, member?, member_sid?, by? }], more?: {
  ok?, failed?, other? } }`, 200 a list). (1.56, the agent 1.8 / Windows 1.44) `remoteSessions: { since, until (ISO UTC, 24
  h), sessions: [{ tool, at, end?, from?, who?, user?, via?, direction: "in" }] (100), connected: [{ tool, adapter?, ipv4 }]
  }`: sessions in through AnyDesk, TeamViewer, Chrome Remote Desktop and Remote Utilities from each tool's own record
  (`from` its address or remote id, `who` the remote person or account, `user` the local account, `via` how), a
  remote-service VPN connected now. Status `screens` entries with `rdp` may carry `clientName` and `clientAddress` (the
  Windows app sends `screens` too from 1.44, with `work-screens`)
  (`400` for checks that aren't that); a new `bad` check raises the `health` alert (once until gone 6 hours; "Health" in
  the inbox; (1.49.1) in the log with its words, and the whole list whenever it changes; only the system drive's space
  is `bad`/`warn`, another drive nearly full is `info`); tied to its machine (`rcMachine`) at its
  first report (a tagged machine's account isn't checked against the owners). `can.power`, `can.commands` (no switch
  at the PC), `can.log`, `can.remoteDesktop`, `can.remoteControl` (kind `vnc`, as for a Linux computer: the agent's own
  RFB server, also at the sign-in and lock screens). `/download/work`; `GET /api/updates` has `work` (signed over
  `beam-work-update\n<version>\n<sha256>\n<size>`); it's told at connect when a newer one is there. (1.46.1)
  `GET /install/work/BeamWork.exe`: the same build without a sign-in (as `/install/linux/beam.js`), only through https
  or a Tailscale address (else 403).
- **Commands** on a work PC: `POST /api/devices/{id}/commands { "shell", "command", "as"?: "user" }`: as SYSTEM, or as
  whoever is signed in at the screen (`command-run` carries `as`).
- **A work PC's files (1.47, feature `work-files`):** shared folders' requests (`POST /api/devices/{id}/files`, `/copy`,
  `/search`, `/preview`, `/icons`, `/thumbs`) answer with its drives as the roots (an 8-hex id from the letter:
  `00000043` is C:); hidden + system together never listed. Writes, a work PC only (`can.write`; else 409 `not-work`):
  `/files/put { share, path, items }` (files this device sent to it alone, saved there, never over one: → `{ saved,
  skipped }`), `/files/mkdir|new { share, path, name }`, `/files/rename { share, path, name, to }` (a name: no `/ \ : * ?
  " < > |`, not ending in a dot or space), `/files/delete { share, path, names }` (its Recycle Bin: → `{ deleted,
  skipped }`). Events to the agent `files-put|mkdir|new|rename|delete`; its answers may say `saved`. `index.html#work`:
  the Work PCs alone (the Android app's screen).
- `POST /api/devices/{id}/power { "action": "restart"|"shutdown"|"signout"|"lock"|"cancel", "delay"?: 0-3600 (60),
  "message"?: ≤400 }` (trusted, lasting; a connected work agent) → `202`; the agent hears `power { id, action, delay,
  by, message? }` (restart and shut down through Windows' shutdown.exe with its notice; cancel = `/a`).
- **The work agent 1.4 (Beam 1.50):** status `screens: [{ id (Windows' session), user?, state: active|disconnected,
  console?: true, rdp?: true }]` (16; feature `work-screens`; sent only to a Beam that knows it: an unknown status field
  refuses the whole report); `POST /api/rc/sessions { device, kind: "vnc", screen }` controls that session (a work PC's
  only, else `400`; one its status lists but not active: `409 { reason: "no-session" }`; `rc-request` carries
  `screen`); the viewer page `#vnc=<id>&screen=<n>` (and `#remote=<id>&screen=<n>`, which moves over). `health.events.
  services: [{ name, count }]` (10). Collect (feature `work-collect`): as a Windows PC's, always on; its folders are the
  log folders it found and every fixed drive (`drive: true`, named `C:`); processes give flags only (`commandLines:
  false`). Apps (feature `work-apps`): `can.apps` from agent 1.4; `app-install` / `app-uninstall` as for the Windows
  app (no question at the PC); a work sign-in's `GET /api/apps` lists only the apps asked of it (its own `on` entry,
  no `addedBy`) and `GET /api/apps/{id}/file` serves only those. Its RFB server adds the Extended Clipboard
  (pseudo-encoding `0xC0A1E5CE`, text) and H.264 (encoding 50: a whole-screen rect, `u32 length, u32 flags (1: a new
  stream)`, Annex B Baseline) for a viewer that lists them. A work agent whose status reports a version older than
  dist's hears `app-update` again (at most every 10 minutes).

### Settings (v3)
| Method & path | Result |
|---|---|
| `GET /api/settings` | `{ "movedTo", "publicUrl", "publicUrlLearned", "tailscaleSignIn", "tailscaleOwners": [...], "tailscaleOwnersFixed": [...] (1.7.3: from BEAM_TAILSCALE_OWNERS), "tailscaleSeen": [{ "login", "since", "last", "devices": [names] }] (1.7.3: accounts that signed in on purpose but aren't owners), "retentionDays", "maxItems", "blockedNodes": [{ "node", "name", "since", "device" }], "alerts": { "battery", "storage", "serverDisk", "offline": [...] }, "locked": [...] }` |
| `DELETE /api/settings/blocked-nodes/{node}` | unblock one Tailscale machine (URI-encode `node`) → the new settings |
| `PATCH /api/settings` | any of `publicUrl` (`""`/`null` = learn again), `tailscaleSignIn`, `tailscaleOwners`, `retentionDays` (0 = forever … 3650), `maxItems` (0 = no limit … 100000), and `unblockNode: "<node>"` (or a list) to let a blocked Tailscale machine sign in automatically again. (1.7.3) `allowOwner: "<login>"` / `removeOwner: "<login>"` add or remove one owner (not one from BEAM_TAILSCALE_OWNERS: `409`). Owners are never learned by just seeing an account: a login becomes one on a brand-new Beam's first sign-in, from these settings or BEAM_TAILSCALE_OWNERS, or, on a Beam with no owner at all, from a sign-in made on purpose; other accounts that sign in on purpose are listed in `tailscaleSeen`. Letting more in (`allowOwner`, `tailscaleOwners`, `tailscaleSignIn: true`) needs a sign-in made on purpose (the password, a pairing link or code, an approval, the master key, a Beam app's own): else `403` reason `sign-in`; that and `unblockNode` (as `DELETE /api/settings/blocked-nodes/{node}`) also need one signed in for good (1.23.3, S-2): else `403` reason `temporary`. Everything is checked before anything changes. Also `alerts` (1.3): any of `battery`, `storage`, `serverDisk` (true/false) and `offline` (the full list of watched device ids); kinds you leave out keep their value. → the new settings; event `settings`. `400` for unknown or invalid values, `409` for ones fixed by an environment variable (listed in `locked`) |

`publicUrl` is learned from the first https address seen through `tailscale serve` (or another trusted proxy) on a
signed-in request, unless configured.

### Other
| Method & path | Result |
|---|---|
| `GET /api/me` | `{ "ok": true, "you", "api": 3, "read": {...}, "auth": { "via": "master"|"token", "user", "role", "session"?, "trusted" (1.25) }, "machine": { "name" } | null }`. `machine.name` is this device's Tailscale machine name when known (v3) |
| `GET /api/info` | `{ "version", "api", "serverId", "features": [...], "uptime", "retentionDays", "maxItems", "maxUpload", "chunkSize", "maxChunkSize" (1.4), "maxStorage", "storage": { "used", "items", "files", "free", "total" }, "publicUrl", "urls", "tailscaleSignIn", "tailscaleOwners", "moving", "apps": { "windows", "android" }, "passwordSet", "ntfy", "settings", "family" (1.7: Beam Family's address from `BEAM_FAMILY_URL`, or null; see docs/FAMILY.md) }` |
| `GET /api/pair` | `{ "key": "bp_…", "lanUrl", "publicUrl", "expiresAt", "link" }`. `key` is a single-use pairing token valid 15 minutes (v3; it was the master key). (1.23.3, S-2) `403` reason `temporary` for a session-only sign-in: a pairing link is a lasting sign-in |
| `POST /api/password` | `{ "password", "current"? }` sets it (≥ 8 characters); `""` removes it. Changing or removing a set password takes `current` (1.7.2; `403 reason: "current-password"` without it or when wrong), except from a trusted sign-in (1.25; before, as remote control counted them). **(1.25)** Setting the first one takes a trusted sign-in (`403 reason "trusted"`): an automatic one could otherwise set it and sign in with it, trusted |
| `POST /api/security/sign-out-others` | **(v3)** optional body `{ "disableTailscaleSignIn": true }`. New master key, every sign-in revoked, every other device's Tailscale machine blocked, learned Tailscale owners dropped; the caller gets `{ "key": "bt_…", "revoked": n, "tailscaleSignIn" }` (and `X-Beam-Token` / a cookie). `409` when the key comes from `BEAM_KEY`. **(1.25)** A trusted sign-in only (`403 reason "trusted"`); a session-only one's new token is session-only too |
| `POST /api/logout` | Signs this browser out: revokes its token, clears the cookie, and sends `Clear-Site-Data: "cache", "storage"` (v3) |
| `GET /api/logs?lines=200` | **(v3)** `{ "lines": [...] }`, the end of the server log (`data/logs/server.log`). **(1.14.3)** `403` for a session-only sign-in, as backups; **(1.25.4)** `403 reason "trusted"` for one that isn't trusted |
| `GET /api/alerts` | **(1.3)** `{ "alerts": [Alert...] }`, the last 100, newest first (see Alerts) |
| `GET /api/connections` | **(1.17, feature `connections`)** how tailscaled on this server reaches each device's machine: `{ "tailscale": true, "server": { "name", "keyExpiry", "expired"? }, "machines": [{ "id", "name", "platform", "online", "machine": { "name", "ip", "self"?, "online", "lastSeen"?, "keyExpiry", "expired"? }, "path" }], "at" }`. One row per machine, named after its Beam app (a browser on it shares the row; `online` when any of them is). `path`: `{ "via": "direct", "lan" }` (lan: an address of the same network), `{ "via": "peer-relay" }` or `{ "via": "relay", "relay": "nyc" }` (Tailscale's relay, by region), plus `at` and, from a test, `ms` and `tested: true`; `null` until tailscaled has used a path to it (an idle machine has none). `tailscale: false` (and no `server`) when the server doesn't see Tailscale **(1.18)** Each machine also has `speed` (its devices' latest speed test, `{ "down", "up", "at" }` in Mbit/s, or `null`), `speedTest: true` when its Beam app can be asked for one (Windows 1.13 or later), and `here: true` for the asking device's own machine (that one tests in its own page) |
| `POST /api/connections/{id}/test` | **(1.17)** three disco pings to that device's machine now (`tailscale ping`; about 3 s, longer for a machine that doesn't answer) → `{ "path": { "via", "lan"?, "relay"?, "ms", "at", "tested": true } }` (the way of the last answer, the middle delay of the answers that took it; a sleeping phone answers slower), or `{ "path": null }` when nothing answered. One test per machine at a time (a second request gets the same answer). `409` for a device without a Tailscale machine, or the server's own |
| `POST /api/connections/{id}/speed` | **(1.18, feature `speed-test`)** asks that device's Beam app (Windows 1.13 or later, online) for a speed test now: the event `speed-test { id }` goes to it; it tests and answers through `POST /api/speedtest/result` with that `id` → `{ "speed": { "down", "up", "at" } }`. `409` when it can't (too old, offline, already testing, the asking device itself) or didn't finish within a minute |
| `GET /api/speedtest/down?bytes=N` | **(1.18)** N bytes of noise (8 MB unless asked, 64 MB at most), `no-store`, never compressed |
| `POST /api/speedtest/up` | **(1.18)** a body of test data (64 MB at most; `413` beyond), read and dropped → `{ "bytes" }` |
| `POST /api/speedtest/result` | **(1.18)** `{ "down", "up" }` (Mbit/s, what this device measured), `"id"` when it was asked → `{ "speed" }`, kept as its latest. A test: requests one after another, each bigger while they're quick (256 KB up to 16 MB), for about 3 s each way and 64 MB at most each, through the address the device's transfers use |
| `POST /api/events/poke` | **(1.4)** see Background streams |
| `POST /api/clear-cache` | **(1.4, feature `clear-cache`)** no sign-in needed, changes nothing on the server → `204` with `Clear-Site-Data: "cache"` (and `Cache-Control: no-store`): the browser drops what it cached from this Beam (thumbnails, files viewed inline, which are cached for a year). Call it after a `401` confirmed to come from your own Beam, once you have wiped your data. Only from Beam's own pages: a `Sec-Fetch-Site` other than `same-origin`, or a foreign `Origin`, gets `403 { reason: "csrf" }` |
| `GET /api/metrics` | **(1.4)** how the server is doing (see Metrics). **(1.14.3)** `403` for a session-only sign-in, as backups; **(1.25.4)** `403 reason "trusted"` for one that isn't trusted |
| `POST /api/move`, `DELETE /api/move` | **(v3)** see When the server moves |
| `GET /api/admin/export` | **(v3)** the whole Beam as a `.tar.gz` (master key, or a token from an approved `purpose: "move"` request). `?freeze` pauses changes until a move completes |
| `GET /api/backups` | **(1.8.1, feature `backups`)** this server's own backups: `{ "dir", "hours", "keep", "filesMB", "running", "last": { "at", "name", "bytes", "files", "filesLeftOut", "why" } \| { "at", "error" } \| null, "backups": [{ "name", "at", "bytes" }] }` (newest first). A backup is an export (`beam-backup-<UTC time>.tar.gz`), made every `BEAM_BACKUP_HOURS` into `BEAM_BACKUP_DIR`; the newest `BEAM_BACKUP_KEEP` are kept. Item files go in while they add up to `BEAM_BACKUP_FILES_MB`, the smallest first (1.14.3; before, all or none): `files` is true when every one went in, `filesLeftOut` counts the rest (also in the archive's `beam-export.json`); a file left out isn't in the backup's item list. Restore: stop Beam, then `node server.js import <backup> --force`. `403` for a session-only sign-in. **(1.23.3, S-11)** Without `BEAM_BACKUP_DIR`: `beam-backups` next to the data folder (a plain `backups` there that already holds Beam's backups stays in use), or `backups` inside it when the data folder is at a drive's root. **(1.25.4)** `403 reason "trusted"` for a sign-in that isn't trusted |
| `POST /api/backups` | **(1.8.1)** a backup now (Settings → Server, `node server.js backup`) → `201` with the same as `GET`; one at a time (a second gets the one being written). `500` if writing it failed. **(1.25.4)** A trusted sign-in only (`403 reason "trusted"`): each backup removes the oldest beyond `BEAM_BACKUP_KEEP` |
| `POST /api/admin/shutdown` | **(v3)** stops the server cleanly; master key, from the server machine only (`node server.js stop`) |
| `GET /api/qr.svg?data=…`, `GET /api/qr.png?data=…` | a QR code (signed-in only) |
| `GET /api/updates` | see App updates |
| `POST /api/updates/release` | **(1.19, feature `staged-updates`)** the Windows build waiting on the PC that tries it first (or stopped there) goes to every PC now → `{ "rollout" }`; `409` when nothing is waiting; `403` for a session-only sign-in, and **(1.25.4)** `403 reason "trusted"` for one that isn't trusted |
| `GET /download/windows` | the Windows app (`Beam.exe`), if built |
| `GET /download/android` | the Android app (`beam.apk`), if built |

### Compression and connections (1.4)
- JSON responses over 1 KB are gzipped when the request says `Accept-Encoding: gzip` (feature `gzip`). Event streams
  and file bodies never are. Browsers, OkHttp and Node's `fetch` ask by themselves; .NET Framework needs
  `AutomaticDecompression`.
- JSON responses carry `Content-Length`.
- Idle connections stay open 100 s (it was 5 s; longer than the 90 s `tailscale serve` keeps them), so a client that
  reuses its connection skips a new one (a round trip,
  more with TLS).
- Creating an item (text, file, finished upload, forward) and deleting items are answered once the change is on the
  server's disk (at most 5 s later if the disk is failing). Other changes are saved within about a second.
- The web app's files are also served with brotli (`br`) when asked. `index.html` refers to the app's scripts, styles
  and icons as `name?v=<first 10 hex digits of the file's SHA-256>`; those exact URLs are
  `Cache-Control: public, max-age=31536000, immutable`. `index.html` itself, and any file asked for without `?v=` or
  with another version, is `no-cache` (revalidate with its `ETag`).

### Metrics (1.4)
`GET /api/metrics` (a lasting sign-in: `403` for a session-only one since 1.14.3) →
```json
{ "at": 1790723000000, "version": "1.4.0", "uptime": 3600,
  "process": { "rss": 0, "heapUsed": 0, "heapTotal": 0, "external": 0, "cpu": { "user": 1.2, "system": 0.4 },
               "loop": { "utilization": 0.0021, "since": 1790723000000, "p50": 10.1, "p99": 12.3, "max": 25.7 } },
  "requests": { "listItems": { "count": 12, "p50": 1.9, "p95": 4.2, "bytes": 120000, "bytesIn": 3000 } },
  "streams": [ { "device", "name", "kind": "app", "mode": "background", "ping": 180, "since", "writes", "bytes",
                 "events", "held", "heldTotal", "pokes" } ],
  "store": { "writes": 40, "bytes": 800000, "fsyncs": 40, "ms": 120.5, "files": { "items.json": { "writes", "bytes", "ms" } } } }
```
- `cpu` is seconds since start; `loop.utilization` is the share of time the server was busy since start.
- Event-loop delay (`p50`/`p99`/`max`, ms) is sampled only for an hour after each `GET /api/metrics`, so the first
  call starts it (`null` until then) and an unwatched server pays nothing for it.
- `requests`: per route (the handler's name, e.g. `listItems`, `putChunk`, `getFile`; `static`, `signIn`,
  `unauthorized`, `notFound`), with times in ms and bytes on the wire (headers included) since start. Event streams
  are under `streams`.
- `streams`: `writes` is how often the server wrote to the stream (each one wakes the device's radio), `events` the
  events offered to it, `held` how many wait now, `heldTotal` how many ever waited, `pokes` the pokes it got.
- `store`: durable saves (state files, upload metadata, thumbnails and long texts) with their fsyncs and time.

### Limits and errors (v3)
| Status | Meaning |
|---|---|
| `400` | bad input: JSON bodies must be objects; `to` must be a list or comma string |
| `401` | not signed in, or the token was revoked. **(1.4)** The body is `{ "error", "serverId" }`: wipe a cached sign-in, outbox or offline copy only when `serverId` is the Beam you signed in to (a different or fresh server at the same address, e.g. during a move, must not sign you out); without `serverId` (a 1.3 server) compare `GET /api/hello`. A `401` never clears anything by itself: once a page has confirmed the `serverId` and wiped its own data, it calls `POST /api/clear-cache` to drop the browser's HTTP cache too |
| `403` | refused. `reason: "csrf"` for cross-site browser requests; see autopair for its reasons |
| `409` | wrong upload offset / chunk still being written / move target doesn't check out / setting fixed by an env var / a device that can't ring or hasn't reported adapters to wake (1.3) |
| `410` | Beam moved: `{ movedTo }` |
| `413` | too large |
| `415` | cookie request without `Content-Type: application/json`, or a thumbnail that isn't JPEG/WebP |
| `429` | too many attempts: sign-in (password, pending requests) or bad keys (30 per address per 5 minutes), or too many connections from one address; `Retry-After` when known |
| `503` | Beam is moving; retry after `Retry-After` seconds |
| `507` | not enough space on the server (disk, or `BEAM_MAX_STORAGE_GB`) |

Other limits:
- Ordinary request bodies must arrive within 30 s (texts within 5 minutes).
- Uploads fail after 60 s without data.
- Retention: items older than `retentionDays` are removed once delivered. Undelivered ones get up to three times as
  long. Pinned ones stay.
- When over `maxItems` or the storage limit, the oldest delivered, unpinned items go first.

## Client behaviour checklist

- Acknowledge (`POST /api/items/{id}/ack`) an item for you once you have handled it (shown a notification, copied it,
  or saved the file). The sender's UI shows "Delivered".
- Save received files with a unique name (`photo (1).jpg`). Download to a temporary name, then rename when complete.
  Resume with `Range` + `If-Range`.
- Never auto-open or run a received file. Only save it, show it, or reveal it in the file manager.
- **(v3)** Store whatever `key` you're given. On `X-Beam-Token`, replace your stored key with it. On `401`, show sign-in
  again: the device may have been removed.
- **(v3)** Adopt `you` / `X-Beam-You` when it differs from your device id.
- **(v3)** Before following a move or a rediscovered server, check `serverId` **and** the hello `proof`.
- **(v3)** Replace an item's `delivered` wholesale on every `update` event (it is always complete); read `pinned`/`thumb`
  from it.
- **(1.3)** Apps report their status (`PUT /api/devices/me/status`) on connect, every 15 minutes and on real changes.
  Send `X-Beam-App-Version` on requests.
- **(1.3)** React to a `ring` event only when `device` is you. Ignore `alert` events about yourself (except
  `serverDisk`).
- **(1.4)** Check `features` and fall back when a flag is missing (a 1.3 server has none of these):
  - `stream-modes`: open the stream with `mode=background` whenever no Beam window is on screen, poke to switch to
    `foreground` when one is, and poke after network changes and waking up.
  - `items-since`: keep the list cached with its `cursor` and fetch with `since` after reconnecting.
  - `gzip`: send `Accept-Encoding: gzip`.
  - `live-download`: a download started on a file that is still arriving must just work.
  - `big-chunks`: upload in big chunks (see Big chunks).
- **(1.5)** With the feature `phone-notifications`:
  - show the switch "Show phone notifications" from `settings.phoneNotifications` (off by default in browsers);
  - keep notification content in memory only;
  - follow the device's own switch from `devices` events (it may be changed on another device), and drop everything
    shown on `notification-removed { "all": true }` without `device`;
  - phones send their active notifications again when the stream's `instance` changes.
- **(1.6)** With the feature `remote-control`:
  - offer "Control" for devices with `can.remoteControl`; for a PC whose `status.locked` is true, Remote Desktop
    instead;
  - a viewer opens its event stream before `POST /api/rc/sessions` (signals arrive there), with the same sign-in it
    starts the session with. It keeps the session id, sends nothing before the PC's offer, and ends the session when
    it leaves;
  - a Beam app sends `X-Beam-Profile` on its own requests and its event stream;
  - the PC's banner leads with what `rc-request` confirms (`viewer.node`, `viewer.ip`, `viewer.user`), then `by`;
  - the PC ends a session with `not-listed` when the viewer isn't on its list;
  - the PC (Beam for Windows) reports `remoteControl` and `locked` in its status, leases as soon as it has accepted and
    every 30 s, ends a session on any lease answer but `200`, and turns its switch off on `rc-disable`;
  - both sides check the peer's address against the one the server attested (`rc-request` `viewer`, the `201`'s
    `host`). A remote whose address the browser won't tell (a peer-reflexive candidate: "" in `getStats`, and the
    placeholder `redacted-ip.invalid` from newer `getSelectedCandidatePair()`) is "not known yet": input waits, and
    only one that stays so for 5 s, or an address that isn't the attested one, hangs up (1.7.3: the Android viewer
    took the placeholder for a stranger and hung up a moment after connecting).
