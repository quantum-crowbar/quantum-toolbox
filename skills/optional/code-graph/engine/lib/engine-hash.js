'use strict';
// Stored per repo; a changed value re-extracts that repo. It covers what changes the facts extracted for it: the shared
// extractor sources, the source files of the languages the repo is extracted with, the extraction-affecting config and
// the repo's own registry fields. Editing reports, the refresh driver or the cross-repo pass, another language's
// extractor, or adding another repo to the registry does not make this repo stale.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cgConfig = require('./config');
const registry = require('./registry');

const ENGINE_DIR = path.resolve(__dirname, '..');
const LIB = __dirname;

const SHARED_FILES = [path.join(ENGINE_DIR, 'cg-extract.js'), path.join(ENGINE_DIR, 'cg-confidence.js'), path.join(LIB, 'common.js'), path.join(LIB, 'registry.js'),
  ...fs.readdirSync(path.join(LIB, 'links')).filter(f => f !== 'match.js').map(f => path.join(LIB, 'links', f))];
const TYPING = path.join(LIB, 'typing.js');
const NATIVE = path.join(LIB, 'native.js');
// Files that only matter to repos extracted with that language.
const LANG_FILES = {
  ts: [path.join(LIB, 'lang-ts.js'), path.join(LIB, 'ts-modules.js'), TYPING],
  java: [path.join(LIB, 'lang-java.js'), TYPING],
  kotlin: [path.join(LIB, 'lang-kotlin.js'), NATIVE, TYPING],
  swift: [path.join(LIB, 'lang-swift.js'), NATIVE, TYPING],
  go: [path.join(LIB, 'lang-go.js')],
  ruby: [path.join(LIB, 'lang-ruby.js')],
  objc: [path.join(LIB, 'lang-objc.js')],
  python: [path.join(LIB, 'lang-python.js')],
};

function extractionConfig() {
  const c = cgConfig.config;
  return {
    exclude: c.exclude || [],
    extraLanguages: c.extraLanguages || {},
    frameworkAllowlist: c.frameworkAllowlist || {},
    entryDecorators: c.entryDecorators || [],
  };
}

function digest(files, extra) {
  const h = crypto.createHash('sha256');
  for (const f of [...new Set(files)].filter(x => fs.existsSync(x)).sort()) {
    h.update(path.relative(ENGINE_DIR, f));
    h.update(fs.readFileSync(f));
  }
  h.update(JSON.stringify(extra));
  return h.digest('hex');
}

// engineHash(name, languages): `languages` are the ones the repo is extracted with (primary plus extras); none for a
// repo that has no source. Without arguments it is the shared part only.
function engineHash(name, languages = []) {
  if (!name) return digest(SHARED_FILES, extractionConfig());
  const e = registry.entries.find(x => x.name === name);
  const langs = [...new Set(languages)].sort();
  const files = [...SHARED_FILES, ...langs.flatMap(l => LANG_FILES[l] || LANG_FILES.ts)];
  return digest(files, [extractionConfig(), langs, e ? [e.relDir, e.language, e.graphExcludePrefixes] : null]);
}

module.exports = { engineHash, extractionConfig };
