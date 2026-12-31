'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMetarepo, run, openGraph } = require('./helpers');
const fixtures = require('./fixtures');
const { CONFIDENCE_TIER } = require('../cg-confidence');

const REASONS = new Set(['external-package', 'missing-repo', 'dynamic', 'type-alias']);
let m;
let db;

test.before(() => {
  m = makeMetarepo(fixtures);
  const r = run(m.root, 'cg-extract.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  db = openGraph(m.root);
});
test.after(() => { db.close(); m.cleanup(); });

// Resolution labels of call edges from method `from` to method `to` within one repo.
function resolutions(repo, from, to) {
  return db.prepare(`
    SELECT e.resolution r FROM edges e
    JOIN nodes a ON a.id = e.from_node JOIN nodes b ON b.id = e.to_node
    WHERE a.repo = ? AND a.name = ? AND b.name = ? AND e.type = 'call'`).all(repo, from, to).map(x => x.r);
}

test('schema v2 tables and metadata exist', () => {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name));
  for (const t of ['nodes', 'edges', 'edges_suppressed', 'unresolved_calls', 'edge_candidates', 'offers_uses',
    'repos', 'parse_coverage', 'meta', 'vw_cycles', 'vw_entry_traces']) {
    assert.ok(tables.has(t), `missing table ${t}`);
  }
  assert.equal(db.prepare("SELECT value v FROM meta WHERE key = 'schemaVersion'").get().v, '2');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'http_calls'").get());
  assert.equal(db.prepare("SELECT value v FROM meta WHERE key = 'lastRunMode'").get().v, 'full');
});

test('every supported language produces nodes', () => {
  for (const repo of Object.keys(fixtures)) {
    const n = db.prepare('SELECT COUNT(*) n FROM nodes WHERE repo = ?').get(repo).n;
    assert.ok(n > 0, `${repo} produced no nodes`);
  }
});

test('every edge carries a known resolution label', () => {
  const labels = db.prepare('SELECT DISTINCT resolution r FROM edges').all().map(x => x.r);
  assert.ok(labels.length > 0);
  for (const l of labels) assert.ok(l in CONFIDENCE_TIER, `unknown resolution label: ${l}`);
});

test('unresolved calls use the closed reason enum', () => {
  const reasons = db.prepare('SELECT DISTINCT reason r FROM unresolved_calls').all().map(x => x.r);
  for (const r of reasons) assert.ok(REASONS.has(r), `reason outside the enum: ${r}`);
});

test('TypeScript: receiver-type and import resolution', () => {
  assert.deepEqual(resolutions('tsApi', 'greet', 'decorate'), ['receiver-type']);
  assert.deepEqual(resolutions('tsApi', 'greet', 'formatName'), ['import']);
  assert.deepEqual(resolutions('tsApi', 'run', 'greet'), ['receiver-type']);
});

test('TypeScript: NestJS decorator marks an entry point with its route', () => {
  const n = db.prepare("SELECT is_entry_point e, route_method m FROM nodes WHERE repo = 'tsApi' AND name = 'list'").get();
  assert.equal(n.e, 1);
  assert.equal(n.m, 'GET');
});

test('Java: receiver typing, same-class, Spring entry point', () => {
  assert.deepEqual(resolutions('javaSvc', 'list', 'load'), ['receiver-type']);
  assert.deepEqual(resolutions('javaSvc', 'load', 'format'), ['same-class']);
  const n = db.prepare("SELECT is_entry_point e, route_path p FROM nodes WHERE repo = 'javaSvc' AND name = 'list'").get();
  assert.equal(n.e, 1);
  assert.equal(n.p, '/orders');
});

test('Kotlin: receiver typing and same-class resolution', () => {
  assert.deepEqual(resolutions('kotlinApp', 'show', 'fetch'), ['receiver-type']);
  assert.deepEqual(resolutions('kotlinApp', 'fetch', 'normalise'), ['same-class']);
});

test('Swift: receiver typing and same-class resolution', () => {
  assert.deepEqual(resolutions('swiftApp', 'show', 'fetch'), ['receiver-type']);
  assert.deepEqual(resolutions('swiftApp', 'fetch', 'normalise'), ['same-class']);
});

test('Go: same-file resolution and main entry point', () => {
  assert.deepEqual(resolutions('goTool', 'main', 'helper'), ['same-file']);
  assert.equal(db.prepare("SELECT is_entry_point e FROM nodes WHERE repo = 'goTool' AND name = 'main'").get().e, 1);
});

test('Ruby: Rails routes mark controller actions as entry points', () => {
  const rows = db.prepare("SELECT name, is_entry_point e, route_method m, route_path p FROM nodes WHERE repo = 'rubyApi' AND name IN ('index', 'show')").all();
  const by = Object.fromEntries(rows.map(r => [r.name, r]));
  assert.deepEqual([by.index.e, by.index.m, by.index.p], [1, 'GET', '/api/orders']);
  assert.deepEqual([by.show.e, by.show.m, by.show.p], [1, 'GET', '/api/orders/:id']);
});

test('Ruby: same-class, receiver-type and member-name resolution', () => {
  assert.deepEqual(resolutions('rubyApi', 'index', 'load_orders'), ['same-class']);
  assert.deepEqual(resolutions('rubyApi', 'load_orders', 'fetch_all'), ['receiver-type']);
  assert.deepEqual(resolutions('rubyApi', 'run', 'normalise'), ['same-class']);
  assert.deepEqual(resolutions('rubyApi', 'fetch_all', 'run'), ['unique-member-name']);
});

test('Ruby: Sidekiq workers and Sinatra handlers are entry points', () => {
  assert.equal(db.prepare("SELECT is_entry_point e FROM nodes WHERE repo = 'rubyApi' AND name = 'perform'").get().e, 1);
  const h = db.prepare("SELECT is_entry_point e, route_method m, route_path p FROM nodes WHERE repo = 'rubyApi' AND name = 'GET /ping'").get();
  assert.deepEqual([h.e, h.m, h.p], [1, 'GET', '/ping']);
});

test('Ruby: calls to framework names are external-package, not guesses', () => {
  const r = db.prepare("SELECT reason FROM unresolved_calls WHERE repo = 'rubyApi' AND callee_text LIKE '%render%'").all();
  assert.ok(r.length > 0 && r.every(x => x.reason === 'external-package'), JSON.stringify(r));
});

test('Objective-C: selectors resolve through self, receiver variables and C functions', () => {
  assert.deepEqual(resolutions('objcLib', 'fetch:', 'normalise:'), []);
  assert.deepEqual(resolutions('objcLib', 'fetch', 'normalise:'), ['same-class']);
  assert.deepEqual(resolutions('objcLib', 'show', 'fetch'), ['unique-member-name']);
  assert.deepEqual(resolutions('objcLib', 'main', 'helper'), ['same-file']);
  assert.equal(db.prepare("SELECT is_entry_point e FROM nodes WHERE repo = 'objcLib' AND name = 'main'").get().e, 1);
});

test('registry domains and tags become repo tags', () => {
  const tags = name => JSON.parse(db.prepare('SELECT tags t FROM repos WHERE name = ?').get(name).t);
  assert.deepEqual(tags('tsApi'), ['domain:checkout']);
  assert.deepEqual(tags('tsClient'), ['role:app']);
  assert.deepEqual(tags('javaSvc'), ['external']);
  assert.equal(db.prepare("SELECT is_external e FROM repos WHERE name = 'javaSvc'").get().e, 1);
});

test('parse coverage is recorded per repo and nothing failed to parse', () => {
  const rows = db.prepare('SELECT * FROM parse_coverage').all();
  assert.equal(rows.length, Object.keys(fixtures).length);
  for (const r of rows) {
    assert.ok(r.discovered > 0, `${r.repo}: no files discovered`);
    assert.equal(r.parse_failed, 0, `${r.repo}: parse failures`);
    assert.equal(r.read_failed, 0, `${r.repo}: read failures`);
  }
});

test('repo state records the commit and the engine hash', () => {
  for (const r of db.prepare('SELECT name, commit_sha, engine_hash, language FROM repos').all()) {
    assert.match(r.commit_sha, /^[a-f0-9]{40,64}$/, r.name);
    assert.match(r.engine_hash, /^[a-f0-9]{64}$/, r.name);
    assert.ok(r.language, r.name);
  }
});

test('Python: imports, fields, inheritance and overloads', () => {
  assert.deepEqual(resolutions('pyJobs', 'main', 'open_store'), ['import', 'import']);     // through the package's __init__.py
  assert.deepEqual(resolutions('pyJobs', 'main', '__init__'), ['same-file']);
  assert.deepEqual(resolutions('pyJobs', 'main', 'loop'), ['receiver-type']);
  assert.deepEqual(resolutions('pyJobs', 'step', 'save'), ['receiver-type', 'receiver-type']); // typed parameter, module alias
  assert.deepEqual(resolutions('pyJobs', 'loop', 'step'), ['receiver-type']);
  assert.deepEqual(resolutions('pyJobs', 'check', 'check'), ['receiver-type']);
  assert.deepEqual(resolutions('pyJobs', 'open_store', '__init__'), ['same-file']);            // inherited from Base
  const targets = db.prepare("SELECT DISTINCT b.location l FROM edges e JOIN nodes b ON b.id = e.to_node WHERE b.repo = 'pyJobs' AND b.name = 'open_store'").all().map(r => r.l);
  assert.deepEqual(targets, ['jobs/store.py:23']); // the function, not its @overload
  const reasons = Object.fromEntries(db.prepare("SELECT callee_text c, reason r FROM unresolved_calls WHERE repo = 'pyJobs'").all().map(x => [x.c, x.r]));
  assert.ok(Object.keys(reasons).every(c => !/save\b(?!")/.test(c)), JSON.stringify(reasons));
  const dead = db.prepare("SELECT name FROM nodes WHERE repo = 'pyJobs' AND is_dead_code = 1").all().map(r => r.name);
  assert.deepEqual(dead, []);
});
