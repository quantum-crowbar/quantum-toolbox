'use strict';
// Stored per repo; a changed value re-extracts that repo. It covers only what changes extracted
// facts: the extractor sources (cg-extract.js, cg-confidence.js, lib/lang-*.js), the
// extraction-affecting configuration, and that repo's own registry fields. Editing reports, the
// refresh driver or the cross-repo pass, or adding another repo to the registry, does not make a
// graph stale.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cgConfig = require('./config');
const registry = require('./registry');

const ENGINE_DIR = path.resolve(__dirname, '..');

function extractorFiles() {
  const libs = fs.readdirSync(__dirname).filter(f => /^lang-.*\.js$/.test(f)).map(f => path.join(__dirname, f));
  return [path.join(ENGINE_DIR, 'cg-extract.js'), path.join(ENGINE_DIR, 'cg-confidence.js'), ...libs]
    .filter(f => fs.existsSync(f)).sort();
}

function extractionConfig() {
  const c = cgConfig.config;
  return {
    exclude: c.exclude || [],
    extraLanguages: c.extraLanguages || {},
    frameworkAllowlist: c.frameworkAllowlist || {},
    entryDecorators: c.entryDecorators || [],
  };
}

let base = null;
function baseHash() {
  if (base) return base;
  const h = crypto.createHash('sha256');
  for (const f of extractorFiles()) {
    h.update(path.relative(ENGINE_DIR, f));
    h.update(fs.readFileSync(f));
  }
  h.update(JSON.stringify(extractionConfig()));
  base = h.digest('hex');
  return base;
}

// engineHash() is the shared part; engineHash(name) also folds in that repo's registry fields.
function engineHash(name) {
  if (!name) return baseHash();
  const e = registry.entries.find(x => x.name === name);
  const h = crypto.createHash('sha256');
  h.update(baseHash());
  h.update(JSON.stringify(e ? [e.relDir, e.language, e.graphExcludePrefixes] : null));
  return h.digest('hex');
}

module.exports = { engineHash, extractionConfig, extractorFiles };
