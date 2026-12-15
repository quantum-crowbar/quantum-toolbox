'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { makeMetarepo, commit, run, openGraph, snapshot, git } = require('./helpers');
const fixtures = require('./fixtures');

const NAMES = Object.keys(fixtures);

function fullRun(root) {
  const r = run(root, 'cg-extract.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
}

test('refresh driver reports an up-to-date graph right after a full run', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const r = run(m.root, 'cg-refresh.js', ['--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Graph is up to date/);
  } finally { m.cleanup(); }
});

test('a commit makes only that repo stale, and refresh equals a fresh full run', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    commit(m.repoDir('goTool'), { 'extra.go': 'package main\n\nfunc extra() string {\n\treturn helper("y")\n}\n' });

    const plan = run(m.root, 'cg-refresh.js', ['--dry-run']);
    assert.match(plan.stdout, /Stale: goTool\b/);
    assert.doesNotMatch(plan.stdout, /Stale: .*tsApi/);

    const r = run(m.root, 'cg-extract.js', ['--refresh', '--repo', 'goTool']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const refreshed = snapshot(m.root);
    assert.ok(refreshed.nodes.some(n => n.qualified_name.endsWith('extra')), 'new function missing after refresh');

    fullRun(m.root);
    assert.deepEqual(refreshed, snapshot(m.root));
  } finally { m.cleanup(); }
});

test('refresh updates the stored commit so the repo is no longer stale', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    commit(m.repoDir('kotlinApp'), { 'app/src/main/kotlin/demo/Extra.kt': 'package demo\n\nfun extra(): Int = 1\n' });
    assert.equal(run(m.root, 'cg-refresh.js').status, 0);
    const again = run(m.root, 'cg-refresh.js', ['--dry-run']);
    assert.match(again.stdout, /Graph is up to date/);
  } finally { m.cleanup(); }
});

test('a tree with tracked edits is refused unless --allow-dirty', () => {
  const m = makeMetarepo(fixtures);
  try {
    fs.appendFileSync(path.join(m.repoDir('tsApi'), 'src', 'util.ts'), '\n// edited\n');
    const refused = run(m.root, 'cg-extract.js');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Tracked local changes in: tsApi/);

    const allowed = run(m.root, 'cg-extract.js', ['--allow-dirty']);
    assert.equal(allowed.status, 0, allowed.stderr);
    const db = openGraph(m.root);
    try {
      assert.match(db.prepare("SELECT commit_sha s FROM repos WHERE name = 'tsApi'").get().s, /\+dirty$/);
    } finally { db.close(); }
  } finally { m.cleanup(); }
});

test('a different engine hash makes every extracted repo stale', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const w = new DatabaseSync(path.join(m.root, 'code_graph', 'code_graph.sqlite'));
    w.exec("UPDATE repos SET engine_hash = 'old'");
    w.close();
    const plan = run(m.root, 'cg-refresh.js', ['--dry-run']);
    for (const n of NAMES) assert.match(plan.stdout, new RegExp(`\\b${n}\\b`));
  } finally { m.cleanup(); }
});

test('a repo that is no longer cloned leaves the graph', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    fs.rmSync(m.repoDir('goTool'), { recursive: true, force: true });
    const plan = run(m.root, 'cg-refresh.js', ['--dry-run']);
    assert.match(plan.stdout, /Removed: goTool/);
    assert.equal(run(m.root, 'cg-refresh.js').status, 0);
    const db = openGraph(m.root);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM nodes WHERE repo = 'goTool'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM parse_coverage WHERE repo = 'goTool'").get().n, 0);
    } finally { db.close(); }
  } finally { m.cleanup(); }
});

test('refresh without a graph, --repo without --refresh and unknown repos are errors', () => {
  const m = makeMetarepo(fixtures);
  try {
    const noGraph = run(m.root, 'cg-extract.js', ['--refresh', '--repo', 'goTool']);
    assert.notEqual(noGraph.status, 0);
    assert.match(noGraph.stderr, /run a full extraction first/);

    assert.notEqual(run(m.root, 'cg-extract.js', ['--repo', 'goTool']).status, 0);

    fullRun(m.root);
    const unknown = run(m.root, 'cg-extract.js', ['--refresh', '--repo', 'nope']);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /Unknown repo "nope"/);
  } finally { m.cleanup(); }
});

test('git helper sees the same HEAD the graph stored', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const db = openGraph(m.root);
    try {
      assert.equal(db.prepare("SELECT commit_sha s FROM repos WHERE name = 'goTool'").get().s, git(m.repoDir('goTool'), 'rev-parse', 'HEAD'));
    } finally { db.close(); }
  } finally { m.cleanup(); }
});

test('a legacy-schema database plans a full extraction instead of crashing', () => {
  const m = makeMetarepo(fixtures);
  try {
    fs.mkdirSync(path.join(m.root, 'code_graph'), { recursive: true });
    const legacy = new DatabaseSync(path.join(m.root, 'code_graph', 'code_graph.sqlite'));
    legacy.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY); CREATE TABLE edges (id INTEGER PRIMARY KEY)');
    legacy.close();

    const plan = run(m.root, 'cg-refresh.js', ['--dry-run']);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /Full extraction \(schema unknown/);

    const scoped = run(m.root, 'cg-extract.js', ['--refresh', '--repo', 'goTool']);
    assert.notEqual(scoped.status, 0);
    assert.match(scoped.stderr, /run a full extraction/);
  } finally { m.cleanup(); }
});

test('a change to an extraction-affecting config key makes repos stale; a reports-only key does not', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const cfg = path.join(m.root, 'code-graph.config.json');

    fs.writeFileSync(cfg, JSON.stringify({ knownGaps: { repos: [], languages: [], mechanisms: ['note'] } }));
    assert.match(run(m.root, 'cg-refresh.js', ['--dry-run']).stdout, /Graph is up to date/);

    fs.writeFileSync(cfg, JSON.stringify({ exclude: ['somethingNew'] }));
    const plan = run(m.root, 'cg-refresh.js', ['--dry-run']);
    for (const n of NAMES) assert.match(plan.stdout, new RegExp(`\\b${n}\\b`));
  } finally { m.cleanup(); }
});

test('adding a repo to the registry does not make the other repos stale', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const reg = path.join(m.root, 'specs', 'repos.json');
    const data = JSON.parse(fs.readFileSync(reg, 'utf8'));
    data.repositories.push({ name: 'notCloned', cloneUrl: 'git@example.com:org/notCloned.git', localPath: 'code/notCloned' });
    fs.writeFileSync(reg, JSON.stringify(data));
    assert.match(run(m.root, 'cg-refresh.js', ['--dry-run']).stdout, /Graph is up to date/);
  } finally { m.cleanup(); }
});

test('nodes carry nullable coverage columns for an optional local pass', () => {
  const m = makeMetarepo(fixtures);
  try {
    fullRun(m.root);
    const db = openGraph(m.root);
    const cols = db.prepare("SELECT name FROM pragma_table_info('nodes')").all().map(c => c.name);
    assert.ok(cols.includes('is_tested') && cols.includes('test_coverage_pct'));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM nodes WHERE is_tested IS NOT NULL').get().n, 0);
    db.close();
  } finally { m.cleanup(); }
});

test('a language extractor edit makes only repos of that language stale', () => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const engine = path.resolve(__dirname, '..');
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-engine-copy-'));
  try {
    fs.cpSync(engine, copy, { recursive: true, filter: s => !s.includes('node_modules') && !s.includes(`${path.sep}tests`) });
    const hashes = () => JSON.parse(spawnSync(process.execPath, ['-e', `
      const { engineHash } = require(${JSON.stringify(path.join(copy, 'lib', 'engine-hash.js'))});
      console.log(JSON.stringify({ go: engineHash('x', ['go']), ts: engineHash('x', ['ts']), kotlin: engineHash('x', ['kotlin']), none: engineHash('x', []) }));`],
      { encoding: 'utf8', env: { ...process.env, CG_ROOT: copy } }).stdout);
    const before = hashes();
    fs.appendFileSync(path.join(copy, 'lib', 'lang-go.js'), '\n// edit\n');
    const goEdit = hashes();
    assert.notEqual(goEdit.go, before.go);
    assert.equal(goEdit.ts, before.ts);
    assert.equal(goEdit.kotlin, before.kotlin);
    assert.equal(goEdit.none, before.none);
    fs.appendFileSync(path.join(copy, 'lib', 'native.js'), '\n// edit\n');
    const nativeEdit = hashes();
    assert.notEqual(nativeEdit.kotlin, goEdit.kotlin);
    assert.equal(nativeEdit.go, goEdit.go);
    fs.appendFileSync(path.join(copy, 'cg-extract.js'), '\n// edit\n');
    const sharedEdit = hashes();
    for (const k of Object.keys(sharedEdit)) assert.notEqual(sharedEdit[k], nativeEdit[k], k);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});
