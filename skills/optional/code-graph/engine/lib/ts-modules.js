'use strict';
// Module resolution for the TypeScript / JavaScript extractor: relative paths, tsconfig `baseUrl` and `paths`, packages that
// live in the same repo (workspaces), and the difference between a published package and a path that could not be resolved.
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { EXCLUDE_DIRS } = require('./common');

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const BUILTINS = new Set(builtinModules);

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// JSON with comments and trailing commas (tsconfig). Strings are respected: "@app/*" is not the start of a comment.
function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; }
    else if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); if (i < 0) break; i++; }
    else if (c === ',' && /^\s*(\/\/[^\n]*\s*|\/\*[\s\S]*?\*\/\s*)*[}\]]/.test(text.slice(i + 1, i + 400))) continue;
    else out += c;
  }
  return JSON.parse(out);
}

// The file a path names, trying extensions, `index` files and the TypeScript source behind a `.js` specifier.
function probe(base) {
  if (SOURCE_EXTS.some(e => base.endsWith(e)) && isFile(base)) return base;
  const asTs = /\.([mc]?)jsx?$/.exec(base);
  if (asTs) for (const e of [`.${asTs[1]}ts`, '.tsx']) { const f = base.slice(0, asTs.index) + e; if (isFile(f)) return f; }
  for (const e of SOURCE_EXTS) if (isFile(base + e)) return base + e;
  for (const e of SOURCE_EXTS) { const f = path.join(base, `index${e}`); if (isFile(f)) return f; }
  return null;
}

function loadTsconfig(file, depth = 0) {
  let raw;
  try { raw = parseJsonc(fs.readFileSync(file, 'utf8')); } catch { return null; }
  let base = null;
  if (typeof raw.extends === 'string' && raw.extends.startsWith('.') && depth < 5) {
    const p = path.resolve(path.dirname(file), raw.extends);
    base = loadTsconfig(isFile(p) ? p : `${p}.json`, depth + 1);
  }
  const co = raw.compilerOptions || {};
  const baseUrl = co.baseUrl ? path.resolve(path.dirname(file), co.baseUrl) : (base ? base.baseUrl : null);
  const paths = co.paths
    ? Object.entries(co.paths).map(([k, v]) => ({ key: k, targets: [].concat(v), root: baseUrl || path.dirname(file) }))
    : (base ? base.paths : []);
  return { baseUrl, paths };
}

function createResolver(repoDir) {
  const packages = new Map();     // package name -> { dir, pkg } for packages inside this repo
  const externals = new Set();    // every dependency name declared by them
  (function walk(d, depth) {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!EXCLUDE_DIRS.has(e.name)) walk(path.join(d, e.name), depth + 1); continue; }
      if (e.name !== 'package.json') continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(d, e.name), 'utf8'));
        if (pkg.name && !packages.has(pkg.name)) packages.set(pkg.name, { dir: d, pkg });
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const n of Object.keys(pkg[k] || {})) externals.add(n);
      } catch { /* unreadable package.json */ }
    }
  })(repoDir, 0);

  const configByDir = new Map();
  function configFor(dir) {
    if (configByDir.has(dir)) return configByDir.get(dir);
    let cfg = null;
    for (const n of ['tsconfig.json', 'jsconfig.json']) { const f = path.join(dir, n); if (isFile(f)) { cfg = loadTsconfig(f); break; } }
    if (!cfg && dir !== repoDir && dir.startsWith(repoDir)) cfg = configFor(path.dirname(dir));
    configByDir.set(dir, cfg);
    return cfg;
  }

  function workspaceFile(name, sub) {
    const { dir, pkg } = packages.get(name);
    if (sub) return probe(path.join(dir, sub)) || probe(path.join(dir, 'src', sub));
    const entries = [pkg.source, pkg.types, pkg.module, pkg.main].filter(x => typeof x === 'string');
    for (const e of entries) {
      // a built entry point (dist/index.js) stands for its source (src/index.ts)
      const src = e.replace(/^(\.\/)?(dist|lib|build|out)\//, 'src/').replace(/\.d\.ts$|\.[mc]?js$/, '');
      const hit = probe(path.join(dir, src)) || (/\.d\.ts$/.test(e) ? null : probe(path.join(dir, e)));
      if (hit) return hit;
    }
    return probe(path.join(dir, 'src', 'index')) || probe(path.join(dir, 'index'));
  }

  const cache = new Map();
  // -> { file } when it is source in this repo, { external: true } for a package or built-in, {} when unknown
  function resolve(fromFile, spec) {
    const key = `${path.dirname(fromFile)}\0${spec}`;
    if (!cache.has(key)) cache.set(key, lookup(fromFile, spec));
    return cache.get(key);
  }
  function lookup(fromFile, spec) {
    if (spec.startsWith('.')) { const f = probe(path.resolve(path.dirname(fromFile), spec)); return f ? { file: f } : {}; }
    if (spec.startsWith('node:') || BUILTINS.has(spec)) return { external: true };
    const cfg = configFor(path.dirname(fromFile));
    if (cfg) {
      for (const { key, targets, root } of cfg.paths) {
        const star = key.indexOf('*');
        const pre = star < 0 ? key : key.slice(0, star), post = star < 0 ? '' : key.slice(star + 1);
        if (star < 0 ? spec !== key : !(spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length)) continue;
        const mid = star < 0 ? '' : spec.slice(pre.length, spec.length - post.length);
        for (const t of targets) { const f = probe(path.resolve(root, t.replace('*', mid))); if (f) return { file: f }; }
      }
      if (cfg.baseUrl) { const f = probe(path.join(cfg.baseUrl, spec)); if (f) return { file: f }; }
    }
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (packages.has(name)) { const f = workspaceFile(name, parts.slice(name.split('/').length).join('/')); return f ? { file: f } : {}; }
    if (externals.has(name)) return { external: true };
    // `~/x`, `@/x`, `#x` are alias shapes no published package can have; anything else is taken for a package.
    return /^([~#]|@\/)/.test(spec) ? {} : { external: true };
  }
  return { resolve, packages };
}

module.exports = { SOURCE_EXTS, createResolver, parseJsonc };
