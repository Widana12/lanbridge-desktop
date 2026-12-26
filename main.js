'use strict';

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createBridge, networkAdapters, cleanName, uniqueName, discoverPeers } = require('./server.cjs');

const APP_VERSION = require('./package.json').version;
const DEFAULT_PORT = 8790;
const PHONE_FS_PORT = 8792;
const DISCOVERY_PORT = Number(process.env.LANBRIDGE_DISCOVERY_PORT) || 8791;
const CLIPBOARD_VIEW_MAX = 6000;
const UPDATE_FEED = process.env.LANBRIDGE_UPDATE_URL || 'https://api.github.com/repos/Widana12/lanbridge-desktop/releases/latest';
const UPDATE_EVERY = 6 * 60 * 60 * 1000;

let tray = null;
let mainWindow = null;
let bridge = null;
let quitting = false;
let pollTimer = null;
let lastPushed = '';
let startHidden = process.argv.includes('--hidden');

const state = {
  serverError: '',
  lastStartAttempt: 0,
  peerStatus: {},
  lastPeerPing: 0,
  peerPingBusy: false,
  update: {
    status: 'idle',
    latest: '',
    hasUpdate: false,
    notes: '',
    assetName: '',
    assetUrl: '',
    assetSize: 0,
    htmlUrl: '',
    error: '',
    progress: 0,
    filePath: '',
    checkedAt: 0,
  },
  updateChecking: false,
  updateDownloading: false,
};

const clip = { raw: '', shown: '', at: 0, source: 'pc' };

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--hidden')) showWindow();
  });
  app.on('activate', () => showWindow());
  app.whenReady().then(() => {
    setupMenu();
    setupDock();
    ensureConfig();
    startBridge();
    createTray();
    createWindow();
    pollTimer = setInterval(tick, 1500);
    tick();
  });
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (bridge) bridge.stop();
  });
}

function setupMenu() {
  if (process.platform !== 'darwin') return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]));
}

function setupDock() {
  if (process.platform !== 'darwin' || !app.dock) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
  if (!icon.isEmpty()) app.dock.setIcon(icon);
  app.setAboutPanelOptions({
    applicationName: 'LanBridge',
    applicationVersion: APP_VERSION,
    credits: 'LAN file and clipboard bridge',
  });
}

function configPath() {
  if (process.env.LANBRIDGE_CONFIG) return process.env.LANBRIDGE_CONFIG;
  return path.join(app.getPath('userData'), 'config.json');
}

function stateFilePath() {
  if (process.env.LANBRIDGE_CONFIG) return path.join(path.dirname(process.env.LANBRIDGE_CONFIG), 'state.json');
  return path.join(app.getPath('userData'), 'state.json');
}

function readRawConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function readConfig() {
  const data = readRawConfig();
  return {
    port: Number(data.port) || DEFAULT_PORT,
    token: String(data.token || ''),
    saveDir: String(data.saveDir || '') || path.join(app.getPath('downloads'), 'LanBridge'),
    peers: readPeers(data),
  };
}

function readPeers(raw) {
  return (Array.isArray(raw && raw.peers) ? raw.peers : [])
    .filter((peer) => peer && typeof peer.address === 'string' && peer.address && Number(peer.port) > 0 && typeof peer.token === 'string' && peer.token)
    .map((peer) => ({
      id: String(peer.id || crypto.randomBytes(4).toString('hex')),
      name: String(peer.name || peer.address),
      address: peer.address,
      port: Number(peer.port),
      token: peer.token,
    }));
}

function writePeers(peers) {
  const next = { ...readRawConfig(), port: Number(readRawConfig().port) || DEFAULT_PORT, peers };
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
}

function normalizePeerInput(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^https?:\/\//i, '').replace(/[\/?#].*$/, '');
  const bracketed = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
  const plain = raw.match(/^([^:]+)(?::(\d+))?$/);
  const match = bracketed || plain;
  if (!match) return null;
  const host = match[1].trim();
  const port = Number(match[2]) || DEFAULT_PORT;
  if (!host || !(port > 0 && port <= 65535)) return null;
  return { host, port };
}

function peerById(id) {
  return readConfig().peers.find((peer) => peer.id === String(id || '')) || null;
}

function peerUrl(peer, pathname) {
  return `http://${peer.address}:${peer.port}${pathname}`;
}

function peerHeaders(peer, extra) {
  return { ...(extra || {}), 'x-lb-token': peer.token, 'x-lb-client': 'lanbridge-peer' };
}

function pingPeers() {
  if (state.peerPingBusy) return;
  const peers = readConfig().peers;
  if (!peers.length) {
    return;
  }
  state.peerPingBusy = true;
  Promise.all(peers.map(async (peer) => {
    let online = false;
    let version = '';
    try {
      const response = await fetch(peerUrl(peer, '/api/status'), {
        headers: peerHeaders(peer),
        signal: AbortSignal.timeout(1500),
      });
      const data = await response.json().catch(() => null);
      online = Boolean(response.ok && data && data.ok);
      if (online) version = String(data.version || '');
    } catch {}
    return [peer.id, { online, version, at: Date.now() }];
  })).then((results) => {
    const next = {};
    for (const [id, info] of results) next[id] = info;
    state.peerStatus = next;
    state.peerPingBusy = false;
    pushState();
  }, () => {
    state.peerPingBusy = false;
  });
}

function newToken() {
  return crypto.randomBytes(4).toString('hex');
}

function ensureConfig() {
  const target = configPath();
  const raw = readRawConfig();
  if (String(raw.token || '').length >= 6 && Number(raw.port) > 0) return;
  const next = { ...raw, port: Number(raw.port) || DEFAULT_PORT, token: newToken() };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(next, null, 2));
  } catch (error) {
    state.serverError = `Could not create config: ${error.message}`;
  }
}

function regenerateToken() {
  const raw = readRawConfig();
  const next = { ...raw, port: Number(raw.port) || DEFAULT_PORT, token: newToken() };
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
  } catch (error) {
    return { ok: false, error: `Could not write config: ${error.message}` };
  }
  bridge.setToken(next.token);
  lastPushed = '';
  pushState();
  return { ok: true };
}

function refreshClipboard() {
  let text = '';
  try {
    text = clipboard.readText() || '';
  } catch {}
  if (text === clip.raw) return;
  clip.raw = text;
  clip.shown = text.length > CLIPBOARD_VIEW_MAX ? text.slice(0, CLIPBOARD_VIEW_MAX) : text;
  clip.at = Date.now();
  clip.source = 'pc';
}

function onBridgeEvent(type, payload) {
  if (type === 'clipboard') {
    refreshClipboard();
    clip.source = 'remote';
    clip.at = Date.now();
    notify('Clipboard updated from another device');
    pushState();
  } else if (type === 'received') {
    notify(`Received ${payload.name}`);
    pushState();
  }
}

function startBridge() {
  if (bridge) return;
  const config = readConfig();
  state.lastStartAttempt = Date.now();
  state.serverError = '';
  bridge = createBridge({
    port: config.port,
    token: config.token,
    saveDir: config.saveDir,
    name: os.hostname(),
    version: APP_VERSION,
    stateFile: stateFilePath(),
    discoveryPort: DISCOVERY_PORT,
    getClipboard: () => clipboard.readText(),
    setClipboard: (text) => clipboard.writeText(text),
    onEvent: onBridgeEvent,
  });
  bridge.start().then(
    () => pushState(),
    (error) => {
      state.serverError = error && error.code === 'EADDRINUSE'
        ? `Port ${config.port} is already in use — close the other app or change "port" in ${configPath()}`
        : (error && error.message) || 'Could not start the server';
      pushState();
    },
  );
}

function restartBridge() {
  if (bridge) bridge.stop();
  bridge = null;
  startBridge();
}

function tick() {
  refreshClipboard();
  if (bridge && !bridge.snapshot().running && Date.now() - state.lastStartAttempt > 3000) {
    restartBridge();
  }
  if (Date.now() - state.lastPeerPing > 2500) {
    state.lastPeerPing = Date.now();
    pingPeers();
  }
  if (
    Date.now() - state.lastStartAttempt > 8000
    && !state.updateChecking
    && state.update.status !== 'downloading'
    && Date.now() - state.update.checkedAt > UPDATE_EVERY
  ) {
    checkForUpdate(false);
  }
  pushState();
}

function notify(text) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('notify', String(text));
}

function loginPath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function loginArgs() {
  const args = app.isPackaged ? [] : [path.resolve(__dirname)];
  if (process.platform === 'win32') args.push('--hidden');
  return args;
}

function loginEnabled() {
  try {
    return app.getLoginItemSettings({ path: loginPath(), args: loginArgs() }).openAtLogin;
  } catch {
    return false;
  }
}

function setLogin(enabled) {
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: loginPath(), args: loginArgs() });
  } catch {}
  return loginEnabled();
}

function viewModel() {
  const config = readConfig();
  const snap = bridge ? bridge.snapshot() : null;
  const adapters = networkAdapters();
  const primary = adapters.find((item) => item.mac) || adapters[0] || { name: '', address: '', mac: '' };
  const info = snap ? snap.info : { port: config.port, discoveryPort: DISCOVERY_PORT };
  return {
    pcName: os.hostname(),
    port: info.port,
    token: config.token,
    primaryAddress: primary.address,
    mac: primary.mac,
    url: primary.address ? `http://${primary.address}:${info.port}` : '',
    discoveryPort: info.discoveryPort,
    running: Boolean(snap && snap.running),
    error: state.serverError || (snap && snap.error) || '',
    lastClient: (snap && snap.lastClient) || null,
    clipboardText: clip.shown,
    clipboardChars: clip.raw.length,
    clipboardTruncated: clip.raw.length > clip.shown.length,
    clipboardAt: clip.at,
    clipboardSource: clip.source,
    shared: snap ? snap.shared : [],
    received: snap ? snap.received.slice(0, 40) : [],
    peers: config.peers.map(({ token: _token, ...peer }) => ({ ...peer, status: state.peerStatus[peer.id] || null })),
    update: state.update,
    saveDir: config.saveDir,
    openAtLogin: loginEnabled(),
    platform: process.platform,
    version: APP_VERSION,
  };
}

function pushState() {
  const info = viewModel();
  const key = JSON.stringify(info);
  if (key === lastPushed) return;
  lastPushed = key;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state', info);
  if (tray) buildTrayMenu(info);
}

function showWindow() {
  startHidden = false;
  if (!mainWindow) {
    createWindow();
    return;
  }
  mainWindow.setSkipTaskbar(false);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const iconPath = path.join(__dirname, 'build', 'tray.png');
  const fallback = path.join(__dirname, 'build', 'icon.png');
  let image = nativeImage.createFromPath(fs.existsSync(iconPath) ? iconPath : fallback);
  if (!image.isEmpty()) image = image.resize({ width: 32, height: 32 });
  tray = new Tray(image);
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  buildTrayMenu(viewModel());
}

function buildTrayMenu(info) {
  if (!tray) return;
  const update = info.update || {};
  const template = [
    { label: `LanBridge · ${info.pcName}`, enabled: false },
    { label: info.running ? `Running on ${info.url || `port ${info.port}`}` : 'Server starting…', enabled: false },
    { type: 'separator' },
    {
      label: update.hasUpdate ? `Update available: v${update.latest}` : 'Check for updates',
      click: () => {
        if (update.hasUpdate) showWindow();
        else checkForUpdate(true);
      },
    },
    { label: 'Open LanBridge', click: () => showWindow() },
    { label: 'Copy pairing code', enabled: Boolean(info.token), click: () => clipboard.writeText(info.token) },
    { label: 'Copy address', enabled: Boolean(info.url), click: () => clipboard.writeText(info.url) },
    { label: 'Open received folder', click: () => openSaveFolder() },
    { type: 'separator' },
    {
      label: 'Open at login',
      type: 'checkbox',
      checked: info.openAtLogin,
      click: (item) => {
        setLogin(item.checked);
        pushState();
      },
    },
    { type: 'separator' },
    { label: 'Quit LanBridge', click: () => quitApp() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(info.running ? `LanBridge — ${info.url || info.pcName}` : 'LanBridge — starting…');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 920,
    minWidth: 780,
    minHeight: 640,
    title: 'LanBridge',
    backgroundColor: '#0b0f14',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (!startHidden) {
      mainWindow.setSkipTaskbar(false);
      mainWindow.show();
    }
    pushState();
  });
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
      mainWindow.setSkipTaskbar(true);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function quitApp() {
  quitting = true;
  app.quit();
}

function openSaveFolder() {
  const dir = path.resolve(readConfig().saveDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return shell.openPath(dir);
}

ipcMain.handle('state:get', () => viewModel());

ipcMain.handle('copy', (_event, text) => {
  const value = String(text || '');
  if (value && value.length <= 4000) clipboard.writeText(value);
  return true;
});

ipcMain.handle('login:set', (_event, value) => setLogin(value));

ipcMain.handle('token:regenerate', (event) => {
  const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  const options = {
    type: 'question',
    buttons: ['New code', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'LanBridge — New pairing code',
    message: 'Generate a new pairing code?',
    detail: 'The phone app will need the new code before it can connect again.',
  };
  const answer = parent ? dialog.showMessageBoxSync(parent, options) : dialog.showMessageBoxSync(options);
  if (answer !== 0) return { ok: false, cancelled: true };
  return regenerateToken();
});

ipcMain.handle('files:add', async (event) => {
  const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  const result = await dialog.showOpenDialog(parent, {
    title: 'Add files to share with your phone',
    buttonLabel: 'Share',
    properties: ['openFile', 'multiSelections'],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, cancelled: true };
  const added = bridge ? bridge.addShared(result.filePaths) : 0;
  pushState();
  return { ok: true, added };
});

ipcMain.handle('files:addPaths', (_event, paths) => {
  const list = (Array.isArray(paths) ? paths : []).filter((item) => typeof item === 'string' && item).slice(0, 200);
  const added = bridge ? bridge.addShared(list) : 0;
  pushState();
  return { ok: true, added };
});

ipcMain.handle('files:remove', (_event, id) => {
  if (bridge) bridge.removeShared(String(id || ''));
  pushState();
  return { ok: true };
});

ipcMain.handle('received:open', async (_event, id) => {
  const entry = bridge ? bridge.listReceived().find((item) => item.id === String(id || '')) : null;
  if (!entry) return { ok: false, error: 'File not found' };
  if (!fs.existsSync(entry.path)) return { ok: false, error: 'File was moved or deleted' };
  const error = await shell.openPath(entry.path);
  return error ? { ok: false, error } : { ok: true };
});

ipcMain.handle('received:show', (_event, id) => {
  const entry = bridge ? bridge.listReceived().find((item) => item.id === String(id || '')) : null;
  if (!entry || !fs.existsSync(entry.path)) return { ok: false, error: 'File not found' };
  shell.showItemInFolder(entry.path);
  return { ok: true };
});

ipcMain.handle('folder:open', () => openSaveFolder());

function phoneHost() {
  return process.env.LANBRIDGE_PHONE_HOST || (bridge && bridge.snapshot().lastClient && bridge.snapshot().lastClient.address) || '';
}

function phoneHostFrom(hint) {
  const clean = typeof hint === 'string' ? hint.trim() : '';
  return /^[0-9A-Za-z.:-]{1,64}$/.test(clean) ? clean : phoneHost();
}

function phoneBaseFrom(hint) {
  const host = phoneHostFrom(hint);
  return host ? `http://${host}:${PHONE_FS_PORT}` : '';
}

function tcpReachable(host, port, timeout = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function adbHost(payload, timeout = 2500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: 5037 });
    let buffer = '';
    let sawOkay = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const parse = () => {
      while (buffer.length >= 4) {
        if (buffer.slice(0, 4) !== 'OKAY') return finish(null);
        sawOkay = true;
        buffer = buffer.slice(4);
        if (buffer.length < 4) return;
        if (buffer.slice(0, 4) === 'OKAY' || buffer.slice(0, 4) === 'FAIL') continue;
        const size = parseInt(buffer.slice(0, 4), 16);
        if (!Number.isFinite(size)) return finish(null);
        if (buffer.length < 4 + size) return;
        finish(buffer.slice(4, 4 + size));
        return;
      }
    };
    socket.setTimeout(timeout, () => finish(null));
    socket.once('error', () => finish(null));
    socket.once('end', () => finish(sawOkay ? '' : null));
    socket.on('connect', () => {
      socket.write(`${payload.length.toString(16).padStart(4, '0')}${payload}`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      parse();
    });
  });
}

function adbDeviceHasApp(serial) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: 5037 });
    let buffer = Buffer.alloc(0);
    let phase = 'transport';
    const finish = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    const send = (text) => socket.write(`${Buffer.byteLength(text).toString(16).padStart(4, '0')}${text}`);
    socket.setTimeout(2500, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('end', () => finish(false));
    socket.on('connect', () => send(`host:transport:${serial}`));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      if (buffer.subarray(0, 4).toString() !== 'OKAY') return finish(false);
      if (phase === 'transport') {
        buffer = buffer.subarray(4);
        phase = 'shell';
        send('shell:pidof id.senryuu.lanbridge');
        return;
      }
      if (buffer.subarray(4).toString().trim().length > 0) finish(true);
    });
  });
}

// Emulator traffic arrives as 127.0.0.1; the phone's file port is only reachable through adb forward.
async function ensureLoopbackForward(host) {
  if (host !== '127.0.0.1') return;
  if (await tcpReachable(host, PHONE_FS_PORT)) return;
  try {
    const list = await adbHost('host:devices');
    if (!list) return;
    const serials = list
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && parts[1] === 'device')
      .map((parts) => parts[0]);
    for (const serial of serials) {
      if (!(await adbDeviceHasApp(serial))) continue;
      await adbHost(`host-serial:${serial}:forward:tcp:${PHONE_FS_PORT};tcp:${PHONE_FS_PORT}`);
      return;
    }
  } catch {}
}

function phoneListError(base, error) {
  const where = base.replace(/^http:\/\//, '');
  const code = error && error.cause && error.cause.code;
  if (code === 'ECONNREFUSED') {
    return `The phone at ${where} is not sharing files. On the phone, open LanBridge (version 1.1.0 or newer — update from Settings → App updates) and check that Settings → Phone files on PC says Sharing with All files access allowed.`;
  }
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `The phone at ${where} did not answer. Keep the LanBridge app open on the phone, on the same Wi-Fi as this PC, and try again.`;
  }
  return `Can't reach the phone at ${where} — keep the LanBridge app open on the phone and on the same Wi-Fi`;
}

ipcMain.handle('phone:list', async (_event, target, hostHint) => {
  const host = phoneHostFrom(hostHint);
  const base = phoneBaseFrom(hostHint);
  if (!base) return { ok: false, retry: true, error: 'Connect the phone app first — it shows up here once it has talked to this PC.' };
  await ensureLoopbackForward(host);
  try {
    const response = await fetch(`${base}/api/fs/list?path=${encodeURIComponent(String(target || ''))}`, {
      headers: { 'x-lb-token': readConfig().token },
      signal: AbortSignal.timeout(6000),
    });
    const data = await response.json().catch(() => null);
    if (!data) return { ok: false, retry: true, error: 'The phone sent an unexpected answer' };
    if (!response.ok || !data.ok) return { ok: false, error: data.error || `The phone answered with an error (${response.status})` };
    return data;
  } catch (error) {
    return { ok: false, retry: true, error: phoneListError(base, error) };
  }
});

async function pullFileFrom(source, entry) {
  const remotePath = String((entry && entry.path) || '');
  if (!remotePath) return { ok: false, error: 'Missing file path' };
  const config = readConfig();
  let dir = '';
  try {
    dir = path.resolve(config.saveDir);
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { ok: false, error: `Cannot create the save folder: ${error.message}` };
  }
  const fileName = uniqueName(dir, cleanName((entry && entry.name) || path.win32.basename(remotePath)));
  const target = path.join(dir, fileName);
  try {
    const response = await fetch(`${source.base}/api/fs/download?path=${encodeURIComponent(remotePath)}`, {
      headers: source.peer
        ? { 'x-lb-token': source.token, 'x-lb-client': 'lanbridge-peer' }
        : { 'x-lb-token': source.token },
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => null);
      return { ok: false, error: (data && data.error) || `The ${source.label} answered with an error (${response.status})` };
    }
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(target, { flags: 'wx' }));
    const stat = fs.statSync(target);
    const saved = bridge ? bridge.recordReceived(fileName, target, stat.size) : null;
    pushState();
    return { ok: true, file: saved ? { id: saved.id, name: saved.name, size: saved.size } : { name: fileName } };
  } catch (error) {
    try {
      fs.unlinkSync(target);
    } catch {}
    return { ok: false, error: `Could not copy the file: ${error.message}` };
  }
}

ipcMain.handle('phone:pull', async (_event, entry, hostHint) => {
  const base = phoneBaseFrom(hostHint);
  if (!base) return { ok: false, error: 'Connect the phone app first' };
  await ensureLoopbackForward(phoneHostFrom(hostHint));
  return pullFileFrom({ base, token: readConfig().token, label: 'phone' }, entry);
});

ipcMain.handle('peers:discover', async () => {
  const config = readConfig();
  const peers = await discoverPeers({
    port: DISCOVERY_PORT,
    timeoutMs: 1800,
    ignore: [{ name: os.hostname(), port: config.port }],
  });
  return { ok: true, peers };
});

ipcMain.handle('peers:add', async (_event, payload) => {
  const parsed = normalizePeerInput(payload && payload.address);
  const token = String((payload && payload.token) || '').trim();
  if (!parsed) return { ok: false, error: "Enter the other PC's address" };
  if (!token) return { ok: false, error: 'Enter the pairing code shown on the other PC' };
  let response;
  let data;
  try {
    response = await fetch(`http://${parsed.host}:${parsed.port}/api/status`, {
      headers: { 'x-lb-token': token, 'x-lb-client': 'lanbridge-peer' },
      signal: AbortSignal.timeout(4000),
    });
    data = await response.json().catch(() => null);
  } catch {
    return { ok: false, error: `Can't reach ${parsed.host}:${parsed.port} — check the address and that LanBridge is running on that PC` };
  }
  if (response.status === 401) return { ok: false, error: 'Wrong pairing code' };
  if (!data || data.app !== 'lanbridge') return { ok: false, error: 'That address did not answer like LanBridge' };
  if (!response.ok || data.ok === false) return { ok: false, error: data.error || `The other PC answered with an error (${response.status})` };
  const port = Number(data.port) || parsed.port;
  const localAddresses = new Set(['127.0.0.1', ...networkAdapters().map((item) => item.address)]);
  if (Number(data.port) === readConfig().port && data.name === os.hostname() && localAddresses.has(parsed.host)) {
    return { ok: false, error: "That's this PC — enter the other PC's address" };
  }
  const peers = readConfig().peers;
  const existing = peers.find((peer) => peer.address === parsed.host && peer.port === port);
  const next = {
    id: existing ? existing.id : crypto.randomBytes(4).toString('hex'),
    name: String(data.name || parsed.host),
    address: parsed.host,
    port,
    token,
  };
  if (existing) Object.assign(existing, next);
  else peers.push(next);
  try {
    writePeers(peers);
  } catch (error) {
    return { ok: false, error: `Could not save the PC: ${error.message}` };
  }
  state.peerStatus[next.id] = { online: true, version: String(data.version || ''), at: Date.now() };
  pushState();
  return { ok: true, peer: { id: next.id, name: next.name, address: next.address, port: next.port } };
});

ipcMain.handle('peers:remove', (_event, id) => {
  const peers = readConfig().peers.filter((peer) => peer.id !== String(id || ''));
  try {
    writePeers(peers);
  } catch (error) {
    return { ok: false, error: `Could not save: ${error.message}` };
  }
  delete state.peerStatus[String(id || '')];
  pushState();
  return { ok: true };
});

ipcMain.handle('peers:clipboard:push', async (_event, id) => {
  const peer = peerById(id);
  if (!peer) return { ok: false, error: 'That PC was removed from the list' };
  let text = '';
  try {
    text = clipboard.readText() || '';
  } catch {}
  if (!text) return { ok: false, error: 'This PC clipboard is empty' };
  try {
    const response = await fetch(peerUrl(peer, '/api/clipboard'), {
      method: 'POST',
      headers: peerHeaders(peer, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) return { ok: false, error: (data && data.error) || `The other PC answered with an error (${response.status})` };
    return { ok: true, length: text.length };
  } catch {
    return { ok: false, error: `Can't reach ${peer.name} at ${peer.address}:${peer.port}` };
  }
});

ipcMain.handle('peers:clipboard:pull', async (_event, id) => {
  const peer = peerById(id);
  if (!peer) return { ok: false, error: 'That PC was removed from the list' };
  try {
    const response = await fetch(peerUrl(peer, '/api/clipboard'), {
      headers: peerHeaders(peer),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) return { ok: false, error: (data && data.error) || `The other PC answered with an error (${response.status})` };
    const text = String(data.text || '');
    if (!text) return { ok: false, error: `The clipboard on ${peer.name} is empty` };
    clipboard.writeText(text);
    clip.raw = text;
    clip.shown = text.length > CLIPBOARD_VIEW_MAX ? text.slice(0, CLIPBOARD_VIEW_MAX) : text;
    clip.at = Date.now();
    clip.source = 'peer';
    pushState();
    return { ok: true, length: text.length };
  } catch {
    return { ok: false, error: `Can't reach ${peer.name} at ${peer.address}:${peer.port}` };
  }
});

ipcMain.handle('peers:sendFiles', async (event, id, directPaths) => {
  const peer = peerById(id);
  if (!peer) return { ok: false, error: 'That PC was removed from the list' };
  let paths = Array.isArray(directPaths) ? directPaths.filter((item) => typeof item === 'string' && item) : [];
  if (!paths.length) {
    const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const result = await dialog.showOpenDialog(parent, {
      title: `Send files to ${peer.name}`,
      buttonLabel: 'Send',
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, cancelled: true };
    paths = result.filePaths;
  }
  let sent = 0;
  const failed = [];
  for (const filePath of paths) {
    const name = path.basename(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        failed.push(`${name} — not a file`);
        continue;
      }
      const response = await fetch(peerUrl(peer, `/api/upload?name=${encodeURIComponent(name)}`), {
        method: 'POST',
        headers: peerHeaders(peer, { 'Content-Type': 'application/octet-stream' }),
        body: Readable.toWeb(fs.createReadStream(filePath)),
        duplex: 'half',
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data && data.ok) sent += 1;
      else failed.push(`${name} — ${(data && data.error) || `error ${response.status}`}`);
    } catch (error) {
      failed.push(`${name} — ${error.message || 'failed'}`);
    }
  }
  pushState();
  return { ok: failed.length === 0, sent, failed, total: paths.length, peerName: peer.name };
});

ipcMain.handle('peers:list', async (_event, id, target) => {
  const peer = peerById(id);
  if (!peer) return { ok: false, error: 'That PC was removed from the list' };
  try {
    const response = await fetch(peerUrl(peer, `/api/fs/list?path=${encodeURIComponent(String(target || ''))}`), {
      headers: peerHeaders(peer),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => null);
    if (!data) return { ok: false, error: 'The other PC sent an unexpected answer' };
    if (!response.ok || !data.ok) return { ok: false, error: data.error || `The other PC answered with an error (${response.status})` };
    return data;
  } catch {
    return { ok: false, error: `Can't reach ${peer.name} at ${peer.address}:${peer.port} — check that LanBridge is running on that PC and both are on the same network` };
  }
});

ipcMain.handle('peers:pull', async (_event, id, entry) => {
  const peer = peerById(id);
  if (!peer) return { ok: false, error: 'That PC was removed from the list' };
  return pullFileFrom({ base: `http://${peer.address}:${peer.port}`, token: peer.token, label: 'other PC', peer: true }, entry);
});

function versionParts(value) {
  return String(value || '').replace(/^v/i, '').split(/[.\-+]/).map((part) => parseInt(part, 10) || 0);
}

function isNewerVersion(candidate, current) {
  const a = versionParts(candidate);
  const b = versionParts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

function pickUpdateAsset(assets) {
  const list = (Array.isArray(assets) ? assets : []).filter((asset) => asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string');
  if (process.platform === 'win32') return list.find((asset) => /\.exe$/i.test(asset.name)) || null;
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return list.find((asset) => new RegExp(`[-_.]${arch}\\.zip$`, 'i').test(asset.name))
      || list.find((asset) => /\.zip$/i.test(asset.name) && new RegExp(arch, 'i').test(asset.name))
      || list.find((asset) => /universal/i.test(asset.name) && /\.zip$/i.test(asset.name))
      || list.find((asset) => /\.dmg$/i.test(asset.name))
      || null;
  }
  return null;
}

async function checkForUpdate(manual) {
  if (state.updateChecking) return state.update;
  state.updateChecking = true;
  if (manual) {
    state.update = { ...state.update, status: 'checking', error: '' };
    pushState();
  }
  try {
    const response = await fetch(UPDATE_FEED, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `LanBridge/${APP_VERSION}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(response.status === 404 ? 'No releases published yet' : `GitHub answered ${response.status}`);
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/i, '');
    if (!latest) throw new Error('The release has no version tag');
    const hasUpdate = isNewerVersion(latest, APP_VERSION);
    const asset = hasUpdate ? pickUpdateAsset(release.assets) : null;
    state.update = {
      status: hasUpdate ? 'available' : 'current',
      latest,
      hasUpdate,
      notes: String(release.body || '').slice(0, 4000),
      assetName: asset ? asset.name : '',
      assetUrl: asset ? asset.browser_download_url : '',
      assetSize: asset ? Number(asset.size) || 0 : 0,
      htmlUrl: String(release.html_url || ''),
      error: '',
      progress: 0,
      filePath: '',
      checkedAt: Date.now(),
    };
  } catch (error) {
    state.update = {
      ...state.update,
      status: 'error',
      hasUpdate: false,
      error: error && error.name === 'TimeoutError' ? 'GitHub did not answer in time' : (error && error.message) || 'Could not check for updates',
      checkedAt: Date.now(),
    };
  } finally {
    state.updateChecking = false;
  }
  pushState();
  return state.update;
}

function updateDir() {
  if (process.env.LANBRIDGE_UPDATE_DIR) return path.resolve(process.env.LANBRIDGE_UPDATE_DIR);
  return path.join(app.getPath('downloads'), 'LanBridge', 'Updates');
}

async function downloadUpdate() {
  if (state.updateDownloading) return { ok: false, error: 'The update is already downloading' };
  const info = state.update;
  if (!info.hasUpdate || !info.assetUrl) return { ok: false, error: 'No update is available for this system' };
  state.updateDownloading = true;
  state.update = { ...info, status: 'downloading', progress: 0, error: '' };
  pushState();
  const dir = updateDir();
  const target = path.join(dir, cleanName(info.assetName || `LanBridge-${info.latest}`));
  let out = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const response = await fetch(info.assetUrl, {
      headers: { 'User-Agent': `LanBridge/${APP_VERSION}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    if (!response.ok || !response.body) throw new Error(`GitHub answered ${response.status}`);
    const total = Number(response.headers.get('content-length')) || info.assetSize || 0;
    out = fs.createWriteStream(target, { flags: 'w' });
    let received = 0;
    let lastPush = 0;
    for await (const chunk of Readable.fromWeb(response.body)) {
      received += chunk.length;
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      if (total) {
        const progress = Math.min(100, Math.round((received / total) * 100));
        if (progress !== state.update.progress && Date.now() - lastPush > 250) {
          lastPush = Date.now();
          state.update = { ...state.update, progress };
          pushState();
        }
      }
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    out = null;
    state.update = { ...state.update, status: 'downloaded', progress: 100, filePath: target };
    pushState();
    return { ok: true, filePath: target };
  } catch (error) {
    try {
      if (out) out.destroy();
      fs.unlinkSync(target);
    } catch {}
    const message = `Download failed: ${(error && error.message) || 'unknown error'}`;
    state.update = { ...state.update, status: 'error', error: message };
    pushState();
    return { ok: false, error: message };
  } finally {
    state.updateDownloading = false;
  }
}

function installUpdate() {
  const info = state.update;
  if (info.status !== 'downloaded' || !info.filePath || !fs.existsSync(info.filePath)) {
    return { ok: false, error: 'Download the update first' };
  }
  if (process.platform === 'win32') {
    const target = info.filePath.replace(/"/g, '');
    const child = spawn('cmd.exe', ['/c', `ping -n 3 127.0.0.1 >nul & start "" "${target}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    setTimeout(() => quitApp(), 150);
    return { ok: true };
  }
  if (process.platform === 'darwin') {
    if (/\.zip$/i.test(info.filePath)) {
      const dest = path.join(path.dirname(info.filePath), `LanBridge-${info.latest}`);
      try {
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(dest, { recursive: true });
      } catch (error) {
        return { ok: false, error: `Could not prepare the update folder: ${error.message}` };
      }
      const result = spawnSync('ditto', ['-x', '-k', info.filePath, dest]);
      if (result.status !== 0) return { ok: false, error: 'Could not unpack the update' };
      let apps = [];
      try {
        apps = fs.readdirSync(dest).filter((name) => name.endsWith('.app'));
      } catch {}
      if (!apps.length) return { ok: false, error: 'The update did not contain LanBridge.app' };
      const appPath = path.join(dest, apps[0]);
      spawn('open', [appPath], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => quitApp(), 300);
      return { ok: true, appPath };
    }
    shell.openPath(info.filePath);
    return { ok: true };
  }
  return { ok: false, error: 'Automatic install is not available on this system' };
}

ipcMain.handle('update:check', async () => {
  const info = await checkForUpdate(true);
  return { ok: info.status !== 'error', update: info };
});

ipcMain.handle('update:download', () => downloadUpdate());

ipcMain.handle('update:install', () => installUpdate());

ipcMain.handle('open:external', (_event, url) => {
  const target = String(url || '');
  if (/^https:\/\//i.test(target)) shell.openExternal(target);
  return { ok: true };
});

ipcMain.handle('app:quit', () => {
  quitApp();
  return true;
});
