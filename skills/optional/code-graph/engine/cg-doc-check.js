#!/usr/bin/env node
'use strict';
/**
 * Checks facts taken from documents against the code, and writes the lists of documents to review.
 *
 *   node cg-doc-check.js pending
 *       Lists documents that need fact extraction: no facts file yet, or the document changed since.
 *   node cg-doc-check.js check
 *       Checks every fact in doc_check/facts/*.json at each repo's HEAD. Writes doc_check/results.json,
 *       doc_check/review-lists.md and the document status in specs/analysis-manifest.json.
 *   node cg-doc-check.js review --fact <id> --answer <answer> --by human:<name>|ai:<model> [--note "..."]
 *       Answers: fix-document, fix-code, archive, correct (the verdict is right), false-alarm (the verdict is wrong).
 *   node cg-doc-check.js sample [--per 50] [--seed 1]
 *       Draws confirmed and contradicted facts for a person to review into doc_check/sample.md.
 *   node cg-doc-check.js score
 *       Precision of the verdicts from the saved answers, with human and AI reviewers reported apart.
 *
 * A model writes the facts files; only this script assigns a verdict. The files are plain JSON under doc_check/ and
 * are meant to be committed: they are not in code_graph.sqlite because a full extraction deletes that file.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cgConfig = require('./lib/config');
const { validate } = require('./lib/validate-config');
const { CHECKABLE, REQUIRED, RepoView, checkFact } = require('./lib/doc-checks');

const ROOT = cgConfig.root;
const DIR = cgConfig.docCheckDir;
const FACTS_DIR = path.join(DIR, 'facts');
const RESULTS = path.join(DIR, 'results.json');
const REVIEWS = path.join(DIR, 'reviews.json');
const LISTS = path.join(DIR, 'review-lists.md');
const SAMPLE = path.join(DIR, 'sample.md');
const FACTS_SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, 'schema', 'doc-facts.schema.json'), 'utf8'));
const ANSWERS = ['fix-document', 'fix-code', 'archive', 'correct', 'false-alarm'];

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const readJson = (file, def) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : def);
const writeJson = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); };
const fail = message => { console.error(message); process.exit(2); };
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const squash = text => text.replace(/\s+/g, ' ').trim();
const posix = p => p.split(path.sep).join('/');

// ── documents ───────────────────────────────────────────────────────────────
// Mirrored pages from the manifest plus the files and directories named in the config `docCheck.documents`.
function listDocuments() {
  const docs = new Map(); // path relative to the root -> { path, url, title, accessGap }
  const unreachable = [];
  const manifest = readJson(cgConfig.manifestPath, {});
  for (const [url, d] of Object.entries((manifest.lastAnalysis && manifest.lastAnalysis.docs) || {})) {
    const exists = d.localPath && fs.existsSync(path.join(ROOT, d.localPath));
    if (exists) docs.set(posix(path.normalize(d.localPath)), { path: posix(path.normalize(d.localPath)), url, title: d.title || null, accessGap: d.status === 'access-gap' });
    else unreachable.push({ url, title: d.title || null, reason: d.status === 'access-gap' ? `no access since ${d.gapRecordedDate || d.lastFetchedDate}` : 'no mirrored file' });
  }
  const add = abs => {
    if (!fs.existsSync(abs)) { unreachable.push({ url: posix(path.relative(ROOT, abs)), title: null, reason: 'listed in the config, but the file does not exist' }); return; }
    if (fs.statSync(abs).isDirectory()) {
      for (const e of fs.readdirSync(abs).sort()) if (e !== '.git' && e !== 'node_modules') { const p = path.join(abs, e); if (fs.statSync(p).isDirectory() || /\.(md|mdx|markdown|rst|adoc|txt)$/i.test(e)) add(p); }
      return;
    }
    const rel = posix(path.relative(ROOT, abs));
    if (!docs.has(rel)) docs.set(rel, { path: rel, url: null, title: null, accessGap: false });
  };
  for (const p of (cgConfig.config.docCheck || {}).documents || []) add(path.join(ROOT, p));
  return { docs, unreachable };
}

function loadFactFiles() {
  if (!fs.existsSync(FACTS_DIR)) return [];
  const seen = new Map();
  return fs.readdirSync(FACTS_DIR).filter(f => f.endsWith('.json')).sort().map(name => {
    let data; let problems;
    try { data = JSON.parse(fs.readFileSync(path.join(FACTS_DIR, name), 'utf8')); problems = validate(data, FACTS_SCHEMA); }
    catch (e) { problems = [{ path: '(file)', message: e.message }]; }
    if (!problems.length) {
      data.document = posix(path.normalize(data.document));
      if (seen.has(data.document)) problems.push({ path: 'document', message: `already covered by ${seen.get(data.document)}` });
      else seen.set(data.document, name);
    }
    return { name, data, problems };
  });
}

// ── code graph ──────────────────────────────────────────────────────────────
function openGraph() {
  if (!fs.existsSync(cgConfig.dbPath)) return null;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(cgConfig.dbPath, { readOnly: true });
  const has = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const mechanisms = has('mechanism_edges'); const packages = has('cross_repo_dependencies');
  return {
    routes: repo => db.prepare(has('offers_uses')
      ? "SELECT method AS route_method, name AS route_path, location FROM offers_uses WHERE repo = ? AND role = 'offer' AND kind = 'http' AND name IS NOT NULL"
      : 'SELECT route_method, route_path, location FROM nodes WHERE repo = ? AND route_path IS NOT NULL').all(repo),
    isCurrent: repo => { const r = db.prepare('SELECT commit_sha FROM repos WHERE name = ?').get(repo.name); return !!r && r.commit_sha === repo.commit; },
    links: (from, to) => [
      ...db.prepare("SELECT type AS kind, resolution, call_site AS evidence FROM edges WHERE from_repo = ? AND to_repo = ? AND is_cross_repo = 1").all(from, to),
      ...(mechanisms ? db.prepare("SELECT type AS kind, resolution, mechanism || ' ' || COALESCE(evidence, '') || ' ' || COALESCE(location, '') AS evidence FROM mechanism_edges WHERE from_repo = ? AND to_repo = ?").all(from, to) : []),
      ...(packages ? db.prepare("SELECT 'import' AS kind, 'import' AS resolution, via_package || ' in ' || COALESCE(sample_file, '') AS evidence FROM cross_repo_dependencies WHERE from_repo = ? AND to_repo = ?").all(from, to) : []),
    ],
    close: () => db.close(),
  };
}

// ── check ───────────────────────────────────────────────────────────────────
// The id is made from the fact itself, so an answer survives re-extraction as long as the document says the same.
const factId = (doc, f) => sha256(JSON.stringify([doc, f.tense, f.type, f.repo || null, Object.entries(f.claim || {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  CHECKABLE.includes(f.type) ? null : squash(f.quote)])).slice(0, 12);

function checkOne(f, repoOf, graph) {
  if (f.tense !== 'current') return { result: 'plan-or-history', reason: `the document describes ${f.tense === 'plan' ? 'a plan' : 'the past'}`, evidence: [] };
  if (!CHECKABLE.includes(f.type)) return { result: 'not-checkable', reason: 'no script can decide this kind of fact', evidence: [] };
  if (!f.repo) return { result: 'not-found', reason: 'not linked to a repository', evidence: [] };
  const repo = repoOf(f.repo);
  if (!repo.view) return { result: 'not-found', reason: repo.reason, evidence: [] };
  return { ...checkFact(f, repo.view, graph), commit: repo.view.commit };
}

function documentStatus(facts) {
  const n = r => facts.filter(f => f.result === r && !f.dismissed).length;
  const counts = { checked: n('confirmed') + n('contradicted'), confirmed: n('confirmed'), contradicted: n('contradicted'), notFound: n('not-found'), notCheckable: n('not-checkable'), planOrHistory: n('plan-or-history') };
  const status = counts.contradicted ? 'contradicts-code' : counts.notFound && counts.checked ? 'partly-checked' : counts.checked ? 'matches-code' : 'could-not-check';
  return { status, ...counts };
}
// The analysis model's `accuracy` field.
const ACCURACY = { 'contradicts-code': 'outdated', 'matches-code': 'verified', 'partly-checked': 'unverified', 'could-not-check': 'unverified' };

function check() {
  const registry = require('./lib/registry');
  const { docs, unreachable } = listDocuments();
  const reviews = readJson(REVIEWS, { answers: {} }).answers;
  const graph = openGraph();
  const views = new Map();
  const repoOf = name => {
    if (!views.has(name)) {
      let entry;
      if (!registry.has(name)) entry = { reason: `"${name}" is not in the repository registry` };
      else if (!fs.existsSync(registry.dirOf(name))) entry = { reason: `"${name}" is not cloned` };
      else { try { entry = { view: new RepoView(name, registry.dirOf(name)) }; } catch { entry = { reason: `"${name}" is not a git repository with a commit` }; } }
      views.set(name, entry);
    }
    return views.get(name);
  };

  const documents = []; const rejected = []; const covered = new Set();
  for (const { name, data, problems } of loadFactFiles()) {
    if (problems.length) { rejected.push(...problems.map(p => ({ file: name, fact: p.path, reason: p.message }))); continue; }
    const abs = path.join(ROOT, data.document);
    if (!fs.existsSync(abs)) { rejected.push({ file: name, fact: '(file)', reason: `document ${data.document} does not exist` }); continue; }
    const text = fs.readFileSync(abs, 'utf8');
    if (sha256(text) !== data.contentHash) continue; // stays pending: the facts describe an older text
    covered.add(data.document);
    const flat = squash(text);
    const facts = new Map();
    data.facts.forEach((f, i) => {
      const reject = reason => rejected.push({ file: name, fact: `facts[${i}]`, reason });
      // A quote that is not in the document means the model made the fact up or reworded it.
      if (!squash(f.quote) || !flat.includes(squash(f.quote))) return reject('the quote is not in the document');
      const missing = (REQUIRED[f.type] || []).filter(k => typeof (f.claim || {})[k] !== 'string' || !f.claim[k].trim());
      if (missing.length) return reject(`claim is missing ${missing.join(', ')} for type ${f.type}`);
      const id = factId(data.document, f);
      if (facts.has(id)) return undefined;
      const checked = checkOne(f, repoOf, graph);
      const answer = reviews[id];
      // An answer counts only for the verdict it was given for. Only a person can take a flag off the list.
      const valid = answer && answer.result === checked.result ? answer : null;
      facts.set(id, { id, type: f.type, repo: f.repo || null, claim: f.claim || {}, quote: squash(f.quote), line: text.slice(0, Math.max(0, text.indexOf(f.quote))).split('\n').length, ...checked,
        ...(valid ? { answer: { answer: valid.answer, by: valid.by, date: valid.date, note: valid.note } } : {}),
        ...(valid && valid.answer === 'false-alarm' && valid.by.kind === 'human' ? { dismissed: true } : {}) });
      return undefined;
    });
    const meta = docs.get(data.document) || { url: null, title: null };
    const list = [...facts.values()];
    documents.push({ document: data.document, url: meta.url, title: meta.title, extractedBy: data.extractedBy, ...documentStatus(list), facts: list });
  }
  if (graph) graph.close();
  const pending = [...docs.keys()].filter(d => !covered.has(d));
  documents.sort((a, b) => b.contradicted - a.contradicted || a.document.localeCompare(b.document));

  const results = { checkedAt: new Date().toISOString().slice(0, 10), commits: Object.fromEntries([...views].filter(([, v]) => v.view).map(([n, v]) => [n, v.view.commit])), documents, pending, unreachable, rejected };
  writeJson(RESULTS, results);
  fs.writeFileSync(LISTS, renderLists(results));
  updateManifest(results);

  const total = k => documents.reduce((s, d) => s + d[k], 0);
  console.log(`Checked ${documents.length} documents: ${total('confirmed')} facts confirmed, ${total('contradicted')} contradicted, ${total('notFound')} not found, ${total('notCheckable')} not checkable, ${total('planOrHistory')} plan or history.`);
  if (rejected.length) console.log(`${rejected.length} facts or files rejected (see "Rejected" in ${posix(path.relative(ROOT, LISTS))}).`);
  if (pending.length) console.log(`${pending.length} documents still need fact extraction (cg-doc-check.js pending).`);
  console.log(`Lists: ${posix(path.relative(ROOT, LISTS))}`);
}

function updateManifest(results) {
  if (!fs.existsSync(cgConfig.manifestPath)) return;
  const manifest = JSON.parse(fs.readFileSync(cgConfig.manifestPath, 'utf8'));
  const entries = (manifest.lastAnalysis && manifest.lastAnalysis.docs) || {};
  for (const e of Object.values(entries)) delete e.codeCheck; // a changed page must not keep its old status
  for (const d of results.documents) {
    if (!d.url || !entries[d.url]) continue;
    entries[d.url].codeCheck = { status: d.status, accuracy: ACCURACY[d.status], checked: d.checked, contradicted: d.contradicted, notFound: d.notFound, checkedDate: results.checkedAt };
  }
  fs.writeFileSync(cgConfig.manifestPath, `${JSON.stringify(manifest, null, 4)}\n`);
}

// ── review lists ────────────────────────────────────────────────────────────
const cell = s => String(s).replace(/\|/g, '\\|').replace(/\s+/g, ' ').replace(/</g, '&lt;');
const nameOf = d => (d.url && /^https?:/.test(d.url) ? `[${cell(d.title || d.document)}](${d.url})` : cell(d.document));
const claimText = f => Object.entries(f.claim).map(([k, v]) => `${k}: ${v}`).join(', ');
// Most of what could be checked is wrong, so rewriting is likely more work than the page is worth.
const archiveCandidate = d => d.checked >= 3 && d.contradicted / d.checked > 0.5;

function renderLists(r) {
  const out = ['# Documents to review', '', `Checked on ${r.checkedAt}. Written by \`cg-doc-check.js check\`; edits here are overwritten.`, '',
    'A contradiction means the document and the code disagree. It does not say which one is right.', ''];
  const factTable = d => {
    out.push('| Fact | Document says | Code shows | Answer |', '|------|---------------|------------|--------|');
    for (const f of d.facts.filter(x => x.result === 'contradicted' && !x.dismissed)) {
      out.push(`| \`${f.id}\` | "${cell(f.quote)}" (line ${f.line}) | ${cell(f.reason)}${f.evidence.length ? `: ${cell(f.evidence.join('; '))}` : ''} (${cell(f.repo)}) | ${f.answer ? `${f.answer.answer} (${f.answer.by.kind})` : ''} |`);
    }
    out.push('');
  };
  const wrong = r.documents.filter(d => d.contradicted);
  const section = (title, list, empty) => {
    out.push(`## ${title}`, '');
    if (!list.length) { out.push(empty, ''); return; }
    for (const d of list) { out.push(`### ${nameOf(d)}`, '', `${d.contradicted} of ${d.checked} checked facts contradict the code.`, ''); factTable(d); }
  };
  section('Fix', wrong.filter(d => !archiveCandidate(d)), 'None.');
  section('Rewrite or archive', wrong.filter(archiveCandidate), 'None.');

  out.push('## Could not be checked', '');
  const none = r.documents.filter(d => d.status === 'could-not-check');
  if (!none.length && !r.unreachable.length && !r.pending.length) out.push('None.', '');
  else {
    out.push('| Document | Why |', '|----------|-----|');
    for (const u of r.unreachable) out.push(`| ${cell(u.title || u.url)} | ${cell(u.reason)} |`);
    for (const p of r.pending) out.push(`| ${cell(p)} | facts not extracted yet, or the document changed since |`);
    for (const d of none) out.push(`| ${nameOf(d)} | no fact a script could decide |`);
    out.push('');
  }

  out.push('## All checked documents', '', '| Document | Status | Confirmed | Contradicted | Not found | Not checkable | Plan or history |', '|---|---|---|---|---|---|---|');
  for (const d of r.documents) out.push(`| ${nameOf(d)} | ${d.status} | ${d.confirmed} | ${d.contradicted} | ${d.notFound} | ${d.notCheckable} | ${d.planOrHistory} |`);
  out.push('');
  if (r.rejected.length) {
    out.push('## Rejected', '', 'These facts were not checked. Extract them again.', '', '| File | Fact | Reason |', '|---|---|---|');
    for (const x of r.rejected) out.push(`| ${cell(x.file)} | ${cell(x.fact)} | ${cell(x.reason)} |`);
    out.push('');
  }
  return out.join('\n');
}

// ── pending ─────────────────────────────────────────────────────────────────
function pending() {
  const files = new Map(loadFactFiles().filter(f => !f.problems.length).map(f => [f.data.document, f]));
  const todo = [];
  for (const d of listDocuments().docs.values()) {
    const contentHash = sha256(fs.readFileSync(path.join(ROOT, d.path), 'utf8'));
    const have = files.get(d.path);
    if (have && have.data.contentHash === contentHash) continue;
    const factsFile = have ? have.name : `${d.path.replace(/\.[^./]+$/, '').replace(/[^\w-]+/g, '-').slice(-80)}-${sha256(d.path).slice(0, 6)}.json`;
    todo.push({ document: d.path, contentHash, factsFile: posix(path.relative(ROOT, path.join(FACTS_DIR, factsFile))), reason: have ? 'document changed' : 'new' });
  }
  console.log(JSON.stringify(todo, null, 2));
}

// ── review, sample, score ───────────────────────────────────────────────────
function allFacts() {
  if (!fs.existsSync(RESULTS)) fail('No results yet; run cg-doc-check.js check first.');
  return readJson(RESULTS).documents.flatMap(d => d.facts.map(f => ({ ...f, document: d.document })));
}

function review() {
  const id = opt('fact'); const answer = opt('answer'); const by = /^(human|ai):(.+)$/.exec(opt('by', ''));
  const fact = allFacts().find(f => f.id === id);
  if (!fact) fail(`No fact ${id} in the last results.`);
  if (!ANSWERS.includes(answer)) fail(`--answer must be one of ${ANSWERS.join(', ')}`);
  if (!by) fail('--by must be human:<name> or ai:<model>');
  if (!['confirmed', 'contradicted'].includes(fact.result)) fail(`Fact ${id} is ${fact.result}; only confirmed and contradicted facts are reviewed.`);
  if (fact.result === 'confirmed' && !['correct', 'false-alarm'].includes(answer)) fail('A confirmed fact takes correct or false-alarm.');
  const store = readJson(REVIEWS, { answers: {} });
  const old = store.answers[id];
  if (old && old.result === fact.result && old.by.kind === 'human' && by[1] === 'ai') fail(`Fact ${id} already has a person's answer (${old.answer}).`);
  store.answers[id] = { answer, result: fact.result, type: fact.type, document: fact.document, by: { kind: by[1], id: by[2] }, date: new Date().toISOString().slice(0, 10), note: opt('note', null) };
  writeJson(REVIEWS, store);
  console.log(`Saved: ${id} ${answer} (${by[1]}). Run check to update the lists.`);
}

function sample() {
  const per = Number(opt('per', 50)); const seed = opt('seed', '1');
  const out = ['# Verdicts to review', '', 'Is each verdict right? Answer with `cg-doc-check.js review`.', ''];
  for (const result of ['contradicted', 'confirmed']) {
    // Ordering by a seeded hash gives the same random draw every time.
    const drawn = allFacts().filter(f => f.result === result).sort((a, b) => (sha256(seed + a.id) < sha256(seed + b.id) ? -1 : 1)).slice(0, per);
    out.push(`## ${result} (${drawn.length})`, '', '| Fact | Document says | Checked as | Code shows |', '|---|---|---|---|');
    for (const f of drawn) out.push(`| \`${f.id}\` | "${cell(f.quote)}" (${cell(f.document)}:${f.line}) | ${f.type} ${cell(claimText(f))} | ${cell(f.reason)}: ${cell(f.evidence.join('; '))} |`);
    out.push('');
  }
  fs.writeFileSync(SAMPLE, out.join('\n'));
  console.log(`Wrote ${posix(path.relative(ROOT, SAMPLE))}`);
}

function score() {
  const answers = Object.values(readJson(REVIEWS, { answers: {} }).answers);
  const rate = list => { const right = list.filter(a => a.answer !== 'false-alarm').length; return { reviewed: list.length, right, precision: list.length ? `${Math.round(right / list.length * 100)}%` : 'n/a' }; };
  const report = {};
  for (const kind of ['human', 'ai']) {
    report[kind] = {};
    for (const result of ['contradicted', 'confirmed']) {
      const list = answers.filter(a => a.by.kind === kind && a.result === result);
      report[kind][result] = { ...rate(list), byType: Object.fromEntries([...new Set(list.map(a => a.type))].sort().map(t => [t, rate(list.filter(a => a.type === t))])) };
    }
  }
  console.log(JSON.stringify(report, null, 2));
}

const commands = { pending, check, review, sample, score };
if (!commands[argv[0]]) fail('usage: cg-doc-check.js pending | check | review | sample | score');
commands[argv[0]]();
