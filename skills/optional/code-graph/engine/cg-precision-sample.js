#!/usr/bin/env node
'use strict';
/**
 * Edge precision sample for the code graph.
 *
 *   node scripts/cg-precision-sample.js draw  [--per-stratum 10] [--seed 20261207]
 *       Draws a seeded, stratified random sample of resolved call edges (language x confidence tier) and of links
 *       between services (mechanism x confidence tier, needs cg-cross-repo.js to have run)
 *       into code_graph/precision-sample.json with `verdict: null` for each item. Each item carries the
 *       call line from source and the callee it was resolved to, so a reviewer can judge it.
 *
 *   node scripts/cg-precision-sample.js score
 *       Reads the verdicts (`correct` | `incorrect` | `unclear`) from the same file and writes
 *       precision per language, tier and resolution label into code_graph/stats.json (edgePrecisionSample)
 *       and specs/analysis-manifest.json (artifacts.code-graph.additionalStats.edgePrecisionSample).
 *
 * Precision = correct / (correct + incorrect); `unclear` items are reported but excluded from the ratio.
 * Verdicts are a review of the call text against the resolved callee, not a compiler check.
 */
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { tierOf } = require('./cg-confidence');
const cgConfig = require('./lib/config');
const { dirOf } = require('./lib/registry');

const ROOT = cgConfig.root;
const DB_PATH = cgConfig.dbPath;
const SAMPLE_PATH = cgConfig.precisionSamplePath;
const STATS_PATH = cgConfig.statsPath;
const MANIFEST_PATH = cgConfig.manifestPath;

const argv = process.argv.slice(2);
const mode = argv[0];
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };

// Small seeded PRNG so the same seed always draws the same sample.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LANG_BY_EXT = { '.ts': 'ts', '.tsx': 'ts', '.js': 'ts', '.jsx': 'ts', '.java': 'java', '.kt': 'kotlin', '.swift': 'swift', '.go': 'go', '.rb': 'ruby', '.rake': 'ruby', '.m': 'objc', '.mm': 'objc', '.mjs': 'ts', '.cjs': 'ts', '.mts': 'ts', '.cts': 'ts', '.py': 'python' };
function langOf(location) {
  const file = location.slice(0, location.lastIndexOf(':'));
  return LANG_BY_EXT[path.extname(file)] || 'other';
}

function sourceLine(repo, location) {
  // location is "path/to/file:line"
  const i = location.lastIndexOf(':');
  const file = location.slice(0, i); const line = Number(location.slice(i + 1));
  try {
    const lines = fs.readFileSync(path.join(dirOf(repo), file), 'utf8').split('\n');
    return lines.slice(Math.max(0, line - 1), line + 2).map(l => l.trim()).join(' ').slice(0, 260);
  } catch { return null; }
}

// Links between services, in the shape of the call edges: `lang` holds the mechanism.
function serviceLinks(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mechanism_edges'").get()) return [];
  const http = db.prepare(`
    SELECT 'h' || e.id id, e.from_repo repo, e.resolution, substr(e.call_site, 1, instr(e.call_site, ' ') - 1) site, f.qualified_name from_name, f.location from_loc,
           t.qualified_name || ' ' || COALESCE(t.route_method, '') || ' ' || COALESCE(t.route_path, '') to_name, t.location to_loc, t.repo to_repo, 'http' lang
    FROM edges e JOIN nodes f ON f.id = e.from_node JOIN nodes t ON t.id = e.to_node WHERE e.type = 'http' AND e.is_cross_repo = 1`).all();
  const other = db.prepare(`
    SELECT 'm' || m.id id, m.from_repo repo, m.to_repo, m.resolution, m.mechanism lang, m.location, m.evidence, f.qualified_name fq, t.qualified_name tq
    FROM mechanism_edges m LEFT JOIN nodes f ON f.id = m.from_node LEFT JOIN nodes t ON t.id = m.to_node`).all().map(m => {
    const [from, to] = m.location.split(' -> '), cut = (s, repo) => (s.startsWith(`${repo}/`) ? s.slice(repo.length + 1) : '');
    return { ...m, site: cut(from, m.repo), from_name: m.fq || '(file)', from_loc: cut(from, m.repo), to_name: `${m.tq || ''} ${(/`(.*)`/.exec(m.evidence) || [])[1] || ''}`.trim(), to_loc: cut(to, m.to_repo) };
  });
  return [...http, ...other].map(r => ({ ...r, tier: tierOf(r.resolution), link: true }));
}

function draw() {
  const per = Number(opt('per-stratum', 10));
  const rand = mulberry32(Number(opt('seed', 20261207)));
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows = db.prepare(`
    SELECT e.id, e.from_repo repo, e.resolution, e.call_site site,
           f.qualified_name from_name, f.location from_loc,
           t.qualified_name to_name, t.location to_loc, t.repo to_repo, t.tags to_tags
    FROM edges e JOIN nodes f ON f.id = e.from_node JOIN nodes t ON t.id = e.to_node
    WHERE e.type = 'call'`).all();
  const strata = new Map();
  for (const r of rows) {
    const lang = langOf(r.from_loc);
    const tier = tierOf(r.resolution);
    const key = `${lang}|${tier}`;
    if (!strata.has(key)) strata.set(key, []);
    strata.get(key).push({ ...r, lang, tier });
  }
  for (const r of serviceLinks(db)) {
    const key = `link:${r.lang}|${r.tier}`;
    if (!strata.has(key)) strata.set(key, []);
    strata.get(key).push(r);
  }
  const items = [];
  // Edges reviewed in the previous sample that still exist stay in the sample (they were drawn at random); the rest of each stratum is topped up from a seeded shuffle.
  const edgeKey = it => `${it.caller}|${it.callSite}|${it.callee}`;
  const prev = fs.existsSync(SAMPLE_PATH)
    ? new Map(JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8')).items.filter(i => i.verdict).map(i => [edgeKey(i), i]))
    : new Map();
  const keyOfRow = r => edgeKey({ caller: `${r.from_name} (${r.from_loc})`, callSite: `${r.repo}/${r.site}`, callee: `${r.to_name} (${r.to_repo}/${r.to_loc})` });
  for (const [key, list] of [...strata.entries()].sort()) {
    // partial Fisher-Yates over the edges not reviewed before
    const known = list.filter(r => prev.has(keyOfRow(r)));
    const fresh = list.filter(r => !prev.has(keyOfRow(r)));
    for (let i = fresh.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [fresh[i], fresh[j]] = [fresh[j], fresh[i]]; }
    for (const r of [...known.slice(0, per), ...fresh].slice(0, per)) {
      items.push({
        edgeId: r.id, language: r.lang, tier: r.tier, resolution: r.resolution, stratumSize: list.length,
        caller: `${r.from_name} (${r.from_loc})`,
        callSite: `${r.repo}/${r.site}`,
        callText: sourceLine(r.repo, r.site),
        callee: `${r.to_name} (${r.to_repo}/${r.to_loc})`,
        ...(r.link ? { kind: 'link', calleeText: sourceLine(r.to_repo, r.to_loc) } : {}),
        verdict: null, note: null,
      });
    }
  }
  // Verdicts of the carried-over edges come along.
  let reused = 0;
  for (const it of items) {
    const p = prev.get(edgeKey(it));
    if (p) { it.verdict = p.verdict; it.note = p.note; reused++; }
  }
  fs.writeFileSync(SAMPLE_PATH, JSON.stringify({ seed: Number(opt('seed', 20261207)), perStratum: per, drawnAt: new Date().toISOString(), items }, null, 2));
  console.log(`${reused} verdicts carried over from the previous sample; ${items.length - reused} edges and links need review.`);
  console.log(`Drew ${items.length} edges and links from ${strata.size} strata into ${path.relative(ROOT, SAMPLE_PATH)}`);
  for (const [k, l] of [...strata.entries()].sort()) console.log(`  ${k.padEnd(22)} ${String(l.length).padStart(7)} in stratum`);
}

function bucket() { return { n: 0, correct: 0, incorrect: 0, unclear: 0 }; }
function finish(b) {
  const judged = b.correct + b.incorrect;
  return { ...b, precision: judged ? `${Math.round(b.correct / judged * 100)}%` : 'n/a' };
}

function score() {
  const sample = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));
  const overall = bucket(); const byLanguage = {}; const byTier = {}; const byResolution = {};
  let pending = 0;
  const strata = {};
  // Links between services are scored apart: they are far fewer than calls and fail for other reasons.
  const links = { overall: bucket(), byMechanism: {}, byResolution: {} };
  for (const it of sample.items) {
    if (!['correct', 'incorrect', 'unclear'].includes(it.verdict)) { pending++; continue; }
    if (it.kind === 'link') {
      for (const [map, key] of [[links.byMechanism, it.language], [links.byResolution, it.resolution]]) {
        if (!map[key]) map[key] = bucket();
        map[key].n++; map[key][it.verdict]++;
      }
      links.overall.n++; links.overall[it.verdict]++;
      continue;
    }
    for (const [map, key] of [[byLanguage, it.language], [byTier, it.tier], [byResolution, it.resolution]]) {
      if (!map[key]) map[key] = bucket();
      map[key].n++; map[key][it.verdict]++;
    }
    overall.n++; overall[it.verdict]++;
    const sk = `${it.language}|${it.tier}`;
    const st = strata[sk] || (strata[sk] = { size: it.stratumSize, correct: 0, incorrect: 0 });
    if (it.verdict !== 'unclear') st[it.verdict]++;
  }
  // Weight each stratum's precision by its real edge count so the headline reflects the whole graph.
  let wCorrect = 0, wTotal = 0;
  for (const st of Object.values(strata)) {
    const judged = st.correct + st.incorrect;
    if (judged) { wCorrect += st.size * st.correct / judged; wTotal += st.size; }
  }
  if (pending) { console.error(`${pending} items have no verdict yet; fill them in first.`); process.exit(1); }
  const fin = m => Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, finish(v)]));
  const result = {
    sampledAt: new Date().toISOString().slice(0, 10), seed: sample.seed, perStratum: sample.perStratum,
    method: `Random sample of ${overall.n} resolved call edges, stratified by language and confidence tier (seed ${sample.seed}, up to ${sample.perStratum} per stratum), reviewed by reading the call line against the resolved callee. This is a review, not a compiler check; strata are sampled equally, so the unweighted overall figure over-represents small strata; the weighted figure scales each stratum by its edge count.`,
    overall: finish(overall), weightedPrecision: `${Math.round(wCorrect / wTotal * 100)}%`, byLanguage: fin(byLanguage), byTier: fin(byTier), byResolution: fin(byResolution),
  };
  if (links.overall.n) result.serviceLinks = { overall: finish(links.overall), byMechanism: fin(links.byMechanism), byResolution: fin(links.byResolution) };
  const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
  stats.edgePrecisionSample = result;
  fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
  const manifest = fs.existsSync(MANIFEST_PATH) ? JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) : null;
  const cg = manifest && manifest.artifacts && manifest.artifacts['code-graph'];
  if (cg) {
    cg.additionalStats = Object.assign(cg.additionalStats || {}, { edgePrecisionSample: result });
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 4) + '\n');
  }
  console.log(JSON.stringify({ overall: result.overall, byTier: result.byTier, byLanguage: result.byLanguage, serviceLinks: result.serviceLinks }, null, 1));
}

if (mode === 'draw') draw();
else if (mode === 'score') score();
else { console.error('usage: cg-precision-sample.js draw|score [--per-stratum N] [--seed S]'); process.exit(2); }
