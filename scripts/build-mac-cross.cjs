'use strict';

// Cross-package an unsigned, ad-hoc-as-shipped macOS .app zip on Windows/Linux
// from the official Electron darwin zip. electron-builder refuses to target
// macOS off a Mac, and we cannot re-sign here, so the Electron binaries and
// Info.plist are carried over byte-for-byte (keeping their signatures valid,
// which Apple Silicon requires) and the LanBridge app is added as
// Contents/Resources/app/. Gatekeeper will still quarantine a downloaded copy;
// see README (xattr -cr). For a signed, branded dmg build on a Mac:
//   npm run dist:mac
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const realNode = path.join(__dirname, '..', '..', '.tools', 'node-v24.22.1-win-x64', 'node.exe');
if (process.versions.electron && fs.existsSync(realNode)) {
  const result = spawnSync(realNode, [__filename, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
}

const yauzl = require('yauzl');

const projectDir = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
const electronVersion = require(path.join(projectDir, 'node_modules', 'electron', 'package.json')).version;
const publishDir = fs.existsSync(realNode) ? path.join(projectDir, '..', 'output') : path.join(projectDir, 'output');
const cacheDir = path.join(os.tmpdir(), 'lanbridge-mac-cross');
const workRoot = path.join(cacheDir, 'work');
const APP_FILES = [
  'package.json',
  'main.js',
  'preload.js',
  'server.cjs',
  'renderer/index.html',
  'renderer/app.js',
  'renderer/style.css',
  'build/icon.png',
  'build/tray.png',
];

let CRC_TABLE = null;
function crc32(buffer, previous = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer, previous) >>> 0;
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTimestamp(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

class ZipWriter {
  constructor(filePath) {
    this.out = fs.createWriteStream(filePath);
    this.central = [];
    this.offset = 0;
    this.count = 0;
    this.stamp = dosTimestamp(new Date());
    this.failed = null;
    this.pendingReject = null;
    this.out.on('error', (error) => {
      this.failed = error;
      if (this.pendingReject) this.pendingReject(error);
    });
  }

  async write(buffer) {
    if (this.failed) throw this.failed;
    this.offset += buffer.length;
    if (!this.out.write(buffer)) {
      await new Promise((resolve) => {
        const done = () => {
          this.out.removeListener('drain', done);
          this.out.removeListener('error', done);
          resolve();
        };
        this.out.once('drain', done);
        this.out.once('error', done);
      });
    }
    if (this.failed) throw this.failed;
  }

  header(name, method, mode, crc, compressedSize, uncompressedSize) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800 | 0x0008, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(this.stamp.time, 10);
    local.writeUInt16LE(this.stamp.date, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(compressedSize >>> 0, 18);
    local.writeUInt32LE(uncompressedSize >>> 0, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    return { nameBuffer, local };
  }

  async begin(name, method, mode) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const localOffset = this.offset;
    const { local } = this.header(name, method, mode, 0, 0, 0);
    await this.write(Buffer.concat([local, nameBuffer]));
    return { nameBuffer, localOffset };
  }

  async finish(name, method, mode, started, crc, compressedSize, uncompressedSize) {
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize >>> 0, 8);
    descriptor.writeUInt32LE(uncompressedSize >>> 0, 12);
    await this.write(descriptor);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x031e, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800 | 0x0008, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(this.stamp.time, 12);
    record.writeUInt16LE(this.stamp.date, 14);
    record.writeUInt32LE(crc >>> 0, 16);
    record.writeUInt32LE(compressedSize >>> 0, 20);
    record.writeUInt32LE(uncompressedSize >>> 0, 24);
    record.writeUInt16LE(started.nameBuffer.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    record.writeUInt32LE(started.localOffset >>> 0, 42);
    this.central.push(Buffer.concat([record, started.nameBuffer]));
    this.count += 1;
  }

  async addBuffer(name, data, mode) {
    const method = data.length ? 8 : 0;
    const payload = data.length ? zlib.deflateRawSync(data, { level: 6 }) : Buffer.alloc(0);
    const crc = crc32(data, 0);
    const started = await this.begin(name, method, mode);
    if (payload.length) await this.write(payload);
    await this.finish(name, method, mode, started, crc, payload.length, data.length);
  }

  async addStream(name, mode, openStream) {
    const started = await this.begin(name, 8, mode);
    const source = await openStream();
    const deflate = zlib.createDeflateRaw({ level: 6 });
    let crc = 0;
    let uncompressedSize = 0;
    let compressedSize = 0;
    source.on('data', (chunk) => {
      crc = crc32(chunk, crc);
      uncompressedSize += chunk.length;
    });
    deflate.on('data', (chunk) => {
      compressedSize += chunk.length;
      this.offset += chunk.length;
      if (!this.out.write(chunk)) {
        deflate.pause();
        this.out.once('drain', () => deflate.resume());
      }
    });
    await new Promise((resolve, reject) => {
      this.pendingReject = reject;
      source.on('error', reject);
      deflate.on('error', reject);
      deflate.on('end', resolve);
      source.on('end', () => deflate.end());
      source.pipe(deflate);
    });
    this.pendingReject = null;
    if (this.failed) throw this.failed;
    await this.finish(name, 8, mode, started, crc, compressedSize, uncompressedSize);
  }

  async close() {
    if (this.failed) throw this.failed;
    const centralOffset = this.offset;
    let centralSize = 0;
    for (const record of this.central) {
      await this.write(record);
      centralSize += record.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.count, 8);
    end.writeUInt16LE(this.count, 10);
    end.writeUInt32LE(centralSize >>> 0, 12);
    end.writeUInt32LE(centralOffset >>> 0, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);
    await new Promise((resolve, reject) => this.out.end((error) => (error ? reject(error) : resolve())));
  }
}

function openZip(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: false, autoClose: false }, (error, zipfile) => {
      if (error) return reject(error);
      const entries = [];
      zipfile.on('entry', (entry) => entries.push(entry));
      zipfile.on('error', reject);
      zipfile.on('end', () => resolve({ zipfile, entries }));
    });
  });
}

function openEntryStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => (error ? reject(error) : resolve(stream)));
  });
}

function readEntryBuffer(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error) return reject(error);
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  });
}

async function download(url, target) {
  if (fs.existsSync(target) && fs.statSync(target).size > 50 * 1024 * 1024) {
    console.log('CACHED', target);
    return;
  }
  console.log('DOWNLOAD', url);
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(target);
  let received = 0;
  let nextReport = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
    if (received >= nextReport) {
      nextReport = received + 10 * 1024 * 1024;
      console.log(`  ${Math.round(received / 1024 / 1024)} MB${total ? ` / ${Math.round(total / 1024 / 1024)} MB` : ''}`);
    }
  }
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
  console.log('DOWNLOADED', target, received);
}

async function packageArch(arch) {
  const zipName = `electron-v${electronVersion}-darwin-${arch}.zip`;
  const sourcePath = path.join(cacheDir, zipName);
  await download(`https://github.com/electron/electron/releases/download/v${electronVersion}/${zipName}`, sourcePath);
  const { zipfile, entries } = await openZip(sourcePath);
  const outputZip = path.join(workRoot, `LanBridge-${pkg.version}-${arch}.zip`);
  const writer = new ZipWriter(outputZip);
  const seen = new Set();
  let carried = 0;
  let symlinks = 0;
  try {
    for (const entry of entries) {
      const sourceName = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const isDirectory = sourceName.endsWith('/');
      const isSymlink = (mode & 0o170000) === 0o120000;
      let targetName = sourceName;
      if (sourceName === 'Electron.app/' || sourceName.startsWith('Electron.app/')) {
        targetName = `LanBridge.app/${sourceName.slice('Electron.app/'.length)}`;
      }
      if (seen.has(targetName)) continue;
      seen.add(targetName);
      if (isSymlink) {
        const linkTarget = await readEntryBuffer(zipfile, entry);
        await writer.addBuffer(targetName, linkTarget, 0o120777);
        symlinks += 1;
      } else if (isDirectory) {
        await writer.addBuffer(targetName, Buffer.alloc(0), 0o40755);
      } else {
        const fileMode = mode ? (mode | 0o100000) : 0o100644;
        await writer.addStream(targetName, fileMode, () => openEntryStream(zipfile, entry));
      }
      carried += 1;
      if (carried % 200 === 0) console.log(`  ${arch}: carried ${carried}/${entries.length} entries`);
    }
    for (const relative of APP_FILES) {
      const diskPath = path.join(projectDir, ...relative.split('/'));
      const data = fs.readFileSync(diskPath);
      await writer.addBuffer(`LanBridge.app/Contents/Resources/app/${relative}`, data, 0o100644);
    }
    await writer.close();
  } finally {
    zipfile.close();
  }
  return { zipPath: outputZip, carried, symlinks };
}

async function verify(zipPath) {
  const { zipfile, entries } = await openZip(zipPath);
  let bytes = 0;
  const names = new Set();
  let linkOk = false;
  try {
    for (const entry of entries) {
      names.add(entry.fileName);
      const stream = await openEntryStream(zipfile, entry);
      for await (const chunk of stream) bytes += chunk.length;
      if (entry.fileName === 'LanBridge.app/Contents/Frameworks/Electron Framework.framework/Versions/Current') {
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        linkOk = (mode & 0o170000) === 0o120000;
      }
    }
  } finally {
    zipfile.close();
  }
  const required = [
    'LanBridge.app/Contents/MacOS/Electron',
    'LanBridge.app/Contents/Info.plist',
    'LanBridge.app/Contents/Resources/app/package.json',
    'LanBridge.app/Contents/Resources/app/main.js',
    'LanBridge.app/Contents/Resources/app/renderer/index.html',
    'LanBridge.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
  ];
  const missing = required.filter((name) => !names.has(name));
  if (missing.length) throw new Error(`Packaged zip is missing: ${missing.join(', ')}`);
  if (!linkOk) throw new Error('Framework Versions/Current symlink was not preserved');
  return { entries: entries.length, bytes };
}

(async () => {
  fs.mkdirSync(workRoot, { recursive: true });
  fs.mkdirSync(publishDir, { recursive: true });
  for (const arch of ['arm64', 'x64']) {
    const { zipPath, carried, symlinks } = await packageArch(arch);
    const check = await verify(zipPath);
    const target = path.join(publishDir, `LanBridge-${pkg.version}-${arch}.zip`);
    fs.copyFileSync(zipPath, target);
    console.log(`PACKAGED ${arch}: ${carried} entries from Electron ${electronVersion} (${symlinks} symlinks), verified ${check.entries} entries / ${Math.round(check.bytes / 1024 / 1024)} MB uncompressed, ${fs.statSync(target).size} bytes`);
    console.log('PUBLISHED', target);
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
