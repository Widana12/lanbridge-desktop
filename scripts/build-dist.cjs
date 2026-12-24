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
  const result = spawnSync(realNode, [__filename], { stdio: 'inherit' });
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
const outputDir = path.join(os.tmpdir(), 'lanbridge-desktop-dist');
// Inside the original monorepo the exe lands in the workspace `output/` folder
// next to the other builds; a standalone clone keeps it in its own `output/`.
const publishDir = fs.existsSync(realNode)
  ? path.join(projectDir, '..', 'output')
  : path.join(projectDir, 'output');

build({
  projectDir,
  config: { directories: { output: outputDir } },
  targets: Platform.WINDOWS.createTarget(['portable'], Arch.x64),
})
  .then((artifacts) => {
    console.log('OUTPUT_DIR', outputDir);
    for (const artifact of artifacts) console.log('ARTIFACT', artifact);
    const exe = artifacts.find((file) => file.toLowerCase().endsWith('.exe'));
    if (exe && fs.existsSync(exe)) {
      fs.mkdirSync(publishDir, { recursive: true });
      const target = path.join(publishDir, path.basename(exe));
      fs.copyFileSync(exe, target);
      console.log('PUBLISHED', target);
    }
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
