'use strict';

// Builds native/EchoClipAudio.cs into native/bin/EchoClipAudio.exe, the helper
// that records the audio of a single app.
//
// It uses the C# compiler that is part of Windows itself (.NET Framework 4),
// so there is nothing to install. Runs automatically before `npm start`,
// `npm run smoke` and `npm run dist`, and does nothing if the helper is
// already up to date.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const source = path.join(root, 'native', 'EchoClipAudio.cs');
const outDir = path.join(root, 'native', 'bin');
const output = path.join(outDir, 'EchoClipAudio.exe');

function findCompiler() {
  const windows = process.env.WINDIR || 'C:\\Windows';
  for (const framework of ['Framework64', 'Framework']) {
    const csc = path.join(windows, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(csc)) return csc;
  }
  return null;
}

function upToDate() {
  return fs.existsSync(output) && fs.statSync(output).mtimeMs >= fs.statSync(source).mtimeMs;
}

if (process.platform !== 'win32') {
  console.error('EchoClip only runs on Windows, so the audio helper can only be built there.');
  process.exit(1);
}

if (upToDate() && !process.argv.includes('--force')) process.exit(0);

const csc = findCompiler();
if (!csc) {
  console.error(
    "Couldn't find the C# compiler that normally ships with Windows (.NET Framework 4).\n" +
      'Recording individual apps needs it to build native/EchoClipAudio.cs.'
  );
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const result = spawnSync(
  csc,
  ['/nologo', '/optimize+', '/warnaserror+', '/target:exe', '/platform:anycpu', `/out:${output}`, source],
  { encoding: 'utf8' }
);
if (result.status !== 0) {
  console.error(`${result.stdout || ''}${result.stderr || ''}`.trim() || 'The C# compiler failed to start.');
  process.exit(1);
}
console.log(`Built ${path.relative(root, output)}`);
