'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMetarepo, run, openGraph, snapshot } = require('./helpers');
const fixtures = require('./fixtures');

const NAMES = Object.keys(fixtures);

function extract(m) {
  const r = run(m.root, 'cg-extract.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
}

function reposWithNodes(root) {
  const db = openGraph(root);
  try { return db.prepare('SELECT DISTINCT repo FROM nodes').all().map(r => r.repo).sort(); } finally { db.close(); }
}

// The graph is the same whichever registry shape and directory layout a metarepo uses.
let baseline;
test('baseline: specs/repos.json with {repositories}', () => {
  const m = makeMetarepo(fixtures);
  try {
    extract(m);
    baseline = snapshot(m.root);
    assert.deepEqual(reposWithNodes(m.root), [...NAMES].sort());
    assert.ok(baseline.nodes.length > 0);
  } finally { m.cleanup(); }
});

for (const [label, layout] of [
  ['root repos.json with {repos} and no language field', { registry: 'root' }],
  ['root repos.json as a bare list (service_name/service_repo)', { registry: 'list' }],
  ['nested code/group/<repo> directories resolved from registry path', { registry: 'root', nested: true }],
]) {
  test(`same graph with ${label}`, () => {
    const m = makeMetarepo(fixtures, {}, layout);
    try {
      extract(m);
      const snap = snapshot(m.root);
      assert.equal(snap.nodes.length, baseline.nodes.length);
      assert.deepEqual(snap.edges, baseline.edges);
      assert.deepEqual(snap.unresolved, baseline.unresolved);
      const dry = run(m.root, 'cg-refresh.js', ['--dry-run']);
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /Graph is up to date/);
    } finally { m.cleanup(); }
  });
}

test('the config paths slot locates a registry in a non-standard place', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const m = makeMetarepo(fixtures, {}, { registry: 'root' });
  try {
    fs.mkdirSync(path.join(m.root, 'meta'));
    fs.renameSync(path.join(m.root, 'repos.json'), path.join(m.root, 'meta', 'registry.json'));
    fs.writeFileSync(path.join(m.root, 'code-graph.config.json'), JSON.stringify({ paths: { registry: 'meta/registry.json' } }));
    extract(m);
    assert.ok(reposWithNodes(m.root).length > 0);
  } finally { m.cleanup(); }
});
