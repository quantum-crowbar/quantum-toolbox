'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const IDS = ['ts', 'java', 'kotlin', 'swift', 'go', 'ruby', 'objc', 'python'];

for (const id of IDS) {
  test(`lib/lang-${id}.js exports the language interface`, () => {
    const lang = require(path.join('..', 'lib', `lang-${id}.js`));
    assert.equal(lang.id, id);
    assert.ok(Array.isArray(lang.EXTS) && lang.EXTS.length > 0 && lang.EXTS.every(e => e.startsWith('.')));
    assert.ok(Array.isArray(lang.EXCLUDE_SUFFIXES));
    assert.equal(typeof lang.process, 'function');
  });
}

test('every language is wired into the engine hash', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'engine-hash.js'), 'utf8');
  for (const id of IDS) assert.match(source, new RegExp(`lang-${id}\\.js`), id);
});
