# LanBridge Desktop

Windows tray app for **LanBridge** — share the clipboard and files between your PC and phone over your own Wi-Fi, and browse either device's files from the other. Nothing goes through the internet or a cloud account.

| Part | Repository | What it is |
| --- | --- | --- |
| **LanBridge Desktop** | this repo | Windows tray app for the PC: runs the bridge server, pairs with a random code, answers auto search |
| LanBridge (Android) | [lanbridge-android-app](https://github.com/Widana12/lanbridge-android-app) | Android app that talks to this one |

## Features

- **Built-in bridge server** — an in-process Node HTTP server (TCP `8790`) and UDP responder (UDP `8791`) run inside the app; no Node install needed and it restarts automatically if it stops.
- **Random pairing code** — on first run the app creates `%APPDATA%\LanBridge\config.json` with port `8790` and a fresh random 8-character code. Nothing is bundled with the exe.
- **New code** — asks for confirmation, writes a new random code and disconnects the paired phone until it enters the new code.
- **Auto search** — the app answers `LANBRIDGE_DISCOVER_V1` probes on **UDP 8791** with its name, port and MAC, so **Find your PC** on the phone fills in the address automatically.
- **Windows clipboard** — shows the current PC clipboard text (live, masked codes toggle with Show / Hide, one-click Copy). The phone can read it and replace it with text copied on the phone.
- **Send to phone** — add files with the picker or drop them onto the card. Files stay where they are; the phone sees them under “From PC” and downloads them. Remove a file from the list with ×.
- **Received from phone** — files uploaded by the phone are saved in `Downloads\LanBridge` (configurable). Name clashes get a ` (2)` suffix; partial uploads are deleted. Open or show a received file from the window; the last 40 are listed and 100 kept.
- **Browse phone** — open the phone's storage from the PC window and copy files back. **Browse phone…** lists the phone's folders and files, with Up / Refresh / folder filter. **Get** copies a file to the save folder and it appears under “Received from phone”. The address of the last phone that talked to the PC is remembered in `state.json`, so it still works after a restart. While the overlay is open, the address it last saw the phone on is used; the phone's **Settings → Phone files on PC** shows whether its file server (port `8792`) is running and whether All files access is allowed. If the phone connects a moment after the overlay opens, the overlay retries on its own for a few seconds.
- **Tray icon** — closing the window keeps the app in the tray. The tray menu shows the status, copies the pairing code or address, opens the received folder, toggles Open at login, and Quit.
- **Open at login** — start LanBridge automatically when you sign in to Windows.

## How it works

1. On launch the app makes sure `%APPDATA%\LanBridge\config.json` exists (creating it with a random pairing code if needed).
2. `server.cjs` listens on TCP `8790` (HTTP API, all interfaces) and UDP `8791` (auto search). Every `/api/*` request must carry the pairing code in the `x-lb-token` header; a wrong code gets `401 {"ok":false,"error":"Wrong pairing code"}`.
3. The window and tray poll the bridge state every 1.5 seconds: PC name, LAN address (virtual adapters are ranked below Wi-Fi/Ethernet), MAC, last phone connection, clipboard, shared and received files.
4. Shared and received lists are saved in `state.json` next to the config; entries whose files no longer exist are dropped on load.
5. **Phone file server** — while the Android app is open and connected, it runs a small read-only HTTP server (TCP `8792`, same `x-lb-token` header) for its shared storage. The desktop app finds the phone at the address of the last phone that talked to the PC (`lastClient`), which is saved in `state.json` and restored on start; a phone on this PC's loopback (an Android emulator such as MuMu or BlueStacks, which reaches the host through NAT and shows up as `127.0.0.1`) counts too. `Browse phone…` in the window opens the browser overlay; saving a pulled file records it in Received. If the phone has not connected yet, set `LANBRIDGE_PHONE_HOST` to the phone's address.
6. **Emulators** — when the phone is an Android emulator running on the same PC, its port `8792` is only reachable through adb. Before listing or downloading, the desktop app checks `127.0.0.1:8792` and, if nothing answers, asks the running adb server (`127.0.0.1:5037`) to run `forward tcp:8792 tcp:8792` for the first device that has `id.senryuu.lanbridge` running. Start the adb server first (for example `adb start-server`, or whatever your emulator ships); when the forward is already in place nothing is changed.
7. **PC browser API** — the PC's own bridge server also exposes `/api/fs/list` and `/api/fs/download` on TCP `8790` so the Android app can browse this PC (quick folders Desktop, Documents, Downloads, Pictures, Music, Videos plus drives `C:`–`Z:`). Empty `path` returns those roots.

### HTTP API

| Method | Path | Auth | What it does |
| --- | --- | --- | --- |
| `GET` | `/ping` | no | Discovery reply: `{ ok, app, version, name, port, mac }` |
| `GET` | `/api/status` | yes | `{ ok, app, version, name, port }` — used to verify a pairing code |
| `GET` | `/api/clipboard` | yes | `{ ok, text }` — current PC clipboard |
| `POST` | `/api/clipboard` | yes | `{ text }` — replaces the PC clipboard (body up to 1 MB) |
| `GET` | `/api/shared` | yes | `{ ok, files: [{ id, name, size }] }` |
| `GET` | `/api/shared/:id` | yes | Downloads the shared file with `Content-Disposition` |
| `POST` | `/api/upload?name=<file>` | yes | Streams the request body into the save folder; answers `{ ok, file }` |
| `GET` | `/api/fs/list?path=<path>` | yes | Lists a PC folder: `{ ok, path, parent, entries: [{ name, path, dir, size, mtime }] }`. No `path` (or empty) lists the roots (`place: true`). Unknown path answers `404` |
| `GET` | `/api/fs/download?path=<path>` | yes | Streams a PC file with `Content-Disposition`; files only, folders and unknown paths answer `404` |

The phone's server on TCP `8792` (GET only) mirrors those two routes for the phone's shared storage — `/api/fs/list?path=` and `/api/fs/download?path=` — with the same token check and `{ ok, path, parent, entries }` shape. It answers `403` until the phone is granted All files access.

## Firewall

Allow TCP `8790` (phone → PC) and UDP `8791` (auto search) on **Private** networks in Windows Firewall; Windows may prompt the first time the server starts. Aim the firewall rule at the LAN only — never forward these ports or expose them to the internet. Port TCP `8792` (PC → phone file server) needs no PC firewall rule; allow it on the phone's side if a firewall app asks.

## Config

`%APPDATA%\LanBridge\config.json`:

```json
{ "port": 8790, "token": "a1b2c3d4" }
```

- `token` is the pairing code the phone must send. It is generated randomly on first run; use **New code** in the window (or delete the file and restart) to replace it.
- `port` defaults to `8790`; edit it if the port is taken.
- `saveDir` (optional) overrides where files from the phone are saved; defaults to `Downloads\LanBridge`.
- `LANBRIDGE_CONFIG` overrides the config path and `LANBRIDGE_DISCOVERY_PORT` overrides UDP `8791` (useful for tests on spare ports).
- `LANBRIDGE_PHONE_HOST` overrides the address used to reach the phone's file server (TCP `8792`) instead of the last phone that talked to the PC; handy for emulators and tests (an emulator's own address is usually `127.0.0.1` from the PC, so the default works once it has talked to the PC).

## Run from source

Requires Node 24 and Windows.

```powershell
npm install
npx electron .
```

## Build

```powershell
npm install
node scripts\build-dist.cjs
```

Output: `LanBridge-<version>.exe` in `output/` (in the original monorepo it is copied to the workspace `output/` folder next to the other builds). The working files are built in a temp folder first. Quit the running app before rebuilding — Windows locks the exe while it runs.

## Files

| File | What it is |
| --- | --- |
| `server.cjs` | HTTP + UDP bridge server (status, clipboard, shared files, uploads, PC file browser, discovery) |
| `main.js` | Electron main process: tray, window, config and pairing code, clipboard bridge, phone file server client, IPC |
| `preload.js` | `window.lanBridge` bridge for the renderer (including `listPhone` / `pullPhoneFile`) |
| `renderer/` | Window UI (`index.html`, `style.css`, `app.js`) |
| `build/icon.png`, `build/tray.png` | App and tray icons, generated by `scripts/make-icon.ps1` |
| `scripts/build-dist.cjs` | Builds the portable exe with electron-builder and copies it to `output/` |
| `scripts/make-icon.ps1` | Redraws the icon PNGs with System.Drawing |

## Releases

The portable exe is attached to this repository's GitHub Releases page.
