'use strict';

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createBridge, networkAdapters, cleanName, uniqueName } = require('./server.cjs');

const APP_VERSION = require('./package.json').version;
const DEFAULT_PORT = 8790;
const PHONE_FS_PORT = 8792;
const DISCOVERY_PORT = Number(process.env.LANBRIDGE_DISCOVERY_PORT) || 8791;
const CLIPBOARD_VIEW_MAX = 6000;

let tray = null;
let mainWindow = null;
let bridge = null;
let quitting = false;
let pollTimer = null;
let lastPushed = '';

const state = {
  serverError: '',
  lastStartAttempt: 0,
};

const clip = { raw: '', shown: '', at: 0, source: 'pc' };

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(() => {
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
  };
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
    clip.source = 'phone';
    clip.at = Date.now();
    notify('Clipboard updated from phone');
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
  pushState();
}

function notify(text) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('notify', String(text));
}

function loginArgs() {
  return app.isPackaged ? [] : [path.resolve(__dirname)];
}

function loginEnabled() {
  try {
    return app.getLoginItemSettings({ path: process.execPath, args: loginArgs() }).openAtLogin;
  } catch {
    return false;
  }
}

function setLogin(enabled) {
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: loginArgs() });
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
    saveDir: config.saveDir,
    openAtLogin: loginEnabled(),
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
  if (!mainWindow) {
    createWindow();
    return;
  }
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
  const template = [
    { label: `LanBridge · ${info.pcName}`, enabled: false },
    { label: info.running ? `Running on ${info.url || `port ${info.port}`}` : 'Server starting…', enabled: false },
    { type: 'separator' },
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
    height: 830,
    minWidth: 780,
    minHeight: 600,
    title: 'LanBridge',
    backgroundColor: '#0b0f14',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    pushState();
  });
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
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

function phoneBase() {
  const host = phoneHost();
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

ipcMain.handle('phone:list', async (_event, target) => {
  const base = phoneBase();
  if (!base) return { ok: false, error: 'Connect the phone app first — it shows up here once it has talked to this PC.' };
  await ensureLoopbackForward(phoneHost());
  try {
    const response = await fetch(`${base}/api/fs/list?path=${encodeURIComponent(String(target || ''))}`, {
      headers: { 'x-lb-token': readConfig().token },
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => null);
    if (!data) return { ok: false, error: 'The phone sent an unexpected answer' };
    if (!response.ok || !data.ok) return { ok: false, error: data.error || `The phone answered with an error (${response.status})` };
    return data;
  } catch {
    return { ok: false, error: `Can't reach the phone at ${base.replace(/^http:\/\//, '')} — keep the LanBridge app open on the phone and on the same Wi-Fi` };
  }
});

ipcMain.handle('phone:pull', async (_event, entry) => {
  const base = phoneBase();
  if (!base) return { ok: false, error: 'Connect the phone app first' };
  await ensureLoopbackForward(phoneHost());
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
    const response = await fetch(`${base}/api/fs/download?path=${encodeURIComponent(remotePath)}`, {
      headers: { 'x-lb-token': config.token },
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => null);
      return { ok: false, error: (data && data.error) || `The phone answered with an error (${response.status})` };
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
});

ipcMain.handle('app:quit', () => {
  quitApp();
  return true;
});
