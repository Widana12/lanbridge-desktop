'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const DISCOVERY_MAGIC = 'LANBRIDGE_DISCOVER_V1';
const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const MAX_RECEIVED = 100;
const VIRTUAL_ADAPTER = /virtual|vethernet|vmware|virtualbox|hyper-v|wsl|tailscale|zerotier|bluetooth|npcap|loopback|mumu|docker/i;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FS_SKIP = new Set([
  '$recycle.bin',
  'system volume information',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'dumpstack.log.tmp',
  'config.msi',
]);

function networkAdapters() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const mac = String(item.mac || '').toUpperCase();
      const usable = mac && mac !== '00:00:00:00:00:00' && mac !== 'FF:FF:FF:FF:FF:FF' ? mac : '';
      out.push({ name, address: item.address, mac: usable });
    }
  }
  const rank = (item) => {
    if (VIRTUAL_ADAPTER.test(item.name)) return 2;
    return /ethernet|eth|lan|wi-?fi|wlan/i.test(item.name) ? 0 : 1;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

function primaryMac() {
  const adapters = networkAdapters();
  const primary = adapters.find((item) => item.mac) || adapters[0];
  return primary ? primary.mac : '';
}

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const ip = String(item.address || '').split('.').map(Number);
      const mask = String(item.netmask || '255.255.255.0').split('.').map(Number);
      if (ip.length === 4 && mask.length === 4 && ip.every(Number.isFinite) && mask.every(Number.isFinite)) {
        out.add(ip.map((part, i) => (part | (~mask[i] & 255)) & 255).join('.'));
      }
    }
  }
  return [...out];
}

function discoverPeers(options = {}) {
  const port = Number(options.port) || 8791;
  const timeoutMs = Number(options.timeoutMs) || 1800;
  const targets = Array.isArray(options.targets) && options.targets.length ? options.targets : broadcastAddresses();
  const ignore = Array.isArray(options.ignore) ? options.ignore : [];
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: 'udp4' });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        socket.close();
      } catch {}
      resolve([...found.values()]);
    };
    const probe = Buffer.from(DISCOVERY_MAGIC);
    const send = () => {
      if (done) return;
      try {
        socket.setBroadcast(true);
      } catch {}
      for (const target of targets) {
        try {
          socket.send(probe, port, target, () => {});
        } catch {}
      }
    };
    socket.on('error', finish);
    socket.on('message', (message, rinfo) => {
      if (message.length > 512) return;
      let data;
      try {
        data = JSON.parse(message.toString('utf8'));
      } catch {
        return;
      }
      if (!data || data.app !== 'lanbridge' || !Number(data.port)) return;
      const name = String(data.name || rinfo.address);
      if (ignore.some((item) => item && item.name === name && Number(item.port) === Number(data.port))) return;
      found.set(`${rinfo.address}:${data.port}`, {
        name,
        address: rinfo.address,
        port: Number(data.port),
        version: String(data.version || ''),
        mac: String(data.mac || ''),
      });
    });
    socket.bind(0, () => {
      send();
      setTimeout(send, 350);
    });
    setTimeout(finish, timeoutMs);
  });
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

function clientIp(socket) {
  const raw = String((socket && socket.remoteAddress) || '');
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '';
}

function cleanName(input) {
  let name = String(input || '');
  name = name.replace(/[\u0000-\u001f\u007f]/g, '');
  name = path.basename(name.replace(/\\/g, '/'));
  name = name.replace(/[<>:"|?*]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) name = 'file';
  if (RESERVED_NAME.test(name)) name = `_${name}`;
  if (name.length > 180) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let i = 2; i < 10000; i += 1) {
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
    candidate = `${stem} (${i})${ext}`;
  }
  return `${stem} (${Date.now()})${ext}`;
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

function createBridge(options) {
  const {
    token,
    saveDir,
    name = os.hostname(),
    version = '1.0.0',
    stateFile = '',
    getClipboard = () => '',
    setClipboard = () => {},
    onEvent = () => {},
  } = options;
  const port = Number(options.port) || 8790;
  const discoveryPort = Number(options.discoveryPort) || 8791;

  let currentToken = String(token || '');
  let server = null;
  let udp = null;
  let running = false;
  let lastError = '';
  let lastClient = null;
  let shared = [];
  let received = [];

  function loadState() {
    if (!stateFile) return;
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return;
    }
    shared = (Array.isArray(data.shared) ? data.shared : [])
      .filter((item) => item && typeof item.path === 'string' && item.path)
      .map((item) => {
        try {
          const stat = fs.statSync(item.path);
          if (!stat.isFile()) return null;
          return {
            id: String(item.id || crypto.randomBytes(6).toString('hex')),
            name: path.basename(item.path),
            path: item.path,
            addedAt: Number(item.addedAt) || Date.now(),
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    received = (Array.isArray(data.received) ? data.received : [])
      .filter((item) => item && typeof item.path === 'string' && item.path && fs.existsSync(item.path))
      .map((item) => ({
        id: String(item.id || crypto.randomBytes(6).toString('hex')),
        name: String(item.name || path.basename(item.path)),
        path: item.path,
        size: Number(item.size) || 0,
        at: Number(item.at) || Date.now(),
      }))
      .slice(0, MAX_RECEIVED);
    lastClient = data.lastClient && typeof data.lastClient.address === 'string' && data.lastClient.address
      ? { address: data.lastClient.address, at: Number(data.lastClient.at) || 0 }
      : null;
  }

  function saveState() {
    if (!stateFile) return;
    try {
      const payload = {
        lastClient,
        shared: shared.map(({ id, path: filePath, addedAt }) => ({ id, path: filePath, addedAt })),
        received: received.map(({ id, name: fileName, path: filePath, size, at }) => ({ id, name: fileName, path: filePath, size, at })),
      };
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(payload, null, 2));
    } catch {}
  }

  function liveSize(entry) {
    try {
      return fs.statSync(entry.path).size;
    } catch {
      return 0;
    }
  }

  function listShared() {
    return shared.map((entry) => ({
      id: entry.id,
      name: entry.name,
      size: liveSize(entry),
      path: entry.path,
      addedAt: entry.addedAt,
    }));
  }

  function listReceived() {
    return received.map((entry) => ({ ...entry }));
  }

  function addShared(paths) {
    let added = 0;
    for (const raw of Array.isArray(paths) ? paths : [paths]) {
      const full = path.resolve(String(raw || ''));
      if (!full) continue;
      let stat = null;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (shared.some((entry) => entry.path.toLowerCase() === full.toLowerCase())) continue;
      shared.unshift({
        id: crypto.randomBytes(6).toString('hex'),
        name: path.basename(full),
        path: full,
        addedAt: Date.now(),
      });
      added += 1;
    }
    saveState();
    return added;
  }

  function removeShared(id) {
    const before = shared.length;
    shared = shared.filter((entry) => entry.id !== id);
    if (shared.length !== before) saveState();
    return shared.length !== before;
  }

  function handleClipboardGet(res) {
    let text = '';
    try {
      text = String(getClipboard() || '');
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `Could not read the clipboard: ${error.message}` });
      return;
    }
    sendJson(res, 200, { ok: true, text });
  }

  async function handleClipboardSet(req, res) {
    let body;
    try {
      body = await readJson(req, MAX_CLIPBOARD_BYTES);
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message });
      return;
    }
    if (typeof body.text !== 'string') {
      sendJson(res, 400, { ok: false, error: 'Expected { text }' });
      return;
    }
    try {
      setClipboard(body.text);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `Could not write the clipboard: ${error.message}` });
      return;
    }
    sendJson(res, 200, { ok: true });
    try {
      onEvent('clipboard', { length: body.text.length });
    } catch {}
  }

  function handleSharedDownload(res, id) {
    const entry = shared.find((item) => item.id === id);
    if (!entry) {
      sendJson(res, 404, { ok: false, error: 'File is no longer shared' });
      return;
    }
    let stat = null;
    try {
      stat = fs.statSync(entry.path);
    } catch {
      sendJson(res, 404, { ok: false, error: 'File was moved or deleted' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(entry.name),
      'Cache-Control': 'no-store',
    });
    const stream = fs.createReadStream(entry.path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function recordReceived(name, filePath, size) {
    const entry = {
      id: crypto.randomBytes(6).toString('hex'),
      name: String(name || path.basename(filePath)),
      path: filePath,
      size: Number(size) || 0,
      at: Date.now(),
    };
    received.unshift(entry);
    if (received.length > MAX_RECEIVED) received.length = MAX_RECEIVED;
    saveState();
    return { ...entry };
  }

  function fsRoots() {
    const entries = [];
    for (let code = 67; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.statSync(drive).isDirectory()) entries.push({ name: drive, path: drive, dir: true, size: 0, mtime: 0, place: true });
      } catch {}
    }
    const home = os.homedir();
    for (const folder of ['Videos', 'Music', 'Pictures', 'Downloads', 'Documents', 'Desktop']) {
      const full = path.join(home, folder);
      try {
        if (fs.statSync(full).isDirectory()) entries.unshift({ name: folder, path: full, dir: true, size: 0, mtime: 0, place: true });
      } catch {}
    }
    return entries;
  }

  function listFs(target) {
    const raw = String(target || '').trim();
    if (!raw) return { ok: true, path: '', parent: '', entries: fsRoots() };
    const full = path.resolve(raw);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      return { ok: false, error: 'That folder no longer exists' };
    }
    if (!stat.isDirectory()) return { ok: false, error: 'Not a folder' };
    let items = [];
    try {
      items = fs.readdirSync(full, { withFileTypes: true });
    } catch (error) {
      const reason = error.code === 'EACCES' || error.code === 'EPERM' ? 'access denied' : error.message;
      return { ok: false, error: `Can't open this folder: ${reason}` };
    }
    const entries = [];
    for (const item of items) {
      if (FS_SKIP.has(item.name.toLowerCase())) continue;
      const itemPath = path.join(full, item.name);
      try {
        const info = fs.statSync(itemPath);
        const dir = info.isDirectory();
        entries.push({ name: item.name, path: itemPath, dir, size: dir ? 0 : info.size, mtime: Math.round(info.mtimeMs) });
      } catch {}
    }
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1));
    const parent = path.dirname(full);
    return { ok: true, path: full, parent: parent === full ? '' : parent, entries };
  }

  function handleFsDownload(res, target) {
    const raw = String(target || '').trim();
    if (!raw) {
      sendJson(res, 400, { ok: false, error: 'Missing path' });
      return;
    }
    const full = path.resolve(raw);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      sendJson(res, 404, { ok: false, error: 'File not found' });
      return;
    }
    if (!stat.isFile()) {
      sendJson(res, 400, { ok: false, error: 'Not a file' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(path.basename(full)),
      'Cache-Control': 'no-store',
    });
    const stream = fs.createReadStream(full);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  function handleUpload(req, res, rawName) {
    let dir = '';
    try {
      dir = path.resolve(saveDir);
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `Cannot create the save folder: ${error.message}` });
      req.resume();
      return;
    }
    const fileName = uniqueName(dir, cleanName(rawName));
    const target = path.join(dir, fileName);
    const out = fs.createWriteStream(target, { flags: 'wx' });
    let size = 0;
    let finished = false;

    const cleanup = () => {
      try {
        out.destroy();
      } catch {}
      try {
        fs.unlinkSync(target);
      } catch {}
    };

    const fail = (status, message) => {
      if (finished) return;
      finished = true;
      cleanup();
      sendJson(res, status, { ok: false, error: message });
    };

    out.on('error', (error) => fail(500, `Could not save the file: ${error.message}`));
    out.on('finish', () => {
      if (finished) return;
      finished = true;
      let finalSize = size;
      try {
        finalSize = fs.statSync(target).size;
      } catch {}
      const entry = recordReceived(fileName, target, finalSize);
      sendJson(res, 200, { ok: true, file: { id: entry.id, name: entry.name, size: entry.size, at: entry.at } });
      try {
        onEvent('received', { id: entry.id, name: entry.name, size: entry.size });
      } catch {}
    });
    req.on('data', (chunk) => {
      size += chunk.length;
    });
    req.on('aborted', () => fail(400, 'Upload was interrupted'));
    req.on('error', () => fail(400, 'Upload failed'));

    req.pipe(out);
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad request' });
      return;
    }
    const method = String(req.method || 'GET').toUpperCase();
    const segments = url.pathname.split('/').filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

    if (method === 'GET' && segments.length === 1 && segments[0] === 'ping') {
      sendJson(res, 200, { ok: true, app: 'lanbridge', version, name, port, mac: primaryMac() });
      return;
    }

    if (segments[0] !== 'api') {
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    if (!safeEqual(req.headers['x-lb-token'], currentToken)) {
      sendJson(res, 401, { ok: false, error: 'Wrong pairing code' });
      req.resume();
      return;
    }

    // Requests from another LanBridge desktop are not phones; keep lastClient pointing at the phone.
    if (String(req.headers['x-lb-client'] || '') !== 'lanbridge-peer') {
      const ip = clientIp(req.socket);
      const seen = isLoopback(ip) ? '127.0.0.1' : ip;
      const moved = !lastClient || lastClient.address !== seen;
      lastClient = { address: seen, at: Date.now() };
      if (moved) saveState();
    }

    if (segments.length === 2 && segments[1] === 'status' && method === 'GET') {
      sendJson(res, 200, { ok: true, app: 'lanbridge', version, name, port });
      return;
    }
    if (segments.length === 2 && segments[1] === 'clipboard') {
      if (method === 'GET') {
        handleClipboardGet(res);
        return;
      }
      if (method === 'POST') {
        await handleClipboardSet(req, res);
        return;
      }
    }
    if (segments.length === 2 && segments[1] === 'shared' && method === 'GET') {
      sendJson(res, 200, { ok: true, files: shared.map((entry) => ({ id: entry.id, name: entry.name, size: liveSize(entry) })) });
      return;
    }
    if (segments.length === 3 && segments[1] === 'shared' && method === 'GET') {
      handleSharedDownload(res, segments[2]);
      return;
    }
    if (segments.length === 2 && segments[1] === 'upload' && method === 'POST') {
      handleUpload(req, res, url.searchParams.get('name') || 'file');
      return;
    }
    if (segments.length === 3 && segments[1] === 'fs' && segments[2] === 'list' && method === 'GET') {
      const result = listFs(url.searchParams.get('path') || '');
      sendJson(res, result.ok ? 200 : 404, result);
      return;
    }
    if (segments.length === 3 && segments[1] === 'fs' && segments[2] === 'download' && method === 'GET') {
      handleFsDownload(res, url.searchParams.get('path') || '');
      return;
    }

    req.resume();
    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  function stopDiscovery() {
    const socket = udp;
    udp = null;
    if (!socket) return;
    try {
      socket.close();
    } catch {}
  }

  function startDiscovery() {
    stopDiscovery();
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      udp = socket;
      socket.on('error', () => {
        if (udp === socket) stopDiscovery();
      });
      socket.on('message', (message, rinfo) => {
        if (message.length > 512 || message.toString('utf8').trim() !== DISCOVERY_MAGIC) return;
        const reply = Buffer.from(JSON.stringify({ app: 'lanbridge', version, name, port, mac: primaryMac() }));
        socket.send(reply, rinfo.port, rinfo.address, () => {});
      });
      socket.bind(discoveryPort, '0.0.0.0', () => {
        try {
          socket.setBroadcast(true);
        } catch {}
      });
    } catch {}
  }

  function start() {
    return new Promise((resolve, reject) => {
      if (server) {
        resolve(info());
        return;
      }
      let settled = false;
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          sendJson(res, 500, { ok: false, error: error.message || 'Server error' });
        });
      });
      srv.on('error', (error) => {
        lastError = error.code === 'EADDRINUSE' ? `Port ${port} is already in use` : error.message || 'Server error';
        if (server === srv) {
          server = null;
          running = false;
          stopDiscovery();
        }
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      srv.listen(port, '0.0.0.0', () => {
        if (settled) {
          try {
            srv.close();
          } catch {}
          return;
        }
        settled = true;
        server = srv;
        running = true;
        lastError = '';
        startDiscovery();
        resolve(info());
      });
    });
  }

  function stop() {
    running = false;
    stopDiscovery();
    const srv = server;
    server = null;
    if (srv) {
      try {
        srv.close();
      } catch {}
      try {
        srv.closeAllConnections && srv.closeAllConnections();
      } catch {}
    }
  }

  function info() {
    return { version, name, port, discoveryPort, mac: primaryMac() };
  }

  function snapshot() {
    return {
      running,
      error: lastError,
      info: info(),
      lastClient,
      shared: listShared(),
      received: listReceived(),
      saveDir: path.resolve(saveDir),
    };
  }

  loadState();

  return {
    start,
    stop,
    info,
    snapshot,
    addShared,
    removeShared,
    listShared,
    listReceived,
    recordReceived,
    setToken(next) {
      currentToken = String(next || '');
    },
  };
}

module.exports = { createBridge, DISCOVERY_MAGIC, networkAdapters, primaryMac, cleanName, uniqueName, contentDisposition, discoverPeers, broadcastAddresses };
