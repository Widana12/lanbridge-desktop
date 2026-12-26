'use strict';

const $ = (id) => document.getElementById(id);
let current = null;
let tokenVisible = false;
let toastTimer = null;
let lastClipShown = null;
let browserOpen = false;
let browserTarget = { kind: 'phone' };
let browserPath = '';
let browserParent = '';
let browserEntries = [];
let browserLoading = false;
let browserError = '';
let browserRetrying = false;
let browserRetryTimer = null;
let browserHost = '';
let browserSeq = 0;
const PHONE_RETRY_MS = 2500;
const PHONE_RETRY_MAX = 24;
const pulling = new Set();
let peerFound = [];
let peerSearching = false;
let peerConnecting = false;
const peerBusy = new Set();

function toast(text, bad = false) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatBytes(value) {
  let n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i += 1;
  } while (n >= 1024 && i < units.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[i]}`;
}

function timeAgo(at) {
  if (!at) return '';
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function iconFor(name) {
  const ext = String(name).split('.').pop().toLowerCase() === String(name).toLowerCase()
    ? ''
    : String(name).split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic'].includes(ext)) return 'IMG';
  if (['mp4', 'mkv', 'mov', 'webm', 'avi'].includes(ext)) return 'VID';
  if (['mp3', 'wav', 'flac', 'ogg', 'm4a'].includes(ext)) return 'AUD';
  if (ext === 'pdf') return 'PDF';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'ZIP';
  if (['doc', 'docx', 'txt', 'md', 'rtf', 'xls', 'xlsx', 'ppt', 'pptx', 'csv'].includes(ext)) return 'DOC';
  if (['apk', 'exe', 'msi'].includes(ext)) return 'APP';
  return 'FILE';
}

function renderClipboard(info) {
  const box = $('clipText');
  const next = info.clipboardText || '';
  if (lastClipShown !== next) {
    lastClipShown = next;
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    box.value = next;
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  const chars = info.clipboardChars || 0;
  let meta = 'empty';
  if (chars) {
    const source = info.clipboardSource === 'remote'
      ? 'set from another device'
      : info.clipboardSource === 'peer'
        ? 'pulled from a PC'
        : 'from this PC';
    const truncated = info.clipboardTruncated ? ' · showing first 6,000' : '';
    meta = `${chars.toLocaleString()} char${chars === 1 ? '' : 's'}${truncated} · ${source} · ${timeAgo(info.clipboardAt)}`;
  }
  $('clipMeta').textContent = meta;
}

function renderShared(files) {
  const list = $('sharedList');
  list.textContent = '';
  $('sharedEmpty').classList.toggle('hidden', files.length > 0);
  for (const file of files) {
    const row = el('div', 'file-row');
    row.appendChild(el('span', 'file-icon', iconFor(file.name)));
    const info = el('div', 'file-info');
    const name = el('div', 'file-name', file.name);
    name.title = file.path || file.name;
    info.append(name, el('div', 'file-sub', formatBytes(file.size)));
    const remove = el('button', 'mini icon', '×');
    remove.type = 'button';
    remove.title = 'Remove from list';
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', async () => {
      await window.lanBridge.removeShared(file.id);
    });
    row.append(info, remove);
    list.appendChild(row);
  }
}

function renderReceived(files) {
  const list = $('receivedList');
  list.textContent = '';
  $('receivedEmpty').classList.toggle('hidden', files.length > 0);
  for (const file of files) {
    const row = el('div', 'file-row');
    row.appendChild(el('span', 'file-icon', iconFor(file.name)));
    const info = el('div', 'file-info');
    const name = el('div', 'file-name', file.name);
    name.title = file.path || file.name;
    info.append(name, el('div', 'file-sub', `${formatBytes(file.size)} · ${timeAgo(file.at)}`));
    const open = el('button', 'mini primary', 'Open');
    open.type = 'button';
    open.addEventListener('click', async () => {
      const result = await window.lanBridge.openReceived(file.id);
      if (result && result.ok === false) toast(result.error || 'Could not open the file', true);
    });
    const show = el('button', 'mini', 'Folder');
    show.type = 'button';
    show.title = 'Show in folder';
    show.addEventListener('click', async () => {
      const result = await window.lanBridge.showReceived(file.id);
      if (result && result.ok === false) toast(result.error || 'File not found', true);
    });
    row.append(info, open, show);
    list.appendChild(row);
  }
}

function runPeerAction(key, call, successText) {
  if (peerBusy.has(key)) return;
  peerBusy.add(key);
  if (current) render(current);
  Promise.resolve(call()).catch(() => null).then((result) => {
    peerBusy.delete(key);
    if (current) render(current);
    if (result && result.ok) toast(successText(result));
    else toast((result && result.error) || 'That did not work', true);
  });
}

function sendFilesToPeer(key, peer) {
  if (peerBusy.has(key)) return;
  peerBusy.add(key);
  if (current) render(current);
  window.lanBridge.sendFilesToPeer(peer.id).catch(() => null).then((result) => {
    peerBusy.delete(key);
    if (current) render(current);
    if (!result || result.cancelled) return;
    if (result.ok) {
      toast(`Sent ${result.sent} file${result.sent === 1 ? '' : 's'} to ${peer.name}`);
    } else if (result.sent) {
      toast(`Sent ${result.sent} of ${result.total} — ${(result.failed && result.failed[0]) || 'some failed'}`, true);
    } else {
      toast((result.failed && result.failed[0]) || result.error || 'Could not send the files', true);
    }
  });
}

function renderPeers(info) {
  const list = $('peerList');
  const peers = info.peers || [];
  list.textContent = '';
  $('peerEmpty').classList.toggle('hidden', peers.length > 0);
  for (const peer of peers) {
    const status = peer.status;
    const online = Boolean(status && status.online);
    const card = el('div', 'peer-item');
    const head = el('div', 'peer-head');
    head.appendChild(el('span', `peer-dot ${online ? 'online' : 'offline'}`));
    const meta = el('div', 'file-info');
    meta.appendChild(el('div', 'file-name', peer.name));
    const stateText = status ? (online ? `Online${status.version ? ` · v${status.version}` : ''}` : 'Offline') : 'Checking…';
    meta.appendChild(el('div', 'file-sub', `${peer.address}:${peer.port} · ${stateText}`));
    const remove = el('button', 'mini icon', '×');
    remove.type = 'button';
    remove.title = 'Remove this PC';
    remove.setAttribute('aria-label', `Remove ${peer.name}`);
    remove.addEventListener('click', async () => {
      await window.lanBridge.removePeer(peer.id);
      toast(`Removed ${peer.name}`);
    });
    head.append(meta, remove);
    card.appendChild(head);
    const actions = el('div', 'peer-actions');
    const addButton = (label, className, action, onClick) => {
      const key = `${peer.id}:${action}`;
      const button = el('button', `mini ${className}`.trim(), peerBusy.has(key) ? `${label}…` : label);
      button.type = 'button';
      button.disabled = peerBusy.has(key);
      button.addEventListener('click', () => onClick(key, peer));
      actions.appendChild(button);
    };
    addButton('Files', 'primary', 'files', (_key, p) => openBrowser({ kind: 'peer', id: p.id, name: p.name }));
    addButton('Send clipboard', '', 'push', (key, p) => runPeerAction(
      key,
      () => window.lanBridge.pushClipboardToPeer(p.id),
      (result) => `Clipboard sent to ${p.name} (${result.length.toLocaleString()} chars)`,
    ));
    addButton('Get clipboard', '', 'pull', (key, p) => runPeerAction(
      key,
      () => window.lanBridge.pullClipboardFromPeer(p.id),
      (result) => `Clipboard from ${p.name} copied to this PC (${result.length.toLocaleString()} chars)`,
    ));
    addButton('Send files', '', 'send', (key, p) => sendFilesToPeer(key, p));
    card.appendChild(actions);
    list.appendChild(card);
  }
}

function renderFound() {
  const box = $('peerFound');
  box.textContent = '';
  if (!peerFound.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  for (const item of peerFound) {
    const row = el('div', 'peer-found-row');
    row.appendChild(el('span', 'file-icon', 'PC'));
    const info = el('div', 'file-info');
    info.appendChild(el('div', 'file-name', item.name));
    info.appendChild(el('div', 'file-sub', `${item.address}:${item.port}${item.version ? ` · v${item.version}` : ''}`));
    const use = el('button', 'mini primary', 'Use');
    use.type = 'button';
    use.addEventListener('click', () => {
      $('peerAddress').value = `${item.address}:${item.port}`;
      $('peerCode').focus();
    });
    row.append(info, use);
    box.appendChild(row);
  }
}

function renderUpdate(update) {
  const info = update || {};
  const text = $('updateText');
  const action = $('updateAction');
  $('updateCheck').disabled = info.status === 'checking' || info.status === 'downloading';
  let line = '';
  let actionLabel = '';
  let actionMode = '';
  if (info.status === 'checking') {
    line = 'Checking…';
  } else if (info.status === 'downloading') {
    line = `Downloading v${info.latest}… ${info.progress || 0}%`;
  } else if (info.status === 'downloaded') {
    line = `v${info.latest} is ready`;
    actionLabel = 'Install & restart';
    actionMode = 'install';
  } else if (info.status === 'available') {
    line = info.assetUrl
      ? `Update v${info.latest} available${info.assetSize ? ` (${formatBytes(info.assetSize)})` : ''}`
      : `v${info.latest} is out — open the release page`;
    actionLabel = info.assetUrl ? 'Download' : 'Open page';
    actionMode = info.assetUrl ? 'download' : 'open';
  } else if (info.status === 'current') {
    line = `Up to date · v${info.latest}`;
  } else if (info.status === 'error') {
    line = info.error || 'Update check failed';
  }
  text.textContent = line;
  text.classList.toggle('bad', info.status === 'error');
  action.classList.toggle('hidden', !actionMode);
  action.textContent = actionLabel;
  action.dataset.mode = actionMode;
  action.disabled = false;
}

function render(info) {
  current = info;
  $('pcName').textContent = info.pcName || '—';
  $('address').textContent = info.url ? info.url.replace(/^https?:\/\//, '') : '—';
  $('mac').textContent = info.mac || 'Not available';
  $('lastClient').textContent = info.lastClient && info.lastClient.address
    ? `${info.lastClient.address} · ${timeAgo(info.lastClient.at)}`
    : 'No device connected yet';

  const status = $('status');
  status.classList.toggle('pill-ok', Boolean(info.running));
  status.classList.toggle('pill-wait', !info.running);
  $('statusText').textContent = info.running ? 'Running' : info.error ? 'Not running' : 'Starting…';
  const logLine = $('logLine');
  if (info.error) {
    logLine.textContent = info.error;
    logLine.classList.remove('hidden');
  } else {
    logLine.classList.add('hidden');
  }

  const tokenEl = $('token');
  tokenEl.textContent = tokenVisible ? (info.token || '—') : '•'.repeat(info.token ? info.token.length : 8);
  $('toggleToken').textContent = tokenVisible ? 'Hide' : 'Show';
  $('discoveryNote').textContent = `Auto search answers on UDP ${info.discoveryPort}. Phone and PC must be on the same network.`;

  renderClipboard(info);
  renderShared(info.shared || []);
  renderReceived(info.received || []);
  renderPeers(info);
  renderUpdate(info.update);

  $('openFolder').title = info.saveDir || 'Open the save folder';
  $('loginToggle').checked = Boolean(info.openAtLogin);
  $('version').textContent = `v${info.version}`;
}

document.querySelectorAll('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => {
    if (!current) return;
    const kind = button.dataset.copy;
    const text = kind === 'token' ? current.token : current.url;
    if (!text) {
      toast('Nothing to copy yet', true);
      return;
    }
    await window.lanBridge.copy(text);
    toast(kind === 'token' ? 'Pairing code copied' : 'Address copied');
  });
});

$('toggleToken').addEventListener('click', () => {
  tokenVisible = !tokenVisible;
  if (current) render(current);
});

$('newToken').addEventListener('click', async () => {
  const result = await window.lanBridge.regenerateToken();
  if (!result || result.cancelled) return;
  if (result.ok === false) {
    toast(result.error || 'Could not generate a new code', true);
    return;
  }
  tokenVisible = true;
  toast('New pairing code generated — re-enter it on your phone');
});

$('addFiles').addEventListener('click', async () => {
  const result = await window.lanBridge.addFiles();
  if (!result || result.cancelled) return;
  if (result.ok && result.added) toast(`${result.added} file${result.added === 1 ? '' : 's'} ready to send`);
  else toast('Those files are already in the list', true);
});

const dropZone = $('dropZone');
dropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropZone.classList.add('drag');
});
dropZone.addEventListener('dragleave', (event) => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('drag');
});
dropZone.addEventListener('drop', async (event) => {
  event.preventDefault();
  dropZone.classList.remove('drag');
  const files = Array.from(event.dataTransfer.files || []);
  const paths = files.map((file) => window.lanBridge.pathForFile(file)).filter(Boolean);
  if (!paths.length) {
    toast('Drop files from File Explorer to share them', true);
    return;
  }
  const result = await window.lanBridge.addPaths(paths);
  const added = result && result.added ? result.added : 0;
  if (added) toast(`${added} file${added === 1 ? '' : 's'} ready to send`);
  else toast('Those files are already in the list', true);
});
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

$('openFolder').addEventListener('click', () => {
  window.lanBridge.openFolder();
});

$('loginToggle').addEventListener('change', async (event) => {
  const value = await window.lanBridge.setOpenAtLogin(event.target.checked);
  event.target.checked = Boolean(value);
  toast(value ? 'LanBridge will start hidden in the tray at login' : 'Open at login turned off');
});

$('quit').addEventListener('click', () => {
  window.lanBridge.quit();
});

function formatDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function browserRootLabel() {
  return browserTarget.kind === 'peer' ? browserTarget.name || 'PC files' : 'Phone storage';
}

function clearBrowserRetry() {
  if (browserRetryTimer) {
    clearTimeout(browserRetryTimer);
    browserRetryTimer = null;
  }
  browserRetrying = false;
}

function renderBrowser() {
  const list = $('browserList');
  list.textContent = '';
  $('browserTitle').textContent = browserTarget.kind === 'peer'
    ? `Files on ${browserTarget.name}`
    : (browserHost ? `Files on ${browserHost}` : 'Files on phone');
  $('browserPath').textContent = browserPath || browserRootLabel();
  $('browserPath').title = browserPath || '';
  $('browserUp').disabled = !browserParent || browserLoading;
  $('browserRefresh').disabled = browserLoading;
  const note = $('browserNote');
  if (browserError) {
    note.textContent = browserError;
    note.classList.remove('hidden');
    note.classList.add('error');
  } else if (browserLoading) {
    note.textContent = 'Reading…';
    note.classList.remove('hidden');
    note.classList.remove('error');
  } else {
    note.textContent = '';
    note.classList.add('hidden');
    note.classList.remove('error');
  }
  const filter = $('browserFilter').value.trim().toLowerCase();
  const entries = browserEntries.filter((entry) => !filter || entry.name.toLowerCase().includes(filter));
  if (entries.length === 0) {
    const where = browserHost ? `the phone at ${browserHost}` : 'the phone';
    if (browserLoading) {
      list.appendChild(el('div', 'browser-empty', browserPath ? 'Reading this folder…' : `Asking ${where}…`));
      return;
    }
    if (browserError) {
      list.appendChild(el('div', 'browser-empty', browserRetrying
        ? `Still waiting for ${where} — retrying automatically. Keep LanBridge open and unlocked on the phone.`
        : `Nothing loaded — keep LanBridge open and unlocked on ${where}, then tap Refresh.`));
      return;
    }
    list.appendChild(el('div', 'browser-empty', filter ? 'Nothing matches that filter.' : 'This folder is empty.'));
    return;
  }
  for (const entry of entries) {
    const row = el('div', `file-row browser-row${entry.dir ? ' dir' : ''}`);
    row.appendChild(el('span', 'file-icon', entry.dir ? 'DIR' : iconFor(entry.name)));
    const info = el('div', 'file-info');
    const name = el('div', 'file-name', entry.name);
    name.title = entry.path || entry.name;
    const sub = entry.dir ? 'Folder' : [formatBytes(entry.size), formatDate(entry.mtime)].filter(Boolean).join(' · ');
    info.append(name, el('div', 'file-sub', sub));
    row.appendChild(info);
    if (entry.dir) {
      row.addEventListener('click', () => loadBrowser(entry.path));
    } else {
      const get = el('button', 'mini primary', pulling.has(entry.path) ? 'Getting…' : 'Get');
      get.type = 'button';
      get.title = 'Copy to this PC';
      get.disabled = pulling.has(entry.path);
      get.addEventListener('click', (event) => {
        event.stopPropagation();
        pullBrowser(entry);
      });
      row.appendChild(get);
    }
    list.appendChild(row);
  }
}

async function loadBrowser(path, attempt = 0, silent = false) {
  const target = path || '';
  const seq = ++browserSeq;
  const kind = browserTarget.kind;
  clearBrowserRetry();
  if (!silent) {
    browserLoading = true;
    browserError = '';
    renderBrowser();
  }
  const pending = kind === 'peer'
    ? window.lanBridge.listPeer(browserTarget.id, target)
    : window.lanBridge.listPhone(target, browserHost || undefined);
  const result = await pending.catch(() => null);
  if (seq !== browserSeq) return;
  browserLoading = false;
  if (!result || result.ok === false) {
    browserError = (result && result.error) || (kind === 'peer' ? 'Could not read the files on that PC' : 'Could not read the phone files');
    if (kind === 'phone' && result && result.retry && attempt < PHONE_RETRY_MAX) {
      browserRetrying = true;
      browserRetryTimer = setTimeout(() => {
        browserRetryTimer = null;
        if (browserOpen && seq === browserSeq) loadBrowser(target, attempt + 1, true);
      }, PHONE_RETRY_MS);
    }
    renderBrowser();
    return;
  }
  browserError = '';
  const changed = target !== browserPath;
  browserPath = result.path || '';
  browserParent = result.parent || '';
  browserEntries = Array.isArray(result.entries) ? result.entries : [];
  if (changed) $('browserFilter').value = '';
  $('browserList').scrollTop = 0;
  renderBrowser();
}

async function pullBrowser(entry) {
  if (pulling.has(entry.path)) return;
  pulling.add(entry.path);
  renderBrowser();
  const pending = browserTarget.kind === 'peer'
    ? window.lanBridge.pullPeerFile(browserTarget.id, { name: entry.name, path: entry.path })
    : window.lanBridge.pullPhoneFile({ name: entry.name, path: entry.path }, browserHost || undefined);
  const result = await pending.catch(() => null);
  pulling.delete(entry.path);
  renderBrowser();
  if (result && result.ok) toast(`Saved ${(result.file && result.file.name) || entry.name}`);
  else toast((result && result.error) || 'Could not copy the file', true);
}

function closeBrowser() {
  browserOpen = false;
  browserSeq += 1;
  browserLoading = false;
  clearBrowserRetry();
  $('browser').classList.add('hidden');
}

function openBrowser(target) {
  browserTarget = target || { kind: 'phone' };
  browserOpen = true;
  browserPath = '';
  browserParent = '';
  browserEntries = [];
  browserError = '';
  browserHost = '';
  clearBrowserRetry();
  $('browserFilter').value = '';
  $('browserFilter').placeholder = browserTarget.kind === 'peer' ? `Filter this PC's folder` : 'Filter this folder';
  $('browser').classList.remove('hidden');
  if (browserTarget.kind !== 'phone') {
    loadBrowser('');
    return;
  }
  const seq = ++browserSeq;
  browserLoading = true;
  renderBrowser();
  window.lanBridge.getState().then((state) => {
    if (!browserOpen || seq !== browserSeq) return;
    browserHost = (state && state.lastClient && state.lastClient.address) || '';
    loadBrowser('');
  }).catch(() => {
    if (!browserOpen || seq !== browserSeq) return;
    loadBrowser('');
  });
}

$('browsePhone').addEventListener('click', () => openBrowser({ kind: 'phone' }));
$('browserClose').addEventListener('click', closeBrowser);
$('browser').addEventListener('click', (event) => {
  if (event.target === $('browser')) closeBrowser();
});
$('browserUp').addEventListener('click', () => {
  if (browserParent) loadBrowser(browserParent);
});
$('browserRefresh').addEventListener('click', () => loadBrowser(browserPath));
$('browserFilter').addEventListener('input', renderBrowser);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && browserOpen) closeBrowser();
});

$('findPcs').addEventListener('click', async () => {
  if (peerSearching) return;
  peerSearching = true;
  $('findPcs').disabled = true;
  $('findPcs').textContent = 'Searching…';
  const result = await window.lanBridge.discoverPeers().catch(() => null);
  peerSearching = false;
  $('findPcs').disabled = false;
  $('findPcs').textContent = 'Find PCs';
  peerFound = (result && result.peers) || [];
  renderFound();
  if (!peerFound.length) toast('No other PC answered — open LanBridge there and keep both on the same network', true);
});

function showPeerError(message) {
  const note = $('peerError');
  note.textContent = message || '';
  note.classList.toggle('hidden', !message);
}

$('peerConnect').addEventListener('click', async () => {
  if (peerConnecting) return;
  const address = $('peerAddress').value.trim();
  const code = $('peerCode').value.trim();
  if (!address) {
    showPeerError("Enter the other PC's address");
    return;
  }
  if (!code) {
    showPeerError('Enter the pairing code shown on the other PC');
    return;
  }
  peerConnecting = true;
  $('peerConnect').disabled = true;
  $('peerConnect').textContent = 'Connecting…';
  showPeerError('');
  const result = await window.lanBridge.addPeer({ address, token: code }).catch(() => null);
  peerConnecting = false;
  $('peerConnect').disabled = false;
  $('peerConnect').textContent = 'Connect';
  if (result && result.ok) {
    $('peerAddress').value = '';
    $('peerCode').value = '';
    peerFound = peerFound.filter((item) => !(item.address === result.peer.address && item.port === result.peer.port));
    renderFound();
    toast(`Connected to ${result.peer.name}`);
  } else {
    showPeerError((result && result.error) || "Couldn't reach that PC");
  }
});

$('peerCode').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('peerConnect').click();
});
$('peerAddress').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('peerCode').focus();
});

$('updateCheck').addEventListener('click', async () => {
  const result = await window.lanBridge.checkUpdate().catch(() => null);
  const info = result && result.update;
  if (!info) {
    toast('Could not check for updates', true);
    return;
  }
  if (info.status === 'error') toast(info.error || 'Could not check for updates', true);
  else if (info.hasUpdate) toast(info.assetUrl ? `Update v${info.latest} available` : `v${info.latest} is out — open the release page`);
  else toast(`You're on the latest version${info.latest ? ` (v${info.latest})` : ''}`);
});

$('updateAction').addEventListener('click', async () => {
  const mode = $('updateAction').dataset.mode;
  const info = (current && current.update) || {};
  if (mode === 'open') {
    if (info.htmlUrl) window.lanBridge.openExternal(info.htmlUrl);
    return;
  }
  if (mode === 'download') {
    $('updateAction').disabled = true;
    const result = await window.lanBridge.downloadUpdate().catch(() => null);
    $('updateAction').disabled = false;
    if (result && result.ok) toast('Update downloaded — click Install & restart');
    else toast((result && result.error) || 'Download failed', true);
    return;
  }
  if (mode === 'install') {
    toast('Restarting to finish the update…');
    const result = await window.lanBridge.installUpdate().catch(() => null);
    if (result && result.ok === false) toast(result.error || 'Could not install the update', true);
  }
});

window.lanBridge.onState(render);
window.lanBridge.onNotify((text) => toast(text));
window.lanBridge.getState().then(render).catch(() => {});
setInterval(() => {
  if (current) render(current);
}, 15000);
