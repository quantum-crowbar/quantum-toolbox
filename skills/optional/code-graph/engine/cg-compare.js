#!/usr/bin/env node
'use strict';
/**
 * One page that says how good the current graph is, and what changed against an older one.
 *
 *   node cg-compare.js [--old path/to/old.sqlite] [--out code_graph/comparison.md]
 *
 * Reads only. The old graph may come from any earlier engine version: only counts and call edges are compared. An edge is
 * the same when the same line calls the same function, so both graphs should be built from the same commits. The page names repos, files and routes, so treat it like the code itself.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const cgConfig = require('./lib/config');

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null; };
const oldPath = opt('old');
if (oldPath && !fs.existsSync(oldPath)) { console.error(`No such file: ${oldPath}`); process.exit(2); }
if (!fs.existsSync(cgConfig.dbPath)) { console.error('No graph yet; run cg-refresh.js first.'); process.exit(2); }

const open = p => new DatabaseSync(p, { readOnly: true });
const has = (db, t) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(t);
const one = (db, sql) => Object.values(db.prepare(sql).get())[0];
const num = n => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
const pct = (a, b) => (b ? `${Math.round(a / b * 100)}%` : '—');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map((_, i) => (rows.every(r => /^[—\d]/.test(String(r[i]))) ? '---:' : '---')).join('|')}|`, ...rows.map(r => `| ${r.map(c => String(c).replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |`)];

function counts(db) {
  return {
    Repositories: one(db, 'SELECT COUNT(DISTINCT repo) FROM nodes'),
    'Functions and methods': one(db, "SELECT COUNT(*) FROM nodes WHERE type <> 'module'"),
    'Call edges': one(db, "SELECT COUNT(*) FROM edges WHERE type = 'call'"),
    'Functions reported as dead code': one(db, 'SELECT COUNT(*) FROM nodes WHERE is_dead_code = 1'),
    'Routes found': one(db, has(db, 'offers_uses') ? "SELECT COUNT(*) FROM offers_uses WHERE role = 'offer' AND kind = 'http'" : 'SELECT COUNT(*) FROM nodes WHERE route_path IS NOT NULL'),
    'HTTP links between repos': one(db, "SELECT COUNT(*) FROM edges WHERE type = 'http' AND is_cross_repo = 1"),
    'Queue, gRPC and GraphQL links': has(db, 'mechanism_edges') ? one(db, 'SELECT COUNT(*) FROM mechanism_edges') : null,
  };
}

// The calling function is left out of the key: a call inside a nested function may have moved to that function.
const EDGES = `SELECT DISTINCT f.repo || '/' || e.call_site a, t.repo || '/' || t.file_path || ' ' || t.name b, e.resolution r
  FROM edges e JOIN nodes f ON f.id = e.from_node JOIN nodes t ON t.id = e.to_node WHERE e.type = 'call'`;
const edgeMap = db => new Map(db.prepare(EDGES).all().map(e => [`${e.a} -> ${e.b}`, e.r]));
// Evenly spread over the list, so that one large repo does not fill the sample
const spread = (list, n) => (list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor(i * list.length / n)]));

const db = open(cgConfig.dbPath);
const out = ['# Graph comparison', '', `Graph: \`${path.relative(cgConfig.root, cgConfig.dbPath)}\`${oldPath ? `, compared with \`${oldPath}\`` : ''}. Names in this file come from the repositories; do not share it outside.`, ''];

const now = counts(db);
if (oldPath) {
  const old = open(oldPath), was = counts(old);
  out.push('## Before and after', '', ...table(['', 'Before', 'After'], Object.keys(now).map(k => [k, num(was[k]), num(now[k])])), '');
  const a = edgeMap(old), b = edgeMap(db);
  const lost = [...a.keys()].filter(k => !b.has(k)).sort(), gained = [...b.keys()].filter(k => !a.has(k)).sort();
  const lines = (list, labels) => (list.length ? spread(list, 20).map(k => `- \`${k}\` (${labels.get(k)})`) : ['None.']);
  out.push('## Call edges that are gone', '', `${num(lost.length)} of ${num(a.size)}. Each one is either a wrong link that was removed or a right link that was lost. Up to 20, spread over the list:`, '', ...lines(lost, a), '');
  out.push('## Call edges that are new', '', `${num(gained.length)}. Up to 20:`, '', ...lines(gained, b), '');
  old.close();
} else {
  out.push('## Counts', '', ...table(['', 'Now'], Object.keys(now).map(k => [k, num(now[k])])), '');
}

if (has(db, 'offers_uses')) {
  const M = "CASE kind WHEN 'http' THEN 'http' ELSE mechanism END";
  const rows = db.prepare(`SELECT ${M} m, COUNT(*) n, COUNT(name) readable, SUM(status IN ('linked','ambiguous')) linked, SUM(status = 'external') ext, SUM(status = 'same-repo') own,
    SUM(status = 'no-offer') nooffer, SUM(status = 'unreadable') unreadable FROM offers_uses WHERE role = 'use' GROUP BY 1 ORDER BY 2 DESC`).all();
  const total = { m: 'all', n: 0, readable: 0, linked: 0, ext: 0, own: 0, nooffer: 0, unreadable: 0 };
  for (const r of rows) for (const k of Object.keys(total)) if (k !== 'm') total[k] += r[k];
  out.push('## Calls and messages to other services', '', '"Linked" leaves out calls to outside hosts and to the repo itself.', '',
    ...table(['Mechanism', 'Sent', 'Address readable', 'Linked', 'Nothing offers it', 'Not readable', 'Outside host', 'Own repo'],
      [...rows, total].map(r => [r.m, num(r.n), pct(r.readable, r.n), `${num(r.linked)} (${pct(r.linked, r.n - r.ext - r.own)})`, num(r.nooffer), num(r.unreadable), num(r.ext), num(r.own)])), '');

  const group = status => {
    const by = new Map();
    for (const u of db.prepare(`SELECT repo, ${M} m, host, name, hints, location FROM offers_uses WHERE role = 'use' AND status = ?`).all(status)) {
      const hints = JSON.parse(u.hints || '[]'), first = (u.name || '').split('/').filter(s => s && s !== '*')[0];
      const what = u.host || hints.find(h => /url|host|addr|endpoint|topic|queue|base/i.test(h)) || (first ? `/${first}` : hints[0]) || '(nothing named)';
      const k = `${u.repo}\0${u.m}\0${what}`;
      if (!by.has(k)) by.set(k, { n: 0, at: u.location });
      by.get(k).n++;
    }
    return [...by.entries()].sort((x, y) => y[1].n - x[1].n).slice(0, 20).map(([k, v]) => [...k.split('\0'), v.n, v.at]);
  };
  for (const [status, title, hint] of [
    ['no-offer', 'Sent, but nothing offers it', 'A host or path of a service that is in the metarepo points at a missing rule, a rewritten path or a host name to add to `serviceHosts`.'],
    ['unreadable', 'Address not readable', 'Many rows with the same setting name mean that its value lives outside the code.'],
  ]) {
    const g = group(status);
    out.push(`## ${title}`, '', hint, '', ...(g.length ? table(['Repo', 'Mechanism', 'Host, setting or path', 'Count', 'Example'], g) : ['None.']), '');
  }
  const silent = db.prepare(`SELECT name FROM repos r WHERE NOT EXISTS (SELECT 1 FROM offers_uses o WHERE o.repo = r.name) AND EXISTS (SELECT 1 FROM nodes n WHERE n.repo = r.name) ORDER BY 1`).all().map(r => r.name);
  out.push('## Repos with code but nothing offered or used', '', 'Right for libraries. For a service it means that its framework is not known to the engine.', '', silent.length ? silent.map(s => `\`${s}\``).join(', ') : 'None.', '');
}
db.close();

const target = path.resolve(opt('out') || path.join(path.dirname(cgConfig.dbPath), 'comparison.md'));
fs.writeFileSync(target, `${out.join('\n')}\n`);
console.log(out.slice(0, out.findIndex(l => l.startsWith('## Call edges that are gone')) > 0 ? 16 : 14).join('\n'));
console.log(`\nWritten to ${target}`);
