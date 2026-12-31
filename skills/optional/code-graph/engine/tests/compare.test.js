'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { makeMetarepo, commit, run } = require('./helpers');

test('the comparison names lost and new call edges, link shares, and works on a graph of schema 1', () => {
  const m = makeMetarepo({
    a: { language: 'ts', files: { 'x.ts': "import axios from 'axios';\nfunction one() { return two(); }\nfunction two() { return 1; }\nexport const f = () => { one(); return axios.get('http://b/orders/open'); };\nexport const g = () => axios.get(process.env.GONE_URL!);\n" } },
    b: { language: 'ts', files: { 'y.ts': "import express from 'express';\nconst app = express();\napp.get('/orders/open', list);\nfunction list() {}\n" } },
    lib: { language: 'ts', files: { 'z.ts': 'export function z() { return 1; }\n' } },
  });
  try {
    const build = () => { for (const s of ['cg-extract.js', 'cg-cross-repo.js']) { const r = run(m.root, s); assert.equal(r.status, 0, r.stderr); } };
    build();
    const old = path.join(m.root, 'old.sqlite');
    fs.copyFileSync(path.join(m.root, 'code_graph', 'code_graph.sqlite'), old);
    const db = new DatabaseSync(old);
    db.exec('DROP VIEW http_calls; DROP TABLE offers_uses;');
    db.close();
    commit(m.repoDir('a'), { 'x.ts': "import axios from 'axios';\nfunction one() { return 2; }\nfunction two() { return one(); }\nexport const f = () => { two(); return axios.get('http://b/orders/open'); };\nexport const g = () => axios.get(process.env.GONE_URL!);\n" });
    build();
    const r = run(m.root, 'cg-compare.js', ['--old', old]);
    assert.equal(r.status, 0, r.stderr);
    const page = fs.readFileSync(path.join(m.root, 'code_graph', 'comparison.md'), 'utf8');
    const part = t => page.slice(page.indexOf(`## ${t}`)).split('\n## ')[0];
    assert.match(part('Call edges that are gone'), /2 of 2[\s\S]*a\/x\.ts:2 -> a\/x\.ts two/);
    assert.match(part('Call edges that are new'), /a\/x\.ts:3 -> a\/x\.ts one/);
    assert.match(part('Calls and messages'), /\| http \| 2 \| 50% \| 1 \(50%\) \| 0 \| 1 \| 0 \| 0 \|/);
    assert.match(part('Address not readable'), /\| a \| http \| GONE_URL \| 1 \| x\.ts:5 \|/);
    assert.match(part('Repos with code but nothing'), /`lib`/);
    assert.equal(run(m.root, 'cg-compare.js').status, 0);
    assert.notEqual(run(m.root, 'cg-compare.js', ['--old', 'nope.sqlite']).status, 0);
  } finally { m.cleanup(); }
});
