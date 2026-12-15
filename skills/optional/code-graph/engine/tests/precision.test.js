'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeMetarepo, run } = require('./helpers');
const fixtures = require('./fixtures');

test('precision sample: draw is seeded and reproducible, score writes per-tier precision', () => {
  const m = makeMetarepo(fixtures);
  try {
    assert.equal(run(m.root, 'cg-extract.js').status, 0);
    const samplePath = path.join(m.root, 'code_graph', 'precision-sample.json');

    assert.equal(run(m.root, 'cg-precision-sample.js', ['draw', '--per-stratum', '3', '--seed', '7']).status, 0);
    const first = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
    assert.ok(first.items.length > 0);
    assert.ok(first.items.every(i => i.verdict === null));
    assert.ok(first.items.every(i => i.language !== 'other'), 'every sampled edge has a known language');
    assert.ok(first.items.some(i => i.language === 'ruby'), 'ruby edges are sampled as ruby');

    run(m.root, 'cg-precision-sample.js', ['draw', '--per-stratum', '3', '--seed', '7']);
    const second = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
    assert.deepEqual(second.items.map(i => i.edgeId ?? i.call_site ?? i), first.items.map(i => i.edgeId ?? i.call_site ?? i));

    const pending = run(m.root, 'cg-precision-sample.js', ['score']);
    assert.notEqual(pending.status, 0, 'scoring with unreviewed items must fail');

    first.items.forEach((i, n) => { i.verdict = n % 5 === 0 ? 'incorrect' : 'correct'; });
    fs.writeFileSync(samplePath, JSON.stringify(first));
    const scored = run(m.root, 'cg-precision-sample.js', ['score']);
    assert.equal(scored.status, 0, scored.stderr + scored.stdout);

    const stats = JSON.parse(fs.readFileSync(path.join(m.root, 'code_graph', 'stats.json'), 'utf8'));
    const p = stats.edgePrecisionSample;
    assert.equal(p.overall.n, first.items.length);
    assert.ok(p.byTier.high, 'per-tier precision missing');
    assert.match(p.overall.precision, /^\d+%$/);
  } finally { m.cleanup(); }
});
