'use strict';
// Infrastructure shared by every language extractor: the tree-sitter handle, source discovery, node ids, parse
// coverage and the closed unresolved-call reason enum.
const Parser = require('tree-sitter');
const path = require('node:path');
const fs = require('node:fs');
const cgConfig = require('./config');

const EXCLUDE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'compiled', 'target',
  '__generated__', 'generated', '.next', 'coverage', '.turbo',
  'assets', 'playwright-report',
  'storybook-static', '__mocks__', 'public', 'static',
  'test', 'tests', '__tests__', '.vscode', '.idea',
  // native mobile (Kotlin/Swift) build/vendor/tooling output
  'Pods', 'Carthage', 'Frameworks', 'LocalPackages', 'Tuist', 'DerivedData', 'xcuserdata',
  '.gradle', 'gradle', 'fastlane', '.build', 'buildSrc', 'captures', '.mvn',
  // Python environments and caches
  'venv', '.venv', 'site-packages', '__pycache__', '.tox', '.mypy_cache', '.eggs',
  // Go vendored dependencies
  'vendor',
  // consumer-specific excludes from code-graph.config.json
  ...cgConfig.config.exclude,
]);

const REPO_EXCLUDE_PREFIXES = {};

// Covers TS/JS + Java + Kotlin + Swift grammar node-type names for branch/loop
// constructs (names differ slightly per grammar -- union kept deliberately wide
// since a miss here only means under-counting complexity/conditionality, never
// a false positive crash).
const DECISION_TYPES = new Set([
  'if_statement', 'ternary_expression', 'for_statement', 'for_in_statement',
  'while_statement', 'do_statement', 'catch_clause', 'switch_case',
  'if_expression', 'when_expression', 'when_entry', 'guard_statement',
  'switch_statement', 'conditional_expression', 'elvis_expression',
  // Go
  'expression_case', 'type_case', 'communication_case',
]);

// ─── Unresolved-call reason taxonomy (quantum-toolbox code-graph skill, 2.1.1) ─
// Required closed enum — do not add ad hoc values here. `type-alias` is the
// default for any member call whose receiver type can't be determined; it is
// only narrowed to `external-package` when the callee name matches a known
// framework/SDK call for that language (FRAMEWORK_ALLOWLIST).
const REASON_EXTERNAL     = 'external-package';

const REASON_MISSING_REPO = 'missing-repo';

const REASON_DYNAMIC      = 'dynamic';

const REASON_TYPE_ALIAS   = 'type-alias';

// Per-language allowlist of common framework/SDK call names that will never
// resolve to an in-repo node — a match short-circuits straight to
// `external-package` instead of the generic `type-alias` bucket, keeping
// edgeResolutionCoverage honest (expected external calls shouldn't count
// the same as a real in-repo resolution gap).
const FRAMEWORK_ALLOWLIST = {
  ts: new Set([
    'then', 'catch', 'finally', 'hasOwnProperty', 'toString', 'valueOf',
    'stringify', 'parse', 'bind', 'call', 'apply',
  ]),
  java: new Set([
    'toString', 'hashCode', 'equals', 'getLogger', 'info', 'warn', 'error', 'debug',
  ]),
  kotlin: new Set([
    'Text', 'Column', 'Row', 'Box', 'Spacer', 'Image', 'Icon', 'Button',
    'LazyColumn', 'LazyRow', 'remember', 'mutableStateOf', 'LaunchedEffect',
    'DisposableEffect', 'derivedStateOf', 'stringResource', 'colorResource',
    'painterResource', 'Modifier', 'MaterialTheme', 'Surface', 'Scaffold',
    'TopAppBar', 'Card', 'rememberCoroutineScope', 'collectAsState',
  ]),
  swift: new Set([
    'Text', 'VStack', 'HStack', 'ZStack', 'List', 'NavigationView',
    'NavigationStack', 'Button', 'Image', 'ScrollView', 'ForEach', 'State',
    'Binding', 'ObservedObject', 'EnvironmentObject', 'XCTFail',
    'XCTAssertEqual', 'XCTAssertTrue', 'XCTAssertFalse', 'XCTAssertNil',
    'XCTAssertNotNil', 'expectation', 'wait',
  ]),
};
for (const [lang, names] of Object.entries(cgConfig.config.frameworkAllowlist || {})) {
  FRAMEWORK_ALLOWLIST[lang] = new Set([...(FRAMEWORK_ALLOWLIST[lang] || []), ...names]);
}

// Classifies an unresolved member-call (kind === 'member') into the closed
// reason enum: a framework-allowlist hit is `external-package`, everything
// else defaults to `type-alias` (receiver type unknown to this heuristic).
function classifyMemberReason(name, lang) {
  const list = FRAMEWORK_ALLOWLIST[lang];
  return (list && list.has(name)) ? REASON_EXTERNAL : REASON_TYPE_ALIAS;
}

// Standard-library / framework member names. A call on an object of unknown type with one of these names is
// almost never the repo method that happens to share the name, so it is left unresolved.
const STDLIB_MEMBERS = new Set([
  'first', 'last', 'forEach', 'map', 'flatMap', 'filter', 'reduce', 'find', 'some', 'every', 'includes', 'contains',
  'isEmpty', 'isNotEmpty', 'replace', 'split', 'join', 'slice', 'push', 'pop', 'sort', 'sorted', 'toList', 'toString',
  'getOrNull', 'asFlow', 'addSubview', 'removeObserver', 'debug', 'info', 'warn', 'error', 'log', 'emit', 'receive',
  'then', 'catch', 'finally', 'keys', 'values', 'entries', 'concat', 'indexOf', 'append', 'remove', 'insert',
]);

function countParseErrors(root) {
  let n = 0;
  (function walk(x) {
    if (x.type === 'ERROR' || (typeof x.isMissing === 'function' ? x.isMissing() : x.isMissing)) n++;
    for (let i = 0; i < x.childCount; i++) walk(x.child(i));
  })(root);
  return n;
}

// ─── Generic helpers ─────────────────────────────────────────────────────────
// node-tree-sitter throws "Invalid argument" for sources over 32768 chars unless bufferSize is set.
function parseSource(parser, src) {
  return parser.parse(src, undefined, { bufferSize: Math.max(32768, src.length + 1) });
}

// Per-repo parse coverage: every discovered file is either parsed or counted as a failure.
const parseCoverage = new Map();

function cov(repo) {
  if (!parseCoverage.has(repo)) {
    parseCoverage.set(repo, { discovered: 0, readFailed: 0, parseFailed: 0, withSyntaxErrors: 0, withNodes: 0 });
  }
  return parseCoverage.get(repo);
}

function rel(absPath, base) {
  return path.relative(base, absPath).replace(/\\/g, '/');
}

let idSeq = 0;

function nid(repo, fp, qn, line) {
  idSeq++;
  return `${repo}:${fp}:${line}:${qn}#${idSeq}`;
}

function collectFiles(dir, exts, excludeSuffixes) {
  const files = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      if (EXCLUDE_DIRS.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile()) continue;
      if (!exts.some(ext => e.name.endsWith(ext))) continue;
      if (excludeSuffixes.some(s => e.name.endsWith(s))) continue;
      files.push(p);
    }
  })(dir);
  return files;
}

function countDecisionNodes(node) {
  let c = 1;
  (function walk(n) {
    if (DECISION_TYPES.has(n.type)) c++;
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(node);
  return c;
}

// Edge-level is_conditional flag (checklist Phase 2): true when the call site
// is nested inside a branch/loop/catch construct between itself and the
// enclosing declaration's own node (the boundary a call can't cross without
// becoming a different decl's call site).
function isInsideConditional(callNode, boundaryNode) {
  let p = callNode.parent;
  while (p && p !== boundaryNode) {
    if (DECISION_TYPES.has(p.type)) return true;
    p = p.parent;
  }
  return false;
}

function calcTags(node, fp) {
  const t = [];
  const f = fp.toLowerCase();
  let src = '';
  try { src = node.text.toLowerCase(); } catch { /* noop */ }

  if (f.match(/\/(repositor|dao|db|database|dynamo)/) ||
      src.match(/\.(findone|findmany|query|save|delete|create|update)\s*\(/))
    t.push('db');
  if (f.includes('cache') || src.includes('redis') || src.includes('cachemanager'))
    t.push('cache');
  if (f.match(/\/(sdk|adapter|client|http|got|axios)/) ||
      src.match(/\b(got|axios|fetch)\s*[(<(]/))
    t.push('external');
  if (f.match(/\/(auth|token|jwt|session)/) ||
      src.match(/\b(token|jwt|authorize|authenticate)\b/))
    t.push('auth');
  if (src.match(/\basync\b/) || src.includes('promise<') || src.includes('taskeither'))
    t.push('async');

  return t;
}

function firstChildOfType(node, type) {
  for (let i = 0; i < node.namedChildCount; i++) {
    if (node.namedChild(i).type === type) return node.namedChild(i);
  }
  return null;
}

// Version of the tables in code_graph.sqlite. Raise it when a table changes; an older graph is then rebuilt in full.
const SCHEMA_VERSION = '2';

module.exports = {
  SCHEMA_VERSION,
  Parser, EXCLUDE_DIRS, REPO_EXCLUDE_PREFIXES, DECISION_TYPES, REASON_EXTERNAL, REASON_MISSING_REPO, REASON_DYNAMIC, REASON_TYPE_ALIAS, FRAMEWORK_ALLOWLIST, classifyMemberReason, STDLIB_MEMBERS, countParseErrors, parseSource, parseCoverage, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags, firstChildOfType,
};
