'use strict';
/**
 * Bundles shared renderer UI modules (Smart Paste, Unified Command Drawer, Smart Content Card)
 * with esbuild into src/vendor/suira-components.js for fast zero-overhead startup in Electron.
 */
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const entryCode = [
  "require('./src/smart-paste.js');",
  "require('./src/components/command-drawer.js');",
  "require('./src/components/smart-card.js');",
  "window.SuiraActionToast = require('./src/components/action-toast.js');",
  "require('./src/components/live-text-layer.js');",
  "require('./src/components/pin-ruler-diff.js');",
  "require('./src/components/studio-camera.js');",
  "require('./src/components/voice-wave.js');",
  "require('./src/components/ui-primitives.js');",
  "require('./src/components/keymap-poster.js');"
].join('\n');

const outPath = path.join(root, 'src', 'vendor', 'suira-components.js');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const result = esbuild.buildSync({
  stdin: {
    contents: entryCode,
    resolveDir: root,
    sourcefile: 'suira-components-entry.js'
  },
  outfile: outPath,
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome140',
  write: false
});

for (const file of result.outputFiles) {
  fs.writeFileSync(file.path, file.contents);
}

console.log(`Built ${path.relative(root, outPath)} (${result.outputFiles[0].contents.length} bytes)`);
