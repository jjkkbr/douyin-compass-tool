const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Build the Windows x64 installer from x64 Node.js on Windows.');
}

const root = path.resolve(__dirname, '..');
const stagingRoot = path.join(root, '.desktop-build');
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
process.env.ELECTRON_BUILDER_CACHE = path.join(stagingRoot, 'builder-cache');
process.env.ELECTRON_CACHE = path.join(stagingRoot, 'electron-cache');

async function pack() {
fs.mkdirSync(stagingRoot, { recursive: true });
const staging = fs.mkdtempSync(path.join(stagingRoot, 'backend-'));
try {
  const source = path.join(root, 'backend');
  fs.copyFileSync(path.join(source, 'package.json'), path.join(staging, 'package.json'));
  const lock = JSON.parse(fs.readFileSync(path.join(source, 'package-lock.json'), 'utf8'));
  for (const dependency of Object.values(lock.packages)) {
    if (dependency.resolved?.startsWith('https://registry.npmmirror.com/') && dependency.integrity) {
      dependency.resolved = dependency.resolved.replace('https://registry.npmmirror.com/', 'https://registry.npmjs.org/');
    }
  }
  fs.writeFileSync(path.join(staging, 'package-lock.json'), JSON.stringify(lock));
  fs.cpSync(path.join(source, 'dist'), path.join(staging, 'dist'), {
    recursive: true,
    filter: (entry) => path.relative(path.join(source, 'dist'), entry).split(path.sep)[0] !== 'scripts',
  });
  // Sharp ships a Windows x64 N-API binary with its optional dependencies.
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org', '--fetch-retries=1', '--fetch-timeout=20000',
    '--cache', path.join(stagingRoot, 'npm-cache')], { cwd: staging, stdio: 'inherit' });
  const { build, Platform, Arch } = require('electron-builder');
  await build({
    projectDir: root,
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    config: { afterPack({ appOutDir }) {
      const target = path.join(appOutDir, 'resources', 'backend');
      fs.cpSync(staging, target, { recursive: true,
        filter: (file) => !['package-lock.json', '.package-lock.json'].includes(path.basename(file)),
      });
      fs.accessSync(path.join(target, 'node_modules', 'express', 'package.json'));
      fs.accessSync(path.join(target, 'dist', 'desktop.js'));
    } },
  });
} finally {
  const verified = fs.realpathSync(staging);
  const expectedParent = path.join(fs.realpathSync(root), '.desktop-build');
  if (path.dirname(verified).toLowerCase() === expectedParent.toLowerCase()) {
    fs.rmSync(verified, { recursive: true, force: true, maxRetries: 3 });
  }
}
}

pack().catch((error) => { console.error(error); process.exitCode = 1; });
