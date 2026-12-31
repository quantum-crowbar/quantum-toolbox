'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeMetarepo, run, openGraph, writeFiles } = require('./helpers');

const REPO = {
  language: 'ts',
  files: {
    'package.json': JSON.stringify({ name: 'app' }),
    'src/a.ts': `export function go(x: any): void {
  x.frobnicate();
}

export class G {
  @Subscribe('topic')
  handle(): void {}
}

// two owners, so the engine cannot tell which one x.frobnicate() reaches
export class P { frobnicate(): void {} }
export class Q { frobnicate(): void {} }
`,
  },
};

function extract(m, args = []) {
  const r = run(m.root, 'cg-extract.js', args);
  assert.equal(r.status, 0, r.stderr);
  return r;
}

test('frameworkAllowlist moves a call from type-alias to external-package', () => {
  const plain = makeMetarepo({ app: REPO });
  const configured = makeMetarepo({ app: REPO }, { frameworkAllowlist: { ts: ['frobnicate'] } });
  try {
    const reason = m => {
      extract(m);
      const db = openGraph(m.root);
      try { return db.prepare("SELECT reason r FROM unresolved_calls WHERE callee_text LIKE '%frobnicate%'").get().r; } finally { db.close(); }
    };
    assert.equal(reason(plain), 'type-alias');
    assert.equal(reason(configured), 'external-package');
  } finally { plain.cleanup(); configured.cleanup(); }
});

test('entryDecorators marks decorated methods as entry points', () => {
  const plain = makeMetarepo({ app: REPO });
  const configured = makeMetarepo({ app: REPO }, { entryDecorators: ['Subscribe'] });
  try {
    const entry = m => {
      extract(m);
      const db = openGraph(m.root);
      try { return db.prepare("SELECT is_entry_point e FROM nodes WHERE name = 'handle'").get().e; } finally { db.close(); }
    };
    assert.equal(entry(plain), 0);
    assert.equal(entry(configured), 1);
  } finally { plain.cleanup(); configured.cleanup(); }
});

test('packageScopeMap links an import to a repo whose package.json name does not identify it', () => {
  const repos = {
    libRepo: { language: 'ts', files: { 'package.json': JSON.stringify({ name: 'lib-internal' }), 'src/l.ts': 'export function l(): number { return 1; }\n' } },
    consumerRepo: { language: 'ts', files: { 'package.json': JSON.stringify({ name: 'consumer' }), 'src/c.ts': "import { l } from '@scope/shared';\nexport function c(): number { return l(); }\n" } },
  };
  const m = makeMetarepo(repos, { packageScopeMap: { '@scope/shared': 'libRepo' } });
  try {
    extract(m);
    assert.equal(run(m.root, 'cg-cross-repo.js').status, 0);
    const db = openGraph(m.root);
    try {
      const d = db.prepare("SELECT from_repo f, to_repo t FROM cross_repo_dependencies WHERE via_package = '@scope/shared'").get();
      assert.deepEqual([d.f, d.t], ['consumerRepo', 'libRepo']);
    } finally { db.close(); }
  } finally { m.cleanup(); }
});

test('localPasses run after the cross-repo pass, without a shell, and a failure fails the refresh', () => {
  const ok = makeMetarepo({ app: REPO }, {
    localPasses: [{ name: 'marker', command: process.execPath, args: ['-e', "require('fs').writeFileSync('pass-ran.txt', 'x')"], reason: 'test' }],
  });
  const bad = makeMetarepo({ app: REPO }, { localPasses: [{ name: 'boom', command: process.execPath, args: ['-e', 'process.exit(3)'] }] });
  try {
    const r = run(ok.root, 'cg-refresh.js');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(ok.root, 'pass-ran.txt')), 'local pass did not run');
    assert.match(r.stderr, /declared local pass: marker \(test\)/);

    const f = run(bad.root, 'cg-refresh.js');
    assert.notEqual(f.status, 0);
    assert.match(f.stderr, /local pass "boom" failed/);
  } finally { ok.cleanup(); bad.cleanup(); }
});

test('structure notice: warns about forks, unknown config keys and legacy databases; never blocks', () => {
  const m = makeMetarepo({ app: REPO }, { notASlot: 1, exclude: 'oops' });
  try {
    writeFiles(m.root, { 'scripts/cg-extract.js': '// local fork\n', 'code_graph/consumers.sqlite': '' });
    const r = extract(m);
    assert.match(r.stderr, /code-graph structure notice/);
    assert.match(r.stderr, /local code-graph scripts found/);
    assert.match(r.stderr, /notASlot: unknown key/);
    assert.match(r.stderr, /exclude: expected array/);
    assert.match(r.stderr, /legacy database code_graph\/consumers\.sqlite/);
    assert.match(r.stderr, /reusable across metarepos/);
  } finally { m.cleanup(); }
});

test('structure notice: silent when clean and with --quiet', () => {
  const clean = makeMetarepo({ app: REPO });
  const noisy = makeMetarepo({ app: REPO }, { notASlot: 1 });
  try {
    assert.doesNotMatch(extract(clean).stderr, /structure notice/);
    assert.doesNotMatch(extract(noisy, ['--quiet']).stderr, /structure notice/);
    assert.match(extract(noisy).stderr, /structure notice/);
  } finally { clean.cleanup(); noisy.cleanup(); }
});

test('a missing config file is reported, not fatal', () => {
  const m = makeMetarepo({ app: REPO });
  try {
    fs.rmSync(path.join(m.root, 'code-graph.config.json'));
    const r = extract(m);
    assert.match(r.stderr, /no code-graph\.config\.json/);
  } finally { m.cleanup(); }
});
