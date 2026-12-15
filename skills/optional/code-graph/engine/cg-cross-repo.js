#!/usr/bin/env node
'use strict';
/**
 * Cross-repo correlation — post-processing pass over code_graph/code_graph.sqlite.
 *
 * cg-extract.js's call-resolution pass (Pass 2) only ever resolves calls
 * within a single repo (byNameAnywhere/allNames/importsMap are all rebuilt
 * per-repo in processTsRepo). This script closes that gap with TWO
 * independent, additive correlation passes — each only recording a link
 * when the evidence is certain, never guessed:
 *
 * 1. HTTP path/method correlation (runHttpCorrelation) — matches server-side
 *    routes (nodes.route_method/route_path) against outbound call sites
 *    (http_calls, populated from calls made by nodes already tagged
 *    'external'). Inserts `edges` rows with type='http', is_cross_repo=1.
 *    Empirically low-yield in this codebase: most internal service-to-service
 *    traffic goes through published SDK packages rather than raw HTTP calls
 *    with a literal URL visible in the calling repo — see pass 2.
 *
 * 2. Import/package-dependency correlation (runImportCorrelation) — matches
 *    `import ... from '<pkg>'` specifiers against a ground-truth map of
 *    package.json `name` fields collected from every cloned repo (including
 *    monorepo sub-packages, e.g. a monorepo's packages/sdk publishing
 *    `@org/service-sdk`). This is deliberately NOT recorded as a
 *    call edge — many such imports are type-only (shared request/response
 *    contracts), not a traceable runtime invocation. It's recorded as a
 *    distinct `cross_repo_dependencies` table: "repo A structurally depends
 *    on repo B via package P", counted per distinct importing file.
 *
 * Both passes are safe to re-run: each clears only its own previously
 * inserted rows before re-inserting, so re-running never double-counts and
 * never touches cg-extract.js's own same-repo edges/unresolved_calls.
 *
 * Usage: node scripts/cg-cross-repo.js
 */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const Parser = require('tree-sitter');
const TS = require('tree-sitter-typescript').typescript;
const TSX = require('tree-sitter-typescript').tsx;

const cgConfig = require('./lib/config');
const { detectPresence: detectMechanismPresence } = require('./lib/mechanisms');

const ROOT = cgConfig.root;
const CODE_DIR = cgConfig.codeDir;
const DB_PATH = cgConfig.dbPath;
const STATS_PATH = cgConfig.statsPath;
const REPOS_JSON_PATH = cgConfig.reposJsonPath;
const MANIFEST_PATH = cgConfig.manifestPath;

const EXCLUDE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'compiled', 'target',
  '__generated__', 'generated', '.next', 'coverage', '.turbo',
]);

function normalizePath(p) {
  if (!p) return null;
  let n = p.trim().toLowerCase();
  n = n.split('?')[0];               // strip query string
  if (!n.startsWith('/') && !n.startsWith('*')) n = `/${n}`; // `gw/chk/x` and `/gw/chk/x` are the same path
  n = n.replace(/\/+$/, '') || '/';  // strip trailing slash
  n = n
    .split('/')
    .map(seg => (/^(:|\{).*|^\*$/.test(seg) ? '*' : seg)) // :id / {id} / * -> *
    .join('/');
  return n;
}

// quantum-toolbox code-graph workflow 2.6.3 "near-miss diagnostics": a silent
// 0 is indistinguishable from a broken matcher, so when correlation finds no
// matches despite candidates existing on both sides, surface the closest
// non-matching pairs by string similarity instead.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
  return dp[m][n];
}
function pathSimilarity(a, b) {
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length) || 1;
  return 1 - levenshtein(a, b) / maxLen;
}
function logNearMisses(label, inbound, outbound, { repoOf, methodOf, pathOf }) {
  if (inbound.length === 0 || outbound.length === 0) return;
  const scored = [];
  for (const c of outbound) {
    const cNorm = normalizePath(pathOf(c));
    if (!cNorm) continue;
    for (const r of inbound) {
      if (repoOf(r) === repoOf(c)) continue; // only cross-repo pairs are candidates
      const rNorm = normalizePath(pathOf(r));
      if (!rNorm) continue;
      scored.push({ score: pathSimilarity(cNorm, rNorm), c, r, cNorm, rNorm });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  console.log(`\n  \u26a0 Near-miss diagnostics (${label}) \u2014 0 matches despite ${inbound.length} inbound + ${outbound.length} outbound candidates; top 5 closest non-matching pairs by path similarity:`);
  for (const nm of scored.slice(0, 5)) {
    const cMethod = (methodOf(nm.c) || '').toUpperCase();
    const rMethod = (methodOf(nm.r) || '').toUpperCase();
    const methodFlag = cMethod === rMethod ? 'method\u2713' : `method\u2717 (${cMethod}\u2260${rMethod})`;
    console.log(`    ${(nm.score * 100).toFixed(0)}%  ${repoOf(nm.c)}: ${cMethod} ${nm.cNorm}  ~~  ${repoOf(nm.r)}: ${rMethod} ${nm.rNorm}  [${methodFlag}]`);
  }
}

// ─── Pass 1: HTTP path/method correlation ───────────────────────────────────
function runHttpCorrelation(db) {
  db.exec(`DELETE FROM edges WHERE type = 'http'`);

  const routes = db.prepare(`
    SELECT id, repo, route_method AS method, route_path AS path_literal
    FROM nodes
    WHERE route_path IS NOT NULL AND route_method IS NOT NULL
  `).all();

  const calls = db.prepare(`
    SELECT id AS call_row_id, node_id, repo, method, path_literal, raw_text
    FROM http_calls
    WHERE path_literal IS NOT NULL
  `).all();

  console.log(`\n  Pass 1 — HTTP path/method correlation`);
  console.log(`  Routes (inbound candidates):     ${routes.length}`);
  console.log(`  Outbound call sites (candidates): ${calls.length}`);

  const byKey = new Map(); // "METHOD /norm/path" -> [{id, repo, path_literal}]
  for (const r of routes) {
    const norm = normalizePath(r.path_literal);
    if (!norm) continue;
    const key = `${(r.method || '').toUpperCase()} ${norm}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }

  const insEdge = db.prepare(`
    INSERT INTO edges (from_node, to_node, type, call_site, from_repo, to_repo, is_cross_repo, is_async, resolution)
    VALUES (?, ?, 'http', ?, ?, ?, 1, 0, ?)
  `);

  // Outbound calls built from a template literal (`${baseUrl}/address/validate`)
  // normalise to a leading wildcard (`*/address/validate`): the host/base path is
  // an unresolved expression. Those are matched by path suffix, but only when the
  // suffix carries at least 2 literal segments (a bare `*/store/*` would match
  // far too much) and are labelled 'base-url-suffix', a lower-confidence tier.
  const routesByMethod = new Map(); // METHOD -> [{norm, route}]
  for (const r of routes) {
    const norm = normalizePath(r.path_literal);
    if (!norm) continue;
    const m = (r.method || '').toUpperCase();
    if (!routesByMethod.has(m)) routesByMethod.set(m, []);
    routesByMethod.get(m).push({ norm, route: r });
  }
  const literalSegments = p => p.split('/').filter(s => s && s !== '*').length;

  let matched = 0;
  let ambiguous = 0;
  let suffixMatched = 0;
  const byRepoPair = new Map();

  for (const c of calls) {
    const norm = normalizePath(c.path_literal);
    if (!norm) continue;
    const method = (c.method || '').toUpperCase();
    let key = `${method} ${norm}`;
    let candidates = (byKey.get(key) || []).filter(r => r.repo !== c.repo);
    let tier = null;
    if (candidates.length === 0 && norm.startsWith('*/')) {
      const suffix = norm.slice(1); // drop the leading '*', keep '/address/validate'
      if (literalSegments(suffix) >= 2) {
        candidates = (routesByMethod.get(method) || [])
          .filter(x => x.route.repo !== c.repo && (x.norm === suffix || x.norm.endsWith(suffix)))
          .map(x => x.route);
        if (candidates.length > 0) { tier = 'base-url-suffix'; key = `${method} ${suffix}`; }
      }
    }
    if (candidates.length === 0) continue;
    if (tier) suffixMatched++;
    const confidence = tier || (candidates.length === 1 ? 'exact' : 'ambiguous');
    if (candidates.length > 1) ambiguous++;
    for (const route of candidates) {
      const site = `${confidence}: ${c.raw_text} -> ${route.path_literal} [${key}]`;
      insEdge.run(c.node_id, route.id, site.slice(0, 200), c.repo, route.repo, `http-${confidence}`);
      matched++;
      const pairKey = `${c.repo} -> ${route.repo}`;
      byRepoPair.set(pairKey, (byRepoPair.get(pairKey) || 0) + 1);
    }
  }

  console.log(`  Cross-repo edges inserted:        ${matched} (${ambiguous} call sites matched >1 repo; ${suffixMatched} call sites matched by base-url suffix)`);
  if (byRepoPair.size > 0) {
    console.log(`  By repo pair:`);
    for (const [pair, n] of [...byRepoPair.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`    ${pair.padEnd(45)} ${n}`);
    }
  }
  if (matched === 0) {
    logNearMisses('HTTP path/method', routes, calls, {
      repoOf: x => x.repo,
      methodOf: x => x.method,
      pathOf: x => x.path_literal,
    });
  }
  return { matched, ambiguous };
}

// ─── Pass 2: import/package-dependency correlation ─────────────────────────

/**
 * Ground truth: scan every package.json under code/<repo>/** (root +
 * monorepo sub-packages) and record its declared `name` -> owning repo.
 * This is exact-match only — no guessing from directory naming conventions.
 */
function buildPackageNameToRepoMap() {
  const map = new Map(); // packageName -> repoName
  const repoDirs = fs.readdirSync(CODE_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);

  for (const repoName of repoDirs) {
    const repoRoot = path.join(CODE_DIR, repoName);
    (function walk(dir, depth) {
      if (depth > 5) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (EXCLUDE_DIRS.has(e.name)) continue;
          walk(path.join(dir, e.name), depth + 1);
          continue;
        }
        if (e.name !== 'package.json') continue;
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(dir, e.name), 'utf8'));
          if (pkg && pkg.name && !map.has(pkg.name)) map.set(pkg.name, repoName);
        } catch { /* malformed/unreadable package.json — skip */ }
      }
    })(repoRoot, 0);
  }
  return map;
}

function packageRootOf(specifier) {
  if (!specifier || !specifier.startsWith('@')) return null; // relative import, or unscoped —
  // unscoped names (e.g. a repo-local `packages/playwright/package.json`) risk colliding
  // with unrelated public npm registry packages of the same name; every legitimate
  // internal package is expected to use an @scope, so scoping to '@' keeps this pass "certain".
  const parts = specifier.split('/');
  return parts.slice(0, 2).join('/');
}

function collectTsFiles(dir) {
  const files = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (EXCLUDE_DIRS.has(e.name) || e.name === 'test' || e.name === 'tests' || e.name === '__tests__') continue;
        walk(path.join(d, e.name));
        continue;
      }
      if (!e.isFile()) continue;
      if (!/\.(ts|tsx|js|jsx)$/.test(e.name)) continue;
      if (/\.(d|test|spec|stories)\.(ts|tsx|js|jsx)$/.test(e.name)) continue;
      files.push(path.join(d, e.name));
    }
  })(dir);
  return files;
}

// Maven coordinates (groupId:artifactId) declared by each repo's pom.xml files -> repo, and the dependencies every pom
// declares. A dependency on a coordinate that another cloned repo publishes is a cross-repo dependency (kind 'maven').
function collectPoms(dir) {
  const poms = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!EXCLUDE_DIRS.has(e.name) && e.name !== 'target') walk(path.join(d, e.name)); continue; }
      if (e.isFile() && e.name === 'pom.xml') poms.push(path.join(d, e.name));
    }
  })(dir);
  return poms;
}

function parsePom(text) {
  const clean = text.replace(/<!--[\s\S]*?-->/g, '');
  const tag = (s, t) => { const m = new RegExp(`<${t}>\\s*([^<\\s]+)\\s*</${t}>`).exec(s); return m ? m[1] : null; };
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(clean);
  // the project's own coordinates sit outside parent, dependencies, build and profiles blocks
  const own = clean.replace(/<parent>[\s\S]*?<\/parent>/g, '').replace(/<(dependencies|dependencyManagement|build|profiles|properties|reporting)>[\s\S]*?<\/\1>/g, '');
  const artifactId = tag(own, 'artifactId');
  const groupId = tag(own, 'groupId') || (parent ? tag(parent[1], 'groupId') : null);
  const deps = [];
  for (const m of clean.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const g = tag(m[1], 'groupId'), a = tag(m[1], 'artifactId');
    if (g && a && !g.includes('${') && !a.includes('${')) deps.push(`${g}:${a}`);
  }
  return { coord: groupId && artifactId && !groupId.includes('${') ? `${groupId}:${artifactId}` : null, deps };
}

function runMavenCorrelation(db, repoDirs, byRepoPair) {
  const coordToRepo = new Map();
  const poms = new Map(); // repo -> [{abs, deps}]
  for (const repo of repoDirs) {
    const list = [];
    for (const abs of collectPoms(path.join(CODE_DIR, repo))) {
      let text;
      try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const p = parsePom(text);
      if (p.coord && !coordToRepo.has(p.coord)) coordToRepo.set(p.coord, repo);
      list.push({ abs, deps: p.deps });
    }
    poms.set(repo, list);
  }
  console.log(`  pom.xml coordinates indexed (ground truth): ${coordToRepo.size}`);
  const agg = new Map(); // from::to::coord -> { poms, sample }
  for (const [fromRepo, list] of poms) {
    for (const { abs, deps } of list) {
      for (const coord of new Set(deps)) {
        const toRepo = coordToRepo.get(coord);
        if (!toRepo || toRepo === fromRepo) continue;
        const key = `${fromRepo}::${toRepo}::${coord}`;
        if (!agg.has(key)) agg.set(key, { poms: 0, sample: rel(abs, path.join(CODE_DIR, fromRepo)) });
        agg.get(key).poms++;
      }
    }
  }
  const ins = db.prepare(`INSERT INTO cross_repo_dependencies (from_repo, to_repo, via_package, file_count, sample_file, kind) VALUES (?, ?, ?, ?, ?, 'maven')`);
  let rows = 0;
  for (const [key, d] of agg) {
    const [fromRepo, toRepo, coord] = key.split('::');
    ins.run(fromRepo, toRepo, coord, d.poms, d.sample);
    rows++;
    const pairKey = `${fromRepo} -> ${toRepo}`;
    byRepoPair.set(pairKey, (byRepoPair.get(pairKey) || 0) + d.poms);
  }
  console.log(`  Maven dependency rows inserted: ${rows}`);
  return rows;
}

function runImportCorrelation(db) {
  db.exec(`DELETE FROM cross_repo_dependencies`);

  console.log(`\n  Pass 2 — import/package-dependency correlation`);
  const pkgToRepo = buildPackageNameToRepoMap();
  for (const [pkg, repo] of Object.entries(cgConfig.config.packageScopeMap || {})) pkgToRepo.set(pkg, repo);
  console.log(`  package.json files indexed (ground truth): ${pkgToRepo.size}`);

  const repoDirs = fs.readdirSync(CODE_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);

  const parser = new Parser();
  // key: `${fromRepo}::${toRepo}::${pkg}` -> { count: Set<file>, sample }
  const agg = new Map();

  for (const fromRepo of repoDirs) {
    const repoDir = path.join(CODE_DIR, fromRepo);
    const files = collectTsFiles(repoDir);
    for (const abs of files) {
      let src;
      try { src = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      parser.setLanguage(abs.endsWith('.tsx') || abs.endsWith('.jsx') ? TSX : TS);
      let tree;
      try { tree = parser.parse(src); } catch { continue; }
      const root = tree.rootNode;
      for (let i = 0; i < root.namedChildCount; i++) {
        const n = root.namedChild(i);
        if (n.type !== 'import_statement') continue;
        const srcNode = n.childForFieldName('source');
        if (!srcNode) continue;
        const spec = srcNode.text.replace(/^['"`]|['"`]$/g, '');
        const pkgRoot = packageRootOf(spec);
        if (!pkgRoot) continue;
        const toRepo = pkgToRepo.get(pkgRoot);
        if (!toRepo || toRepo === fromRepo) continue; // not a cloned repo, or self-import
        const key = `${fromRepo}::${toRepo}::${pkgRoot}`;
        if (!agg.has(key)) agg.set(key, { files: new Set(), sample: rel(abs, repoDir) });
        agg.get(key).files.add(abs);
      }
    }
  }

  const insDep = db.prepare(`
    INSERT INTO cross_repo_dependencies (from_repo, to_repo, via_package, file_count, sample_file, kind)
    VALUES (?, ?, ?, ?, ?, 'import')
  `);

  let rows = 0;
  const byRepoPair = new Map();
  for (const [key, data] of agg) {
    const [fromRepo, toRepo, pkg] = key.split('::');
    insDep.run(fromRepo, toRepo, pkg, data.files.size, data.sample);
    rows++;
    const pairKey = `${fromRepo} -> ${toRepo}`;
    byRepoPair.set(pairKey, (byRepoPair.get(pairKey) || 0) + data.files.size);
  }

  rows += runMavenCorrelation(db, repoDirs, byRepoPair);
  console.log(`  Cross-repo dependency rows inserted: ${rows}`);
  if (byRepoPair.size > 0) {
    console.log(`  By repo pair (file count):`);
    for (const [pair, n] of [...byRepoPair.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`    ${pair.padEnd(45)} ${n}`);
    }
  }
  return { rows };
}

function rel(absPath, base) {
  return path.relative(base, absPath).replace(/\\/g, '/');
}

// ─── Pass 3: Kafka topic (queue) correlation ────────────────────────────────
// quantum-toolbox code-graph workflow 2.6 — message-queue mechanism. Regex-based
// (not AST) on purpose: topic names are almost always literal strings, or a
// one-hop config-property/enum-member reference to one, so a targeted regex +
// single-hop symbol resolution is "certain enough" evidence without needing
// full framework-aware typing. Only ever records a mechanism edge when a topic
// resolves to a literal with both a producer and a consumer in two *different*
// repos — never guessed; unresolvable references (env-var-driven, etc.) are
// reported as named gaps (2.6.3), never silently dropped.
const KAFKA_PATTERNS = [
  // KafkaJS producer: producer.send({ topic: 'x' | expr, ... })
  { role: 'producer', lang: 'ts', kind: 'single', re: /\.send\s*\(\s*\{[^}]*?\btopic\s*:\s*(?:['"`]([^'"`]+)['"`]|([\w.]+))/gs },
  // KafkaJS consumer: consumer.subscribe({ topic(s): 'x' | expr | [expr, expr] | shorthand })
  { role: 'consumer', lang: 'ts', kind: 'subscribe', re: /\.subscribe\s*\(\s*\{[^}]*?\btopics?\b\s*(?::\s*(?:\[([^\]]+)\]|['"`]([^'"`]+)['"`]|([\w.]+))|(?=[,}]))/gs },
  // NestJS microservice decorators
  { role: 'consumer', lang: 'ts', kind: 'single', re: /@(?:EventPattern|MessagePattern)\s*\(\s*['"`]([^'"`]+)['"`]/g },
  // Kafka .produce(TOPIC_EXPR, ...) helper wrappers (e.g. KafkaTopic.X enum member)
  // — receiver name must itself mention "kafka" to avoid matching unrelated
  // generic queue-producer wrappers (e.g. SQS) that happen to share the name.
  { role: 'producer', lang: 'ts', kind: 'single', re: /\w*[Kk]afka\w*\.\s*produce\s*\(\s*(?:['"`]([^'"`]+)['"`]|([\w.]+))/g },
  // Spring Kafka producer: kafkaTemplate.send("topic", ...)
  { role: 'producer', lang: 'java', kind: 'single', re: /kafkaTemplate\s*\.\s*send\s*\(\s*"([^"]+)"/g },
  // Spring Kafka consumer: @KafkaListener(topics = "x") or {"x","y"}
  { role: 'consumer', lang: 'java', kind: 'javaListener', re: /@KafkaListener\s*\([^)]*?topics\s*=\s*(?:\{([^}]+)\}|"([^"]+)")/gs },
];

// Literal-assignment shapes used to resolve a one-hop identifier reference
// (e.g. `this.config.topicFoo` or `KafkaTopic.EventParticipations`) back to
// its underlying string, scoped per-repo (not cross-repo — resolution never
// crosses a repository boundary, only correlation does).
const TOPIC_CONST_RE = /(?:readonly\s+)?(\w*[Tt]opics?\w*)\s*[:=]\s*["'`]([^"'`]+)["'`]/g;

function extractQuotedList(raw) {
  if (!raw) return [];
  return [...raw.matchAll(/"([^"]+)"|'([^']+)'/g)].map(m => m[1] || m[2]);
}

function collectSourceFiles(dir, exts) {
  const files = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (EXCLUDE_DIRS.has(e.name) || e.name === 'test' || e.name === 'tests' || e.name === '__tests__') continue;
        walk(path.join(d, e.name));
        continue;
      }
      if (!e.isFile()) continue;
      if (!exts.some(ext => e.name.endsWith(ext))) continue;
      if (/\.(test|spec)\./.test(e.name) || /Test\.java$/.test(e.name)) continue;
      files.push(path.join(d, e.name));
    }
  })(dir);
  return files;
}

// Splits an array-literal interior like `this.config.a, this.config.b` into
// individual element expressions (each still either a quoted literal or an
// identifier chain).
function splitArrayElements(raw) {
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function parseTopicExpr(expr) {
  const quoted = expr.match(/^['"`]([^'"`]+)['"`]$/);
  if (quoted) return { literal: quoted[1] };
  const ident = expr.match(/^[\w.]+$/);
  if (ident) return { identifier: expr };
  return null;
}

function runKafkaCorrelation(db) {
  db.exec(`DELETE FROM mechanism_edges WHERE mechanism = 'kafka'`);

  console.log(`\n  Pass 3 \u2014 Kafka topic (queue) correlation`);

  const repoDirs = fs.readdirSync(CODE_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name);

  // repo -> { propName -> literal } (last-segment-of-identifier resolution)
  const constsByRepo = new Map();
  // topic -> { producers: [{repo,file}], consumers: [{repo,file}] }
  const byTopic = new Map();
  const record = (topic, role, repo, file) => {
    if (!topic) return;
    if (!byTopic.has(topic)) byTopic.set(topic, { producers: [], consumers: [] });
    const entry = byTopic.get(topic)[role === 'producer' ? 'producers' : 'consumers'];
    if (!entry.some(x => x.repo === repo)) entry.push({ repo, file });
  };
  // Evidence found (files with kafka call-site patterns) whose topic expression
  // could not be resolved to a literal within this repo — real, honest gaps.
  const unresolved = [];

  let filesScanned = 0;
  const filesByRepo = new Map();
  for (const repo of repoDirs) {
    const files = collectSourceFiles(path.join(CODE_DIR, repo), ['.ts', '.tsx', '.js', '.java']);
    filesByRepo.set(repo, files);
    filesScanned += files.length;

    // Pass A: build this repo's topic-constant symbol table.
    const consts = {};
    for (const abs of files) {
      let src;
      try { src = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      TOPIC_CONST_RE.lastIndex = 0;
      let cm;
      while ((cm = TOPIC_CONST_RE.exec(src)) !== null) consts[cm[1]] = cm[2];
    }
    constsByRepo.set(repo, consts);
  }

  const resolve = (repo, expr) => {
    const parsed = parseTopicExpr(expr);
    if (!parsed) return null;
    if (parsed.literal) return parsed.literal;
    const propName = parsed.identifier.split('.').pop();
    const consts = constsByRepo.get(repo) || {};
    return consts[propName] ?? null;
  };

  for (const repo of repoDirs) {
    for (const abs of filesByRepo.get(repo)) {
      let src;
      try { src = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const lang = abs.endsWith('.java') ? 'java' : 'ts';
      for (const { role, lang: patLang, kind, re } of KAFKA_PATTERNS) {
        if (patLang !== lang) continue;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(src)) !== null) {
          const exprs = [];
          if (kind === 'subscribe') {
            // m[1]=array body, m[2]=literal, m[3]=identifier, else shorthand `{ topic }`
            if (m[1] !== undefined) exprs.push(...splitArrayElements(m[1]));
            else if (m[2] !== undefined) exprs.push(`'${m[2]}'`);
            else if (m[3] !== undefined) exprs.push(m[3]);
            else exprs.push('topic');
          } else if (kind === 'javaListener') {
            // m[1]=brace list "a","b", m[2]=single literal
            if (m[1] !== undefined) exprs.push(...extractQuotedList(m[1]).map(t => `'${t}'`));
            else if (m[2] !== undefined) exprs.push(`'${m[2]}'`);
          } else {
            // 'single': literal-or-identifier single-capture patterns
            if (m[1] !== undefined) exprs.push(`'${m[1]}'`);
            else if (m[2] !== undefined) exprs.push(m[2]);
          }

          const loc = rel(abs, CODE_DIR);
          for (const expr of exprs) {
            const topic = resolve(repo, expr);
            if (topic) {
              record(topic, role, repo, loc);
            } else {
              const parsed = parseTopicExpr(expr);
              unresolved.push({
                repo, file: loc, role,
                expr: parsed?.identifier ?? expr,
              });
            }
          }
        }
      }
    }
  }

  console.log(`  Files scanned (ts/js/java):         ${filesScanned}`);
  console.log(`  Distinct topics resolved to literal: ${byTopic.size}`);
  console.log(`  Unresolved topic references:         ${unresolved.length}`);

  const insMech = db.prepare(`
    INSERT INTO mechanism_edges (from_repo, to_repo, type, mechanism, evidence, location)
    VALUES (?, ?, 'queue', 'kafka', ?, ?)
  `);

  let matched = 0;
  const byRepoPair = new Map();
  const topicsWithBothSides = [];
  for (const [topic, { producers, consumers }] of byTopic) {
    if (producers.length === 0 || consumers.length === 0) continue;
    topicsWithBothSides.push(topic);
    for (const p of producers) {
      for (const c of consumers) {
        if (p.repo === c.repo) continue; // same-repo produce+consume isn't cross-repo
        const evidence = `${p.repo} produces topic \`${topic}\` consumed by ${c.repo}`;
        insMech.run(p.repo, c.repo, evidence, `${p.file} -> ${c.file}`);
        matched++;
        const pairKey = `${p.repo} -> ${c.repo}`;
        byRepoPair.set(pairKey, (byRepoPair.get(pairKey) || 0) + 1);
      }
    }
  }

  console.log(`  Topics with producer(s) + consumer(s): ${topicsWithBothSides.length}`);
  console.log(`  Cross-repo mechanism edges inserted:    ${matched}`);
  if (byRepoPair.size > 0) {
    console.log(`  By repo pair:`);
    for (const [pair, n] of [...byRepoPair.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`    ${pair.padEnd(45)} ${n}`);
    }
  }
  if (matched === 0 && byTopic.size > 0) {
    console.log(`  \u26a0 ${byTopic.size} topic name(s) detected but none had both a producer and a`);
    console.log(`    consumer in two different repos \u2014 see topics with only one side below:`);
    const onlyOneSide = [...byTopic.entries()]
      .filter(([, v]) => v.producers.length === 0 || v.consumers.length === 0)
      .slice(0, 5);
    for (const [topic, v] of onlyOneSide) {
      console.log(`    ${topic}: producers=[${v.producers.map(x => x.repo).join(',')}] consumers=[${v.consumers.map(x => x.repo).join(',')}]`);
    }
  }
  if (unresolved.length > 0) {
    console.log(`  \u26a0 ${unresolved.length} kafka call site(s) found whose topic expression could not be`);
    console.log(`    resolved to a literal within the same repo (env-var-driven, external constant, etc.):`);
    const byExpr = new Map();
    for (const u of unresolved) {
      const key = `${u.repo}::${u.role}::${u.expr}`;
      if (!byExpr.has(key)) byExpr.set(key, u);
    }
    for (const u of [...byExpr.values()].slice(0, 8)) {
      console.log(`    ${u.repo} (${u.role}): ${u.expr}  [${u.file}]`);
    }
  }
  return {
    matched,
    topicsDetected: byTopic.size,
    topicsCorrelated: topicsWithBothSides.length,
    unresolved: unresolved.length,
    unresolvedSample: unresolved.slice(0, 8).map(u => `${u.repo} (${u.role}): ${u.expr}`),
  };
}

// ─── Coverage Scorecard (quantum-toolbox code-graph workflow 3.6) ───────────
// repoCoverage / languageCoverage / crossRepoMechanismCoverage — computed here
// (not in cg-extract.js) because crossRepoMechanismCoverage needs this file's
// own mechanism-detection results.
function computeCoverageScorecard(db, { httpResult, importResult, kafkaResult }) {
  // repoCoverage: repos analyzed (code-graph REPOS, i.e. nodes.repo distinct) /
  // repos tracked in specs/repos.json.
  const trackedRepos = JSON.parse(fs.readFileSync(REPOS_JSON_PATH, 'utf8')).repositories;
  const analyzedRepos = db.prepare('SELECT DISTINCT repo FROM nodes').all().map(r => r.repo);
  const repoCoveragePct = Math.round((analyzedRepos.length / trackedRepos.length) * 100);
  const repoGaps = trackedRepos
    .filter(r => !analyzedRepos.includes(r.name))
    .map(r => {
      const repoDir = path.join(CODE_DIR, r.name);
      if (!fs.existsSync(repoDir)) {
        return `${r.name} excluded \u2014 not cloned locally (access-blocked or not yet cloned); re-run after cloning`;
      }
      const srcCount = collectSourceFiles(repoDir, ['.ts', '.tsx', '.js', '.jsx', '.java', '.kt', '.swift', '.go']).length;
      return srcCount > 0
        ? `${r.name} excluded \u2014 not-yet-scanned: ${srcCount} extractable source file(s) present but the repo is absent from cg-extract.js REPOS`
        : `${r.name} excluded \u2014 icon-only asset repo, no source code to extract (Phase 0.0.4)`;
    });

  // languageCoverage: languages the graph contains / languages present in the cloned repos. A language counts as
  // present when it has at least `languageGapThreshold` files (default 25), which keeps one-off tooling scripts out.
  const LANGUAGE_EXTS = {
    ts: ['.ts', '.tsx', '.js', '.jsx'], java: ['.java'], kotlin: ['.kt'], swift: ['.swift'], go: ['.go'],
    ruby: ['.rb', '.rake'], objc: ['.m', '.mm'],
    python: ['.py'], csharp: ['.cs'], php: ['.php'], dart: ['.dart'], rust: ['.rs'], scala: ['.scala'],
  };
  const SUPPORTED_LANGS = new Set(['ts', 'java', 'kotlin', 'swift', 'go', 'ruby', 'objc']);
  const threshold = cgConfig.config.languageGapThreshold ?? 25;
  const ignoredLangs = new Set(cgConfig.config.ignoreLanguages || []);
  const countFiles = exts => { try { return collectSourceFiles(CODE_DIR, exts).length; } catch { return 0; } };

  const extractedLangs = new Set(db.prepare('SELECT DISTINCT language l FROM repos WHERE language IS NOT NULL').all().map(r => r.l));
  for (const [repo, langs] of Object.entries(cgConfig.config.extraLanguages || {})) {
    if (analyzedRepos.includes(repo)) langs.forEach(l => extractedLangs.add(l));
  }
  const languageGaps = [];
  let missingLangs = 0;
  for (const [lang, exts] of Object.entries(LANGUAGE_EXTS)) {
    if (extractedLangs.has(lang) || ignoredLangs.has(lang)) continue;
    const n = countFiles(exts);
    if (n < threshold) continue;
    missingLangs++;
    languageGaps.push(`${lang}: ${n} file(s) present but not extracted \u2014 ` + (SUPPORTED_LANGS.has(lang)
      ? 'the engine supports it; add it to extraLanguages for the repos that contain it'
      : 'the engine has no extractor for it'));
  }
  const languagesPresent = extractedLangs.size + missingLangs;
  const languageCoveragePct = languagesPresent ? Math.round((extractedLangs.size / languagesPresent) * 100) : 100;
  languageGaps.push(...cgConfig.config.knownGaps.languages);

  // crossRepoMechanismCoverage: mechanisms the engine extracts into edges / mechanisms found in the cloned
  // repos. Presence comes from static evidence (see lib/mechanisms.js), never from what this pass happens to implement.
  const repoNames = trackedRepos.map(r => r.name);
  const present = [];
  if (importResult.rows > 0) present.push({ key: 'import', extracted: true, repos: [] });
  const httpPresent = db.prepare('SELECT (SELECT COUNT(*) FROM http_calls) + (SELECT COUNT(*) FROM nodes WHERE route_path IS NOT NULL) n').get().n;
  if (httpPresent > 0) present.push({ key: 'http', extracted: true, repos: [] });
  present.push(...detectMechanismPresence(CODE_DIR, repoNames));

  const mechanismGaps = [];
  for (const m of present.filter(x => !x.extracted)) {
    mechanismGaps.push(`${m.key}: evidence in ${m.repos.join(', ')}, but the engine has no correlation pass for it \u2014 detected, not extracted`);
  }
  if (kafkaResult.matched === 0 && (kafkaResult.topicsDetected > 0 || kafkaResult.unresolved > 0)) {
    mechanismGaps.push(
      `queue (kafka): extraction pass implemented and run (${kafkaResult.topicsDetected} topic(s) ` +
      `resolved to a literal, ${kafkaResult.unresolved} call site(s) left unresolved), but 0 ` +
      `cross-repo mechanism edges found \u2014 topics are owned by a producer outside the cloned repo ` +
      `set or resolved at runtime (not statically resolvable); counted as extracted since the ` +
      `mechanism-type pass exists and ran`
    );
  }
  mechanismGaps.push('db-shared and config: not detected by the engine (shared-database and env-var-points-at-another-repo evidence needs deploy manifests); excluded from the ratio');
  mechanismGaps.push(...cgConfig.config.knownGaps.mechanisms);
  mechanismGaps.push(
    'edge types: only call and http edges are stored; implements / extends / instantiates relations are used ' +
    'to resolve calls but are not stored as edges, and lambdas are node types arrow and closure'
  );
  const mechanismsExtracted = present.filter(m => m.extracted).map(m => m.key);
  const mechanismsPresent = present.length;
  const crossRepoMechanismCoveragePct = mechanismsPresent ? Math.round((mechanismsExtracted.length / mechanismsPresent) * 100) : 100;

  const callEdges = db.prepare("SELECT COUNT(*) n FROM edges WHERE type = 'call'").get().n;
  const unresByReason = db.prepare('SELECT reason, COUNT(*) n FROM unresolved_calls GROUP BY reason ORDER BY n DESC').all();
  const unresTotal = unresByReason.reduce((s, r) => s + r.n, 0);
  const edgeResolutionGaps = unresTotal > 0 ? [
    `edge resolution below 100%: ${callEdges.toLocaleString('en-US')} of ${(callEdges + unresTotal).toLocaleString('en-US')} call sites resolved ` +
    `(${Math.round((callEdges / (callEdges + unresTotal)) * 100)}%); unresolved by reason: ` +
    unresByReason.map(r => `${r.reason} ${Math.round((r.n / unresTotal) * 100)}%`).join(', ') +
    ' \u2014 type-alias (receiver type not statically known) dominates, external-package calls leave the cloned repo set'
  ] : [];

  return {
    repoCoverage: `${analyzedRepos.length}/${trackedRepos.length} (${repoCoveragePct}%)`,
    languageCoverage: `${extractedLangs.size}/${languagesPresent} (${languageCoveragePct}%)`,
    crossRepoMechanismCoverage: `${mechanismsExtracted.length}/${mechanismsPresent} (${crossRepoMechanismCoveragePct}%)`,
    gaps: [...repoGaps, ...languageGaps, ...edgeResolutionGaps, ...mechanismGaps],
    mechanismSummary: {
      http: { matched: httpResult.matched, ambiguous: httpResult.ambiguous },
      import: { rows: importResult.rows },
      kafka: kafkaResult,
    },
  };
}

function main() {
  const db = new DatabaseSync(DB_PATH);

  db.exec(`
    CREATE TABLE IF NOT EXISTS cross_repo_dependencies (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      from_repo   TEXT NOT NULL,
      to_repo     TEXT NOT NULL,
      via_package TEXT NOT NULL,
      file_count  INTEGER NOT NULL,
      sample_file TEXT,
      kind        TEXT DEFAULT 'import'
    );
    DROP VIEW IF EXISTS vw_cross_repo_dependencies;
    CREATE VIEW vw_cross_repo_dependencies AS
      SELECT * FROM cross_repo_dependencies ORDER BY file_count DESC;

    CREATE TABLE IF NOT EXISTS mechanism_edges (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      from_repo  TEXT NOT NULL,
      to_repo    TEXT NOT NULL,
      type       TEXT NOT NULL,   -- import | http | grpc | queue | graphql | db-shared | openapi | config
      mechanism  TEXT NOT NULL,   -- e.g. "kafka"
      evidence   TEXT,
      location   TEXT
    );
    DROP VIEW IF EXISTS vw_cross_repo_mechanisms;
    CREATE VIEW vw_cross_repo_mechanisms AS
      SELECT from_repo, to_repo, type, mechanism, evidence, location FROM mechanism_edges
      UNION ALL
      SELECT from_repo, to_repo, 'http' AS type, 'http' AS mechanism, call_site AS evidence, NULL AS location
        FROM edges WHERE type = 'http'
      ORDER BY from_repo;
  `);

  const httpResult = runHttpCorrelation(db);
  const importResult = runImportCorrelation(db);
  const kafkaResult = runKafkaCorrelation(db);
  const coverage = computeCoverageScorecard(db, { httpResult, importResult, kafkaResult });

  // vw_cross_repo is created empty by cg-extract.js (before any cross-repo edge exists); refill it with the edges this pass added.
  db.exec(`
    DELETE FROM vw_cross_repo;
    INSERT INTO vw_cross_repo (from_node, to_node, call_site, from_repo, to_repo)
      SELECT from_node, to_node, call_site, from_repo, to_repo FROM edges WHERE is_cross_repo = 1;
  `);

  console.log(`\n  Coverage Scorecard (3.6)`);
  console.log(`  repoCoverage:               ${coverage.repoCoverage}`);
  console.log(`  languageCoverage:           ${coverage.languageCoverage}`);
  console.log(`  crossRepoMechanismCoverage: ${coverage.crossRepoMechanismCoverage}`);
  for (const gap of coverage.gaps) console.log(`    gap: ${gap}`);

  // Merge into stats.json (written by cg-extract.js) so cg-reports.js and the
  // manifest sync can pick these up without re-querying the DB themselves.
  if (fs.existsSync(STATS_PATH)) {
    const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    stats.crossRepoDependencies = importResult.rows;
    stats.cross = db.prepare('SELECT COUNT(*) n FROM edges WHERE is_cross_repo = 1').get().n;
    stats.httpEdges = httpResult.matched;
    // stats.edges counts call edges only; the edges table also holds the HTTP edges added above.
    stats.edgesTotal = db.prepare('SELECT COUNT(*) n FROM edges').get().n;
    stats.mechanismEdges = kafkaResult.matched;
    stats.coverageScorecard = coverage;
    fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
    console.log(`\n  ✓ Merged coverage scorecard into ${path.relative(ROOT, STATS_PATH)}`);
  }

  // Also persist into specs/analysis-manifest.json (artifacts.code-graph.stats)
  // so the Coverage Scorecard survives as part of the canonical, version-controlled
  // manifest rather than living only in the gitignored/regeneratable stats.json.
  if (fs.existsSync(MANIFEST_PATH)) {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const cgArtifact = manifest.artifacts && manifest.artifacts['code-graph'];
    if (cgArtifact) {
      cgArtifact.stats = Object.assign(cgArtifact.stats || {}, {
        repoCoverage: coverage.repoCoverage,
        languageCoverage: coverage.languageCoverage,
        crossRepoMechanismCoverage: coverage.crossRepoMechanismCoverage,
        gaps: coverage.gaps,
      });
      if (fs.existsSync(STATS_PATH)) {
        // Totals come from stats.json so the manifest never drifts from the extraction it describes.
        const live = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
        Object.assign(cgArtifact.stats, {
          totalNodes: live.nodes, resolvedEdges: live.edges, entryPoints: live.entry,
          deadCodeNodes: live.dead, deadCodeRate: `${live.deadRate}%`,
          edgeResolutionCoverage: live.edgeResolutionCoverage,
        });
        cgArtifact.additionalStats = Object.assign(cgArtifact.additionalStats || {}, {
          complexityHigh: live.complex, edgeResolution: `${live.resolveRate}%`, unresolvedCalls: live.unresolved,
          sqliteSize: `${Math.round(fs.statSync(DB_PATH).size / 1048576)} MB`,
          crossRepoDependencyRows: live.crossRepoDependencies, crossRepoMechanismEdges: live.mechanismEdges,
          entryPointTraces: live.entryTraces, cycles: live.cycles, largestCycleSize: live.largestCycleSize,
        });
        const today = new Date().toISOString().slice(0, 10);
        // A precision sample describes one graph; drop it from the manifest when the graph was rebuilt without one.
        if (live.edgePrecisionSample) cgArtifact.additionalStats.edgePrecisionSample = live.edgePrecisionSample;
        else delete cgArtifact.additionalStats.edgePrecisionSample;
        cgArtifact.generatedDate = today;
        cgArtifact.lastAnalyzedDate = today;
      }
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 4) + '\n');
      console.log(`  ✓ Merged coverage scorecard into ${path.relative(ROOT, MANIFEST_PATH)}`);
    }
  }

  console.log(`\n  ─────────────────────────────────────────────`);
  console.log(`  Total: ${httpResult.matched} HTTP-correlated call edges, ${importResult.rows} import-dependency rows, ${kafkaResult.matched} Kafka mechanism edges`);
  console.log('');
}

main();

