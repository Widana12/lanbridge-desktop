# LanBridge Desktop

Tray app for Windows and macOS — share the clipboard and files between your PC, phone and **other PCs** over your own Wi-Fi, and browse either device's files from the other. Nothing goes through the internet or a cloud account.

| Part | Repository | What it is |
| --- | --- | --- |
| **LanBridge Desktop** | this repo | Tray app for the PC (Windows, macOS): runs the bridge server, pairs with a random code, answers auto search, connects to other PCs |
| LanBridge (Android) | [lanbridge-android-app](https://github.com/Widana12/lanbridge-android-app) | Android app that talks to this one |

## Features

- **Built-in bridge server** — an in-process Node HTTP server (TCP `8790`) and UDP responder (UDP `8791`) run inside the app; no Node install needed and it restarts automatically if it stops.
- **Random pairing code** — on first run the app creates `config.json` (`%APPDATA%\LanBridge\config.json` on Windows, `~/Library/Application Support/LanBridge/config.json` on macOS) with port `8790` and a fresh random 8-character code. Nothing is bundled with the exe.
- **New code** — asks for confirmation, writes a new random code and disconnects paired devices until they enter the new code.
- **Auto search** — the app answers `LANBRIDGE_DISCOVER_V1` probes on **UDP 8791** with its name, port and MAC, so **Find your PC** on the phone and **Find PCs** in another desktop app fill in the address automatically.
- **Windows clipboard** — shows the current PC clipboard text (live, masked codes toggle with Show / Hide, one-click Copy). The phone and paired PCs can read it and replace it with their own clipboard.
- **Send to phone** — add files with the picker or drop them onto the card. Files stay where they are; the phone sees them under “From PC” and downloads them. Remove a file from the list with ×.
- **Received from phone** — files uploaded by the phone are saved in `Downloads\LanBridge` (configurable). Name clashes get a ` (2)` suffix; partial uploads are deleted. Open or show a received file from the window; the last 40 are listed and 100 kept.
- **Browse phone** — open the phone's storage from the PC window and copy files back. **Browse phone…** lists the phone's folders and files, with Up / Refresh / folder filter. **Get** copies a file to the save folder and it appears under “Received from phone”. The address of the last phone that talked to the PC is remembered in `state.json`, so it still works after a restart. The overlay fixes that address when it opens (shown in its title, e.g. `Files on 192.168.0.7`), so every folder and download in a session goes to the same phone even if another device talks to the PC meanwhile. The phone's **Settings → Phone files on PC** shows whether its file server (port `8792`) is running and whether All files access is allowed. While it waits, the list shows “Asking the phone at …”; if the phone does not answer (for example its screen is off and Android froze the app), a highlighted note explains why and the overlay keeps retrying every 2.5 s for about a minute, filling in the folder as soon as the phone answers again — keep LanBridge open and unlocked on the phone, or tap Refresh after unlocking it.
- **PC to PC** — **Connect to another PC** takes the other PC's address (`ip:port`, filled in by **Find PCs** or typed by hand) and its pairing code. Paired PCs are saved in `config.json` and listed under “Other PCs” with a live Online/Offline dot and version. For each peer: **Files** browses that PC's folders and pulls files into Received, **Send clipboard** / **Get clipboard** push and pull clipboard text both ways, and **Send files** copies files straight to that PC's Received folder. Remove a peer with ×.
- **Updates** — the footer has **Check for updates** and shows whether a newer GitHub release exists. **Download** fetches the release file with progress; **Install & restart** launches the new exe and quits (Windows) or unpacks and opens the new app (macOS). The app also checks on its own about every 6 hours and from the tray menu.
- **Tray icon** — closing the window keeps the app in the tray. The tray menu shows the status, copies the pairing code or address, opens the received folder, shows an available update, toggles Open at login, and Quit.
- **Open at login** — starts LanBridge hidden in the tray when you sign in to Windows, with no taskbar button. Click the tray icon to open the window on the taskbar.

## PC to PC

Two PCs running LanBridge Desktop can share directly; no phone is involved.

1. On both PCs open LanBridge. Each PC already has its own pairing code in its window.
2. On PC A, press **Find PCs** to discover LanBridge apps on the Wi-Fi (UDP `8791` broadcast + per-interface broadcast), or type PC B's address and port (for example `192.168.0.20:8790`).
3. Enter PC B's pairing code next to the address and press **Connect**. The address and code are verified against PC B's `/api/status` before saving; a wrong code shows “Wrong pairing code”.
4. Use the buttons on the peer card. Both directions are symmetric — pair B to A the same way if you want B to start the actions.

- **Find PCs** lists every desktop answer except this PC itself; press **Use** on one to fill the address (then type that PC's pairing code).
- Peer requests carry the header `x-lb-client: lanbridge-peer`. The server does not treat them as a phone, so they never replace the `lastClient` used by **Browse phone** / “Last device”.
- Peer files are pulled over the peer's `/api/fs/list` and `/api/fs/download` (the same routes the phone uses), and share the same token check as the phone.

## Updates

- The app asks GitHub for the latest release of `Widana12/lanbridge-desktop` (`releases/latest`) and compares the version with its own.
- **Check for updates** in the window footer (or the tray menu) checks immediately; otherwise it checks once on start and every 6 hours.
- When an update is available the footer shows `Update vX.Y.Z available` with **Download**; the file is saved to `Downloads/LanBridge/Updates` (`~/Downloads/LanBridge/Updates` on macOS). After downloading, **Install & restart** starts the new version and quits the old one.
- On Windows the downloaded `.exe` is the new portable build. On macOS the downloaded `.zip` (or `.dmg`) is unpacked to `~/Downloads/LanBridge/Updates/LanBridge-<version>` and opened; move the new `LanBridge.app` to Applications.
- `LANBRIDGE_UPDATE_URL` points the check at another release JSON (same shape as the GitHub API response) and `LANBRIDGE_UPDATE_DIR` changes the download folder; both are meant for tests.

## How it works

1. On launch the app makes sure `config.json` exists (creating it with a random pairing code if needed).
2. `server.cjs` listens on TCP `8790` (HTTP API, all interfaces) and UDP `8791` (auto search). Every `/api/*` request must carry the pairing code in the `x-lb-token` header; a wrong code gets `401 {"ok":false,"error":"Wrong pairing code"}`.
3. The window and tray poll the bridge state every 1.5 seconds: PC name, LAN address (virtual adapters are ranked below Wi-Fi/Ethernet), MAC, last phone connection, clipboard, shared and received files, saved peers with their online status, and update state.
4. Shared and received lists are saved in `state.json` next to the config; entries whose files no longer exist are dropped on load. Saved peers live in `config.json`.
5. **Phone file server** — while the Android app is open and connected, it runs a small read-only HTTP server (TCP `8792`, same `x-lb-token` header) for its shared storage. The desktop app finds the phone at the address of the last phone that talked to the PC (`lastClient`), which is saved in `state.json` and restored on start; a phone on this PC's loopback (an Android emulator such as MuMu or BlueStacks, which reaches the host through NAT and shows up as `127.0.0.1`) counts too. Requests from another LanBridge desktop send `x-lb-client: lanbridge-peer` and do not update `lastClient`. `Browse phone…` in the window opens the browser overlay; saving a pulled file records it in Received. If the phone has not connected yet, set `LANBRIDGE_PHONE_HOST` to the phone's address.
6. **Emulators** — when the phone is an Android emulator running on the same PC, its port `8792` is only reachable through adb. Before listing or downloading, the desktop app checks `127.0.0.1:8792` and, if nothing answers, asks the running adb server (`127.0.0.1:5037`) to run `forward tcp:8792 tcp:8792` for the first device that has `id.senryuu.lanbridge` running. Start the adb server first (for example `adb start-server`, or whatever your emulator ships); when the forward is already in place nothing is changed.
7. **PC browser API** — the PC's own bridge server also exposes `/api/fs/list` and `/api/fs/download` on TCP `8790` so the Android app and paired PCs can browse this PC (quick folders Desktop, Documents, Downloads, Pictures, Music, Videos plus drives `C:`–`Z:`; on macOS the home folders). Empty `path` returns those roots.
8. **Peers** — each peer entry in `config.json` stores `{ id, name, address, port, token }`. Pings run every few seconds to show Online/Offline and the peer's version; clipboard pushes use the peer's `POST /api/clipboard`, file sends use the peer's `POST /api/upload`, and browsing uses `/api/fs/list` and `/api/fs/download`.

### HTTP API

| Method | Path | Auth | What it does |
| --- | --- | --- | --- |
| `GET` | `/ping` | no | Discovery reply: `{ ok, app, version, name, port, mac }` |
| `GET` | `/api/status` | yes | `{ ok, app, version, name, port }` — used to verify a pairing code (phone and PC peers) |
| `GET` | `/api/clipboard` | yes | `{ ok, text }` — current PC clipboard |
| `POST` | `/api/clipboard` | yes | `{ text }` — replaces the PC clipboard (body up to 1 MB) |
| `GET` | `/api/shared` | yes | `{ ok, files: [{ id, name, size }] }` |
| `GET` | `/api/shared/:id` | yes | Downloads the shared file with `Content-Disposition` |
| `POST` | `/api/upload?name=<file>` | yes | Streams the request body into the save folder; answers `{ ok, file }` |
| `GET` | `/api/fs/list?path=<path>` | yes | Lists a PC folder: `{ ok, path, parent, entries: [{ name, path, dir, size, mtime }] }`. No `path` (or empty) lists the roots (`place: true`). Unknown path answers `404` |
| `GET` | `/api/fs/download?path=<path>` | yes | Streams a PC file with `Content-Disposition`; files only, folders and unknown paths answer `404` |

The phone's server on TCP `8792` (GET only) mirrors those two routes for the phone's shared storage — `/api/fs/list?path=` and `/api/fs/download?path=` — with the same token check and `{ ok, path, parent, entries }` shape. It answers `403` until the phone is granted All files access.

Requests from another LanBridge desktop add `x-lb-client: lanbridge-peer`; the server then skips the `lastClient` update so PC-to-PC traffic does not move the phone address.

## Firewall

Allow TCP `8790` (phone/other PC → PC) and UDP `8791` (auto search / Find PCs) on **Private** networks in Windows Firewall; Windows may prompt the first time the server starts. Aim the firewall rule at the LAN only — never forward these ports or expose them to the internet. On macOS allow incoming connections when the system asks. Port TCP `8792` (PC → phone file server) needs no PC firewall rule; allow it on the phone's side if a firewall app asks.

## Config

`config.json` (`%APPDATA%\LanBridge\config.json` on Windows, `~/Library/Application Support/LanBridge/config.json` on macOS):

```json
{ "port": 8790, "token": "a1b2c3d4", "peers": [] }
```

- `token` is the pairing code the phone and other PCs must send. It is generated randomly on first run; use **New code** in the window (or delete the file and restart) to replace it.
- `port` defaults to `8790`; edit it if the port is taken.
- `peers` holds the PCs paired from **Connect to another PC**: `[{ "id": "…", "name": "PC name", "address": "192.168.0.20", "port": 8790, "token": "<their pairing code>" }]`. It is managed by the window (Connect / ×); the file can also be edited while the app is closed.
- `saveDir` (optional) overrides where files from the phone and peers are saved; defaults to `Downloads\LanBridge`.
- `LANBRIDGE_CONFIG` overrides the config path, `LANBRIDGE_DISCOVERY_PORT` overrides UDP `8791` (useful for tests on spare ports), `LANBRIDGE_UPDATE_URL` overrides the update feed and `LANBRIDGE_UPDATE_DIR` overrides where updates are downloaded.
- `LANBRIDGE_PHONE_HOST` overrides the address used to reach the phone's file server (TCP `8792`) instead of the last phone that talked to the PC; handy for emulators and tests (an emulator's own address is usually `127.0.0.1` from the PC, so the default works once it has talked to the PC).

## Run from source

Requires Node 24.

```sh
npm install
npx electron .
```

## Build

### Windows

```powershell
npm install
node scripts\build-dist.cjs
```

Output: `LanBridge-<version>.exe` in `output/` (in the original monorepo it is copied to the workspace `output/` folder next to the other builds). The working files are built in a temp folder first. Quit the running app before rebuilding — Windows locks the exe while it runs.

### macOS

electron-builder cannot produce a macOS build on Windows or Linux, so there are two paths:

**On a Mac** (signed/branded dmg and zip for Intel and Apple Silicon):

```sh
npm install
npm run dist:mac
```

Output: `LanBridge-<version>-x64.dmg`, `LanBridge-<version>-arm64.dmg` and matching `.zip` files in `lanbridge-desktop/output/`. Signing and notarization use the usual electron-builder environment variables if you have an Apple Developer certificate; without them the app is ad-hoc/unsigned.

**Cross-packaged on Windows or Linux** (no Mac needed):

```sh
npm run dist:mac:cross
```

This downloads the official Electron zip for `arm64` and `x64`, renames `Electron.app` to `LanBridge.app`, adds the LanBridge app files under `Contents/Resources/app/` and writes `LanBridge-<version>-arm64.zip` and `LanBridge-<version>-x64.zip` to `output/`. The Electron binaries, helper apps and every `Info.plist` are carried over byte-for-byte so Electron's own code signatures stay valid (Apple Silicon refuses unsigned binaries). The zip is not signed or notarized as a whole.

**Installing the cross-packaged zip on a Mac:**

1. Unzip `LanBridge-<version>-arm64.zip` (Apple Silicon) or `-x64.zip` (Intel).
2. Move `LanBridge.app` to `/Applications`.
3. Open Terminal and run `xattr -cr /Applications/LanBridge.app` — a downloaded zip is quarantined by Gatekeeper, which reports the app as damaged once the app files are added. The command clears the quarantine flag; the app then opens normally.
4. Start `LanBridge.app`. On first run allow incoming connections in the firewall prompt.

Limitations of the cross-packaged build, compared with a Mac build:

- The menu bar and Dock show the Electron default app name (“Electron”) and the default Electron icon in the menu bar; the Dock icon is replaced at runtime with the LanBridge icon.
- It is unsigned (ad-hoc as shipped by Electron), so Gatekeeper needs the `xattr -cr` step above.
- The macOS build has been packaged and verified structurally on Windows but **not run on real Mac hardware**; the Windows build is the tested one.

## Files

| File | What it is |
| --- | --- |
| `server.cjs` | HTTP + UDP bridge server (status, clipboard, shared files, uploads, PC file browser, discovery, peer-safe `lastClient`) |
| `main.js` | Electron main process: tray, window, config and pairing code, clipboard bridge, phone file server client, PC peers, update check/download/install, macOS Dock setup, IPC |
| `preload.js` | `window.lanBridge` bridge for the renderer (phone and peer actions, updates) |
| `renderer/` | Window UI (`index.html`, `style.css`, `app.js`) |
| `build/icon.png`, `build/tray.png` | App and tray icons, generated by `scripts/make-icon.ps1` |
| `scripts/build-dist.cjs` | Builds the portable exe (Windows) or dmg + zip (macOS, `--mac`) and copies the artifacts to `output/` |
| `scripts/build-mac-cross.cjs` | Cross-packages unsigned `LanBridge-<version>-arm64|x64.zip` macOS apps from the official Electron zips on Windows/Linux |
| `scripts/make-icon.ps1` | Redraws the icon PNGs with System.Drawing |

## Releases

Each GitHub release attaches:

- `LanBridge-<version>.exe` — Windows portable build
- `LanBridge-<version>-arm64.zip`, `LanBridge-<version>-x64.zip` — macOS builds (cross-packaged, unsigned — run `xattr -cr /Applications/LanBridge.app` after unzipping; not tested on Mac hardware)

## Phone app

The Android app is in [Widana12/lanbridge-android-app](https://github.com/Widana12/lanbridge-android-app).
