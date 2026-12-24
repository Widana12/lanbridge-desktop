# LanBridge Desktop

Windows tray app for **LanBridge** — share the clipboard and files between your PC and phone over your own Wi-Fi. Nothing goes through the internet or a cloud account.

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
- **Tray icon** — closing the window keeps the app in the tray. The tray menu shows the status, copies the pairing code or address, opens the received folder, toggles Open at login, and Quit.
- **Open at login** — start LanBridge automatically when you sign in to Windows.

## How it works

1. On launch the app makes sure `%APPDATA%\LanBridge\config.json` exists (creating it with a random pairing code if needed).
2. `server.cjs` listens on TCP `8790` (HTTP API, all interfaces) and UDP `8791` (auto search). Every `/api/*` request must carry the pairing code in the `x-lb-token` header; a wrong code gets `401 {"ok":false,"error":"Wrong pairing code"}`.
3. The window and tray poll the bridge state every 1.5 seconds: PC name, LAN address (virtual adapters are ranked below Wi-Fi/Ethernet), MAC, last phone connection, clipboard, shared and received files.
4. Shared and received lists are saved in `state.json` next to the config; entries whose files no longer exist are dropped on load.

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

## Firewall

Allow TCP `8790` (phone → PC) and UDP `8791` (auto search) on **Private** networks in Windows Firewall; Windows may prompt the first time the server starts. LAN only — never forward these ports or expose them to the internet.

## Config

`%APPDATA%\LanBridge\config.json`:

```json
{ "port": 8790, "token": "a1b2c3d4" }
```

- `token` is the pairing code the phone must send. It is generated randomly on first run; use **New code** in the window (or delete the file and restart) to replace it.
- `port` defaults to `8790`; edit it if the port is taken.
- `saveDir` (optional) overrides where files from the phone are saved; defaults to `Downloads\LanBridge`.
- `LANBRIDGE_CONFIG` overrides the config path and `LANBRIDGE_DISCOVERY_PORT` overrides UDP `8791` (useful for tests on spare ports).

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
| `main.js` | Electron main process: tray, window, config and pairing code, clipboard bridge, IPC |
| `server.cjs` | HTTP + UDP bridge server (status, clipboard, shared files, uploads, discovery) |
| `preload.js` | `window.lanBridge` bridge for the renderer |
| `renderer/` | Window UI (`index.html`, `style.css`, `app.js`) |
| `build/icon.png`, `build/tray.png` | App and tray icons, generated by `scripts/make-icon.ps1` |
| `scripts/build-dist.cjs` | Builds the portable exe with electron-builder and copies it to `output/` |
| `scripts/make-icon.ps1` | Redraws the icon PNGs with System.Drawing |

## Releases

The portable exe is attached to this repository's GitHub Releases page.
