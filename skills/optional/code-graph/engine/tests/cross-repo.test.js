'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMetarepo, run, openGraph } = require('./helpers');
const fixtures = require('./fixtures');

let m;
test.before(() => {
  m = makeMetarepo(fixtures);
  const r = run(m.root, 'cg-extract.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
});
test.after(() => m.cleanup());

function crossState() {
  const db = openGraph(m.root);
  try {
    return {
      deps: db.prepare('SELECT from_repo, to_repo, via_package, file_count, kind FROM cross_repo_dependencies ORDER BY 1,2,3').all(),
      edges: db.prepare('SELECT COUNT(*) n FROM edges').get().n,
      mech: db.prepare('SELECT COUNT(*) n FROM mechanism_edges').get().n,
    };
  } finally { db.close(); }
}

test('package imports correlate to the repo that publishes the package', () => {
  const r = run(m.root, 'cg-cross-repo.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const dep = crossState().deps.find(d => d.via_package === '@acme/api');
  assert.ok(dep, 'no dependency row for @acme/api');
  assert.equal(dep.from_repo, 'tsClient');
  assert.equal(dep.to_repo, 'tsApi');
  assert.ok(dep.file_count >= 1);
});

test('the cross-repo pass is idempotent', () => {
  run(m.root, 'cg-cross-repo.js');
  const first = crossState();
  const r = run(m.root, 'cg-cross-repo.js');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(crossState(), first);
});

test('the scorecard is written to stats.json with named gaps', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const stats = JSON.parse(fs.readFileSync(path.join(m.root, 'code_graph', 'stats.json'), 'utf8'));
  assert.match(stats.coverageScorecard.repoCoverage, /^\d+\/\d+ \(\d+%\)$/);
  assert.match(stats.coverageScorecard.languageCoverage, /^\d+\/\d+ \(\d+%\)$/);
  assert.ok(Array.isArray(stats.coverageScorecard.gaps));
});

test('mechanisms present in the repos but not extracted show up as named gaps', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { makeMetarepo } = require('./helpers');
  const mm = makeMetarepo({
    ...fixtures,
    protoSvc: {
      language: 'ts',
      files: {
        'api/orders.proto': 'syntax = "proto3";\nservice Orders {\n  rpc Get (Req) returns (Res);\n}\n',
        'src/q.ts': "import { Kafka } from 'kafkajs';\nexport function connect(): unknown { return new Kafka({ brokers: [] }); }\n",
      },
    },
  });
  try {
    assert.equal(run(mm.root, 'cg-extract.js').status, 0);
    assert.equal(run(mm.root, 'cg-cross-repo.js').status, 0);
    const stats = JSON.parse(fs.readFileSync(path.join(mm.root, 'code_graph', 'stats.json'), 'utf8'));
    const sc = stats.coverageScorecard;
    assert.ok(sc.gaps.some(g => /^grpc: evidence in protoSvc/.test(g)), sc.gaps.join('\n'));
    const [done, total] = sc.crossRepoMechanismCoverage.split(' ')[0].split('/').map(Number);
    assert.ok(done < total, `coverage should be below 100%: ${sc.crossRepoMechanismCoverage}`);
  } finally { mm.cleanup(); }
});
