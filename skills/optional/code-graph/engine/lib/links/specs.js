'use strict';
// Interface definitions kept as files: Protocol Buffers services, GraphQL schemas and operations, OpenAPI documents.
const fs = require('node:fs');
const path = require('node:path');
const { EXCLUDE_DIRS } = require('../common');

const MAX_BYTES = 8 * 1024 * 1024;
const SKIP = new Set([...EXCLUDE_DIRS].filter(d => !['public', 'static', 'assets', 'generated', '__generated__'].includes(d)));

function findSpecs(repoDir) {
  const out = { proto: [], graphql: [], openapi: [] };
  (function walk(d, depth) {
    if (depth > 12) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, depth + 1); continue; }
      const kind = /\.proto$/.test(e.name) ? 'proto' : (/\.(graphqls?|gql)$/.test(e.name) ? 'graphql' : (/\.(ya?ml|json)$/.test(e.name) ? 'openapi' : null));
      if (!kind) continue;
      let text;
      try { if (fs.statSync(p).size > MAX_BYTES) continue; text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      if (kind === 'openapi' && !/^\s*(\{\s*)?["']?(openapi|swagger)["']?\s*:\s*["']?[23]/m.test(text.slice(0, 4000))) continue;
      out[kind].push({ fp: path.relative(repoDir, p).replace(/\\/g, '/'), text });
    }
  })(repoDir, 0);
  return out;
}

const lineAt = (text, i) => text.slice(0, i).split('\n').length;

// -> [{ service, pkg, rpcs, line }]
function parseProto(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length));
  const pkg = (/^\s*package\s+([\w.]+)\s*;/m.exec(clean) || [])[1] || '';
  const out = [];
  for (const m of clean.matchAll(/(?:^|\s)service\s+(\w+)\s*\{/g)) {
    let depth = 1, i = m.index + m[0].length;
    const start = i;
    for (; i < clean.length && depth; i++) { if (clean[i] === '{') depth++; else if (clean[i] === '}') depth--; }
    out.push({ service: m[1], pkg, rpcs: [...clean.slice(start, i).matchAll(/\brpc\s+(\w+)/g)].map(x => x[1]), line: lineAt(clean, m.index) });
  }
  return out;
}

// Splits GraphQL text into tokens, leaving out comments and strings
function gqlTokens(text) {
  const out = [];
  const re = /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*|[A-Za-z_]\w*|\.\.\.|[{}()[\]:!=|&@$*,]|[^\s]/g;
  for (const m of text.matchAll(re)) if (!/^["#,]/.test(m[0])) out.push({ t: m[0], i: m.index });
  return out;
}
const skipGroup = (tk, i) => { const open = tk[i].t, close = { '(': ')', '{': '}', '[': ']' }[open]; let d = 0; for (; i < tk.length; i++) { if (tk[i].t === open) d++; else if (tk[i].t === close && --d === 0) return i + 1; } return i; };

// -> { fields: [{ op, field, line }], operations: [{ op, field, line }] }
function parseGraphql(text) {
  const tk = gqlTokens(text), fields = [], operations = [];
  const roots = { Query: 'query', Mutation: 'mutation', Subscription: 'subscription' };
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i].t;
    if ((t === 'type' || t === 'extend') && tk[i + 1]) {
      const j = t === 'extend' && tk[i + 1].t === 'type' ? i + 2 : i + 1;
      const name = tk[j] && tk[j].t;
      let k = j + 1; while (k < tk.length && tk[k].t !== '{' && !/^(type|input|enum|interface|union|scalar|extend|schema|directive)$/.test(tk[k].t)) k = tk[k].t === '(' ? skipGroup(tk, k) : k + 1;
      if (!tk[k] || tk[k].t !== '{') { i = k - 1; continue; }
      const end = skipGroup(tk, k);
      if (roots[name]) for (let x = k + 1; x < end - 1; x++) {
        if (tk[x].t === '(') { x = skipGroup(tk, x) - 1; continue; }
        if (tk[x].t === '@') { x++; continue; }
        const n = tk[x + 1] && tk[x + 1].t === '(' ? skipGroup(tk, x + 1) : x + 1;
        if (/^[A-Za-z_]/.test(tk[x].t) && tk[n] && tk[n].t === ':') { fields.push({ op: roots[name], field: tk[x].t, line: lineAt(text, tk[x].i) }); x = n; while (tk[x + 1] && /^[[\]!:]$|^[A-Z]/.test(tk[x + 1].t) && x < end) x++; }
      }
      i = end - 1;
      continue;
    }
    const op = ['query', 'mutation', 'subscription'].includes(t) ? t : (t === '{' ? 'query' : null);
    if (op) {
      let k = i; while (k < tk.length && tk[k].t !== '{') k = tk[k].t === '(' ? skipGroup(tk, k) : k + 1;
      if (!tk[k]) break;
      const end = skipGroup(tk, k);
      for (let x = k + 1; x < end - 1; x++) {
        if (tk[x].t === '{' || tk[x].t === '(') { x = skipGroup(tk, x) - 1; continue; }
        if (tk[x].t === '...') { x += tk[x + 1] && tk[x + 1].t === 'on' ? 2 : 1; continue; }
        if (tk[x].t === '@') { x++; continue; }
        if (!/^[A-Za-z_]/.test(tk[x].t)) continue;
        if (tk[x + 1] && tk[x + 1].t === ':') x += 2; // alias: field
        if (tk[x] && /^[A-Za-z_]/.test(tk[x].t) && !tk[x].t.startsWith('__')) operations.push({ op, field: tk[x].t, line: lineAt(text, tk[x].i) });
      }
      i = end - 1;
    } else if (t === 'fragment' || t === 'schema' || t === 'input' || t === 'enum' || t === 'interface') { while (i < tk.length && tk[i].t !== '{') i++; if (tk[i]) i = skipGroup(tk, i) - 1; }
  }
  return { fields, operations };
}

const HTTP_VERBS = /^(get|post|put|delete|patch|head|options)$/;
// -> { title, base, operations: [{ method, path, line }] }. JSON, or YAML read by indentation.
function parseOpenapi(text) {
  const ops = [];
  if (/^\s*\{/.test(text)) {
    let doc; try { doc = JSON.parse(text); } catch { return null; }
    for (const [p, item] of Object.entries(doc.paths || {})) for (const v of Object.keys(item || {})) if (HTTP_VERBS.test(v)) ops.push({ method: v.toUpperCase(), path: p, line: 1 });
    return { title: (doc.info || {}).title || '', base: doc.basePath || basePath(((doc.servers || [])[0] || {}).url), operations: ops };
  }
  let title = '', base = '', section = null, pathIndent = null, verbIndent = null, current = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*(#|$)/.test(raw)) return;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0 && !raw.startsWith('-')) { section = raw.split(':')[0].trim(); const m = /^basePath:\s*["']?([^"'\s]+)/.exec(raw); if (m) base = m[1]; pathIndent = null; return; }
    if (section === 'info') { const m = /^\s+title:\s*["']?(.*?)["']?\s*$/.exec(raw); if (m && !title) title = m[1]; }
    if (section === 'servers' && !base) { const m = /url:\s*["']?([^"'\s]+)/.exec(raw); if (m) base = basePath(m[1]); }
    if (section !== 'paths') return;
    if (pathIndent === null) pathIndent = indent;
    const key = /^\s*(["']?)([^"']+?)\1\s*:/.exec(raw);
    if (indent === pathIndent) { current = key && key[2].startsWith('/') ? key[2] : null; verbIndent = null; return; }
    if (!current || !key) return;
    if (verbIndent === null) verbIndent = indent;
    if (indent === verbIndent && HTTP_VERBS.test(key[2])) ops.push({ method: key[2].toUpperCase(), path: current, line: i + 1 });
  });
  return { title, base, operations: ops };
}
const basePath = u => (u ? u.replace(/^[a-z]+:\/\/[^/]*/i, '').replace(/\/+$/, '') : '');

module.exports = { findSpecs, parseProto, parseGraphql, parseOpenapi, lineAt };
