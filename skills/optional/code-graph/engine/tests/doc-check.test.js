'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validate } = require('../lib/validate-config');
const { versionAgrees } = require('../lib/doc-checks');
const { makeMetarepo, commit, run } = require('./helpers');

const shop = {
  language: 'ts',
  files: {
    'package.json': JSON.stringify({ name: 'shop', scripts: { build: 'tsc' }, dependencies: { express: '^4.18.2', pg: '8.11.0' } }),
    '.gitignore': 'dist/\n',
    'Makefile': 'lint: deps\n\teslint .\ndeps:\n',
    'docs/ROADMAP.md': 'redis is planned\n',
    'src/lib/git.ts': 'export const x = process.env.SHOP_REGION;\n',
    'config/app.yaml': 'server:\n  port: 8080 # default\n  apiKey: abc123\ncache:\n  timeout: 5\nhttp:\n  timeout: 9\n',
    'db/001.sql': 'CREATE TABLE IF NOT EXISTS public.orders (\n  id SERIAL PRIMARY KEY,\n  total NUMERIC(10, 2) NOT NULL\n);\nCREATE TABLE legacy (id INT);\nDROP TABLE legacy;\nDROP TABLE IF EXISTS carts;\nCREATE TABLE carts (id INT);\n',
    'src/orders.ts': `import { Controller, Get } from '@nestjs/common';

@Controller('orders')
export class OrdersController {
  @Get('list')
  list(): string { return 'x'; }
}
`,
  },
};

// facts: [type, claim, expected result]; each becomes one line of the document, which is also its quote.
function setup(facts, { repos = { shop }, manifest, extra = {} } = {}) {
  const m = makeMetarepo(repos, { docCheck: { documents: ['docs'] } });
  const lines = facts.map(([type, claim], i) => `Line ${i} about ${type} ${JSON.stringify(claim)}.`);
  const doc = path.join(m.root, 'docs', 'guide.md');
  fs.mkdirSync(path.dirname(doc), { recursive: true });
  fs.writeFileSync(doc, lines.join('\n'));
  if (manifest) fs.writeFileSync(path.join(m.root, 'specs', 'analysis-manifest.json'), JSON.stringify(manifest));
  const factsFile = path.join(m.root, 'doc_check', 'facts', 'guide.json');
  const write = list => {
    fs.mkdirSync(path.dirname(factsFile), { recursive: true });
    fs.writeFileSync(factsFile, JSON.stringify({
      document: 'docs/guide.md', contentHash: crypto.createHash('sha256').update(fs.readFileSync(doc)).digest('hex'), extractedBy: 'test', facts: list,
    }));
  };
  write(facts.map(([type, claim, , over], i) => ({ quote: lines[i], tense: 'current', type, repo: 'shop', claim, ...over })));
  const cli = (...args) => run(m.root, 'cg-doc-check.js', args);
  const results = () => JSON.parse(fs.readFileSync(path.join(m.root, 'doc_check', 'results.json'), 'utf8'));
  const lists = () => fs.readFileSync(path.join(m.root, 'doc_check', 'review-lists.md'), 'utf8');
  return { m, doc, write, cli, results, lists, ...extra };
}

function assertVerdicts(facts, opts, before = () => {}) {
  const s = setup(facts, opts);
  try {
    before(s);
    const r = s.cli('check');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = s.results();
    assert.deepEqual(out.rejected, []);
    const got = out.documents[0].facts;
    facts.forEach(([type, claim, want], i) => {
      const f = got.find(x => x.quote.startsWith(`Line ${i} `));
      assert.equal(f.result, want, `${type} ${JSON.stringify(claim)}: ${f.reason} ${f.evidence}`);
    });
  } finally { s.m.cleanup(); }
}

test('files and commands: complete searches contradict, incomplete ones do not', () => assertVerdicts([
  ['file', { path: 'src/lib/git.ts' }, 'confirmed'],
  ['file', { path: 'lib/git.ts' }, 'confirmed'],
  ['file', { path: 'src/lib/' }, 'confirmed'],
  ['file', { path: 'scripts/deploy.sh' }, 'contradicted'],
  ['file', { path: 'ROADMAP.md' }, 'not-found'],
  ['file', { path: 'dist/app.js' }, 'not-found'],
  ['file', { path: 'config/<env>.yaml' }, 'not-checkable'],
  ['file', { path: '/etc/hosts' }, 'not-checkable'],
  ['command', { command: 'npm run build' }, 'confirmed'],
  ['command', { command: 'npm run seed' }, 'contradicted'],
  ['command', { command: 'yarn tsc' }, 'not-found'],
  ['command', { command: 'npm install' }, 'not-checkable'],
  ['command', { command: 'make lint' }, 'confirmed'],
  ['command', { command: 'make release' }, 'contradicted'],
  ['command', { command: './scripts/run.sh --fast' }, 'contradicted'],
  ['command', { command: 'docker compose up' }, 'not-checkable'],
]));

test('technology, settings, tables and columns', () => assertVerdicts([
  ['technology', { package: 'express' }, 'confirmed'],
  ['technology', { package: 'express', version: '4' }, 'confirmed'],
  ['technology', { package: 'express', version: '3.x' }, 'contradicted'],
  ['technology', { package: 'express', version: '4.19' }, 'not-found'],
  ['technology', { package: 'redis' }, 'contradicted'],
  ['setting', { key: 'server.port', value: '8080' }, 'confirmed'],
  ['setting', { key: 'port', value: '9090' }, 'contradicted'],
  ['setting', { key: 'timeout', value: '30' }, 'not-found'],
  ['setting', { key: 'SHOP_REGION' }, 'confirmed'],
  ['setting', { key: 'SHOP_REGION', value: 'eu' }, 'not-found'],
  ['setting', { key: 'SHOP_CURRENCY' }, 'contradicted'],
  ['table', { name: 'orders' }, 'confirmed'],
  ['table', { name: 'legacy' }, 'not-found'],
  ['table', { name: 'carts' }, 'confirmed'],
  ['table', { name: 'invoices' }, 'contradicted'],
  ['column', { table: 'orders', name: 'total' }, 'confirmed'],
  ['column', { table: 'orders', name: 'vat_rate' }, 'contradicted'],
]));

test('plans, unlinked facts, unknown repositories and opinions never contradict', () => assertVerdicts([
  ['file', { path: 'src/new.ts' }, 'contradicted'],
  ['file', { path: 'src/new.ts' }, 'plan-or-history', { tense: 'plan' }],
  ['file', { path: 'src/new.ts' }, 'plan-or-history', { tense: 'history' }],
  ['file', { path: 'src/new.ts' }, 'not-found', { repo: null }],
  ['file', { path: 'src/new.ts' }, 'not-found', { repo: 'elsewhere' }],
  ['behaviour', {}, 'not-checkable'],
]));

test('endpoints and links use the code graph, and a missing link is not a contradiction', () => {
  const facts = [
    ['endpoint', { method: 'GET', path: '/orders/list' }, 'confirmed'],
    ['endpoint', { method: 'DELETE', path: '/orders/list' }, 'contradicted'],
    ['endpoint', { method: 'GET', path: '/api/v1/orders/list' }, 'not-found'],
    ['endpoint', { method: 'GET', path: '/refunds' }, 'contradicted'],
    ['dependency', { to: 'billing' }, 'not-found'],
  ];
  assertVerdicts(facts, {}, s => { const r = run(s.m.root, 'cg-extract.js'); assert.equal(r.status, 0, r.stderr); });
  // Without a graph, or with a graph of an older commit, absence proves nothing.
  assertVerdicts(facts.map(([t, c]) => [t, c, 'not-found']), {});
  assertVerdicts([facts[0], [...facts[1].slice(0, 2), 'not-found'], [...facts[3].slice(0, 2), 'not-found']], {}, s => {
    run(s.m.root, 'cg-extract.js');
    commit(s.m.repoDir('shop'), { 'src/b.ts': 'export const b = 1;\n' });
  });
});

test('a route with a prefix from a setting, and links other than HTTP, confirm a fact', () => {
  assertVerdicts([
    ['endpoint', { method: 'PUT', path: '/internal/stock/{id}' }, 'confirmed'],
    ['endpoint', { method: 'PUT', path: '/stocks/{id}' }, 'contradicted'],
    ['dependency', { to: 'audit', via: 'queue' }, 'confirmed'],
    ['dependency', { to: 'audit', via: 'grpc' }, 'not-found'],
  ], { repos: { shop, audit: { language: 'ts', files: { 'a.ts': "import { Kafka } from 'kafkajs';\nexport async function listen() { const c = new Kafka({} as any).consumer({ groupId: 'a' }); await c.subscribe({ topic: 'stock.saved' }); }\n" } } } }, s => {
    commit(s.m.repoDir('shop'), {
      'src/stock.ts': "import express from 'express';\nimport { Kafka } from 'kafkajs';\nconst app = express();\napp.use(process.env.BASE_PATH!, router());\nfunction router() { const r = express.Router(); r.put('/stock/:id', save); return r; }\nfunction save(q: any, s: any) { new Kafka({} as any).producer().send({ topic: 'stock.saved', messages: [] }); }\n",
    });
    for (const x of ['cg-extract.js', 'cg-cross-repo.js']) { const r = run(s.m.root, x); assert.equal(r.status, 0, r.stderr); }
  });
});

test('a made-up quote and an incomplete claim are rejected', () => {
  const s = setup([['file', { path: 'src/orders.ts' }]]);
  try {
    s.write([
      { quote: 'never written', tense: 'current', type: 'file', repo: 'shop', claim: { path: 'a' } },
      { quote: 'Line 0', tense: 'current', type: 'table', repo: 'shop', claim: {} },
    ]);
    s.cli('check');
    assert.deepEqual(s.results().rejected.map(r => r.reason), ['the quote is not in the document', 'claim is missing name for type table']);
    s.write([{ quote: 'Line 0', tense: 'current', type: 'file', repo: 'shop', claim: { path: 'a' }, verdict: 'confirmed' }]);
    s.cli('check');
    assert.match(s.results().rejected[0].reason, /unknown key/, 'a model cannot supply a verdict');
  } finally { s.m.cleanup(); }
});

test('pending lists new and changed documents, and stale facts are not used', () => {
  const s = setup([['file', { path: 'src/orders.ts' }]]);
  try {
    assert.deepEqual(JSON.parse(s.cli('pending').stdout), []);
    fs.appendFileSync(s.doc, '\nchanged');
    fs.writeFileSync(path.join(s.m.root, 'docs', 'new.md'), 'hello');
    const todo = JSON.parse(s.cli('pending').stdout);
    assert.deepEqual(todo.map(t => [t.document, t.reason]), [['docs/guide.md', 'document changed'], ['docs/new.md', 'new']]);
    assert.equal(todo[0].factsFile, 'doc_check/facts/guide.json');
    s.cli('check');
    assert.equal(s.results().documents.length, 0);
    assert.equal(s.results().pending.length, 2);
  } finally { s.m.cleanup(); }
});

test('answers survive a new run, only a person can dismiss a flag, and score keeps them apart', () => {
  const s = setup([['file', { path: 'a/missing.ts' }], ['file', { path: 'src/orders.ts' }]]);
  try {
    s.cli('check');
    const [bad, good] = ['contradicted', 'confirmed'].map(r => s.results().documents[0].facts.find(f => f.result === r).id);
    assert.equal(s.cli('review', '--fact', bad, '--answer', 'false-alarm', '--by', 'ai:model').status, 0);
    s.cli('check');
    assert.equal(s.results().documents[0].status, 'contradicts-code', 'an AI answer does not remove the flag');
    assert.equal(s.cli('review', '--fact', bad, '--answer', 'false-alarm', '--by', 'human:sam').status, 0);
    s.cli('check');
    assert.equal(s.results().documents[0].status, 'matches-code');
    assert.notEqual(s.cli('review', '--fact', bad, '--answer', 'correct', '--by', 'ai:model').status, 0, 'an AI cannot replace a person');
    assert.notEqual(s.cli('review', '--fact', good, '--answer', 'archive', '--by', 'human:sam').status, 0);
    s.cli('review', '--fact', good, '--answer', 'correct', '--by', 'ai:model');
    const score = JSON.parse(s.cli('score').stdout);
    assert.equal(score.human.contradicted.precision, '0%');
    assert.equal(score.human.confirmed.precision, 'n/a');
    assert.equal(score.ai.confirmed.precision, '100%');
    // The verdict changes, so the old answer no longer applies.
    commit(s.m.repoDir('shop'), { 'a/missing.ts': 'export {};\n' });
    s.cli('check');
    const now = s.results().documents[0].facts.find(f => f.id === bad);
    assert.equal(now.result, 'confirmed');
    assert.equal(now.answer, undefined);
    assert.equal(s.cli('sample', '--per', '5').status, 0);
  } finally { s.m.cleanup(); }
});

test('the manifest gets a status that matches its schema, and lists hide secrets', () => {
  const manifest = { toolboxVersion: '3.5.0', artifacts: {}, lastAnalysis: { date: '2026-12-31', docs: {
    'https://wiki.example.com/1': { version: 1, lastFetchedDate: '2026-12-31', localPath: 'docs/guide.md', title: 'Guide' },
    'https://wiki.example.com/2': { lastFetchedDate: '2026-12-01', status: 'access-gap', gapRecordedDate: '2026-12-01', title: 'Locked' },
  } } };
  const s = setup([['file', { path: 'a/missing.ts' }], ['setting', { key: 'server.apiKey', value: 'other' }]], { manifest });
  try {
    s.cli('check');
    const docs = JSON.parse(fs.readFileSync(path.join(s.m.root, 'specs', 'analysis-manifest.json'), 'utf8')).lastAnalysis.docs;
    const entry = docs['https://wiki.example.com/1'];
    assert.equal(entry.codeCheck.accuracy, 'outdated');
    const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'specs', 'analysis-manifest-schema.json'), 'utf8'));
    assert.deepEqual(validate(entry, schema.properties.lastAnalysis.properties.docs.additionalProperties), []);
    assert.match(s.lists(), /\[Guide\]\(https:\/\/wiki\.example\.com\/1\)/);
    assert.match(s.lists(), /Locked \| no access since 2026-12-01/);
    assert.doesNotMatch(s.lists() + JSON.stringify(s.results()), /abc123/);
  } finally { s.m.cleanup(); }
});

test('versions are compared only as precisely as the document states them', () => {
  for (const [doc, declared, want] of [['4', '^4.18.2', true], ['5', '^4.18.2', false], ['4.19', '^4.18.2', null], ['4.17', '4.18.2', false], ['4.18.2', '4.18', null],
    ['0.3', '^0.2.1', false], ['2', '>=1.0', null], ['2', 'latest', null], ['v1.2', 'v1.2.9', true], ['2.31', '==2.31.0', true], ['1', '1 || 2', null]]) {
    assert.equal(versionAgrees(doc, declared), want, `${doc} against ${declared}`);
  }
});
