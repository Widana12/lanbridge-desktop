'use strict';

const $ = (id) => document.getElementById(id);
let current = null;
let tokenVisible = false;
let toastTimer = null;
let lastClipShown = null;
let browserOpen = false;
let browserPath = '';
let browserParent = '';
let browserEntries = [];
let browserLoading = false;
let browserError = '';
let browserSeq = 0;
const pulling = new Set();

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
    const source = info.clipboardSource === 'phone' ? 'set from phone' : 'from this PC';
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

function render(info) {
  current = info;
  $('pcName').textContent = info.pcName || '—';
  $('address').textContent = info.url ? info.url.replace(/^https?:\/\//, '') : '—';
  $('mac').textContent = info.mac || 'Not available';
  $('lastClient').textContent = info.lastClient && info.lastClient.address
    ? `${info.lastClient.address} · ${timeAgo(info.lastClient.at)}`
    : 'No phone connected yet';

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
  $('discoveryNote').textContent = `Auto search answers on UDP ${info.discoveryPort}. Phone and PC must be on the same Wi-Fi.`;

  renderClipboard(info);
  renderShared(info.shared || []);
  renderReceived(info.received || []);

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
  toast(value ? 'LanBridge will open at login' : 'Open at login turned off');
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

function renderBrowser() {
  const list = $('browserList');
  list.textContent = '';
  $('browserPath').textContent = browserPath || 'Phone storage';
  $('browserPath').title = browserPath || '';
  $('browserUp').disabled = !browserParent || browserLoading;
  $('browserRefresh').disabled = browserLoading;
  const note = $('browserNote');
  if (browserError) {
    note.textContent = browserError;
    note.classList.remove('hidden');
  } else if (browserLoading) {
    note.textContent = 'Reading…';
    note.classList.remove('hidden');
  } else {
    note.textContent = '';
    note.classList.add('hidden');
  }
  const filter = $('browserFilter').value.trim().toLowerCase();
  const entries = browserEntries.filter((entry) => !filter || entry.name.toLowerCase().includes(filter));
  if (!browserLoading && !browserError && entries.length === 0) {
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
      row.addEventListener('click', () => loadPhone(entry.path));
    } else {
      const get = el('button', 'mini primary', pulling.has(entry.path) ? 'Getting…' : 'Get');
      get.type = 'button';
      get.title = 'Copy to this PC';
      get.disabled = pulling.has(entry.path);
      get.addEventListener('click', (event) => {
        event.stopPropagation();
        pullPhone(entry);
      });
      row.appendChild(get);
    }
    list.appendChild(row);
  }
}

async function loadPhone(path, attempt = 0) {
  const target = path || '';
  const seq = ++browserSeq;
  if (attempt === 0) {
    browserLoading = true;
    browserError = '';
    renderBrowser();
  }
  const result = await window.lanBridge.listPhone(target).catch(() => null);
  if (seq !== browserSeq) return;
  browserLoading = false;
  if (!result || result.ok === false) {
    browserError = (result && result.error) || 'Could not read the phone files';
    renderBrowser();
    if (attempt < 8 && /Connect the phone app first/.test(browserError)) {
      setTimeout(() => {
        if (browserOpen && seq === browserSeq) loadPhone(target, attempt + 1);
      }, 1500);
    }
    return;
  }
  browserError = '';
  const changed = target !== browserPath;
  browserPath = result.path || '';
  browserParent = result.parent || '';
  browserEntries = Array.isArray(result.entries) ? result.entries : [];
  if (changed) $('browserFilter').value = '';
  renderBrowser();
}

async function pullPhone(entry) {
  if (pulling.has(entry.path)) return;
  pulling.add(entry.path);
  renderBrowser();
  const result = await window.lanBridge.pullPhoneFile({ name: entry.name, path: entry.path }).catch(() => null);
  pulling.delete(entry.path);
  renderBrowser();
  if (result && result.ok) toast(`Saved ${(result.file && result.file.name) || entry.name}`);
  else toast((result && result.error) || 'Could not copy the file', true);
}

function closeBrowser() {
  browserOpen = false;
  browserSeq += 1;
  browserLoading = false;
  $('browser').classList.add('hidden');
}

$('browsePhone').addEventListener('click', () => {
  browserOpen = true;
  browserPath = '';
  browserParent = '';
  browserEntries = [];
  browserError = '';
  $('browserFilter').value = '';
  $('browser').classList.remove('hidden');
  loadPhone('');
});
$('browserClose').addEventListener('click', closeBrowser);
$('browser').addEventListener('click', (event) => {
  if (event.target === $('browser')) closeBrowser();
});
$('browserUp').addEventListener('click', () => {
  if (browserParent) loadPhone(browserParent);
});
$('browserRefresh').addEventListener('click', () => loadPhone(browserPath));
$('browserFilter').addEventListener('input', renderBrowser);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && browserOpen) closeBrowser();
});

window.lanBridge.onState(render);
window.lanBridge.onNotify((text) => toast(text));
window.lanBridge.getState().then(render).catch(() => {});
setInterval(() => {
  if (current) render(current);
}, 15000);
