'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validate } = require('../lib/validate-config');
const versions = require('../lib/toolkit-version');
const { makeMetarepo, run } = require('./helpers');
const fixtures = require('./fixtures');

const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'specs', 'analysis-manifest-schema.json'), 'utf8'));
const docEntry = schema.properties.lastAnalysis.properties.docs.additionalProperties;
const problems = entry => validate(entry, docEntry);

test('a fetched doc entry needs version and lastFetchedDate', () => {
  assert.deepEqual(problems({ version: 7, lastFetchedDate: '2026-12-15' }), []);
  assert.ok(problems({ lastFetchedDate: '2026-12-15' }).some(p => /version/.test(p.message)));
  assert.ok(problems({ version: 7 }).some(p => /lastFetchedDate/.test(p.message)));
});

test('an access-gap doc entry records the gap and may lack a version', () => {
  assert.deepEqual(problems({ status: 'access-gap', gapRecordedDate: '2026-11-30', lastFetchedDate: '2026-08-29' }), []);
  assert.ok(problems({ status: 'access-gap', gapRecordedDate: '2026-11-30' }).some(p => /lastFetchedDate/.test(p.message)));
  assert.ok(problems({ status: 'blocked', version: 1, lastFetchedDate: '2026-12-15' }).length > 0);
});

test('the version reader finds the toolkit and the code-graph skill versions in skills/manifest.yaml', () => {
  assert.match(versions.toolkitVersion, /^\d+\.\d+\.\d+/);
  assert.match(versions.skillVersion, /^\d/);
});

test('the engine writes the skill and toolkit versions into artifacts.code-graph', () => {
  const m = makeMetarepo(fixtures);
  try {
    const manifest = path.join(m.root, 'specs', 'analysis-manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({ toolboxVersion: '0.0.0', lastAnalysis: {}, artifacts: { 'code-graph': {} } }));
    assert.equal(run(m.root, 'cg-extract.js').status, 0);
    const r = run(m.root, 'cg-cross-repo.js');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const cg = JSON.parse(fs.readFileSync(manifest, 'utf8')).artifacts['code-graph'];
    assert.equal(cg.generatedWithSkillVersion, versions.skillVersion);
    assert.equal(cg.toolboxVersion, versions.toolkitVersion);
  } finally { m.cleanup(); }
});
