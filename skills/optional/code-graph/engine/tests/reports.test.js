'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeMetarepo, run } = require('./helpers');
const fixtures = require('./fixtures');

test('reports are generated from the graph and name only repos that exist', () => {
  const m = makeMetarepo(fixtures, {
    reports: { exampleRepo: 'tsApi' },
  });
  try {
    for (const script of ['cg-extract.js', 'cg-cross-repo.js', 'cg-reports.js']) {
      const r = run(m.root, script);
      assert.equal(r.status, 0, `${script}: ${r.stderr}${r.stdout}`);
    }
    const docs = path.join(m.root, 'docs', 'architecture-docs');
    const view = fs.readFileSync(path.join(docs, 'analysis', '09-code-graph.md'), 'utf8');
    assert.match(view, /Cross-repo calls: what does tsApi call/);
    for (const f of ['dead-code.md', 'entry-point-map.md', 'sre-hot-paths.md']) {
      assert.ok(fs.existsSync(path.join(docs, 'reports', f)), `${f} missing`);
    }
    // No cross-reference section unless the consumer configured one.
    assert.doesNotMatch(fs.readFileSync(path.join(docs, 'reports', 'sre-hot-paths.md'), 'utf8'), /Cross-Reference/);
  } finally { m.cleanup(); }
});

test('a configured cross-reference section is rendered', () => {
  const m = makeMetarepo(fixtures, {
    reports: { sreCrossReference: { heading: 'Cross-Reference: Reliability Gaps', intro: 'From the reliability view:', rows: [['No retries', 'single-attempt calls']], sql: ['SELECT 1;'] } },
  });
  try {
    for (const script of ['cg-extract.js', 'cg-cross-repo.js', 'cg-reports.js']) assert.equal(run(m.root, script).status, 0);
    const sre = fs.readFileSync(path.join(m.root, 'docs', 'architecture-docs', 'reports', 'sre-hot-paths.md'), 'utf8');
    assert.match(sre, /## Cross-Reference: Reliability Gaps/);
    assert.match(sre, /\| No retries \| single-attempt calls \|/);
  } finally { m.cleanup(); }
});
