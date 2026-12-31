'use strict';
// Which function a TypeScript / JavaScript call reaches: imports of every shape, scopes, top-level code, and what must not be linked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMetarepo, run, openGraph } = require('./helpers');

const files = {
  'package.json': JSON.stringify({ name: 'mono', dependencies: { kafkajs: '1' } }),
  'tsconfig.json': '{\n  // comment\n  "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["src/lib/*"], }, },\n}\n',
  // CommonJS: renamed export, destructured rename, whole module, object member
  'lib/util.js': `function detect() {}
function load() {}
const reg = { has: () => 1 };
module.exports = { detectPresence: detect, load, reg, dirOf: name => name };
`,
  'bin/cli.js': `#!/usr/bin/env node
const { detectPresence: probe, reg } = require('../lib/util');
const util = require('../lib/util');
function main() { probe(); util.load(); util.dirOf('a'); reg.has(1); }
main();
`,
  // path alias, barrel, workspace package, default export
  'src/lib/math.ts': 'export function add(a: number) { return a; }\nexport default function area() { return 1; }\n',
  'src/index.ts': "export { add as plus } from './lib/math';\nexport * from './lib/shapes';\n",
  'src/lib/shapes.ts': 'export const square = () => 4;\nexport class Box { size() { return 1; } }\nexport class Crate extends Box { constructor() { super(); } }\n',
  'packages/tools/package.json': JSON.stringify({ name: '@mono/tools', main: 'dist/index.js' }),
  'packages/tools/src/index.ts': 'export function hammer() {}\n',
  'src/use.ts': `import { add } from '@lib/math';
import area from '@lib/math';
import { plus, square, Box } from './index';
import { hammer } from '@mono/tools';
export function useAll() { add(1); area(); plus(2); square(); hammer(); new Box().size(); }
`,
  // scopes: a parameter and a nested function hide the outer function with the same name
  'src/scopes.ts': `export function run() {}
export function outer() {
  function walk() { helper(); }
  walk();
}
function helper() {}
export function other(run: () => void, db: any) {
  run();
  db.prepare('x').run();
  (function walk(n: number) { if (n) walk(n - 1); })(3);
}
`,
  'src/callbacks.ts': `function onDone() {}
function unused() {}
export function start(bus: any) { bus.on('done', onDone); }
start(null);
`,
  // a module made by a function, returned as an object
  'src/gateway.ts': `const Gateway = () => ({
  fetchCart(id: string) { return id; },
});
export function make() { const api = { ping() {} }; return api; }
export default Gateway();
`,
  'src/page.ts': `import Cart from './gateway';
import { make } from './gateway';
export function page() { Cart.fetchCart('1'); make().ping(); Cart.missing(); }
`,
};

let m, edges, dead, stats;
test.before(() => {
  m = makeMetarepo({ mono: { language: 'ts', files } });
  const r = run(m.root, 'cg-extract.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const db = openGraph(m.root);
  edges = db.prepare(`SELECT a.qualified_name f, a.type ft, a.file_path ff, b.qualified_name t, b.file_path tf, b.location tl, e.resolution how, e.call_site s
    FROM edges e JOIN nodes a ON a.id = e.from_node JOIN nodes b ON b.id = e.to_node`).all();
  dead = db.prepare('SELECT qualified_name q FROM nodes WHERE is_dead_code = 1').all().map(r2 => r2.q);
  db.close();
  stats = JSON.parse(require('node:fs').readFileSync(require('node:path').join(m.root, 'code_graph', 'stats.json'), 'utf8'));
});
test.after(() => m && m.cleanup());

const link = (from, to, file) => edges.filter(e => e.f === from && e.t === to && (!file || e.tf === file));

test('require() is read as an import, with renames on both sides', () => {
  assert.equal(link('main', 'detect', 'lib/util.js')[0].how, 'import');
  assert.equal(link('main', 'load', 'lib/util.js').length, 1);
  assert.equal(link('main', 'dirOf', 'lib/util.js').length, 1);
  assert.equal(link('main', 'reg.has', 'lib/util.js').length, 1);
});

test('path aliases, barrels, default exports and workspace packages resolve', () => {
  assert.equal(link('useAll', 'add', 'src/lib/math.ts').length, 2); // add and its alias plus
  assert.equal(link('useAll', 'area').length, 1);
  assert.equal(link('useAll', 'square').length, 1);
  assert.equal(link('useAll', 'hammer', 'packages/tools/src/index.ts').length, 1);
  assert.equal(link('useAll', 'Box.size')[0].how, 'receiver-type');
});

test('members of an object that a function returns resolve', () => {
  assert.equal(link('page', 'fetchCart', 'src/gateway.ts').length + link('page', 'Gateway.fetchCart', 'src/gateway.ts').length, 1);
  assert.deepEqual([...new Set(edges.filter(e => e.f === 'page').map(e => e.how))], ['import']);
  assert.equal(edges.filter(e => e.f === 'page').length, 3);
});

test('a class without a constructor still has a target for new and super', () => {
  assert.equal(link('useAll', 'Box.constructor').length, 1);
  assert.equal(link('Crate.constructor', 'Box.constructor').length, 1);
});

test('code outside any function calls from a module node', () => {
  const e = link('bin/cli.js', 'main')[0];
  assert.equal(e.ft, 'module');
  assert.ok(!dead.includes('main') && !dead.includes('start'));
  assert.ok(!dead.includes('bin/cli.js'));
});

test('a local name hides the function, and obj.run() is not a free function called run', () => {
  assert.equal(edges.filter(e => e.t === 'run').length, 0);
});

test('named function expressions are their own target', () => {
  const inner = edges.filter(e => e.t === 'walk' && e.ff === 'src/scopes.ts');
  assert.deepEqual(inner.map(e => [e.f, e.tl]).sort(), [['other', 'src/scopes.ts:10'], ['outer', 'src/scopes.ts:3'], ['walk', 'src/scopes.ts:10']]);
});

test('a call inside a nested function is counted once, for the nested function', () => {
  assert.deepEqual(edges.filter(e => e.t === 'helper').map(e => e.f), ['walk']);
});

test('a function passed as a callback is not dead, one never mentioned is', () => {
  assert.ok(!dead.includes('onDone'));
  assert.ok(dead.includes('unused'));
});

test('library calls are counted apart from calls without a target', () => {
  const c = stats.callCoverage.overall;
  assert.ok(c.library >= 2, JSON.stringify(c));  // bus.on, db.prepare().run
  assert.equal(c.dynamic, 1);                     // the run parameter
  assert.match(c.ownCallCoverage, /^\d+%$/);
});
