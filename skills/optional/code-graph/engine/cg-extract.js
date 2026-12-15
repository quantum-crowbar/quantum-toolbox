#!/usr/bin/env node
'use strict';
/**
 * Code Graph Extractor — tree-sitter based static analysis
 *
 * Per the quantum-toolbox code-graph skill: single extraction pipeline
 * using tree-sitter grammars (no type-aware tooling), node:sqlite backend,
 * mandatory VACUUM, code_graph/extraction-summary.json output.
 *
 * unresolved_calls.reason uses the skill's required closed enum
 * (external-package | missing-repo | dynamic | type-alias — see workflow
 * 2.1.1) plus the cheap resolution heuristics it documents: same-class
 * this/self lookup (resolveCallee / same-class member key) and a per-
 * language known-framework-call allowlist (FRAMEWORK_ALLOWLIST below).
 *
 * Run from the metarepo root (or set CG_ROOT); see lib/config.js for paths and
 * code-graph.config.json. Grammar packages are resolved from the metarepo's
 * node_modules.
 */

const Parser   = require('tree-sitter');
const TS       = require('tree-sitter-typescript').typescript;
const TSX      = require('tree-sitter-typescript').tsx;
const Java     = require('tree-sitter-java');
const Kotlin   = require('tree-sitter-kotlin');
const Swift    = require('tree-sitter-swift');
const Go       = require('tree-sitter-go');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs   = require('node:fs');
const { tierOf } = require('./cg-confidence');
const cgConfig = require('./lib/config');
const { engineHash } = require('./lib/engine-hash');
const { repoState, stateKey } = require('./lib/git');
const { processRubyRepo, EXTS: RUBY_EXTS } = require('./lib/lang-ruby');
const { processObjcRepo, EXTS: OBJC_EXTS } = require('./lib/lang-objc');

// ─── Config ──────────────────────────────────────────────────────────────────
const ROOT      = cgConfig.root;
const CODE_DIR  = cgConfig.codeDir;
const GRAPH_DIR = cgConfig.graphDir;
const DB_PATH   = cgConfig.dbPath;
const SUMMARY_PATH = cgConfig.summaryPath;
const STATS_PATH   = cgConfig.statsPath; // read by cg-cross-repo.js and cg-reports.js
const MANIFEST_PATH = cgConfig.manifestPath;

const EXCLUDE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'compiled', 'target',
  '__generated__', 'generated', '.next', 'coverage', '.turbo',
  'assets', 'playwright-report',
  'storybook-static', '__mocks__', 'public', 'static',
  'test', 'tests', '__tests__', '.vscode', '.idea',
  // native mobile (Kotlin/Swift) build/vendor/tooling output
  'Pods', 'Carthage', 'Frameworks', 'LocalPackages', 'Tuist', 'DerivedData', 'xcuserdata',
  '.gradle', 'gradle', 'fastlane', '.build', 'buildSrc', 'captures', '.mvn',
  // Go vendored dependencies
  'vendor',
  // consumer-specific excludes from code-graph.config.json
  ...cgConfig.config.exclude,
]);

// Repos to scan come from specs/repos.json (the registry). A repo's language is its optional "language" field, else the
// extension group with the most source files; repos without source (assets only) are skipped. The optional
// "graphExcludePrefixes" field lists path prefixes inside a repo that are build tooling, not app code.
const LANG_EXTS = { ts: ['.ts', '.tsx', '.js', '.jsx'], java: ['.java'], kotlin: ['.kt'], swift: ['.swift'], go: ['.go'], ruby: RUBY_EXTS, objc: OBJC_EXTS };
const REPOS_JSON_PATH = cgConfig.reposJsonPath;
const REPO_EXCLUDE_PREFIXES = {};
const REPOS = loadRepos();

function loadRepos() {
  const entries = JSON.parse(fs.readFileSync(REPOS_JSON_PATH, 'utf-8')).repositories;
  const out = [];
  for (const r of entries) {
    const dir = path.join(CODE_DIR, r.name);
    if (!fs.existsSync(dir)) continue;
    let lang = r.language || null;
    if (!lang) {
      let best = 0;
      for (const [l, exts] of Object.entries(LANG_EXTS)) {
        const n = collectFiles(dir, exts, []).length;
        if (n > best) { best = n; lang = l; }
      }
    }
    if (!lang) continue;
    out.push({ name: r.name, lang, extra: (cgConfig.config.extraLanguages || {})[r.name] || [] });
    if (r.graphExcludePrefixes) REPO_EXCLUDE_PREFIXES[r.name] = r.graphExcludePrefixes;
  }
  return out;
}

const TS_EXCLUDE_SUFFIXES = [
  '.d.ts', '.test.ts', '.spec.ts', '.stories.ts',
  '.test.tsx', '.spec.tsx', '.stories.tsx', '.test.js', '.spec.js',
];
const JAVA_EXCLUDE_SUFFIXES = ['Test.java', 'Tests.java', 'IT.java'];
const KOTLIN_EXCLUDE_SUFFIXES = ['Test.kt', 'Tests.kt'];
const SWIFT_EXCLUDE_SUFFIXES = ['Test.swift', 'Tests.swift'];
const GO_EXCLUDE_SUFFIXES = ['_test.go'];

// NestJS method decorators that indicate HTTP/event entry points
const ENTRY_DECORATORS = new Set([
  'Get', 'Post', 'Put', 'Delete', 'Patch', 'Head', 'Options', 'All',
  'MessagePattern', 'EventPattern', 'GrpcMethod',
  'Cron', 'Interval', 'Timeout',
]);
for (const d of cgConfig.config.entryDecorators || []) ENTRY_DECORATORS.add(d);

// Decorator name -> HTTP method, for route_path/route_method extraction
const HTTP_METHOD_BY_DECORATOR = {
  Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE',
  Patch: 'PATCH', Head: 'HEAD', Options: 'OPTIONS', All: 'ALL',
};

// Client-side member-call names considered candidate outbound HTTP calls
// (only recorded when the enclosing node is already tagged 'external')
const HTTP_CALL_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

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
const JS_GLOBAL_TYPES = new Set(['Array', 'Object', 'Promise', 'JSON', 'Math', 'Date', 'Number', 'String', 'Map', 'Set', 'Buffer', 'Error', 'Symbol', 'Reflect', 'Intl']);
// Annotations (the first with arguments) followed by a visibility modifier make the Kotlin grammar fail; the modifier goes first.
const KOTLIN_ANNOTATED_MODIFIER = /((?:@\w+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?[ \t]*\r?\n?[ \t]*)+)(private|internal|protected|public)[ \t]+(fun|val|var|class|object|interface)\b/g;

function countParseErrors(root) {
  let n = 0;
  (function walk(x) {
    if (x.type === 'ERROR' || (typeof x.isMissing === 'function' ? x.isMissing() : x.isMissing)) n++;
    for (let i = 0; i < x.childCount; i++) walk(x.child(i));
  })(root);
  return n;
}

// Native app request paths (Retrofit annotations, Swift session-manager calls) are only recorded for production code.
const NATIVE_TEST_PATH = /(^|\/)(test|tests|androidTest|testFixtures|[A-Za-z]*Tests?|Mocks?)(\/|$)/;
const SWIFT_HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch']);

// Gateway path of a Swift call such as `sessionManager.get("/gw/signup/signups/" + id)`; non-literal parts become `*`.
function swiftRequestPath(call) {
  const suffix = firstChildOfType(call, 'call_suffix');
  const args = suffix && firstChildOfType(suffix, 'value_arguments');
  const first = args && args.namedChild(0);
  if (!first) return null;
  const expr = first.namedChildCount ? first.namedChild(first.namedChildCount - 1) : first;
  const parts = expr.text.split(/\s*\+\s*/).map(t => {
    const m = /^"(.*)"$/s.exec(t.trim());
    return m ? m[1].replace(/\\\([^)]*\)/g, '*') : '*';
  });
  const p = parts.join('');
  return /^\/?gw\//.test(p) ? p : null;
}

const TEST_DOUBLE_TYPE = /^(Test|Mock|Stub|Fake|Dummy|Failing|Unimplemented|Noop|Preview|Spy)|(Test|Mock|Stub|Fake|Dummy|Failing|Unimplemented|Noop|Preview|Spy|Spying|Spies|Doubles?)$/;

// ─── Schema (v1) ──────────────────────────────────────────────────────────────────────
const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA temp_store=MEMORY;
PRAGMA cache_size=-64000;

CREATE TABLE nodes (
  id                    TEXT PRIMARY KEY,
  type                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  qualified_name        TEXT NOT NULL,
  signature             TEXT DEFAULT '',
  location              TEXT NOT NULL,
  repo                  TEXT NOT NULL,
  file_path             TEXT NOT NULL,
  fan_in                INTEGER DEFAULT 0,
  fan_out               INTEGER DEFAULT 0,
  cyclomatic_complexity INTEGER DEFAULT 0,
  is_entry_point        INTEGER DEFAULT 0,
  is_dead_code          INTEGER DEFAULT 0,
  extraction_method     TEXT DEFAULT 'static',
  tags                  TEXT DEFAULT '[]',
  route_method          TEXT DEFAULT NULL,
  route_path            TEXT DEFAULT NULL
);

CREATE TABLE edges (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  from_node     TEXT NOT NULL,
  to_node       TEXT NOT NULL,
  type          TEXT DEFAULT 'call',
  call_site     TEXT,
  from_repo     TEXT NOT NULL,
  to_repo       TEXT NOT NULL,
  is_cross_repo INTEGER DEFAULT 0,
  is_async      INTEGER DEFAULT 0,
  is_conditional INTEGER DEFAULT 0,
  is_dynamic    INTEGER DEFAULT 0,
  resolution    TEXT DEFAULT 'unknown',
  FOREIGN KEY (from_node) REFERENCES nodes(id),
  FOREIGN KEY (to_node) REFERENCES nodes(id)
);

CREATE TABLE unresolved_calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  from_node   TEXT NOT NULL,
  callee_text TEXT,
  call_site   TEXT,
  reason      TEXT,
  repo        TEXT,
  candidate_count INTEGER DEFAULT 0
);

-- Calls dropped because the callee name matched several nodes. Kept out of the edges table on purpose
-- (a guess would lower precision); candidate_ids holds up to 5 of the competing nodes.
CREATE TABLE edge_candidates (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  from_node       TEXT NOT NULL,
  callee_text     TEXT,
  call_site       TEXT,
  candidate_count INTEGER,
  candidate_ids   TEXT
);

-- Outbound HTTP-ish call sites (SDK/adapter/client call expressions whose
-- first argument looks like a URL path). Populated only for nodes already
-- tagged 'external' by calcTags(). Cross-referenced against nodes.route_path/
-- route_method by scripts/cg-cross-repo.js to populate cross-repo edges.
CREATE TABLE http_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id       TEXT NOT NULL,
  repo          TEXT NOT NULL,
  method        TEXT,
  path_literal  TEXT,
  raw_text      TEXT
);

-- Repository metadata from the registry (specs/repos.json) plus per-repo extraction state
CREATE TABLE repos (
  name        TEXT PRIMARY KEY,
  description TEXT,
  project     TEXT,
  domains     TEXT,
  tags        TEXT DEFAULT '[]',
  is_external INTEGER DEFAULT 0,
  local_path  TEXT,
  browse_url  TEXT,
  clone_url   TEXT,
  language    TEXT,
  commit_sha  TEXT,
  engine_hash TEXT,
  extracted_at TEXT
);

-- Edges moved out of the edges table by the opt-in cleanup pass; never deleted, so a suppression is reversible.
CREATE TABLE edges_suppressed (
  id            INTEGER PRIMARY KEY,
  from_node     TEXT NOT NULL,
  to_node       TEXT NOT NULL,
  type          TEXT,
  call_site     TEXT,
  from_repo     TEXT NOT NULL,
  to_repo       TEXT NOT NULL,
  is_cross_repo INTEGER,
  is_async      INTEGER,
  is_conditional INTEGER,
  is_dynamic    INTEGER,
  resolution    TEXT,
  suppressed_by TEXT NOT NULL,
  reason        TEXT NOT NULL
);

-- Per-repo parse coverage (every discovered file is either parsed or counted as a failure).
CREATE TABLE parse_coverage (
  repo             TEXT PRIMARY KEY,
  discovered       INTEGER,
  read_failed      INTEGER,
  parse_failed     INTEGER,
  with_syntax_errors INTEGER,
  with_nodes       INTEGER
);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;
const SCHEMA_VERSION = '1';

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

// ─── TypeScript/JavaScript extraction ────────────────────────────────────────

function resolveModulePath(fromFileAbs, spec) {
  if (!spec.startsWith('.')) return null; // bare specifier = external package
  const base = path.resolve(path.dirname(fromFileAbs), spec);
  const candidates = [
    base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
    path.join(base, 'index.ts'), path.join(base, 'index.tsx'),
    path.join(base, 'index.js'), path.join(base, 'index.jsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function parseImportsTs(root, absPath) {
  // localName -> { resolvedFile: absPath|null, exportedName: string }
  const imports = new Map();
  for (let i = 0; i < root.namedChildCount; i++) {
    const n = root.namedChild(i);
    if (n.type !== 'import_statement') continue;
    const srcNode = n.childForFieldName('source');
    if (!srcNode) continue;
    const spec = srcNode.text.replace(/^['"`]|['"`]$/g, '');
    const resolvedFile = resolveModulePath(absPath, spec);
    const clause = n.namedChild(0);
    if (!clause || clause.type !== 'import_clause') continue;
    for (let k = 0; k < clause.namedChildCount; k++) {
      const inner = clause.namedChild(k);
      if (inner.type === 'named_imports') {
        for (let j = 0; j < inner.namedChildCount; j++) {
          const spec2 = inner.namedChild(j);
          const nameNode = spec2.childForFieldName('name');
          const aliasNode = spec2.childForFieldName('alias');
          if (!nameNode) continue;
          const local = aliasNode ? aliasNode.text : nameNode.text;
          imports.set(local, { resolvedFile, exportedName: nameNode.text });
        }
      } else if (inner.type === 'namespace_import') {
        const local = inner.namedChild(0)?.text;
        if (local) imports.set(local, { resolvedFile, exportedName: '*' });
      } else if (inner.type === 'identifier') {
        imports.set(inner.text, { resolvedFile, exportedName: 'default' });
      }
    }
  }
  return imports;
}

function isExported(declNode) {
  let p = declNode.parent;
  for (let hop = 0; p && hop < 3; hop++, p = p.parent) {
    if (p.type === 'export_statement') return true;
  }
  return false;
}

/**
 * Walks a TS/JS file recursively, collecting function/method/constructor/arrow
 * declarations. Returns { decls, allNames, exportsMap }.
 */
function collectDeclsTs(fileRoot, repoName, fp) {
  const decls = [];       // [{id,type,name,qualifiedName,node,line,className}]
  const allNames = new Map();   // name -> id  (any declared binding in this file)
  const exportsMap = new Map(); // exportedName -> id

  function emit(type, name, qn, declNode, className) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className });
    if (!allNames.has(name)) allNames.set(name, id);
    if (!allNames.has(qn)) allNames.set(qn, id);
    if (isExported(declNode)) {
      exportsMap.set(name, id);
      exportsMap.set(qn, id);
    }
    return id;
  }

  function walkClass(classNode) {
    const nameNode = classNode.childForFieldName('name');
    const className = nameNode ? nameNode.text : `__anon_L${classNode.startPosition.row + 1}`;
    const body = classNode.childForFieldName('body');
    if (!body) return;
    let controllerRaw = null;
    // Decorators written before `export class` hang off the export_statement, not the class.
    const decoOwners = classNode.parent && classNode.parent.type === 'export_statement' ? [classNode.parent, classNode] : [classNode];
    for (const owner of decoOwners) for (let i = 0; i < owner.namedChildCount; i++) {
      const cd = owner.namedChild(i);
      if (cd.type !== 'decorator') continue;
      const ce = cd.namedChild(0);
      const fn = ce && ce.type === 'call_expression' ? ce.childForFieldName('function') : null;
      if (fn && fn.text === 'Controller') controllerRaw = pathArgRaw(ce) || '';
    }
    let pendingDecorators = [];
    for (let i = 0; i < body.childCount; i++) {
      const c = body.child(i);
      if (c.type === 'decorator') {
        const callee = c.namedChild(0);
        let decName = null;
        let decPath = null;
        let decRaw = null;
        if (callee) {
          if (callee.type === 'call_expression') {
            const fnNode = callee.childForFieldName('function');
            decName = fnNode ? fnNode.text : null;
            decPath = extractPathArg(callee);
            decRaw = pathArgRaw(callee);
          } else if (callee.type === 'identifier') {
            decName = callee.text;
          }
        }
        if (decName) pendingDecorators.push({ name: decName, path: decPath, raw: decRaw });
        continue;
      }
      if (c.type === 'method_definition') {
        const mNameNode = c.childForFieldName('name');
        const mName = mNameNode ? mNameNode.text : '__anon';
        const type = mName === 'constructor' ? 'constructor' : 'method';
        const qn = `${className}.${mName}`;
        const id = emit(type, mName, qn, c, className);
        const decos = pendingDecorators;
        pendingDecorators = [];
        walkBody(c, id, className, decos);
        if (declMeta.has(id)) declMeta.get(id).controllerRaw = controllerRaw;
      } else {
        pendingDecorators = [];
      }
    }
  }

  function walkBody(node, enclosingId, className, decorators) {
    // recurse into function/method bodies to find nested decls (callbacks etc.)
    for (let i = 0; i < node.namedChildCount; i++) {
      walkNode(node.namedChild(i), className);
    }
    if (enclosingId) declMeta.set(enclosingId, { decorators: decorators || [] });
  }

  const declMeta = new Map(); // id -> { decorators }

  function walkNode(node, className) {
    if (!node) return;
    switch (node.type) {
      case 'function_declaration': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const id = emit('function', nameNode.text, nameNode.text, node);
          walkBody(node, id, className, []);
          return;
        }
        break;
      }
      case 'class_declaration':
      case 'class': {
        walkClass(node);
        return;
      }
      case 'variable_declarator': {
        const valueNode = node.childForFieldName('value');
        const nameNode = node.childForFieldName('name');
        const typera = nameNode && nameNode.type === 'identifier' ? detectTyperaRoute(valueNode) : null;
        if (typera) {
          const id = emit('arrow', nameNode.text, nameNode.text, node);
          walkBody(valueNode, id, className, []);
          declMeta.get(id).route = typera;
          return;
        }
        if (valueNode && nameNode && nameNode.type === 'identifier' &&
            (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression')) {
          const id = emit('arrow', nameNode.text, nameNode.text, node);
          walkBody(valueNode, id, className, []);
          return;
        }
        break;
      }
      case 'method_definition': {
        // object literal shorthand methods — treated like functions, not class methods
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const id = emit('method', nameNode.text, nameNode.text, node);
          walkBody(node, id, className, []);
          return;
        }
        break;
      }
      default:
        break;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i), className);
  }

  for (let i = 0; i < fileRoot.namedChildCount; i++) walkNode(fileRoot.namedChild(i), null);

  return { decls, allNames, exportsMap, declMeta };
}

function findEnclosingCallable(node, boundaryTypes) {
  let p = node.parent;
  while (p) {
    if (boundaryTypes.has(p.type)) return p;
    p = p.parent;
  }
  return null;
}

/**
 * Walks up from a call site looking for the nearest enclosing
 * `const <identName> = '...'` / `const <identName> = \`...\`` in the same or
 * an outer block — the common `const url = \`${base}/x/${id}\`; fetch(url, ...)`
 * idiom. Best-effort/heuristic: no real data-flow analysis, just lexical
 * scan of sibling statements.
 */
function resolveLocalStringVar(fromNode, identName) {
  let scope = fromNode.parent;
  while (scope) {
    if (scope.type === 'statement_block' || scope.type === 'program') {
      for (let i = 0; i < scope.namedChildCount; i++) {
        const stmt = scope.namedChild(i);
        if (stmt.type !== 'lexical_declaration' && stmt.type !== 'variable_declaration') continue;
        for (let j = 0; j < stmt.namedChildCount; j++) {
          const decl = stmt.namedChild(j);
          if (decl.type !== 'variable_declarator') continue;
          const nameNode = decl.childForFieldName('name');
          const valueNode = decl.childForFieldName('value');
          if (nameNode && nameNode.text === identName && valueNode) {
            if (valueNode.type === 'string') return valueNode.text.replace(/^['"`]|['"`]$/g, '');
            if (valueNode.type === 'template_string') {
              return valueNode.text.replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '*');
            }
          }
        }
      }
    }
    scope = scope.parent;
  }
  return null;
}

/**
 * Best-effort extraction of the HTTP method from a `fetch(url, { method: 'X' })`
 * call's options object. Defaults to 'GET' (fetch's own default) when no
 * options object or no literal `method` field is present.
 */
function extractFetchMethod(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount < 2) return 'GET';
  const opts = argsNode.namedChild(1);
  if (opts.type !== 'object') return 'GET';
  for (let i = 0; i < opts.namedChildCount; i++) {
    const prop = opts.namedChild(i);
    if (prop.type !== 'pair') continue;
    const keyNode = prop.childForFieldName('key');
    const valNode = prop.childForFieldName('value');
    const keyText = keyNode ? keyNode.text.replace(/^['"]|['"]$/g, '') : null;
    if (keyText === 'method' && valNode && valNode.type === 'string') {
      return valNode.text.replace(/^['"`]|['"`]$/g, '').toUpperCase();
    }
  }
  return 'GET';
}

function checkIsEntryPointTs(declNode, fp, decoratorNames, isArrow) {
  if (decoratorNames && decoratorNames.some(d => ENTRY_DECORATORS.has(d.name))) return true;
  // arrow/function-expression registered directly as a route handler argument:
  // router.get('/x', (req,res) => {...})
  if (isArrow) {
    const p1 = declNode.parent;       // variable_declarator OR arguments
    const grandparent = p1 && p1.parent;
    if (grandparent && grandparent.type === 'call_expression') {
      const txt = grandparent.text.slice(0, 120);
      if (/\.(get|post|put|delete|patch|all|route)\s*\(/i.test(txt)) return true;
    }
  }
  if (isExported(declNode) && /(server|routes?|handler|bootstrap|main|app)\.(ts|js)$/i.test(fp)) {
    return true;
  }
  return false;
}

/**
 * Raw first argument of a call: string content, or a template with its `${...}` kept so that constants can be
 * substituted later. A bare identifier or member expression becomes `${expr}`. No argument gives ''.
 */
function pathArgRaw(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount === 0) return '';
  const arg = argsNode.namedChild(0);
  if (arg.type === 'string') return arg.text.replace(/^['"`]|['"`]$/g, '');
  if (arg.type === 'template_string') return arg.text.replace(/^`|`$/g, '');
  if (arg.type === 'identifier' || arg.type === 'member_expression') return `\${${arg.text}}`;
  return null;
}

// String constants of one file as flattened names: `export const X = { A: { B: 'b' } }` gives X.A.B; enums and static class fields too.
function collectTsConstants(root, consts) {
  const strip = t => t.replace(/^['"`]|['"`]$/g, '');
  function put(name, node) {
    if (!node) return;
    if (node.type === 'as_expression' || node.type === 'satisfies_expression') node = node.namedChild(0);
    if (!node) return;
    if (node.type === 'string' || node.type === 'template_string') consts.set(name, strip(node.text));
    else if (node.type === 'object') {
      for (let i = 0; i < node.namedChildCount; i++) {
        const pr = node.namedChild(i);
        if (pr.type !== 'pair') continue;
        const k = pr.childForFieldName('key');
        if (k) put(`${name}.${strip(k.text)}`, pr.childForFieldName('value'));
      }
    }
  }
  (function walk(n, depth) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'export_statement') { walk(c, depth); continue; }
      if (c.type === 'lexical_declaration' || c.type === 'variable_declaration') {
        for (let j = 0; j < c.namedChildCount; j++) {
          const v = c.namedChild(j);
          const nm = v.type === 'variable_declarator' ? v.childForFieldName('name') : null;
          if (nm && nm.type === 'identifier') put(nm.text, v.childForFieldName('value'));
        }
      } else if (c.type === 'enum_declaration') {
        const nm = c.childForFieldName('name');
        const body = c.childForFieldName('body');
        if (nm && body) {
          for (let j = 0; j < body.namedChildCount; j++) {
            const m = body.namedChild(j);
            if (m.type !== 'enum_assignment') continue;
            const mk = m.childForFieldName('name');
            if (mk) put(`${nm.text}.${strip(mk.text)}`, m.childForFieldName('value'));
          }
        }
      } else if (c.type === 'class_declaration' || c.type === 'class') {
        const nm = c.childForFieldName('name');
        const body = c.childForFieldName('body');
        if (nm && body) {
          for (let j = 0; j < body.namedChildCount; j++) {
            const f = body.namedChild(j);
            if (f.type !== 'public_field_definition' || !/^\s*(public\s+|readonly\s+)*static\b/.test(f.text)) continue;
            const fk = f.childForFieldName('name');
            if (fk) put(`${nm.text}.${fk.text}`, f.childForFieldName('value'));
          }
        }
      }
    }
  })(root, 0);
}

function resolveTemplate(raw, consts, depth = 0) {
  return raw.replace(/\$\{([^}]*)\}/g, (_, expr) => {
    const v = consts.get(expr.trim());
    return v == null ? '*' : (depth < 4 ? resolveTemplate(v, consts, depth + 1) : '*');
  });
}

function joinRoutePath(...parts) {
  const segs = parts.filter(p => p != null && p !== '').map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return '/' + segs.join('/');
}

/**
 * Extracts the first string/template-literal argument of a call expression,
 * e.g. `Get('/bag/:id')` -> '/bag/:id', a templated URL -> path with '*' in
 * place of each interpolated segment. Returns null if the first argument
 * isn't a literal (dynamic path — can't statically correlate).
 */
function extractPathArg(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount === 0) return null;
  const arg = argsNode.namedChild(0);
  if (arg.type === 'string') {
    return arg.text.replace(/^['"`]|['"`]$/g, '');
  }
  if (arg.type === 'template_string') {
    return arg.text.replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '*');
  }
  return null;
}

// typera-express: `<base>.get('/x').use(mw).handler(fn)`, with `<base>` either `route` or a helper call such as
// `essentialRoutes('GET_x')`. The declaration is the exported route constant; the handler is an anonymous arrow.
const TYPERA_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
function detectTyperaRoute(valueNode) {
  if (!valueNode || valueNode.type !== 'call_expression') return null;
  const chainIds = new Set();
  let hasHandler = false, method = null, raw = null;
  let n = valueNode;
  while (n && n.type === 'call_expression') {
    const fn = n.childForFieldName('function');
    if (!fn || fn.type !== 'member_expression') break;
    const prop = fn.childForFieldName('property');
    const name = prop ? prop.text : '';
    chainIds.add(n.id);
    if (name === 'handler') hasHandler = true;
    else if (TYPERA_VERBS.has(name)) { method = name.toUpperCase(); raw = pathArgRaw(n); }
    n = fn.childForFieldName('object');
  }
  if (!hasHandler || !method || raw == null || !n) return null;
  const baseOk = n.type === 'identifier' || (n.type === 'call_expression' && n.childForFieldName('function') && n.childForFieldName('function').type === 'identifier');
  return baseOk ? { method, raw, chainIds } : null;
}

/**
 * Determines {method, path} for a server-side route/handler declaration —
 * either a NestJS-style decorator (`@Get('/x')`) or a direct registration
 * (`router.post('/x', handler)`). Returns null if not route-like or if the
 * path argument isn't a static literal.
 */
function detectRouteInfo(declNode, decoratorsList, isArrow) {
  if (decoratorsList && decoratorsList.length) {
    for (const dec of decoratorsList) {
      const method = HTTP_METHOD_BY_DECORATOR[dec.name];
      if (method) return { method, path: dec.path || null };
    }
  }
  if (isArrow) {
    const p1 = declNode.parent;
    const grandparent = p1 && p1.parent;
    if (grandparent && grandparent.type === 'call_expression') {
      const fnNode = grandparent.childForFieldName('function');
      if (fnNode && fnNode.type === 'member_expression') {
        const propNode = fnNode.childForFieldName('property');
        const verb = propNode ? propNode.text.toUpperCase() : null;
        if (verb && ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL'].includes(verb)) {
          return { method: verb, path: extractPathArg(grandparent) };
        }
      }
    }
  }
  return null;
}

// ─── Receiver typing (TypeScript) ────────────────────────────────────────────
// Class fields and constructor parameter properties, typed parameters and locals give `recv.m()` a receiver type
// (`Promise<T>` and `Observable<T>` are unwrapped to T). Interfaces resolve to the classes that implement them.
function tsTypeName(n) {
  if (!n) return null;
  if (n.type === 'type_annotation') return tsTypeName(n.namedChild(0));
  if (n.type === 'type_identifier') return n.text;
  if (n.type === 'generic_type') {
    const nm = n.childForFieldName('name'), args = n.childForFieldName('type_arguments');
    if (nm && (nm.text === 'Promise' || nm.text === 'Observable') && args && args.namedChildCount) return tsTypeName(args.namedChild(0));
    return nm ? nm.text : null;
  }
  if (n.type === 'nested_type_identifier') { let last = null; for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text; return last; }
  return null;
}

function collectTsTypeInfo(root, types) {
  (function walk(n) {
    if (n.type === 'class_declaration' || n.type === 'abstract_class_declaration' || n.type === 'interface_declaration') {
      const nm = n.childForFieldName('name');
      if (nm) {
        let t = types.get(nm.text);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(nm.text, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'class_heritage') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const cl = c.namedChild(j);
              for (let k = 0; k < cl.namedChildCount; k++) {
                const s = cl.namedChild(k);
                const sn = s.type === 'identifier' ? s.text : tsTypeName(s);
                if (sn) t.supers.add(sn);
              }
            }
          } else if (c.type === 'extends_type_clause') {
            for (let k = 0; k < c.namedChildCount; k++) { const sn = tsTypeName(c.namedChild(k)); if (sn) t.supers.add(sn); }
          }
        }
        const body = n.childForFieldName('body');
        if (body) for (let i = 0; i < body.namedChildCount; i++) {
          const m = body.namedChild(i);
          if (m.type === 'public_field_definition') {
            const fn = m.childForFieldName('name'), ft = tsTypeName(m.childForFieldName('type'));
            if (fn && ft) t.fields.set(fn.text, ft);
          } else if (m.type === 'method_definition' && m.childForFieldName('name') && m.childForFieldName('name').text === 'constructor') {
            const ps = m.childForFieldName('parameters');
            if (ps) for (let j = 0; j < ps.namedChildCount; j++) {
              const p = ps.namedChild(j);
              if (!firstChildOfType(p, 'accessibility_modifier') && !/^\s*readonly\b/.test(p.text)) continue;
              const pn = p.childForFieldName('pattern'), pt = tsTypeName(p.childForFieldName('type'));
              if (pn && pt) t.fields.set(pn.text, pt);
            }
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

function tsLocalEnv(fnNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'required_parameter' || c.type === 'optional_parameter') {
        const pn = c.childForFieldName('pattern'), pt = tsTypeName(c.childForFieldName('type'));
        if (pn && pn.type === 'identifier' && pt) env.set(pn.text, pt);
      } else if (c.type === 'variable_declarator') {
        const vn = c.childForFieldName('name'), val = c.childForFieldName('value');
        let ty = tsTypeName(c.childForFieldName('type'));
        if (!ty && val && val.type === 'new_expression') { const ct = val.childForFieldName('constructor'); if (ct && ct.type === 'identifier') ty = ct.text; }
        if (vn && vn.type === 'identifier' && ty) env.set(vn.text, ty);
      }
      walk(c);
    }
  })(fnNode);
  return env;
}

function typeOfTsExpr(n, cx) {
  if (!n) return null;
  switch (n.type) {
    case 'this': return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression':
    case 'await_expression':
    case 'non_null_expression':
      return typeOfTsExpr(n.namedChild(0), cx);
    case 'as_expression': { const t = tsTypeName(n.namedChild(n.namedChildCount - 1)); return t ? { type: t } : null; }
    case 'new_expression': { const ct = n.childForFieldName('constructor'); return ct && ct.type === 'identifier' ? { type: ct.text } : null; }
    case 'identifier': {
      if (cx.env.has(n.text)) return { type: cx.env.get(n.text) };
      if (cx.owner) { const ft = findField(cx.owner, n.text, cx.tc); if (ft) return { type: ft }; }
      return null;
    }
    case 'member_expression': {
      const base = typeOfTsExpr(n.childForFieldName('object'), cx), pr = n.childForFieldName('property');
      const ft = base && pr ? findField(base.type, pr.text, cx.tc) : null;
      return ft ? { type: ft } : null;
    }
    case 'call_expression': {
      const fn = n.childForFieldName('function');
      if (!fn || fn.type !== 'member_expression') return null;
      const base = typeOfTsExpr(fn.childForFieldName('object'), cx), pr = fn.childForFieldName('property');
      const rt = base && pr ? findReturnType(base.type, pr.text, cx.tc) : null;
      return rt ? { type: rt } : null;
    }
    default: return null;
  }
}

function calleeName(exprNode) {
  if (!exprNode) return null;
  if (exprNode.type === 'identifier') return { kind: 'plain', name: exprNode.text, object: null };
  if (exprNode.type === 'member_expression') {
    const propNode = exprNode.childForFieldName('property');
    const objNode = exprNode.childForFieldName('object');
    if (!propNode) return null;
    return { kind: 'member', name: propNode.text, object: objNode };
  }
  return null;
}

function processTsRepo(repoName, db, ins) {
  const repoDir = path.join(CODE_DIR, repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const files = collectFiles(repoDir, ['.ts', '.tsx', '.js', '.jsx'], TS_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(4)} files`);
  if (files.length === 0) return;

  const parser = new Parser();

  // Pass 1: parse every file, collect decls + imports
  const perFile = new Map(); // absPath -> { tree, fp, decls, allNames, exportsMap, importsMap, declMeta }
  const byNameAnywhere = new Map(); // name -> [id,...]  (repo-wide heuristic fallback)
  const tsConsts = new Map();      // flattened string constants of the repo (route paths)
  const rawRoutes = [];            // [{id, method, controller, raw}]
  const tsTc = { types: new Map(), byTypeMember: byNameAnywhere, abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  let globalPrefixExpr = null;
  let nodeCount = 0;

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    parser.setLanguage(abs.endsWith('.tsx') || abs.endsWith('.jsx') ? TSX : TS);
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames, exportsMap, declMeta } = collectDeclsTs(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;
    const importsMap = parseImportsTs(tree.rootNode, abs);
    collectTsConstants(tree.rootNode, tsConsts);
    collectTsTypeInfo(tree.rootNode, tsTc.types);
    if (!globalPrefixExpr) { const gp = /setGlobalPrefix\(\s*([^,)]+)/.exec(src); if (gp) globalPrefixExpr = gp[1].trim(); }

    for (const d of decls) {
      const line = d.line;
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      const decorators = (declMeta.get(d.id) || {}).decorators || [];
      const typera = (declMeta.get(d.id) || {}).route || null;
      const isHandlerCallback = d.type === 'arrow' || d.type === 'function';
      const entry = typera || checkIsEntryPointTs(d.node, fp, decorators, isHandlerCallback) ? 1 : 0;
      const routeInfo = typera ? { method: typera.method, path: typera.raw } : detectRouteInfo(d.node, decorators, isHandlerCallback);
      const sig = d.type === 'function' || d.type === 'arrow' ? `${d.name}()` : `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${line}`,
        repoName, fp, comp, entry, JSON.stringify(tags),
        routeInfo ? routeInfo.method : null, routeInfo ? routeInfo.path : null);
      nodeCount++;
      if (routeInfo) {
        const rd = decorators.find(x => HTTP_METHOD_BY_DECORATOR[x.name]);
        if (rd && rd.raw != null) rawRoutes.push({ id: d.id, method: routeInfo.method, controller: (declMeta.get(d.id) || {}).controllerRaw || '', raw: rd.raw });
        else if (typera) rawRoutes.push({ id: d.id, method: typera.method, controller: '', raw: typera.raw });
      }
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
        if (d.node.type === 'method_definition') {
          const rt = tsTypeName(d.node.childForFieldName('return_type'));
          if (rt && !tsTc.retTypes.has(memberKey)) tsTc.retTypes.set(memberKey, rt);
        }
      }
    }

    perFile.set(abs, { tree, fp, decls, allNames, exportsMap, importsMap, declMeta });
  }
  for (const [name, info] of tsTc.types) {
    for (const s of info.supers) {
      if (!tsTc.subs.has(s)) tsTc.subs.set(s, new Set());
      tsTc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(5)} nodes`);

  // Route paths: global prefix + @Controller prefix + method path, with named constants substituted.
  if (rawRoutes.length) {
    let prefix = '';
    if (globalPrefixExpr) prefix = /^['"`]/.test(globalPrefixExpr) ? globalPrefixExpr.replace(/^['"`]|['"`]$/g, '') : resolveTemplate(`\${${globalPrefixExpr}}`, tsConsts);
    if (prefix === '*') prefix = '';
    const upd = db.prepare('UPDATE nodes SET route_method = ?, route_path = ? WHERE id = ?');
    for (const r of rawRoutes) {
      upd.run(r.method, joinRoutePath(prefix, resolveTemplate(r.controller, tsConsts), resolveTemplate(r.raw, tsConsts)), r.id);
    }
  }

  // exports index across the repo: absFile -> exportsMap
  const exportsByFile = new Map();
  for (const [abs, data] of perFile) exportsByFile.set(abs, data.exportsMap);

  // Pass 2: walk call/new expressions inside each decl's body
  let edgeCount = 0;
  const BOUNDARY_TYPES = new Set(['function_declaration', 'method_definition', 'arrow_function', 'function_expression']);

  function resolveCallee(info, fromAbs, fromData, enclosingClassName) {
    // Returns { id, how } on a match, or { id: null, cands } (cands = competing node ids when ambiguous).
    if (info.kind === 'plain') {
      // 1. local file declaration
      if (fromData.allNames.has(info.name)) return { id: fromData.allNames.get(info.name), how: 'same-file' };
      // 2. imported binding
      const imp = fromData.importsMap.get(info.name);
      if (imp && imp.resolvedFile) {
        const targetExports = exportsByFile.get(imp.resolvedFile);
        if (targetExports) {
          const key = imp.exportedName === 'default' ? info.name : imp.exportedName;
          if (targetExports.has(key)) return { id: targetExports.get(key), how: 'import' };
          if (targetExports.has(info.name)) return { id: targetExports.get(info.name), how: 'import' };
        }
      }
      // 3. repo-wide heuristic (unambiguous only)
      const candidates = byNameAnywhere.get(info.name);
      if (candidates && candidates.length === 1) return { id: candidates[0], how: 'unique-name' };
      return { id: null, cands: candidates && candidates.length > 1 ? candidates : null };
    }
    if (info.kind === 'member') {
      // this.foo() — cheap, high-confidence heuristic (2.1.1): resolve directly
      // against the enclosing class's own members before falling back to a
      // repo-wide name search, which can't distinguish same-class dispatch
      // from an unrelated same-named method elsewhere in the repo.
      if (enclosingClassName && info.object && info.object.text === 'this') {
        const same = byNameAnywhere.get(`${enclosingClassName}.${info.name}`);
        if (same && same.length === 1) return { id: same[0], how: 'same-class' };
      }
      // service.foo() / SomeClass.staticFoo() — no type info available.
      // heuristic: unambiguous repo-wide name match on the bare method name.
      if (info.object && info.object.type === 'identifier' && /^[A-Z]/.test(info.object.text)) {
        const stat = byNameAnywhere.get(`${info.object.text}.${info.name}`);
        if (stat && stat.length === 1) return { id: stat[0], how: 'receiver-type' };
        if (JS_GLOBAL_TYPES.has(info.object.text)) return { id: null, cands: null };
      }
      if (STDLIB_MEMBERS.has(info.name)) return { id: null, cands: null };
      const candidates = byNameAnywhere.get(info.name);
      if (candidates && candidates.length === 1) return { id: candidates[0], how: 'unique-member-name' };
      return { id: null, cands: candidates && candidates.length > 1 ? candidates : null };
    }
    return { id: null, cands: null };
  }

  for (const [abs, data] of perFile) {
    const { fp, decls } = data;
    for (const d of decls) {
      const isExternalDecl = calcTags(d.node, fp).includes('external');
      // The route chain's own `.get('/x')`, `.use(..)`, `.handler(..)` calls are wiring, not outbound calls.
      const routeChainIds = ((data.declMeta.get(d.id) || {}).route || {}).chainIds || null;
      let tcx = null;
      const tsContext = () => {
        if (!tcx) tcx = { tc: tsTc, owner: d.className && tsTc.types.has(d.className) ? d.className : null, env: tsLocalEnv(d.node) };
        return tcx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          // stop descending into a nested callable — it's handled as its own decl
          if (child !== node && BOUNDARY_TYPES.has(child.type) && child !== d.node) {
            walkCalls(child);
            continue;
          }
          if ((child.type === 'call_expression' && !(routeChainIds && routeChainIds.has(child.id))) || child.type === 'new_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const isAsync = child.parent && child.parent.type === 'await_expression' ? 1 : 0;
            const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
            let info, calleeText;
            if (child.type === 'new_expression') {
              const ctor = child.childForFieldName('constructor');
              calleeText = ctor ? ctor.text : child.text.slice(0, 80);
              info = ctor && ctor.type === 'identifier'
                ? { kind: 'plain', name: `${ctor.text}.constructor`, object: null }
                : null;
              if (info) {
                // constructor lookup falls back to className if no ".constructor" node found
                const direct = resolveCallee(info, abs, data, d.className);
                if (direct.id) {
                  db_insertEdge(d.id, direct.id, site, repoName, isAsync, isConditional, 0, direct.how);
                  edgeCount++;
                } else {
                  const alt = resolveCallee({ kind: 'plain', name: ctor.text, object: null }, abs, data, d.className);
                  if (alt.id) { db_insertEdge(d.id, alt.id, site, repoName, isAsync, isConditional, 0, alt.how); edgeCount++; }
                  else ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName, alt.cands || direct.cands);
                }
              } else {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
              }
            } else {
              const fnNode = child.childForFieldName('function');
              calleeText = fnNode ? fnNode.text : child.text.slice(0, 80);
              info = calleeName(fnNode);
              if (info && info.kind === 'member' && isExternalDecl && HTTP_CALL_METHODS.has(info.name.toLowerCase())) {
                const pathArg = extractPathArg(child);
                if (pathArg && pathArg.includes('/')) {
                  ins.httpCall.run(d.id, repoName, info.name.toUpperCase(), pathArg, child.text.slice(0, 160));
                }
              } else if (info && info.kind === 'plain' && info.name === 'fetch' && isExternalDecl) {
                // fetch(url, { method: 'POST', ... }) — url is usually a local
                // const built from a template literal a few lines above.
                const argsNode = child.childForFieldName('arguments');
                const firstArg = argsNode && argsNode.namedChildCount > 0 ? argsNode.namedChild(0) : null;
                let pathArg = null;
                if (firstArg && (firstArg.type === 'string' || firstArg.type === 'template_string')) {
                  pathArg = extractPathArg(child);
                } else if (firstArg && firstArg.type === 'identifier') {
                  pathArg = resolveLocalStringVar(child, firstArg.text);
                }
                if (pathArg && pathArg.includes('/')) {
                  ins.httpCall.run(d.id, repoName, extractFetchMethod(child), pathArg, child.text.slice(0, 160));
                }
              }
              if (!info) {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
              } else if (info.kind === 'member' && info.object && (() => {
                // receiver type known (this.service.m(), typed local, chained call): resolve through the type
                const rt = typeOfTsExpr(info.object, tsContext());
                if (!rt) return false;
                let ids = findMembers(rt.type, info.name, tsTc), how = 'receiver-type';
                if (!ids) { ids = implementationsOf(rt.type, info.name, tsTc); how = 'implementation'; }
                if (ids && ids.length) {
                  for (const id of ids.slice(0, 6)) { db_insertEdge(d.id, id, site, repoName, isAsync, isConditional, 1, how); edgeCount++; }
                } else {
                  ins.unres.run(d.id, calleeText.slice(0, 80), site, tsTc.types.has(rt.type) ? REASON_TYPE_ALIAS : REASON_EXTERNAL, repoName);
                }
                return true;
              })()) {
                // handled by the typed path
              } else {
                const resolved = resolveCallee(info, abs, data, d.className);
                if (resolved.id) {
                  // is_dynamic: a 'member' callee (obj.method()) is resolved purely
                  // by an unambiguous-name heuristic with no type checker backing
                  // it -- a different repo-wide method of the same name would
                  // dispatch differently, unlike a 'plain' direct function
                  // reference, which is statically certain.
                  const isDynamic = info.kind === 'member' ? 1 : 0;
                  db_insertEdge(d.id, resolved.id, site, repoName, isAsync, isConditional, isDynamic, resolved.how);
                  edgeCount++;
                } else {
                  const reason = info.kind === 'member' ? classifyMemberReason(info.name, 'ts') : REASON_EXTERNAL;
                  ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, resolved.cands);
                }
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  function db_insertEdge(fromId, toId, site, fromRepo, isAsync, isConditional, isDynamic, how) {
    const toRepo = toId.split(':')[0];
    ins.edge.run(fromId, toId, site, fromRepo, toRepo, toRepo !== fromRepo ? 1 : 0, isAsync, isConditional || 0, isDynamic || 0, how);
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

// ─── Java extraction ─────────────────────────────────────────────────────
// Simplified vs. TS: no cross-file import resolution (Java classpath resolution
// without a build graph is out of scope for tree-sitter alone); relies on
// same-file + repo-wide unambiguous-name heuristic, same as TS member calls.

// Spring annotations that mark a method as an entry point (broader entry-point
// detection, checklist Phase 1 "Entry points marked") — HTTP route handlers
// (@*Mapping), message consumers (@KafkaListener, @MessageMapping), scheduled
// jobs (@Scheduled), and generic application event handlers (@EventListener).
const JAVA_ENTRY_ANNOTATIONS = new Set([
  'GetMapping', 'PostMapping', 'PutMapping', 'DeleteMapping', 'PatchMapping',
  'RequestMapping', 'KafkaListener', 'MessageMapping', 'Scheduled', 'EventListener',
]);
const JAVA_HTTP_METHOD_BY_ANNOTATION = {
  GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT',
  DeleteMapping: 'DELETE', PatchMapping: 'PATCH',
};

// Best-effort extraction of a Java method's annotations (from its `modifiers`
// child) — name + raw argument-list text (good enough to regex a path/method
// literal out of, no need for a full annotation-value AST walk).
function extractJavaAnnotations(methodNode) {
  const result = [];
  for (let i = 0; i < methodNode.childCount; i++) {
    const c = methodNode.child(i);
    if (c.type !== 'modifiers') continue;
    for (let j = 0; j < c.namedChildCount; j++) {
      const m = c.namedChild(j);
      if (m.type !== 'marker_annotation' && m.type !== 'annotation') continue;
      const nameNode = m.childForFieldName('name');
      if (!nameNode) continue;
      const argsNode = m.type === 'annotation' ? m.childForFieldName('arguments') : null;
      result.push({ name: nameNode.text, argsText: argsNode ? argsNode.text : null });
    }
  }
  return result;
}

function isJavaEntryPoint(annotations) {
  return annotations.some(a => JAVA_ENTRY_ANNOTATIONS.has(a.name));
}

// Determines {method, path} from a Spring route-mapping annotation. Returns
// null for non-HTTP entry points (e.g. @KafkaListener, @Scheduled).
function detectJavaRouteInfo(annotations) {
  for (const a of annotations) {
    const method = JAVA_HTTP_METHOD_BY_ANNOTATION[a.name];
    if (method) {
      const pathMatch = a.argsText && a.argsText.match(/"([^"]+)"/);
      return { method, path: pathMatch ? pathMatch[1] : null };
    }
    if (a.name === 'RequestMapping') {
      const pathMatch = a.argsText && a.argsText.match(/"([^"]+)"/);
      const methodMatch = a.argsText && a.argsText.match(/RequestMethod\.(\w+)/);
      return { method: methodMatch ? methodMatch[1] : null, path: pathMatch ? pathMatch[1] : null };
    }
  }
  return null;
}

function collectDeclsJava(fileRoot, repoName, fp) {
  const decls = [];
  const allNames = new Map();

  function emit(type, name, qn, declNode, className, entry, routeInfo, abstract) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({
      id, type, name, qualifiedName: qn, node: declNode, line, className,
      entry: entry ? 1 : 0, routeInfo: routeInfo || null, abstract: !!abstract,
    });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function walkClassBody(body, className) {
    for (let i = 0; i < body.namedChildCount; i++) {
      const c = body.namedChild(i);
      if (c.type === 'method_declaration') {
        const nameNode = c.childForFieldName('name');
        const mName = nameNode ? nameNode.text : '__anon';
        const annotations = extractJavaAnnotations(c);
        emit('method', mName, `${className}.${mName}`, c, className,
          isJavaEntryPoint(annotations), detectJavaRouteInfo(annotations), !c.childForFieldName('body'));
      } else if (c.type === 'constructor_declaration') {
        emit('constructor', 'constructor', `${className}.constructor`, c, className);
      } else if (c.type === 'class_declaration' || c.type === 'interface_declaration' || c.type === 'record_declaration' || c.type === 'enum_declaration') {
        const nested = c.childForFieldName('name');
        const nestedName = nested ? nested.text : '__anon';
        const nestedBody = c.childForFieldName('body');
        if (nestedBody) walkClassBody(nestedBody, `${className}.${nestedName}`);
      }
    }
  }

  function walkNode(node) {
    if (!node) return;
    if (node.type === 'class_declaration' || node.type === 'interface_declaration' || node.type === 'enum_declaration' || node.type === 'record_declaration') {
      const nameNode = node.childForFieldName('name');
      const className = nameNode ? nameNode.text : `__anon_L${node.startPosition.row + 1}`;
      const body = node.childForFieldName('body');
      if (body) walkClassBody(body, className);
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i));
  }

  walkNode(fileRoot);
  return { decls, allNames };
}

// ─── Receiver typing (Java) ──────────────────────────────────────────────────
// Same idea as the Kotlin/Swift pass: fields, parameters and locals with a declared (or constructed) type give
// `recv.m()` a receiver type; resolution then goes through `Type.m`, supertypes and interface implementations.
function javaTypeName(n) {
  if (!n) return null;
  if (n.type === 'type_identifier') return n.text === 'var' ? null : n.text;
  if (n.type === 'generic_type') { const f = firstChildOfType(n, 'type_identifier') || firstChildOfType(n, 'scoped_type_identifier'); return javaTypeName(f); }
  if (n.type === 'scoped_type_identifier') { let last = null; for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text; return last; }
  return null;
}

function collectJavaTypeInfo(root, types) {
  (function walk(n) {
    if (n.type === 'class_declaration' || n.type === 'interface_declaration' || n.type === 'enum_declaration' || n.type === 'record_declaration') {
      const nm = n.childForFieldName('name');
      if (nm) {
        let t = types.get(nm.text);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(nm.text, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'superclass') { const s = javaTypeName(c.namedChild(0)); if (s) t.supers.add(s); }
          else if (c.type === 'super_interfaces' || c.type === 'extends_interfaces') {
            const tl = firstChildOfType(c, 'type_list');
            if (tl) for (let j = 0; j < tl.namedChildCount; j++) { const s = javaTypeName(tl.namedChild(j)); if (s) t.supers.add(s); }
          } else if (c.type === 'formal_parameters') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const p = c.namedChild(j);
              const ty = javaTypeName(p.childForFieldName('type')), pn = p.childForFieldName('name');
              if (ty && pn) t.fields.set(pn.text, ty);
            }
          }
        }
        const body = n.childForFieldName('body');
        if (body) for (let i = 0; i < body.namedChildCount; i++) {
          const f = body.namedChild(i);
          if (f.type !== 'field_declaration') continue;
          const ty = javaTypeName(f.childForFieldName('type'));
          if (!ty) continue;
          for (let j = 0; j < f.namedChildCount; j++) {
            const v = f.namedChild(j);
            const vn = v.type === 'variable_declarator' ? v.childForFieldName('name') : null;
            if (vn) t.fields.set(vn.text, ty);
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

function javaLocalEnv(methodNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'formal_parameter' || c.type === 'spread_parameter') {
        const ty = javaTypeName(c.childForFieldName('type')) || javaTypeName(c.namedChild(0));
        const nm = c.childForFieldName('name') || firstChildOfType(c, 'variable_declarator');
        const id = nm && nm.type === 'variable_declarator' ? nm.childForFieldName('name') : nm;
        if (ty && id) env.set(id.text, ty);
      } else if (c.type === 'local_variable_declaration') {
        const declared = javaTypeName(c.childForFieldName('type'));
        for (let j = 0; j < c.namedChildCount; j++) {
          const v = c.namedChild(j);
          if (v.type !== 'variable_declarator') continue;
          const vn = v.childForFieldName('name'), val = v.childForFieldName('value');
          const ty = declared || (val && val.type === 'object_creation_expression' ? javaTypeName(val.childForFieldName('type')) : null);
          if (vn && ty) env.set(vn.text, ty);
        }
      } else if (c.type === 'enhanced_for_statement') {
        const ty = javaTypeName(c.childForFieldName('type')), nm = c.childForFieldName('name');
        if (ty && nm) env.set(nm.text, ty);
      }
      if (c.type !== 'method_declaration' && c.type !== 'class_declaration') walk(c);
    }
  })(methodNode);
  return env;
}

function typeOfJavaExpr(n, cx) {
  if (!n) return null;
  const tc = cx.tc;
  switch (n.type) {
    case 'this': return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression': return typeOfJavaExpr(n.namedChild(0), cx);
    case 'cast_expression': { const t = javaTypeName(n.childForFieldName('type')); return t ? { type: t } : null; }
    case 'object_creation_expression': { const t = javaTypeName(n.childForFieldName('type')); return t ? { type: t } : null; }
    case 'identifier': {
      if (cx.env.has(n.text)) return { type: cx.env.get(n.text) };
      if (cx.owner) { const ft = findField(cx.owner, n.text, tc); if (ft) return { type: ft }; }
      return /^[A-Z]/.test(n.text) ? { type: n.text, isStatic: true } : null;
    }
    case 'field_access': {
      const base = typeOfJavaExpr(n.childForFieldName('object'), cx), f = n.childForFieldName('field');
      if (!base || !f) return null;
      const ft = findField(base.type, f.text, tc);
      if (ft) return { type: ft };
      return base.isStatic && /^[A-Z]/.test(f.text) ? { type: f.text, isStatic: true } : null;
    }
    case 'method_invocation': {
      const obj = n.childForFieldName('object'), nm = n.childForFieldName('name');
      const base = obj ? typeOfJavaExpr(obj, cx) : (cx.owner ? { type: cx.owner } : null);
      const rt = base && nm ? findReturnType(base.type, nm.text, tc) : null;
      return rt ? { type: rt } : null;
    }
    default: return null;
  }
}

const JAVA_STDLIB_MEMBERS = new Set([
  'get', 'put', 'add', 'size', 'stream', 'collect', 'orElse', 'orElseThrow', 'isPresent', 'equals', 'hashCode',
  'getMessage', 'name', 'toString', 'getClass', 'values', 'valueOf', 'of', 'ofNullable', 'getPath', 'getBody',
  'getHeaders', 'getRequest', 'map', 'filter', 'forEach', 'toList', 'isEmpty', 'contains', 'append', 'format',
]);

function processJavaRepo(repoName, db, ins) {
  const repoDir = path.join(CODE_DIR, repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const files = collectFiles(repoDir, ['.java'], JAVA_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(4)} files (java)`);
  if (files.length === 0) return;

  const parser = new Parser();
  parser.setLanguage(Java);

  const perFile = new Map();
  const byNameAnywhere = new Map();
  const tc = { types: new Map(), byTypeMember: new Map(), abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  const addTypeMember = (key, id) => {
    if (!tc.byTypeMember.has(key)) tc.byTypeMember.set(key, []);
    tc.byTypeMember.get(key).push(id);
  };
  let nodeCount = 0;

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames } = collectDeclsJava(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;
    collectJavaTypeInfo(tree.rootNode, tc.types);

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      if (d.abstract) tags.push('abstract');
      const sig = `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${d.line}`,
        repoName, fp, comp, d.entry || 0, JSON.stringify(tags),
        d.routeInfo ? d.routeInfo.method : null, d.routeInfo ? d.routeInfo.path : null);
      nodeCount++;
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      const memberKey = `${d.className}.${d.name}`;
      if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
      byNameAnywhere.get(memberKey).push(d.id);
      const lastSeg = d.className.split('.').pop();
      addTypeMember(`${lastSeg}.${d.name}`, d.id);
      if (d.abstract) tc.abstractIds.add(d.id);
      if (d.type === 'method') {
        const rt = javaTypeName(d.node.childForFieldName('type'));
        if (rt && !tc.retTypes.has(`${lastSeg}.${d.name}`)) tc.retTypes.set(`${lastSeg}.${d.name}`, rt);
      }
    }
    perFile.set(abs, { fp, decls, allNames });
  }
  for (const [name, info] of tc.types) {
    for (const s of info.supers) {
      if (!tc.subs.has(s)) tc.subs.set(s, new Set());
      tc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(5)} nodes`);

  let edgeCount = 0;
  const BOUNDARY_TYPES = new Set(['method_declaration', 'constructor_declaration']);

  for (const [abs, data] of perFile) {
    const { fp, decls, allNames } = data;
    for (const d of decls) {
      let cx = null;
      const typingContext = () => {
        if (cx) return cx;
        const owner = d.className.split('.').reverse().find(s => tc.types.has(s)) || null;
        cx = { tc, owner, env: javaLocalEnv(d.node) };
        return cx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child !== node && BOUNDARY_TYPES.has(child.type) && child !== d.node) {
            walkCalls(child);
            continue;
          }
          if (child.type === 'method_invocation' || child.type === 'object_creation_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            let name, calleeText, receiver;
            if (child.type === 'object_creation_expression') {
              const typeNode = child.childForFieldName('type');
              name = typeNode ? `${typeNode.text}.constructor` : null;
              calleeText = typeNode ? typeNode.text : child.text.slice(0, 80);
            } else {
              const nameNode = child.childForFieldName('name');
              name = nameNode ? nameNode.text : null;
              calleeText = nameNode ? nameNode.text : child.text.slice(0, 80);
              receiver = child.childForFieldName('object');
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else {
              // this.foo() — cheap same-class heuristic (2.1.1), then declared receiver types, then name-based fallbacks.
              let targets = [], cands = null, typedMiss = null;
              const isCreation = child.type === 'object_creation_expression';
              const isThis = !!(receiver && receiver.type === 'this');
              if (isThis && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) targets = [{ id: same[0], how: 'same-class' }];
              }
              if (!targets.length && !isCreation) {
                const c = typingContext();
                const typeNameOf = isThis ? { type: c.owner } : (receiver ? (receiver.type === 'super' ? null : typeOfJavaExpr(receiver, c)) : (c.owner ? { type: c.owner } : null));
                if (receiver && receiver.type === 'super') {
                  const sup = c.owner && tc.types.get(c.owner) ? tc.types.get(c.owner).supers : [];
                  let found = null;
                  for (const s of sup) { found = findMembers(s, name, tc); if (found) break; }
                  if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'receiver-type' }));
                  else typedMiss = { known: false };
                } else if (typeNameOf && typeNameOf.type) {
                  const found = findMembers(typeNameOf.type, name, tc);
                  if (found) {
                    const how = (!receiver || isThis) ? 'same-class' : 'receiver-type';
                    targets = found.slice(0, 4).map(id => ({ id, how }));
                    if (found.some(id => tc.abstractIds.has(id))) {
                      for (const id of implementationsOf(typeNameOf.type, name, tc)) targets.push({ id, how: 'implementation' });
                    }
                  } else if (receiver) typedMiss = { known: tc.types.has(typeNameOf.type) };
                }
                if (!targets.length && !typedMiss && receiver && !isThis && JAVA_STDLIB_MEMBERS.has(name)) typedMiss = { known: false };
              }
              if (!targets.length && !typedMiss) {
                const sameFile = allNames.get(name);
                if (sameFile) targets = [{ id: sameFile, how: receiver ? 'same-file-name' : 'same-file' }];
              }
              if (!targets.length && !typedMiss) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) targets = [{ id: candidates[0], how: receiver ? 'unique-member-name' : 'unique-name' }];
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              if (targets.length === 1 && targets[0].id === d.id && receiver && !isThis && targets[0].how !== 'receiver-type') targets = [];
              if (targets.length) {
                const isDynamic = isCreation ? 0 : (receiver ? 1 : 0);
                const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
                for (const t of targets) {
                  ins.edge.run(d.id, t.id, site, repoName, repoName, 0, 0, isConditional, isDynamic, t.how);
                  edgeCount++;
                }
              } else {
                const reason = isCreation
                  ? REASON_EXTERNAL
                  : (typedMiss ? (typedMiss.known ? REASON_TYPE_ALIAS : REASON_EXTERNAL) : classifyMemberReason(name, 'java'));
                ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, cands);
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

// ─── Kotlin / Swift (native mobile) ─────────────────────────────────────────
// Both grammars share the same shape for our purposes: a container
// (class_declaration/object_declaration/protocol_declaration/...) holding a
// class_body of function_declaration nodes, plus top-level function_declaration
// nodes; calls are call_expression(simple_identifier | navigation_expression).
// No type-checker backing this (same simplicity tier as the existing Java
// pass) — same-file scope + repo-wide-unambiguous-name heuristic only.

function firstChildOfType(node, type) {
  for (let i = 0; i < node.namedChildCount; i++) {
    if (node.namedChild(i).type === type) return node.namedChild(i);
  }
  return null;
}

function collectDeclsCLike(fileRoot, repoName, fp, containerTypes) {
  const decls = [];
  const allNames = new Map();

  function emit(type, name, qn, declNode, className, containerNode, abstract, closure) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className, containerNode: containerNode || null, abstract: !!abstract, closure: !!closure });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function bodyOf(node) {
    return firstChildOfType(node, 'class_body') || firstChildOfType(node, 'enum_class_body') || firstChildOfType(node, 'protocol_body');
  }

  // Interface/protocol requirements and abstract members have no body: kept as nodes (call targets, API surface) but tagged 'abstract'.
  function hasBody(fn) {
    return !!firstChildOfType(fn, 'function_body') || (fn.type === 'init_declaration' && fn.text.includes('{'));
  }

  // The Kotlin/Swift grammars wrap members they cannot fully parse in ERROR nodes; look through them.
  function members(parent, out) {
    for (let i = 0; i < parent.namedChildCount; i++) {
      const c = parent.namedChild(i);
      if (c.type === 'ERROR') members(c, out); else out.push(c);
    }
    return out;
  }

  function containerName(node) {
    const nameNode = firstChildOfType(node, 'type_identifier') || firstChildOfType(node, 'user_type');
    if (nameNode) return nameNode.text;
    return node.type === 'companion_object' ? 'Companion' : `__anon_L${node.startPosition.row + 1}`;
  }

  function walkBody(body, className, containerNode) {
    for (const c of members(body, [])) {
      if (c.type === 'function_declaration' || c.type === 'init_declaration' || c.type === 'protocol_function_declaration') {
        const nameNode = c.type === 'init_declaration' ? null : firstChildOfType(c, 'simple_identifier');
        const mName = c.type === 'init_declaration' ? 'init' : (nameNode ? nameNode.text : '__anon');
        const qn = `${className}.${mName}`;
        emit('method', mName, qn, c, className, containerNode, c.type === 'protocol_function_declaration' || !hasBody(c));
        collectNested(c, qn);
      } else if (containerTypes.has(c.type)) {
        const nestedBody = bodyOf(c);
        if (nestedBody) walkBody(nestedBody, `${className}.${containerName(c)}`, c);
      } else if (c.type === 'property_declaration' && closureProperty(c, className, containerNode)) {
        // closures of a dependency client / closure-valued property are nodes (see closureProperty)
      } else {
        collectNested(c, className);
      }
    }
  }

  // Swift dependency clients keep their logic in closures: `static let live = .init(fetch: { ... })` or
  // `var handler: () -> Void = { ... }`. Each labelled closure becomes a node named after its label so that
  // `client.fetch()` can resolve to it. Test doubles (mock/preview/failing/...) are skipped; inline
  // closures passed to map/filter/etc. are not modelled.
  const CLOSURE_SKIP = /^(test|mock|stub|fake|preview|failing|unimplemented|noop)|(Mock|Stub|Fake|Preview|Failing|Unimplemented|Noop|TestValue|PreviewValue)$/;
  function closureProperty(prop, className, containerNode) {
    if (!containerTypes.has('protocol_declaration')) return false; // Swift only
    const pat = firstChildOfType(prop, 'pattern');
    const nameNode = pat && firstChildOfType(pat, 'simple_identifier');
    if (!nameNode || CLOSURE_SKIP.test(nameNode.text)) return false;
    const pName = nameNode.text;
    const mods = firstChildOfType(prop, 'modifiers');
    const isStatic = !!mods && /\bstatic\b/.test(mods.text);
    let any = false;
    for (let i = 0; i < prop.namedChildCount; i++) {
      const c = prop.namedChild(i);
      if (c.type === 'lambda_literal') {
        emit('closure', pName, `${className}.${pName}`, c, className, containerNode, false, true);
        collectNested(c, `${className}.${pName}`);
        any = true;
      } else if (c.type === 'call_expression' && isStatic) {
        const suffix = firstChildOfType(c, 'call_suffix');
        const args = suffix && firstChildOfType(suffix, 'value_arguments');
        const labelled = [];
        if (args) {
          for (let j = 0; j < args.namedChildCount; j++) {
            const a = args.namedChild(j);
            const lam = a.type === 'value_argument' ? firstChildOfType(a, 'lambda_literal') : null;
            if (!lam) continue;
            const lbl = firstChildOfType(a, 'value_argument_label');
            const lblName = lbl && firstChildOfType(lbl, 'simple_identifier');
            labelled.push([lblName ? lblName.text : `arg${j}`, lam]);
          }
        }
        const trailing = suffix && firstChildOfType(suffix, 'lambda_literal');
        if (trailing) labelled.push(['trailing', trailing]);
        for (const [label, lam] of labelled) {
          emit('closure', label, `${className}.${pName}.${label}`, lam, `${className}.${pName}`, containerNode, false, true);
          collectNested(lam, `${className}.${pName}.${label}`);
          any = true;
        }
      }
    }
    return any;
  }

  // Local functions, local classes and anonymous objects (also inside property initialisers) are nodes of their own.
  function collectNested(node, parentQn) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'function_declaration' || c.type === 'init_declaration') {
        const nameNode = c.type === 'init_declaration' ? null : firstChildOfType(c, 'simple_identifier');
        const nName = c.type === 'init_declaration' ? 'init' : (nameNode ? nameNode.text : '__anon');
        const qn = `${parentQn}.${nName}`;
        emit('function', nName, qn, c, parentQn, null, !hasBody(c));
        collectNested(c, qn);
      } else if (containerTypes.has(c.type) || c.type === 'object_literal') {
        const b = bodyOf(c);
        if (b) walkBody(b, `${parentQn}.${containerName(c)}`, c); else collectNested(c, parentQn);
      } else {
        collectNested(c, parentQn);
      }
    }
  }

  function walkNode(node) {
    if (!node) return;
    if (containerTypes.has(node.type)) {
      const className = containerName(node);
      const body = bodyOf(node);
      if (body) { walkBody(body, className, node); return; }
    }
    if (node.type === 'function_declaration') {
      const nameNode = firstChildOfType(node, 'simple_identifier');
      const fName = nameNode ? nameNode.text : `__anon_L${node.startPosition.row + 1}`;
      emit('function', fName, fName, node, null, null, !hasBody(node));
      collectNested(node, fName);
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i));
  }

  walkNode(fileRoot);
  return { decls, allNames };
}

// ─── Mobile entry points (Kotlin / Swift) ───────────────────────────────────
// A mobile app has no HTTP routes — its entry points are framework callbacks
// the OS invokes (lifecycle, push, deep links), so nothing in the repo calls
// them and they'd otherwise all be reported as dead code. Detection is
// name + supertype/conformance based (no type checker), same tier as the rest
// of this pass. SwiftUI `@main struct X: App` has no function node, so it is
// not covered.
const KOTLIN_LIFECYCLE_FUNCS = new Set([
  'onCreate', 'onNewIntent', 'onStart', 'onResume', 'onReceive', 'onMessageReceived',
  'onNewToken', 'onStartCommand', 'onBind', 'onHandleIntent', 'doWork', 'onCreateView',
  'onViewCreated', 'onActivityResult', 'onRequestPermissionsResult',
]);
const KOTLIN_FRAMEWORK_SUPERTYPE = /\b(\w*Activity|\w*Fragment|\w*Service|\w*Receiver|\w*Application|ContentProvider|\w*Worker)\b/;

function isKotlinEntryPoint(d) {
  if (d.type === 'function' && d.name === 'main') return true;
  if (!d.containerNode || !KOTLIN_LIFECYCLE_FUNCS.has(d.name)) return false;
  const mods = firstChildOfType(d.node, 'modifiers');
  if (!mods || !/\boverride\b/.test(mods.text)) return false;
  const text = d.containerNode.text;
  const brace = text.indexOf('{');
  const header = brace === -1 ? text : text.slice(0, brace);
  return KOTLIN_FRAMEWORK_SUPERTYPE.test(header);
}

const SWIFT_DELEGATE_PROTOCOLS = /\b(UIApplicationDelegate|UISceneDelegate|UIWindowSceneDelegate|UNUserNotificationCenterDelegate|MessagingDelegate)\b/;
const SWIFT_DELEGATE_FUNCS = new Set([
  'application', 'scene', 'sceneDidBecomeActive', 'sceneWillResignActive',
  'sceneWillEnterForeground', 'sceneDidEnterBackground', 'sceneDidDisconnect',
  'userNotificationCenter', 'messaging',
]);
const SWIFT_VC_SUPERTYPE = /\b(UIViewController|UIHostingController|\w+ViewController)\b/;
const SWIFT_VC_FUNCS = new Set([
  'viewDidLoad', 'viewWillAppear', 'viewDidAppear', 'viewWillDisappear', 'viewDidDisappear', 'loadView',
]);

function isSwiftEntryPoint(d) {
  if (!d.containerNode) return d.type === 'function' && d.name === 'main';
  let conforms = '';
  for (let i = 0; i < d.containerNode.namedChildCount; i++) {
    const c = d.containerNode.namedChild(i);
    if (c.type === 'inheritance_specifier') conforms += ` ${c.text}`;
  }
  if (SWIFT_DELEGATE_FUNCS.has(d.name) && SWIFT_DELEGATE_PROTOCOLS.test(conforms)) return true;
  if (SWIFT_VC_FUNCS.has(d.name) && SWIFT_VC_SUPERTYPE.test(conforms)) return true;
  const mods = firstChildOfType(d.containerNode, 'modifiers');
  return d.name === 'main' && !!mods && /@main\b/.test(mods.text);
}

// ─── Receiver typing (Kotlin / Swift) ────────────────────────────────────────
// Declared types of properties, constructor parameters, function parameters and typed or constructed locals give
// `recv.method()` a receiver type, so it resolves to `Type.method` (through supertypes) instead of any node with that
// name. No type checker: chained calls, lambda parameters and inferred non-constructor values stay untyped.
const TYPE_WRAPPERS = new Set(['nullable_type', 'optional_type', 'parenthesized_type']);

function simpleTypeName(n) {
  if (!n) return null;
  if (n.type === 'user_type') {
    let last = null;
    for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text;
    return last;
  }
  if (TYPE_WRAPPERS.has(n.type)) {
    for (let i = 0; i < n.namedChildCount; i++) { const t = simpleTypeName(n.namedChild(i)); if (t) return t; }
  }
  return null;
}

function constructorType(call) {
  const f = call && call.namedChild(0);
  return f && f.type === 'simple_identifier' && /^[A-Z]/.test(f.text) ? f.text : null;
}

// Name and declared (or constructed) type of a Kotlin/Swift property or local declaration.
function propertyInfo(p) {
  let name = null, type = null, init = null;
  for (let i = 0; i < p.namedChildCount; i++) {
    const c = p.namedChild(i);
    if (c.type === 'variable_declaration') {
      const id = firstChildOfType(c, 'simple_identifier');
      if (id) name = id.text;
      for (let j = 0; j < c.namedChildCount && !type; j++) type = simpleTypeName(c.namedChild(j));
    } else if (c.type === 'pattern') {
      const id = firstChildOfType(c, 'simple_identifier');
      if (id) name = id.text;
    } else if (c.type === 'type_annotation') {
      type = simpleTypeName(c.namedChild(0));
    } else if (c.type === 'call_expression') {
      init = c;
    }
  }
  if (!type && init) type = constructorType(init);
  // Swift `@Dependency(\.x) var x`: the type comes from `extension DependencyValues { var x: T }`, resolved lazily.
  if (!type) { const dm = /^[^{]*@Dependency\(\\\.(\w+)\)/.exec(p.text.slice(0, 200)); if (dm) type = `@dep:${dm[1]}`; }
  return name ? { name, type } : null;
}

function containerSimpleName(node) {
  if (node.type === 'companion_object') return 'Companion';
  const id = firstChildOfType(node, 'type_identifier');
  if (id) return id.text;
  return simpleTypeName(firstChildOfType(node, 'user_type'));
}

// Supertypes and stored properties of every class/struct/protocol/extension in a file, merged into `types`.
function collectTypeInfo(root, containerTypes, types) {
  (function walk(n) {
    if (containerTypes.has(n.type)) {
      const name = containerSimpleName(n);
      if (name) {
        let t = types.get(name);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(name, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'delegation_specifier' || c.type === 'inheritance_specifier') {
            const ut = c.type === 'inheritance_specifier' ? firstChildOfType(c, 'user_type')
              : (firstChildOfType(c, 'user_type') || (firstChildOfType(c, 'constructor_invocation') && firstChildOfType(firstChildOfType(c, 'constructor_invocation'), 'user_type')));
            const s = simpleTypeName(ut);
            if (s && s !== name) t.supers.add(s);
          } else if (c.type === 'primary_constructor') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const cp = c.namedChild(j);
              if (cp.type !== 'class_parameter' || !firstChildOfType(cp, 'binding_pattern_kind')) continue;
              const id = firstChildOfType(cp, 'simple_identifier');
              let ty = null;
              for (let k = 0; k < cp.namedChildCount && !ty; k++) ty = simpleTypeName(cp.namedChild(k));
              if (id && ty) t.fields.set(id.text, ty);
            }
          } else if (c.type === 'class_body' || c.type === 'enum_class_body' || c.type === 'protocol_body') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const m = c.namedChild(j);
              if (m.type !== 'property_declaration') continue;
              const info = propertyInfo(m);
              if (info && info.type) t.fields.set(info.name, info.type);
            }
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

// Kotlin `fun Receiver.name()`: the user_type that precedes the function name.
function extensionReceiverType(fn) {
  for (let i = 0; i < fn.namedChildCount; i++) {
    const c = fn.namedChild(i);
    if (c.type === 'simple_identifier') return null;
    if (c.type === 'user_type' || c.type === 'nullable_type') return simpleTypeName(c);
  }
  return null;
}

// Parameters and locals of one function body, name -> type name.
function buildLocalEnv(fnNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'parameter') {
        let name = null, ty = null;
        for (let j = 0; j < c.namedChildCount; j++) {
          const p = c.namedChild(j);
          if (p.type === 'simple_identifier') name = p.text;
          else if (!ty) ty = simpleTypeName(p);
        }
        if (name && ty) env.set(name, ty);
      } else if (c.type === 'property_declaration') {
        const info = propertyInfo(c);
        if (info && info.type) env.set(info.name, info.type);
      }
      if (c.type !== 'function_declaration' && c.type !== 'class_declaration') walk(c);
    }
  })(fnNode);
  return env;
}

function typeChain(start, tc) {
  const out = [], seen = new Set(), queue = [start];
  while (queue.length && out.length < 16) {
    const t = queue.shift();
    if (seen.has(t)) continue;
    seen.add(t); out.push(t);
    const info = tc.types.get(t);
    if (info) for (const s of info.supers) queue.push(s);
  }
  return out;
}

function findField(type, field, tc) {
  for (const t of typeChain(type, tc)) {
    const info = tc.types.get(t);
    const ft = info && info.fields.get(field);
    if (ft) return resolveDep(ft, tc);
  }
  return null;
}

function resolveDep(t, tc) {
  if (!t || !t.startsWith('@dep:')) return t;
  const dv = tc.types.get('DependencyValues');
  const r = dv && dv.fields.get(t.slice(5));
  return r && !r.startsWith('@dep:') ? r : null;
}

// Declared return type of a Kotlin/Swift function (a type child after the name; before it, a Kotlin extension receiver).
function returnTypeOf(fn) {
  let seenName = false, ret = null;
  for (let i = 0; i < fn.namedChildCount; i++) {
    const c = fn.namedChild(i);
    if (c.type === 'simple_identifier') seenName = true;
    else if (seenName && (c.type === 'user_type' || c.type === 'nullable_type' || c.type === 'optional_type')) ret = simpleTypeName(c);
  }
  return ret;
}

function findReturnType(type, name, tc) {
  for (const t of typeChain(type, tc)) {
    const r = tc.retTypes.get(`${t}.${name}`);
    if (r) return r;
  }
  return null;
}

function findMembers(type, name, tc) {
  for (const t of typeChain(type, tc)) {
    const ids = tc.byTypeMember.get(`${t}.${name}`);
    if (ids && ids.length) return ids;
  }
  return null;
}

// Concrete members that override an abstract (interface/protocol) member, found through the subtypes of its owner.
function implementationsOf(type, name, tc) {
  const bound = tc.binds.get(type);
  if (bound) {
    const picked = [];
    for (const impl of bound) for (const id of (tc.byTypeMember.get(`${impl}.${name}`) || [])) if (!tc.abstractIds.has(id)) picked.push(id);
    return picked.slice(0, 8);
  }
  const out = [], seen = new Set([type]), queue = [type];
  while (queue.length && seen.size < 40) {
    const t = queue.shift();
    for (const s of (tc.subs.get(t) || [])) {
      if (seen.has(s)) continue;
      seen.add(s); queue.push(s);
      if (TEST_DOUBLE_TYPE.test(s)) continue;
      for (const id of (tc.byTypeMember.get(`${s}.${name}`) || [])) {
        if (!tc.abstractIds.has(id)) out.push(id);
      }
    }
  }
  return out.slice(0, 8);
}

function typeOfExpr(n, cx) {
  if (!n) return null;
  const tc = cx.tc;
  switch (n.type) {
    case 'this_expression':
    case 'self_expression':
      return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression':
      return typeOfExpr(n.namedChild(0), cx);
    case 'simple_identifier': {
      const nm = n.text;
      if (cx.env.has(nm)) { const et = resolveDep(cx.env.get(nm), tc); return et ? { type: et } : null; }
      if (cx.owner) { const ft = findField(cx.owner, nm, tc); if (ft) return { type: ft }; }
      return /^[A-Z]/.test(nm) ? { type: nm, isStatic: true } : null;
    }
    case 'navigation_expression': {
      const suf = n.namedChild(n.namedChildCount - 1);
      const id = suf && suf.type === 'navigation_suffix' ? firstChildOfType(suf, 'simple_identifier') : null;
      const base = id ? typeOfExpr(n.namedChild(0), cx) : null;
      if (!base) return null;
      const ft = findField(base.type, id.text, tc);
      if (ft) return { type: ft };
      return base.isStatic && /^[A-Z]/.test(id.text) ? { type: id.text, isStatic: true } : null;
    }
    case 'call_expression': {
      const t = constructorType(n);
      if (t) return { type: t };
      const callee = n.namedChild(0);
      if (callee && callee.type === 'navigation_expression') {
        const suf = callee.namedChild(callee.namedChildCount - 1);
        const id = suf && suf.type === 'navigation_suffix' ? firstChildOfType(suf, 'simple_identifier') : null;
        const base = id ? typeOfExpr(callee.namedChild(0), cx) : null;
        const rt = base ? findReturnType(base.type, id.text, tc) : null;
        return rt ? { type: rt } : null;
      }
      if (callee && callee.type === 'simple_identifier' && cx.owner) {
        const rt = findReturnType(cx.owner, callee.text, tc);
        return rt ? { type: rt } : null;
      }
      return null;
    }
    default:
      return null;
  }
}

function processCLikeRepo(repoName, db, ins, opts) {
  const repoDir = path.join(CODE_DIR, repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const prefixes = REPO_EXCLUDE_PREFIXES[repoName] || [];
  const files = collectFiles(repoDir, opts.exts, opts.excludeSuffixes)
    .filter(abs => !prefixes.some(p => rel(abs, repoDir).startsWith(p)));
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (${opts.langLabel})`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(opts.parserLang);

  const perFile = new Map();
  const byNameAnywhere = new Map();
  const tc = { types: new Map(), byTypeMember: new Map(), abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  const addTypeMember = (key, id) => {
    if (!tc.byTypeMember.has(key)) tc.byTypeMember.set(key, []);
    tc.byTypeMember.get(key).push(id);
  };
  let nodeCount = 0;

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (opts.langLabel === 'kotlin' && tree.rootNode.hasError) {
      const patched = src.replace(KOTLIN_ANNOTATED_MODIFIER, (m, anns, vis, kw) => `${vis} ${anns}${kw}`);
      if (patched !== src) {
        try {
          const t2 = parseSource(parser, patched);
          if (countParseErrors(t2.rootNode) < countParseErrors(tree.rootNode)) tree = t2;
        } catch { /* keep the original tree */ }
      }
    }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames } = collectDeclsCLike(tree.rootNode, repoName, fp, opts.containerTypes);
    if (decls.length) cv.withNodes++;
    collectTypeInfo(tree.rootNode, opts.containerTypes, tc.types);

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      if (d.abstract) tags.push('abstract');
      if (d.closure) tags.push('closure');
      const sig = `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${d.line}`,
        repoName, fp, comp, (opts.isEntryPoint && opts.isEntryPoint(d)) ? 1 : 0,
        JSON.stringify(tags), null, null);
      nodeCount++;
      if (opts.langLabel === 'kotlin' && d.node.type === 'function_declaration' && !NATIVE_TEST_PATH.test(fp)) {
        const ftext = d.node.text;
        const head = ftext.slice(0, Math.max(0, ftext.indexOf('fun ')));
        const rm = /@(GET|POST|PUT|DELETE|PATCH|HEAD)\(\s*"([^"$]+)"/.exec(head);
        if (rm) ins.httpCall.run(d.id, repoName, rm[1], rm[2], head.trim().slice(0, 160));
        if (d.abstract && /@Binds\b/.test(head) && !/@Into/.test(head)) {
          const params = firstChildOfType(d.node, 'function_value_parameters');
          const prm = params && firstChildOfType(params, 'parameter');
          let impl = null, iface = null;
          if (prm) for (let k = 0; k < prm.namedChildCount && !impl; k++) impl = simpleTypeName(prm.namedChild(k));
          for (let k = 0; k < d.node.namedChildCount; k++) { const ck = d.node.namedChild(k); if (ck.type === 'user_type' || ck.type === 'nullable_type') iface = simpleTypeName(ck); }
          if (impl && iface && impl !== iface) {
            if (!tc.binds.has(iface)) tc.binds.set(iface, new Set());
            tc.binds.get(iface).add(impl);
          }
        }
      }
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
        const segs = d.className.split('.');
        addTypeMember(`${segs[segs.length - 1]}.${d.name}`, d.id);
        if (d.node.type === 'function_declaration' && d.type === 'method') {
          const rt = returnTypeOf(d.node);
          if (rt && !tc.retTypes.has(`${segs[segs.length - 1]}.${d.name}`)) tc.retTypes.set(`${segs[segs.length - 1]}.${d.name}`, rt);
        }
        if (segs[segs.length - 1] === 'Companion' && segs.length > 1) addTypeMember(`${segs[segs.length - 2]}.${d.name}`, d.id);
        // Closures of a dependency client's live implementation are the client's members (test doubles are not).
        if (d.closure && segs.length > 1 && /^(live|liveValue|shared|production|`default`|default)$/.test(segs[segs.length - 1])) addTypeMember(`${segs[segs.length - 2]}.${d.name}`, d.id);
      } else if (d.node.type === 'function_declaration') {
        const ext = extensionReceiverType(d.node);
        if (ext) addTypeMember(`${ext}.${d.name}`, d.id);
      }
      if (d.abstract) tc.abstractIds.add(d.id);
    }
    perFile.set(abs, { fp, decls, allNames });
  }
  for (const [name, info] of tc.types) {
    for (const s of info.supers) {
      if (!tc.subs.has(s)) tc.subs.set(s, new Set());
      tc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;

  for (const [, data] of perFile) {
    const { fp, decls, allNames } = data;
    for (const d of decls) {
      let cx = null; // receiver-typing context, built on first use
      const typingContext = () => {
        if (cx) return cx;
        let owner = null;
        const segs = (d.className || '').split('.');
        for (let i = segs.length - 1; i >= 0 && !owner; i--) if (tc.types.has(segs[i])) owner = segs[i];
        cx = { tc, owner, env: buildLocalEnv(d.node) };
        return cx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          const suffixNode = child.type === 'call_expression' ? child.namedChild(1) : null;
          const isSubscript = !!suffixNode && suffixNode.type === 'call_suffix' && suffixNode.text.startsWith('[');
          if (child.type === 'call_expression' && !isSubscript) {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const callee = child.namedChild(0);
            let name, calleeText, isSelfReceiver = false, receiverNode = null;
            if (!callee) {
              name = null; calleeText = child.text.slice(0, 80);
            } else if (callee.type === 'simple_identifier') {
              name = callee.text; calleeText = name;
            } else if (callee.type === 'navigation_expression') {
              const suffix = callee.namedChild(callee.namedChildCount - 1);
              const receiver = callee.namedChild(0);
              name = (suffix && suffix.type === 'navigation_suffix')
                ? suffix.text.replace(/^\./, '')
                : null;
              calleeText = callee.text.slice(0, 80);
              receiverNode = receiver;
              isSelfReceiver = !!(receiver && (receiver.text === 'this' || receiver.text === 'self'));
            } else {
              name = null; calleeText = child.text.slice(0, 80);
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else {
              // this.foo() / self.foo() — cheap same-class heuristic (2.1.1)
              // before the typed and repo-wide name fallbacks.
              let targets = [], cands = null, typedMiss = null;
              const isMember = !!(callee && callee.type === 'navigation_expression');
              if (opts.langLabel === 'swift' && isMember && SWIFT_HTTP_VERBS.has(name) && !NATIVE_TEST_PATH.test(fp)) {
                const reqPath = swiftRequestPath(child);
                if (reqPath) ins.httpCall.run(d.id, repoName, name.toUpperCase(), reqPath, child.text.slice(0, 160));
              }
              if (isSelfReceiver && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) targets = [{ id: same[0], how: 'same-class' }];
              }
              if (!targets.length && isMember && receiverNode) {
                const c = typingContext();
                if (receiverNode.type === 'super_expression') {
                  let found = null;
                  for (const s of (c.owner && tc.types.get(c.owner) ? tc.types.get(c.owner).supers : [])) { found = findMembers(s, name, tc); if (found) break; }
                  if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'receiver-type' }));
                  else typedMiss = { known: false };
                } else {
                  const rt = typeOfExpr(receiverNode, c);
                  if (rt) {
                    const found = findMembers(rt.type, name, tc);
                    if (found) {
                      targets = found.slice(0, 4).map(id => ({ id, how: isSelfReceiver ? 'same-class' : 'receiver-type' }));
                      if (found.some(id => tc.abstractIds.has(id))) {
                        for (const id of implementationsOf(rt.type, name, tc)) targets.push({ id, how: 'implementation' });
                      }
                    } else typedMiss = { known: tc.types.has(rt.type) };
                  }
                }
              }
              if (!targets.length && !typedMiss && isMember && !isSelfReceiver && STDLIB_MEMBERS.has(name)) typedMiss = { known: false };
              if (!targets.length && !typedMiss && !isMember && d.className) {
                const c = typingContext();
                const found = c.owner ? findMembers(c.owner, name, tc) : null;
                if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'same-class' }));
              }
              if (!targets.length && !typedMiss) {
                const sameFile = allNames.get(name);
                if (sameFile) targets = [{ id: sameFile, how: isMember ? 'same-file-name' : 'same-file' }];
              }
              if (!targets.length && !typedMiss) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) targets = [{ id: candidates[0], how: isMember ? 'unique-member-name' : 'unique-name' }];
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              // A member call on another object that lands on the enclosing function itself is a call on a different receiver.
              if (targets.length === 1 && targets[0].id === d.id && isMember && !isSelfReceiver && targets[0].how !== 'receiver-type') targets = [];
              if (targets.length) {
                const isDynamic = isMember ? 1 : 0;
                const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
                for (const t of targets) {
                  ins.edge.run(d.id, t.id, site, repoName, repoName, 0, 0, isConditional, isDynamic, t.how);
                  edgeCount++;
                }
              } else {
                const reason = typedMiss ? (typedMiss.known ? REASON_TYPE_ALIAS : REASON_EXTERNAL) : classifyMemberReason(name, opts.langLabel);
                ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, cands);
              }
            }
          }
          if (child.type !== 'function_declaration') walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

function processKotlinRepo(repoName, db, ins) {
  return processCLikeRepo(repoName, db, ins, {
    exts: ['.kt'],
    excludeSuffixes: KOTLIN_EXCLUDE_SUFFIXES,
    langLabel: 'kotlin',
    parserLang: Kotlin,
    containerTypes: new Set(['class_declaration', 'object_declaration', 'interface_declaration', 'companion_object']),
    isEntryPoint: isKotlinEntryPoint,
  });
}

function processSwiftRepo(repoName, db, ins) {
  return processCLikeRepo(repoName, db, ins, {
    exts: ['.swift'],
    excludeSuffixes: SWIFT_EXCLUDE_SUFFIXES,
    langLabel: 'swift',
    parserLang: Swift,
    containerTypes: new Set(['class_declaration', 'protocol_declaration', 'extension_declaration', 'enum_declaration']),
    isEntryPoint: isSwiftEntryPoint,
  });
}

// ─── Go ──────────────────────────────────────────────────────────────────────
// Same simplicity tier as the Java/Kotlin/Swift passes: same-file + repo-wide
// unambiguous-name resolution, receiver-variable lookup for `r.method()`, and
// package-qualified calls (`fmt.Println`) classified by import alias.
const GO_BUILTINS = new Set([
  'len', 'cap', 'append', 'make', 'new', 'panic', 'recover', 'print', 'println',
  'copy', 'delete', 'close', 'complex', 'real', 'imag', 'min', 'max', 'clear',
]);
const GO_HTTP_HANDLER_PARAMS = /http\.ResponseWriter|\*gin\.Context|echo\.Context|\*fiber\.Ctx/;

function collectDeclsGo(fileRoot, repoName, fp) {
  const decls = [];
  const allNames = new Map();
  const importAliases = new Set();
  let pkgName = null;

  function emit(type, name, qn, declNode, className, entry, recvName) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className, entry: entry ? 1 : 0, recvName: recvName || null });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function goEntry(name, declNode) {
    if (name === 'main' && pkgName === 'main') return true;
    const params = declNode.childForFieldName('parameters');
    return !!params && GO_HTTP_HANDLER_PARAMS.test(params.text);
  }

  for (let i = 0; i < fileRoot.namedChildCount; i++) {
    const c = fileRoot.namedChild(i);
    if (c.type === 'package_clause') {
      pkgName = c.text.replace(/^package\s+/, '').trim();
    } else if (c.type === 'import_declaration') {
      (function walkImports(n) {
        if (n.type === 'import_spec') {
          const alias = n.childForFieldName('name');
          const pathNode = n.childForFieldName('path');
          const lit = pathNode ? pathNode.text.replace(/"/g, '') : '';
          const segs = lit.split('/').filter(Boolean);
          const last = /^v\d+$/.test(segs[segs.length - 1] || '') ? segs[segs.length - 2] : segs[segs.length - 1];
          if (alias && alias.text !== '_' && alias.text !== '.') importAliases.add(alias.text);
          else if (last) importAliases.add(last.replace(/^go-/, '').replace(/-go$/, '').replace(/-/g, '_'));
          if (last) importAliases.add(last);
          return;
        }
        for (let j = 0; j < n.namedChildCount; j++) walkImports(n.namedChild(j));
      })(c);
    } else if (c.type === 'function_declaration') {
      const nameNode = c.childForFieldName('name');
      const fName = nameNode ? nameNode.text : `__anon_L${c.startPosition.row + 1}`;
      emit('function', fName, fName, c, null, goEntry(fName, c), null);
    } else if (c.type === 'method_declaration') {
      const nameNode = c.childForFieldName('name');
      const mName = nameNode ? nameNode.text : '__anon';
      let className = '__anon', recvName = null;
      const recv = c.childForFieldName('receiver');
      const recvDecl = recv && recv.namedChild(0);
      if (recvDecl) {
        const rn = recvDecl.childForFieldName('name');
        const rt = recvDecl.childForFieldName('type');
        recvName = rn ? rn.text : null;
        if (rt) className = rt.text.replace(/^\*/, '').replace(/\[.*\]$/, '');
      }
      emit('method', mName, `${className}.${mName}`, c, className, goEntry(mName, c), recvName);
    }
  }
  return { decls, allNames, importAliases };
}

function processGoRepo(repoName, db, ins) {
  const repoDir = path.join(CODE_DIR, repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return { nodeCount: 0, edgeCount: 0 };
  }
  const files = collectFiles(repoDir, ['.go'], GO_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (go)`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(Go);

  const perFile = new Map();
  const byNameAnywhere = new Map();
  let nodeCount = 0;

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames, importAliases } = collectDeclsGo(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, `${d.qualifiedName}()`, `${fp}:${d.line}`,
        repoName, fp, comp, d.entry || 0, JSON.stringify(tags), null, null);
      nodeCount++;
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
      }
    }
    perFile.set(abs, { fp, decls, allNames, importAliases });
  }
  process.stdout.write(` → ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;

  for (const [, data] of perFile) {
    const { fp, decls, allNames, importAliases } = data;
    for (const d of decls) {
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child.type === 'call_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const callee = child.childForFieldName('function');
            let name = null, calleeText = child.text.slice(0, 80), operand = null;
            if (callee && callee.type === 'identifier') {
              name = callee.text; calleeText = name;
            } else if (callee && callee.type === 'selector_expression') {
              const field = callee.childForFieldName('field');
              operand = callee.childForFieldName('operand');
              name = field ? field.text : null;
              calleeText = callee.text.slice(0, 80);
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else if (!operand && GO_BUILTINS.has(name)) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName);
            } else if (operand && operand.type === 'identifier' && importAliases.has(operand.text)) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName);
            } else {
              let toId = null, how = null, cands = null;
              if (operand && d.recvName && operand.text === d.recvName && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) { toId = same[0]; how = 'same-class'; }
              }
              if (!toId && !operand) { toId = allNames.get(name) || null; if (toId) how = 'same-file'; }
              if (!toId) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) { toId = candidates[0]; how = operand ? 'unique-member-name' : 'unique-name'; }
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              if (toId) {
                ins.edge.run(d.id, toId, site, repoName, repoName, 0, 0,
                  isInsideConditional(child, d.node) ? 1 : 0, operand ? 1 : 0, how);
                edgeCount++;
              } else {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_TYPE_ALIAS, repoName, cands);
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

// Computes edgeResolutionCoverage (quantum-toolbox 3.6) blended AND per
// language — a single blended figure can't distinguish a genuine regression
// from the expected effect of adding a harder-to-resolve language (see
// workflow 3.6 / README.md Coverage Scorecard).
function computeEdgeResolutionCoverage(db, repos) {
  const langByRepo = new Map(repos.map(r => [r.name, r.lang]));
  const edgesByRepo = new Map(
    db.prepare('SELECT from_repo r, COUNT(*) n FROM edges GROUP BY from_repo').all().map(x => [x.r, x.n])
  );
  const unresByRepo = new Map(
    db.prepare('SELECT repo r, COUNT(*) n FROM unresolved_calls GROUP BY repo').all().map(x => [x.r, x.n])
  );
  const byLang = {};
  let totalE = 0, totalU = 0;
  for (const [repo, lang] of langByRepo) {
    const e = edgesByRepo.get(repo) || 0;
    const u = unresByRepo.get(repo) || 0;
    totalE += e; totalU += u;
    if (!byLang[lang]) byLang[lang] = { e: 0, u: 0 };
    byLang[lang].e += e; byLang[lang].u += u;
  }
  const byLanguage = {};
  for (const [lang, { e, u }] of Object.entries(byLang)) {
    byLanguage[lang] = `${(e + u) ? Math.round(e / (e + u) * 100) : 0}%`;
  }
  const overall = `${(totalE + totalU) ? Math.round(totalE / (totalE + totalU) * 100) : 0}%`;
  return { overall, byLanguage };
}

// ─── Phase 0: pre-flight size estimate + backend-tier threshold ────────────
// quantum-toolbox code-graph workflow Phase 0 — a size estimate taken BEFORE
// extraction, used to pick (or confirm) the storage backend. This pipeline
// only ever implements the SQLite backend (no YAML writer exists), so the
// "choice" is fixed; the estimate + tier are still computed and persisted for
// audit/traceability rather than skipped, per the checklist's "backend
// threshold applied" + "persisted" requirements.
function preflightSizeEstimate() {
  let fileCount = 0;
  for (const { name, lang } of REPOS) {
    const repoDir = path.join(CODE_DIR, name);
    if (!fs.existsSync(repoDir)) continue;
    const exts = LANG_EXTS[lang] || LANG_EXTS.ts;
    const excl = lang === 'java' ? JAVA_EXCLUDE_SUFFIXES
      : lang === 'kotlin' ? KOTLIN_EXCLUDE_SUFFIXES
      : lang === 'swift' ? SWIFT_EXCLUDE_SUFFIXES
      : lang === 'go' ? GO_EXCLUDE_SUFFIXES
      : lang === 'ruby' || lang === 'objc' ? []
      : TS_EXCLUDE_SUFFIXES;
    fileCount += collectFiles(repoDir, exts, excl).length;
  }
  // ~8 nodes/file, ~4 edges/node — calibrated against this pipeline's own
  // historical extraction-summary.json ratios (nodes/edges per source file).
  const nodeEstimate = fileCount * 8;
  const edgeEstimate = nodeEstimate * 4;
  const tier = (nodeEstimate < 2000 && edgeEstimate < 10000) ? 'yaml'
    : (nodeEstimate < 10000) ? 'warn'
    : 'recommend';
  console.log(`\n  Phase 0 — pre-flight size estimate & backend threshold`);
  console.log(`  Source files:     ${fileCount.toLocaleString()}`);
  console.log(`  Estimated nodes:  ~${nodeEstimate.toLocaleString()}`);
  console.log(`  Estimated edges:  ~${edgeEstimate.toLocaleString()}`);
  console.log(`  Backend tier:     ${tier} \u2192 sqlite (this pipeline implements SQLite only; no prompt needed)`);
  return { fileCount, nodeEstimate, edgeEstimate, tier };
}

// Language processors share the same insert statements; a repo may run several (primary plus configured extras).
function processRepoLanguage(lang, name, db, ins) {
  const ctx = {
    Parser, CODE_DIR, collectFiles, cov, parseSource, rel, nid, calcTags,
    REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS,
  };
  if (lang === 'java') return processJavaRepo(name, db, ins);
  if (lang === 'kotlin') return processKotlinRepo(name, db, ins);
  if (lang === 'swift') return processSwiftRepo(name, db, ins);
  if (lang === 'go') return processGoRepo(name, db, ins);
  if (lang === 'ruby') return processRubyRepo(ctx, name, db, ins);
  if (lang === 'objc') return processObjcRepo(ctx, name, db, ins);
  return processTsRepo(name, db, ins);
}

function parseArgs(argv) {
  const out = { refresh: false, repos: null, allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--refresh') out.refresh = true;
    else if (a === '--allow-dirty') out.allowDirty = true;
    else if (a === '--quiet') continue;
    else if (a === '--repo') out.repos = (argv[++i] || '').split(',').map(x => x.trim()).filter(Boolean);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (out.repos && !out.refresh) throw new Error('--repo requires --refresh (a full run always covers every repo)');
  return out;
}

// Deletes one repo's rows. Cross-repo rows (edges pointing at it) are rebuilt by cg-cross-repo.js.
function purgeRepo(db, name, dropRepoRow) {
  db.prepare('DELETE FROM edge_candidates WHERE from_node IN (SELECT id FROM nodes WHERE repo = ?)').run(name);
  db.prepare('DELETE FROM edges WHERE from_repo = ?').run(name);
  db.prepare('DELETE FROM unresolved_calls WHERE repo = ?').run(name);
  db.prepare('DELETE FROM http_calls WHERE repo = ?').run(name);
  db.prepare('DELETE FROM nodes WHERE repo = ?').run(name);
  db.prepare('DELETE FROM parse_coverage WHERE repo = ?').run(name);
  if (dropRepoRow) db.prepare('DELETE FROM repos WHERE name = ?').run(name);
}

// ─── Main ─────────────────────────────────────────────────────────────────────
function main() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Code Graph Extraction v2 — tree-sitter (TS/JS + Java)');
  console.log(`  Started: ${new Date().toISOString()}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  require('./lib/structure-warning').print();
  const args = parseArgs(process.argv.slice(2));
  const hash = engineHash();
  const known = new Set(REPOS.map(r => r.name));
  const registryNames = fs.existsSync(REPOS_JSON_PATH)
    ? new Set(JSON.parse(fs.readFileSync(REPOS_JSON_PATH, 'utf-8')).repositories.map(r => r.name)) : new Set();
  for (const n of args.repos || []) {
    if (!known.has(n) && !registryNames.has(n)) throw new Error(`Unknown repo "${n}" (not in the registry)`);
  }
  const scoped = args.refresh ? REPOS.filter(r => (args.repos || []).includes(r.name)) : null;
  const targets = scoped || REPOS;

  // A tree with tracked edits cannot be described by its commit SHA, so refuse unless explicitly allowed.
  const states = new Map(targets.map(r => [r.name, repoState(path.join(CODE_DIR, r.name))]));
  const dirty = [...states].filter(([, st]) => st && st.dirty).map(([n]) => n);
  if (dirty.length && !args.allowDirty) {
    throw new Error(`Tracked local changes in: ${dirty.join(', ')}. Commit or stash them, or pass --allow-dirty.`);
  }

  const preflight = preflightSizeEstimate();

  fs.mkdirSync(GRAPH_DIR, { recursive: true });
  let db;
  if (args.refresh) {
    if (!fs.existsSync(DB_PATH)) throw new Error('No existing graph to refresh; run a full extraction first (without --refresh).');
    db = new DatabaseSync(DB_PATH);
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const row = hasMeta ? db.prepare("SELECT value v FROM meta WHERE key = 'schemaVersion'").get() : null;
    if (!row || row.v !== SCHEMA_VERSION) {
      throw new Error(`Graph schema ${row ? row.v : 'unknown'} != engine schema ${SCHEMA_VERSION}; run a full extraction.`);
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-64000;');
    // Edges added by cg-cross-repo.js are rebuilt by that pass; leaving them would skew fan_in/fan_out vs a full run.
    db.exec("DELETE FROM edges WHERE type != 'call'");
    // Repos that are no longer extracted (dropped from the registry, or no longer cloned) leave the graph.
    for (const { repo } of db.prepare('SELECT DISTINCT repo FROM nodes').all()) {
      if (!known.has(repo)) purgeRepo(db, repo, false);
    }
  } else {
    if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
    for (const ext of ['-wal', '-shm']) {
      const f = DB_PATH + ext;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    db = new DatabaseSync(DB_PATH);
    db.exec(SCHEMA);
  }
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  setMeta.run('schemaVersion', SCHEMA_VERSION);

  // Populate repos table from specs/repos.json
  const reposJsonPath = REPOS_JSON_PATH;
  if (fs.existsSync(reposJsonPath)) {
    const reposData = JSON.parse(fs.readFileSync(reposJsonPath, 'utf-8'));
    const insRepo = db.prepare(`INSERT INTO repos
      (name, description, project, domains, tags, is_external, local_path, browse_url, clone_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET description=excluded.description, project=excluded.project,
        domains=excluded.domains, tags=excluded.tags, is_external=excluded.is_external,
        local_path=excluded.local_path, browse_url=excluded.browse_url, clone_url=excluded.clone_url`);
    for (const repo of reposData.repositories) {
      const domains = repo.domains || [];
      const isExternal = domains.includes('external') ? 1 : 0;
      // Registry "domains" become domain:<x> tags ("external" stays bare); explicit "tags" pass through.
      const tags = [...new Set([...(repo.tags || []), ...domains.map(d => (d === 'external' ? d : `domain:${d}`))])];
      insRepo.run(
        repo.name,
        repo.description || '',
        repo.project || '',
        JSON.stringify(domains),
        JSON.stringify(tags),
        isExternal,
        repo.localPath || '',
        repo.browseUrl || '',
        repo.cloneUrl || ''
      );
    }
    if (args.refresh) {
      const names = new Set(reposData.repositories.map(r => r.name));
      for (const { name } of db.prepare('SELECT name FROM repos').all()) if (!names.has(name)) purgeRepo(db, name, true);
    }
    console.log(`  Loaded ${reposData.repositories.length} repos from ${path.relative(ROOT, reposJsonPath)}\n`);
  }

  // Wrappers keep the existing `ins.edge.run(...)` / `ins.unres.run(...)` call shape: edges take the
  // resolution label as a 10th argument, unresolved calls take the competing node ids as a 6th.
  const edgeStmt = db.prepare(`INSERT INTO edges
      (from_node,to_node,call_site,from_repo,to_repo,is_cross_repo,is_async,is_conditional,is_dynamic,resolution)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const unresStmt = db.prepare(`INSERT INTO unresolved_calls (from_node,callee_text,call_site,reason,repo,candidate_count)
      VALUES (?,?,?,?,?,?)`);
  const candStmt = db.prepare(`INSERT INTO edge_candidates (from_node,callee_text,call_site,candidate_count,candidate_ids)
      VALUES (?,?,?,?,?)`);
  const ins = {
    node: db.prepare(`INSERT OR IGNORE INTO nodes
      (id,type,name,qualified_name,signature,location,repo,file_path,
       cyclomatic_complexity,is_entry_point,tags,route_method,route_path)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    edge: {
      run: (from, to, site, fromRepo, toRepo, cross, isAsync, isCond, isDyn, how) =>
        edgeStmt.run(from, to, site, fromRepo, toRepo, cross, isAsync, isCond, isDyn, how || 'unknown'),
    },
    unres: {
      run: (from, text, site, reason, repo, cands) => {
        const n = cands ? cands.length : 0;
        unresStmt.run(from, text, site, reason, repo, n);
        if (n > 1) candStmt.run(from, text, site, n, JSON.stringify(cands.slice(0, 5)));
      },
    },
    httpCall: db.prepare(`INSERT INTO http_calls (node_id,repo,method,path_literal,raw_text)
      VALUES (?,?,?,?,?)`),
  };

  console.log(`\n  Database: ${path.relative(ROOT, DB_PATH)}\n  Extracting repos:\n`);

  const byLang = { ts: 0, java: 0, kotlin: 0, swift: 0, go: 0, ruby: 0, objc: 0 };
  for (const { lang } of REPOS) byLang[lang in byLang ? lang : 'ts']++;

  const insCov = db.prepare(`INSERT OR REPLACE INTO parse_coverage
    (repo, discovered, read_failed, parse_failed, with_syntax_errors, with_nodes) VALUES (?,?,?,?,?,?)`);
  const updRepo = db.prepare('UPDATE repos SET language = ?, commit_sha = ?, engine_hash = ?, extracted_at = ? WHERE name = ?');
  for (const { name, lang, extra } of targets) {
    if (args.refresh) purgeRepo(db, name, false);
    for (const l of [lang, ...extra.filter(x => x !== lang)]) processRepoLanguage(l, name, db, ins);
    const c = cov(name);
    insCov.run(name, c.discovered, c.readFailed, c.parseFailed, c.withSyntaxErrors, c.withNodes);
    updRepo.run(lang, stateKey(states.get(name)), hash, new Date().toISOString(), name);
  }
  const noSource = [...registryNames].filter(n => !known.has(n) && fs.existsSync(path.join(CODE_DIR, n))
    && (!args.refresh || (args.repos || []).includes(n)));
  for (const name of noSource) {
    updRepo.run(null, stateKey(repoState(path.join(CODE_DIR, name))), hash, new Date().toISOString(), name);
  }
  setMeta.run('engineHash', hash);
  setMeta.run('lastRunMode', args.refresh ? 'refresh' : 'full');
  setMeta.run('lastRunAt', new Date().toISOString());
  setMeta.run('lastRunRepos', targets.map(r => r.name).join(','));

  // ── Post-processing ────────────────────────────────────────────────────────
  console.log('\n\n  ⟳  Computing fan_in / fan_out / dead code / views...');

  db.exec(`
    DROP INDEX IF EXISTS idx_e_from;  DROP INDEX IF EXISTS idx_e_to;   DROP INDEX IF EXISTS idx_n_fan;
    DROP INDEX IF EXISTS idx_n_dead;  DROP INDEX IF EXISTS idx_n_entry; DROP INDEX IF EXISTS idx_n_repo;
    DROP INDEX IF EXISTS idx_n_comp;  DROP INDEX IF EXISTS idx_e_cross; DROP INDEX IF EXISTS idx_u_repo;
    DROP INDEX IF EXISTS idx_u_reason;
    DROP TABLE IF EXISTS vw_hot_nodes;  DROP TABLE IF EXISTS vw_hot_nodes_fanout; DROP TABLE IF EXISTS vw_dead_code;
    DROP TABLE IF EXISTS vw_dead_code_strict; DROP TABLE IF EXISTS vw_complexity; DROP TABLE IF EXISTS vw_entry_points;
    DROP TABLE IF EXISTS vw_cross_repo; DROP TABLE IF EXISTS vw_entry_traces; DROP TABLE IF EXISTS vw_cycles;

    CREATE INDEX idx_e_from   ON edges(from_node);
    CREATE INDEX idx_e_to     ON edges(to_node);

    UPDATE nodes SET is_dead_code = 0;
    UPDATE nodes SET fan_in  = (SELECT COUNT(*) FROM edges WHERE to_node   = nodes.id);
    UPDATE nodes SET fan_out = (SELECT COUNT(*) FROM edges WHERE from_node = nodes.id);
    UPDATE nodes SET is_dead_code = 1 WHERE fan_in = 0 AND is_entry_point = 0 AND tags NOT LIKE '%"abstract"%' AND tags NOT LIKE '%"closure"%';

    CREATE INDEX idx_n_fan    ON nodes(fan_in DESC);
    CREATE INDEX idx_n_dead   ON nodes(is_dead_code);
    CREATE INDEX idx_n_entry  ON nodes(is_entry_point);
    CREATE INDEX idx_n_repo   ON nodes(repo);
    CREATE INDEX idx_n_comp   ON nodes(cyclomatic_complexity DESC);
    CREATE INDEX idx_e_cross  ON edges(is_cross_repo);
    CREATE INDEX idx_u_repo   ON unresolved_calls(repo);
    CREATE INDEX idx_u_reason ON unresolved_calls(reason);

    CREATE TABLE vw_hot_nodes AS
      SELECT id, name, qualified_name, repo, location, fan_in, fan_out
      FROM nodes ORDER BY fan_in DESC LIMIT 200;

    CREATE TABLE vw_hot_nodes_fanout AS
      SELECT id, name, qualified_name, repo, location, fan_in, fan_out
      FROM nodes WHERE fan_out > 0 ORDER BY fan_out DESC LIMIT 200;

    CREATE TABLE vw_dead_code AS
      SELECT id, name, qualified_name, repo, file_path, location,
             cyclomatic_complexity, tags
      FROM nodes WHERE is_dead_code = 1;

    -- Alive only because of low-confidence callers (name-only member-call matches): likely dead as well.
    CREATE TABLE vw_dead_code_strict AS
      SELECT n.id, n.name, n.qualified_name, n.repo, n.file_path, n.location,
             n.cyclomatic_complexity, n.tags
      FROM nodes n
      WHERE n.is_dead_code = 0 AND n.is_entry_point = 0 AND n.fan_in > 0
        AND n.tags NOT LIKE '%"abstract"%' AND n.tags NOT LIKE '%"closure"%'
        AND NOT EXISTS (
          SELECT 1 FROM edges e WHERE e.to_node = n.id
            AND e.resolution NOT IN ('unique-member-name', 'same-file-name', 'http-ambiguous'));

    CREATE TABLE vw_complexity AS
      SELECT id, name, qualified_name, repo, location, cyclomatic_complexity
      FROM nodes WHERE cyclomatic_complexity > 10
      ORDER BY cyclomatic_complexity DESC;

    CREATE TABLE vw_entry_points AS
      SELECT id, name, qualified_name, repo, location, tags, fan_out
      FROM nodes WHERE is_entry_point = 1;

    CREATE TABLE vw_cross_repo AS
      SELECT from_node, to_node, call_site, from_repo, to_repo
      FROM edges WHERE is_cross_repo = 1;
  `);

  // ── Phase 3: entry_point_traces (DFS) + cycles (SCC) ──────────────────────
  console.log('  ⟳  Computing entry-point traces + circular dependencies...');

  const adj = new Map(); // from_node -> Set(to_node)
  for (const e of db.prepare('SELECT from_node, to_node FROM edges').all()) {
    if (!adj.has(e.from_node)) adj.set(e.from_node, new Set());
    adj.get(e.from_node).add(e.to_node);
  }
  const nodeMeta = new Map(
    db.prepare('SELECT id, qualified_name, repo, tags FROM nodes').all().map(n => [n.id, n])
  );

  const MAX_TRACE_DEPTH = 6;
  const MAX_TRACE_EDGES_STORED = 40;

  function traceEntryPoint(entryId) {
    const visited = new Set([entryId]);
    const externalCalls = new Set();
    const dataStores = new Set();
    const tracePath = [];
    let maxDepthReached = 0;

    (function dfs(nodeId, depth) {
      if (depth > maxDepthReached) maxDepthReached = depth;
      if (depth >= MAX_TRACE_DEPTH) return;
      const neighbors = adj.get(nodeId);
      if (!neighbors) return;
      for (const toId of neighbors) {
        if (visited.has(toId)) continue;
        visited.add(toId);
        const meta = nodeMeta.get(toId);
        if (!meta) continue;
        if (tracePath.length < MAX_TRACE_EDGES_STORED) tracePath.push({ from: nodeId, to: toId, depth: depth + 1 });
        let tags = [];
        try { tags = JSON.parse(meta.tags || '[]'); } catch { /* noop */ }
        if (tags.includes('external')) externalCalls.add(`${meta.qualified_name} (${meta.repo})`);
        if (tags.includes('db') || tags.includes('cache')) dataStores.add(`${meta.qualified_name} (${meta.repo})`);
        dfs(toId, depth + 1);
      }
    })(entryId, 0);

    return { visited, externalCalls, dataStores, tracePath, maxDepthReached };
  }

  db.exec(`
    CREATE TABLE vw_entry_traces (
      entry_id             TEXT PRIMARY KEY,
      entry_name            TEXT,
      repo                   TEXT,
      location               TEXT,
      depth_reached          INTEGER,
      node_count             INTEGER,
      trace_json             TEXT,
      external_calls_json    TEXT,
      data_stores_json       TEXT
    );
  `);
  const insTrace = db.prepare(`INSERT INTO vw_entry_traces
    (entry_id,entry_name,repo,location,depth_reached,node_count,trace_json,external_calls_json,data_stores_json)
    VALUES (?,?,?,?,?,?,?,?,?)`);

  const entryPoints = db.prepare('SELECT id, qualified_name, repo, location FROM nodes WHERE is_entry_point = 1').all();
  for (const ep of entryPoints) {
    const { visited, externalCalls, dataStores, tracePath, maxDepthReached } = traceEntryPoint(ep.id);
    insTrace.run(
      ep.id, ep.qualified_name, ep.repo, ep.location,
      maxDepthReached, visited.size,
      JSON.stringify(tracePath),
      JSON.stringify([...externalCalls].slice(0, 20)),
      JSON.stringify([...dataStores].slice(0, 20))
    );
  }

  // Cycles — strongly connected components (size > 1) via an iterative
  // Tarjan's algorithm (recursive would risk a stack overflow on this graph's
  // scale: tens of thousands of nodes).
  function tarjanSCCIterative(adjacency, allNodeIds) {
    let indexCounter = 0;
    const indices = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const stack = [];
    const sccs = [];

    for (const start of allNodeIds) {
      if (indices.has(start)) continue;
      const work = [{ node: start, iter: (adjacency.get(start) || new Set()).values(), parent: null }];
      indices.set(start, indexCounter);
      lowlink.set(start, indexCounter);
      indexCounter++;
      stack.push(start);
      onStack.add(start);

      while (work.length) {
        const frame = work[work.length - 1];
        const next = frame.iter.next();
        if (!next.done) {
          const w = next.value;
          if (!indices.has(w)) {
            indices.set(w, indexCounter);
            lowlink.set(w, indexCounter);
            indexCounter++;
            stack.push(w);
            onStack.add(w);
            work.push({ node: w, iter: (adjacency.get(w) || new Set()).values(), parent: frame.node });
          } else if (onStack.has(w)) {
            lowlink.set(frame.node, Math.min(lowlink.get(frame.node), indices.get(w)));
          }
        } else {
          work.pop();
          if (frame.parent !== null) {
            lowlink.set(frame.parent, Math.min(lowlink.get(frame.parent), lowlink.get(frame.node)));
          }
          if (lowlink.get(frame.node) === indices.get(frame.node)) {
            const scc = [];
            let w;
            do {
              w = stack.pop();
              onStack.delete(w);
              scc.push(w);
            } while (w !== frame.node);
            if (scc.length > 1) sccs.push(scc);
          }
        }
      }
    }
    return sccs;
  }

  db.exec(`
    CREATE TABLE vw_cycles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      size        INTEGER,
      repos_json  TEXT,
      nodes_json  TEXT
    );
  `);
  const insCycle = db.prepare(`INSERT INTO vw_cycles (size, repos_json, nodes_json) VALUES (?,?,?)`);
  const sccs = tarjanSCCIterative(adj, [...nodeMeta.keys()]);
  sccs.sort((a, b) => b.length - a.length);
  for (const scc of sccs) {
    const names = scc.slice(0, 50).map(id => {
      const m = nodeMeta.get(id);
      return m ? `${m.qualified_name} (${m.repo})` : id;
    });
    const repos = [...new Set(scc.map(id => (nodeMeta.get(id) || {}).repo).filter(Boolean))];
    insCycle.run(scc.length, JSON.stringify(repos), JSON.stringify(names));
  }
  console.log(`  Entry-point traces: ${entryPoints.length}  |  Circular dependencies (SCCs > 1 node): ${sccs.length}`);

  // ── Stats ──────────────────────────────────────────────────────────────────
  const s = {
    nodes:      db.prepare('SELECT COUNT(*) n FROM nodes').get().n,
    edges:      db.prepare('SELECT COUNT(*) n FROM edges').get().n,
    entry:      db.prepare('SELECT COUNT(*) n FROM nodes WHERE is_entry_point=1').get().n,
    dead:       db.prepare('SELECT COUNT(*) n FROM nodes WHERE is_dead_code=1').get().n,
    deadOnlyLowConfidence: db.prepare('SELECT COUNT(*) n FROM vw_dead_code_strict').get().n,
    cross:      db.prepare('SELECT COUNT(*) n FROM edges WHERE is_cross_repo=1').get().n,
    complex:    db.prepare('SELECT COUNT(*) n FROM nodes WHERE cyclomatic_complexity>10').get().n,
    unresolved: db.prepare('SELECT COUNT(*) n FROM unresolved_calls').get().n,
    byRepo:     db.prepare('SELECT repo, COUNT(*) n FROM nodes GROUP BY repo ORDER BY n DESC').all(),
    entryTraces: entryPoints.length,
    cycles:      sccs.length,
    largestCycleSize: sccs.length ? sccs[0].length : 0,
  };
  s.deadRate    = s.nodes ? Math.round(s.dead / s.nodes * 100) : 0;
  s.resolveRate = (s.edges + s.unresolved) ? Math.round(s.edges / (s.edges + s.unresolved) * 100) : 0;
  s.unresolvedByReason = Object.fromEntries(
    db.prepare('SELECT reason, COUNT(*) n FROM unresolved_calls GROUP BY reason ORDER BY n DESC').all()
      .map(r => [r.reason, r.n])
  );
  s.edgeResolutionCoverage = computeEdgeResolutionCoverage(db, REPOS);
  {
    // Confidence of the edges that were kept, and how many calls were dropped as ambiguous.
    const langByRepo = new Map(REPOS.map(r => [r.name, r.lang]));
    const blank = () => ({ high: 0, medium: 0, low: 0, unknown: 0 });
    const byLanguage = {}; const overall = blank();
    for (const r of db.prepare("SELECT from_repo repo, resolution res, COUNT(*) n FROM edges WHERE type = 'call' GROUP BY from_repo, resolution").all()) {
      const lang = langByRepo.get(r.repo) || 'other';
      const tier = tierOf(r.res);
      if (!byLanguage[lang]) byLanguage[lang] = blank();
      byLanguage[lang][tier] += r.n; overall[tier] += r.n;
    }
    s.edgesByResolution = Object.fromEntries(
      db.prepare("SELECT resolution r, COUNT(*) n FROM edges WHERE type = 'call' GROUP BY resolution ORDER BY n DESC").all().map(x => [x.r, x.n]));
    s.edgeConfidence = { overall, byLanguage };
    const ambByLang = {};
    for (const r of db.prepare('SELECT repo, COUNT(*) n FROM unresolved_calls WHERE candidate_count > 1 GROUP BY repo').all()) {
      const lang = langByRepo.get(r.repo) || 'other';
      ambByLang[lang] = (ambByLang[lang] || 0) + r.n;
    }
    s.ambiguousCalls = { total: Object.values(ambByLang).reduce((a, b) => a + b, 0), byLanguage: ambByLang };
  }
  s.parseCoverage = Object.fromEntries(
    db.prepare('SELECT * FROM parse_coverage ORDER BY repo').all().map(r => [r.repo, {
      discovered: r.discovered, readFailed: r.read_failed, parseFailed: r.parse_failed,
      withSyntaxErrors: r.with_syntax_errors, withNodes: r.with_nodes,
    }]));
  {
    const tot = Object.values(s.parseCoverage).reduce((a, c) => ({
      discovered: a.discovered + c.discovered, readFailed: a.readFailed + c.readFailed,
      parseFailed: a.parseFailed + c.parseFailed, withSyntaxErrors: a.withSyntaxErrors + c.withSyntaxErrors,
      withNodes: a.withNodes + c.withNodes,
    }), { discovered: 0, readFailed: 0, parseFailed: 0, withSyntaxErrors: 0, withNodes: 0 });
    s.parseCoverageTotal = tot;
    console.log(`  Parse coverage: ${tot.discovered} files discovered, ${tot.readFailed} unreadable, ${tot.parseFailed} failed to parse, ${tot.withSyntaxErrors} parsed with syntax errors, ${tot.withNodes} produced nodes`);
  }
  s.backendDecision = {
    tier: preflight.tier,
    backend: 'sqlite',
    preflightFileCount: preflight.fileCount,
    nodeEstimate: preflight.nodeEstimate,
    edgeEstimate: preflight.edgeEstimate,
    actualNodes: s.nodes,
    actualEdges: s.edges,
    reasoning: 'Backend is fixed to sqlite for this pipeline regardless of tier (single-backend ' +
      'implementation, no YAML writer exists) \u2014 estimate/tier recorded for audit/traceability only.',
  };

  db.close();

  // ── Mandatory VACUUM (per code-graph skill spec) ───────────────────────────
  try {
    const vdb = new DatabaseSync(DB_PATH);
    vdb.exec('VACUUM');
    vdb.close();
  } catch (err) { console.warn(`  VACUUM failed: ${err.message}`); }

  const sz = fs.statSync(DB_PATH).size;

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Results');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Nodes:        ${s.nodes.toLocaleString()}`);
  console.log(`  Edges:        ${s.edges.toLocaleString()}`);
  console.log(`  Entry pts:    ${s.entry}`);
  console.log(`  Dead code:    ${s.dead.toLocaleString()} (${s.deadRate}%)`);
  console.log(`  Cross-repo:   ${s.cross.toLocaleString()}`);
  console.log(`  Complex>10:   ${s.complex}`);
  console.log(`  Edge resolve: ${s.resolveRate}% (${s.unresolved.toLocaleString()} unresolved)`);
  console.log(`  Entry traces: ${s.entryTraces}  |  Cycles (SCC>1): ${s.cycles}  |  Largest cycle: ${s.largestCycleSize} nodes`);
  console.log(`  Backend tier: ${s.backendDecision.tier} (pre-flight ~${s.backendDecision.nodeEstimate.toLocaleString()} nodes est. vs. ${s.backendDecision.actualNodes.toLocaleString()} actual)`);
  console.log('  Edge resolve by language:');
  for (const [lang, pct] of Object.entries(s.edgeResolutionCoverage.byLanguage))
    console.log(`    ${lang.padEnd(10)} ${pct}`);
  console.log('  Unresolved by reason:');
  for (const [reason, n] of Object.entries(s.unresolvedByReason))
    console.log(`    ${reason.padEnd(18)} ${n.toLocaleString()}`);
  console.log('\n  Nodes per repo:');
  for (const r of s.byRepo)
    console.log(`    ${r.repo.padEnd(36)} ${r.n.toLocaleString()}`);
  console.log(`\n  SQLite: ${path.relative(ROOT, DB_PATH)}`);
  console.log(`  Size:   ${(sz / 1024 / 1024).toFixed(1)} MB (post-VACUUM)`);
  console.log(`  Finished: ${new Date().toISOString()}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  fs.writeFileSync(STATS_PATH, JSON.stringify(s, null, 2));

  const reposOf = lang => REPOS.filter(r => r.lang === lang).map(r => r.name).join(', ') || 'none';
  const summary = {
    ...s,
    generatedAt: new Date().toISOString(),
    method: 'tree-sitter (TS/JS, Java, Kotlin, Swift, Go, Ruby, Objective-C grammars) + node:sqlite',
    reposScanned: REPOS.length,
    reposDetail: REPOS,
    reposByLanguage: byLang,
    dbSizeBytes: sz,
    notes: [
      'Direct function calls resolved via same-file scope + relative-import graph.',
      'Member/instance calls (this.x.method(), obj.method()) apply the quantum-toolbox ' +
        '2.1.1 heuristics in order: same-class this/self lookup, then a per-language known-' +
        'framework-call allowlist (-> external-package), then an unambiguous repo-wide name ' +
        'match; anything still unresolved is type-alias (no type checker backing this pass, ' +
        'unlike a type-aware pipeline) — lower precision on DI-heavy code is expected.',
      'unresolved_calls.reason uses the quantum-toolbox required closed enum ' +
        '(external-package | missing-repo | dynamic | type-alias) — see edgeResolutionCoverage ' +
        'and unresolvedByReason above for the honest, per-language breakdown; the blended ' +
        'resolveRate alone is not sufficient to judge coverage quality (3.6).',
      `Java (${reposOf('java')}) uses same-file + repo-wide-heuristic resolution plus ` +
        'receiver typing; no classpath/DI-container-based cross-file resolution (e.g. @Autowired, Spring ' +
        'bean wiring) — lower precision expected on DI-heavy repos. ' +
        'Entry points ARE detected via Spring annotations (@*Mapping, @RequestMapping, ' +
        '@KafkaListener, @MessageMapping, @Scheduled, @EventListener) — added to broaden ' +
        'entry-point detection beyond the original NestJS-decorator-only TS/JS pass.',
      `Kotlin (${reposOf('kotlin')}) and Swift (${reposOf('swift')}) use the same same-file + ` +
        'repo-wide-heuristic resolution as Java (plus the this/self and framework-allowlist ' +
        'heuristics). No HTTP/route entry points exist for either; mobile entry points are ' +
        'detected from framework callbacks instead \u2014 Kotlin: override of an Android lifecycle/' +
        'push/worker method (onCreate, onNewIntent, onReceive, onMessageReceived, doWork, ...) in a ' +
        'class whose header names an Activity/Fragment/Service/Receiver/Application/Worker supertype, ' +
        'plus top-level main(); Swift: UIApplicationDelegate/UISceneDelegate/' +
        'UNUserNotificationCenterDelegate methods (incl. deep-link open/continue), UIViewController ' +
        'lifecycle methods, and @main main(). SwiftUI `@main struct X: App` has no function node ' +
        'and Compose navigation deep links are not modeled \u2014 a named, honest gap, not a silent omission.',
      `Go (${reposOf('go')}) uses the same same-file + repo-wide-heuristic resolution; ` +
        'package-qualified calls (fmt.Println) are classified external-package via import ' +
        'alias, `recv.method()` resolves through the receiver variable. Entry points: package ' +
        'main()/net-http/gin/echo/fiber handler signatures. A repo has a single primary language ' +
        'here, so source in other languages inside the same repo is not extracted.',
      `Backend-tier decision (Phase 0): ${s.backendDecision.tier} tier, sqlite backend ` +
        `(pre-flight estimate ~${s.backendDecision.nodeEstimate.toLocaleString()} nodes / ` +
        `${s.backendDecision.actualNodes.toLocaleString()} actual) — see ` +
        'specs/analysis-manifest.json artifacts.code-graph.backendDecision.',
      `Entry-point traces (DFS, depth<=6): ${s.entryTraces} computed into vw_entry_traces. ` +
        `Circular dependencies (Tarjan SCC, size>1): ${s.cycles} found, largest ${s.largestCycleSize} ` +
        'nodes — see vw_cycles.',
    ],
  };
  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  console.log(`  Summary: ${path.relative(ROOT, SUMMARY_PATH)}\n`);

  // Persist the Phase 0 backend-tier decision into the canonical manifest
  // (mirrors how cg-cross-repo.js persists the Coverage Scorecard there).
  if (fs.existsSync(MANIFEST_PATH)) {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const cgArtifact = manifest.artifacts && manifest.artifacts['code-graph'];
    if (cgArtifact) {
      cgArtifact.backendDecision = s.backendDecision;
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 4) + '\n');
      console.log(`  ✓ Persisted backend-tier decision into ${path.relative(ROOT, MANIFEST_PATH)}`);
    }
  }

  return s;
}

main();
