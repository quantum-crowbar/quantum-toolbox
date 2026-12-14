'use strict';
// sha256 over the engine's own source files; stored per repo so a changed engine re-extracts every repo.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ENGINE_DIR = path.resolve(__dirname, '..');

function engineFiles() {
  const out = [];
  for (const dir of [ENGINE_DIR, __dirname]) {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.js')) out.push(path.join(dir, f));
    }
  }
  return out.sort();
}

function engineHash() {
  const h = crypto.createHash('sha256');
  for (const f of engineFiles()) {
    h.update(path.relative(ENGINE_DIR, f));
    h.update(fs.readFileSync(f));
  }
  return h.digest('hex');
}

module.exports = { engineHash };
