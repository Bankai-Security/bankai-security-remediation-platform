const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// electron-builder packages only the files listed in package.json; a module missing there crashes the installed app.
test('every module the app loads is packaged', () => {
  const files = new Set(require('./package.json').build.files);
  const seen = new Set();
  const missing = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, dependency] of fs.readFileSync(path.join(__dirname, file), 'utf8').matchAll(/require\('\.\/([\w.-]+)'\)/g)) {
      if (!files.has(dependency)) missing.push(`${dependency} (loaded by ${file})`);
      walk(dependency);
    }
  };
  walk('main.cjs');
  walk('preload.cjs');
  assert.deepEqual(missing, []);
});
