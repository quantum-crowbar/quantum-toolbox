'use strict';
// Values a repo keeps in configuration: .env files, Spring properties and YAML, and environment variables set in compose,
// Helm or Kubernetes files. Used to read addresses, topics and queue names that the code only refers to by name.
const fs = require('node:fs');
const path = require('node:path');
const { EXCLUDE_DIRS } = require('../common');

const SKIP = new Set([...EXCLUDE_DIRS].filter(d => !['public', 'static', 'assets', 'build'].includes(d)));
const MAX_BYTES = 512 * 1024;
const relaxed = k => k.toLowerCase().replace(/[-_.]/g, '');
const clean = v => v.trim().replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');

function configFiles(repoDir) {
  const out = [];
  (function walk(d, depth) {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1); continue; }
      if (/^\.env(\.|$)/.test(e.name) || /^(application|bootstrap)[\w.-]*\.(properties|ya?ml)$/.test(e.name) || /\.ya?ml$/.test(e.name)) out.push(p);
    }
  })(repoDir, 0);
  // The plain file is the reference; per-environment and example files only fill what it leaves out.
  const rank = f => { const b = path.basename(f); return /^(\.env|application\.(properties|ya?ml)|bootstrap\.(properties|ya?ml))$/.test(b) ? 0 : (/test|example|sample/.test(b) ? 2 : 1); };
  return out.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
}

// Block-style YAML as flat dotted keys. Lists are skipped except for `- name: X` / `value: Y` pairs (container env).
function flattenYaml(text) {
  const out = [], stack = [];
  let envName = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue;
    if (/^---/.test(raw)) { stack.length = 0; continue; }
    const m = /^(\s*)(- )?(['"]?)([\w./-]+)\3\s*:(?:\s+(.*))?$/.exec(raw);
    if (!m) {
      const kv = /^\s*-\s*["']?([A-Z][A-Z0-9_]*)=(.*?)["']?\s*$/.exec(raw); // compose list form: - KEY=value
      if (kv) out.push([kv[1], kv[2], true]);
      continue;
    }
    const indent = m[1].length + (m[2] ? 2 : 0), key = m[4], value = clean(m[5] || '');
    if (key === 'name' && m[2]) envName = value;
    else if (key === 'value' && envName) { out.push([envName, value, true]); envName = null; }
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (value && !/^[|>&*]/.test(value)) out.push([[...stack.map(s => s.key), key].join('.'), value, /^[A-Z][A-Z0-9_]+$/.test(key)]);
    else if (!value) stack.push({ indent, key });
  }
  return out;
}

function loadConfig(repoDir) {
  const entries = new Map(); // key as written -> value
  const values = new Map(); // relaxed key -> value; environment names and Spring keys share the relaxed form
  const put = (k, v) => { const r = relaxed(k); if (v !== '' && !values.has(r)) { values.set(r, v); entries.set(k, v); } };
  for (const f of configFiles(repoDir)) {
    let text;
    try { if (fs.statSync(f).size > MAX_BYTES) continue; text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const base = path.basename(f), spring = /^(application|bootstrap)/.test(base);
    if (/\.ya?ml$/.test(base)) {
      for (const [k, v, isEnv] of flattenYaml(text)) if (spring || isEnv) put(isEnv ? k.split('.').pop() : k, v);
    } else {
      for (const line of text.split(/\r?\n/)) { const m = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]\s*(.*)$/.exec(line); if (m && !line.trim().startsWith('#')) put(m[1], clean(m[2])); }
    }
  }
  // `${key}` and `${key:default}` (also shell `${KEY:-default}`)
  function expand(text, depth = 0) {
    return text.replace(/\$\{([^{}:]+)(?::-?([^{}]*))?\}/g, (_, k, dflt) => {
      const v = depth < 5 ? values.get(relaxed(k)) : null;
      return v != null ? expand(v, depth + 1) : (dflt != null && dflt !== '' ? dflt : `\u0001${k}\u0001`); // \u0001key\u0001: unknown, name kept as a hint
    });
  }
  return { get: k => { const v = values.get(relaxed(k)); return v == null ? null : expand(v); }, expand, entries };
}

module.exports = { loadConfig, flattenYaml };
