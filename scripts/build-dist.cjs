'use strict';

// electron-builder's CLI misreads argv when run through the Qoder node shim, so
// drive the builder API instead. Output goes outside the workspace: something in
// the workspace locks freshly written .asar archives (EPERM/EBUSY on rename).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The shim runs Electron as Node; Electron's fs layer rejects .asar writes, so
// re-exec under the real Node downloaded in ../.tools when that's what we are.
const realNode = path.join(__dirname, '..', '..', '.tools', 'node-v24.22.1-win-x64', 'node.exe');
if (process.versions.electron && fs.existsSync(realNode)) {
  const result = spawnSync(realNode, [__filename, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
}

// electron-builder shells out to `npm list` to collect node modules; the bundled
// Node folder has npm even when PATH does not.
const nodeDir = path.join(__dirname, '..', '..', '.tools', 'node-v24.22.1-win-x64');
if (fs.existsSync(nodeDir) && !(process.env.PATH || '').toLowerCase().includes(nodeDir.toLowerCase())) {
  process.env.PATH = `${nodeDir}${path.delimiter}${process.env.PATH || ''}`;
}

const { Arch, Platform, build } = require('electron-builder');

const projectDir = path.join(__dirname, '..');
const wantMac = process.argv.slice(2).includes('--mac');
const outputDir = path.join(os.tmpdir(), 'lanbridge-desktop-dist');
// Inside the original monorepo the build lands in the workspace `output/` folder
// next to the other builds; a standalone clone keeps it in its own `output/`.
const publishDir = fs.existsSync(realNode)
  ? path.join(projectDir, '..', 'output')
  : path.join(projectDir, 'output');

if (wantMac && process.platform !== 'darwin') {
  console.error('macOS builds with electron-builder (dmg + zip) need a Mac or a macOS CI runner.');
  console.error('On this machine run instead:  node scripts/build-mac-cross.cjs  (unsigned arm64 + x64 zip)');
  process.exit(1);
}

const targets = wantMac
  ? Platform.MAC.createTarget(['dmg', 'zip'], Arch.x64, Arch.arm64)
  : Platform.WINDOWS.createTarget(['portable'], Arch.x64);

build({
  projectDir,
  config: { directories: { output: outputDir } },
  targets,
})
  .then((artifacts) => {
    console.log('OUTPUT_DIR', outputDir);
    for (const artifact of artifacts) console.log('ARTIFACT', artifact);
    const wanted = artifacts.filter((file) => /\.(exe|dmg|zip)$/i.test(file) && fs.existsSync(file) && !file.includes('mac'));
    fs.mkdirSync(publishDir, { recursive: true });
    for (const file of wanted) {
      const target = path.join(publishDir, path.basename(file));
      fs.copyFileSync(file, target);
      console.log('PUBLISHED', target);
    }
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
