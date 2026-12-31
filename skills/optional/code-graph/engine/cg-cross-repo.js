#!/usr/bin/env node
'use strict';
/**
 * Cross-repo pass over code_graph/code_graph.sqlite. cg-extract.js resolves calls inside one repo; this pass adds what connects
 * repos, and never guesses silently:
 *
 * 1. Service links: joins the `offers_uses` table (HTTP, queues, gRPC, GraphQL), see lib/links/match.js. Fills `edges` with
 *    type 'http', `mechanism_edges`, and a status for every use, linked or not.
 * 2. Package dependencies: `import ... from '<pkg>'` and Maven coordinates against the packages the cloned repos publish.
 *    Stored in `cross_repo_dependencies` and not as call edges: many such imports only share types.
 * 3. Coverage scorecard: what was found, what was linked and what is missing, written to stats.json and the manifest.
 *
 * Every pass clears its own rows first, so running it again gives the same result.
 *
 * Usage: node cg-cross-repo.js
 */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const Parser = require('tree-sitter');
const TS = require('tree-sitter-typescript').typescript;
const TSX = require('tree-sitter-typescript').tsx;

const cgConfig = require('./lib/config');
const { detectPresence: detectMechanismPresence } = require('./lib/mechanisms');
const linkMatcher = require('./lib/links/match');
const { loadConfig } = require('./lib/links/config-values');

const ROOT = cgConfig.root;
const CODE_DIR = cgConfig.codeDir;
const DB_PATH = cgConfig.dbPath;
const STATS_PATH = cgConfig.statsPath;
const registry = require('./lib/registry');
const MANIFEST_PATH = cgConfig.manifestPath;

const EXCLUDE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'compiled', 'target',
  '__generated__', 'generated', '.next', 'coverage', '.turbo',
]);

// ─── Pass 2: import/package-dependency correlation ─────────────────────────

/**
 * Ground truth: scan every package.json under code/<repo>/** (root +
 * monorepo sub-packages) and record its declared `name` -> owning repo.
 * This is exact-match only — no guessing from directory naming conventions.
 */
function buildPackageNameToRepoMap() {
  const map = new Map(); // packageName -> repoName
  const repoDirs = registry.cloned().map(e => e.name);

  for (const repoName of repoDirs) {
    const repoRoot = registry.dirOf(repoName);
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
    for (const abs of collectPoms(registry.dirOf(repo))) {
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
        if (!agg.has(key)) agg.set(key, { poms: 0, sample: rel(abs, registry.dirOf(fromRepo)) });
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

  console.log(`\n  Pass 2 — package dependencies`);
  const pkgToRepo = buildPackageNameToRepoMap();
  for (const [pkg, repo] of Object.entries(cgConfig.config.packageScopeMap || {})) pkgToRepo.set(pkg, repo);
  console.log(`  package.json files indexed (ground truth): ${pkgToRepo.size}`);

  const repoDirs = registry.cloned().map(e => e.name);

  const parser = new Parser();
  // key: `${fromRepo}::${toRepo}::${pkg}` -> { count: Set<file>, sample }
  const agg = new Map();

  for (const fromRepo of repoDirs) {
    const repoDir = registry.dirOf(fromRepo);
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

// Other names a repo goes by: its packages, its Spring application name. Hosts and settings use these.
function repoAliases() {
  return registry.cloned().map(e => {
    const aliases = new Set([path.basename(e.dir)]);
    try { const n = JSON.parse(fs.readFileSync(path.join(e.dir, 'package.json'), 'utf8')).name; if (n) aliases.add(n.split('/').pop()); } catch { /* no package.json */ }
    const app = loadConfig(e.dir).get('spring.application.name');
    if (app && !app.includes('\u0001')) aliases.add(app);
    return { name: e.name, aliases: [...aliases] };
  });
}

const pct = (a, b) => `${a}/${b} (${b ? `${Math.round(a / b * 100)}%` : 'n/a'})`;

function computeCoverageScorecard(db, { linkSummary, importResult }) {
  // repoCoverage: repos in the graph / repos tracked in the registry.
  const trackedRepos = registry.entries;
  const analyzedRepos = db.prepare('SELECT DISTINCT repo FROM nodes').all().map(r => r.repo);
  const repoGaps = trackedRepos
    .filter(r => !analyzedRepos.includes(r.name))
    .map(r => {
      if (!fs.existsSync(r.dir)) return `${r.name} excluded — not cloned locally (access-blocked or not yet cloned); re-run after cloning`;
      const srcCount = collectSourceFiles(r.dir, Object.values(LANGUAGE_EXTS).flat()).length;
      return srcCount > 0
        ? `${r.name} excluded — ${srcCount} source file(s) present but none produced a function; see the language gaps`
        : `${r.name} excluded — no source code to extract`;
    });

  // languageCoverage: languages the graph contains / languages present in the cloned repos. A language counts towards the figure
  // from `languageGapThreshold` files on (default 25), which keeps one-off scripts out; smaller ones are still named.
  const threshold = cgConfig.config.languageGapThreshold ?? 25;
  const ignoredLangs = new Set(cgConfig.config.ignoreLanguages || []);
  const extracted = new Map(db.prepare('SELECT name, language l FROM repos WHERE language IS NOT NULL').all().map(r => [r.name, new Set([r.l, ...((cgConfig.config.extraLanguages || {})[r.name] || [])].filter(l => SUPPORTED_LANGS.has(l)))]));
  const extractedLangs = new Set([...extracted.values()].flatMap(x => [...x]));
  const mainLang = new Map(registry.cloned().map(e => [e.name, e.language]));
  const languageGaps = [], missing = new Set(), suggest = {};
  for (const [lang, exts] of Object.entries(LANGUAGE_EXTS)) {
    if (ignoredLangs.has(lang)) continue;
    const where = registry.cloned().filter(e => !(extracted.get(e.name) || new Set()).has(lang)).map(e => [e.name, collectSourceFiles(e.dir, exts).length]).filter(([, n]) => n > 0);
    const n = where.reduce((s, [, x]) => s + x, 0);
    if (!n) continue;
    const big = where.filter(([, x]) => x >= threshold);
    // the language a repo is written in counts however small the repo is
    if (!extractedLangs.has(lang) && (n >= threshold || where.some(([name]) => mainLang.get(name) === lang))) missing.add(lang);
    const worth = where.filter(([, x]) => x >= 5);
    if (SUPPORTED_LANGS.has(lang)) for (const [name] of worth) (suggest[name] = suggest[name] || []).push(lang);
    const names = (big.length ? big : where).slice(0, 5).map(([name, x]) => `${name} ${x}`).join(', ');
    languageGaps.push(`${lang}: ${n} file(s) present but not extracted (${names}) — ` + (SUPPORTED_LANGS.has(lang)
      ? `the engine supports it${worth.length ? '; add it to extraLanguages for those repos' : '; fewer than 5 files in each repo'}`
      : `the engine has no extractor for it${missing.has(lang) ? '' : `; under the ${threshold}-file threshold, not counted`}`));
  }
  if (Object.keys(suggest).length) languageGaps.push(`to extract the languages above, add to code-graph.config.json: "extraLanguages": ${JSON.stringify(Object.fromEntries(Object.entries(suggest).map(([n, l]) => [n, [...new Set([...((cgConfig.config.extraLanguages || {})[n] || []), ...l])]])))}`);
  languageGaps.push(...cgConfig.config.knownGaps.languages);

  // crossRepoMechanismCoverage: mechanisms that produced at least one link / mechanisms in use between services. Having code for
  // a mechanism counts for nothing. A mechanism is in use when a repo sends something no outside host or the repo itself
  // answers, or when only a dependency or an interface file shows it.
  const names = { http: 'http', kafka: 'queue (kafka)', amqp: 'queue (amqp)', sqs: 'queue (sqs)', sns: 'queue (sns)', pubsub: 'queue (pubsub)', grpc: 'grpc', graphql: 'graphql' };
  const mechanismGaps = [], linkedKeys = [], presentKeys = [];
  let linkable = 0, linked = 0;
  if (importResult.rows > 0) { presentKeys.push('import'); linkedKeys.push('import'); }
  const evidence = new Map(detectMechanismPresence(registry.dirOf, trackedRepos.map(r => r.name)).map(m => [m.key, m.repos]));
  for (const [key, label] of Object.entries(names)) {
    const s = linkSummary[key], repos = evidence.get(key) || [];
    if (!s) {
      if (repos.length) { presentKeys.push(key); mechanismGaps.push(`${label}: evidence in ${repos.join(', ')}, but no producer, consumer, client or server was recognised — detected, not extracted`); }
      continue;
    }
    const open = s.uses - s.sameRepo - s.external, made = s.linked + s.ambiguous;
    linkable += open; linked += made;
    if (open > 0) { presentKeys.push(key); if (made > 0) linkedKeys.push(key); }
    if (s.noOffer) mechanismGaps.push(`${label}: ${s.noOffer} use(s) match nothing the cloned repos offer (the other side is not cloned, not recognised, or behind a rewritten path)`);
    if (s.unreadable) mechanismGaps.push(`${label}: ${s.unreadable} use(s) with an address or name only known at runtime`);
    if (s.ambiguous) mechanismGaps.push(`${label}: ${s.ambiguous} use(s) match several repos; stored as low-confidence links`);
    if (!s.uses && s.offers) mechanismGaps.push(`${label}: ${s.offers} offered by ${s.repos.slice(0, 5).join(', ')}, but no cloned repo uses it`);
    if (key === 'sns') mechanismGaps.push('queue (sns): who subscribes to a topic is set in infrastructure files, which the engine does not read');
  }
  mechanismGaps.push('db-shared: databases shared between services are not detected; excluded from the ratio');
  mechanismGaps.push(...cgConfig.config.knownGaps.mechanisms);
  mechanismGaps.push(
    'edge types: only call and http edges are stored; implements / extends / instantiates relations are used ' +
    'to resolve calls but are not stored as edges, and lambdas are node types arrow and closure'
  );

  // Calls without a target, so a list of callers is a lower bound.
  const stats = fs.existsSync(STATS_PATH) ? JSON.parse(fs.readFileSync(STATS_PATH, 'utf8')) : {};
  const cc = stats.callCoverage && stats.callCoverage.overall;
  const callGaps = cc && cc.unknown + cc.dynamic + cc.missingRepo > 0 ? [
    `calls: ${(cc.unknown + cc.dynamic + cc.missingRepo).toLocaleString('en-US')} calls that may be to the repos' own code have no target ` +
    `(${cc.unknown.toLocaleString('en-US')} on a receiver of unknown type, ${cc.dynamic.toLocaleString('en-US')} decided at runtime), so a list of callers is a lower bound; ` +
    `${cc.library.toLocaleString('en-US')} library calls are not counted as gaps`] : [];

  return {
    repoCoverage: pct(analyzedRepos.length, trackedRepos.length),
    languageCoverage: pct(extractedLangs.size, extractedLangs.size + missing.size),
    ownCallCoverage: cc ? cc.ownCallCoverage : 'n/a',
    crossRepoMechanismCoverage: pct(linkedKeys.length, presentKeys.length),
    serviceLinkCoverage: pct(linked, linkable),
    gaps: [...repoGaps, ...languageGaps, ...callGaps, ...mechanismGaps],
    mechanismSummary: { ...linkSummary, import: { rows: importResult.rows } },
  };
}

const LANGUAGE_EXTS = {
  ts: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'], java: ['.java'], kotlin: ['.kt'], swift: ['.swift'], go: ['.go'],
  ruby: ['.rb', '.rake'], objc: ['.m', '.mm'], python: ['.py'],
  csharp: ['.cs'], php: ['.php'], dart: ['.dart'], rust: ['.rs'], scala: ['.scala'], cpp: ['.cc', '.cpp', '.cxx'],
};
const SUPPORTED_LANGS = new Set(['ts', 'java', 'kotlin', 'swift', 'go', 'ruby', 'objc', 'python']);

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

    DROP VIEW IF EXISTS vw_cross_repo_mechanisms;
    DROP TABLE IF EXISTS mechanism_edges;
    CREATE TABLE mechanism_edges (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      from_repo  TEXT NOT NULL,
      to_repo    TEXT NOT NULL,
      type       TEXT NOT NULL,   -- http | queue | grpc | graphql
      mechanism  TEXT NOT NULL,   -- e.g. "kafka"
      evidence   TEXT,
      location   TEXT,            -- <repo>/<file>:<line> of the user -> of the one offering
      from_node  TEXT,            -- functions on both sides, where known
      to_node    TEXT,
      resolution TEXT,            -- how the two sides were joined; confidence is its tier (cg-confidence.js)
      confidence TEXT
    );
    CREATE VIEW vw_cross_repo_mechanisms AS
      SELECT from_repo, to_repo, type, mechanism, evidence, location FROM mechanism_edges
      UNION ALL
      SELECT from_repo, to_repo, 'http' AS type, 'http' AS mechanism, call_site AS evidence, NULL AS location
        FROM edges WHERE type = 'http' AND is_cross_repo = 1
      ORDER BY from_repo;
  `);

  console.log('\n  Pass 1 — service links (HTTP, queues, gRPC, GraphQL)');
  const linkSummary = linkMatcher.run(db, { repos: repoAliases(), serviceHosts: cgConfig.config.serviceHosts, log: m => console.log(m) });
  const httpEdges = db.prepare("SELECT COUNT(*) n FROM edges WHERE type = 'http' AND is_cross_repo = 1").get().n;
  const mechanismEdges = db.prepare('SELECT COUNT(*) n FROM mechanism_edges').get().n;
  const importResult = runImportCorrelation(db);
  const coverage = computeCoverageScorecard(db, { linkSummary, importResult });

  // vw_cross_repo is created empty by cg-extract.js (before any cross-repo edge exists); refill it with the edges this pass added.
  db.exec(`
    DELETE FROM vw_cross_repo;
    INSERT INTO vw_cross_repo (from_node, to_node, call_site, from_repo, to_repo)
      SELECT from_node, to_node, call_site, from_repo, to_repo FROM edges WHERE is_cross_repo = 1;
  `);

  console.log(`\n  Coverage Scorecard (3.6)`);
  console.log(`  repoCoverage:               ${coverage.repoCoverage}`);
  console.log(`  languageCoverage:           ${coverage.languageCoverage}`);
  console.log(`  ownCallCoverage:            ${coverage.ownCallCoverage}`);
  console.log(`  crossRepoMechanismCoverage: ${coverage.crossRepoMechanismCoverage}`);
  console.log(`  serviceLinkCoverage:        ${coverage.serviceLinkCoverage}`);
  for (const gap of coverage.gaps) console.log(`    gap: ${gap}`);

  // Merge into stats.json (written by cg-extract.js) so cg-reports.js and the
  // manifest sync can pick these up without re-querying the DB themselves.
  if (fs.existsSync(STATS_PATH)) {
    const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    stats.crossRepoDependencies = importResult.rows;
    stats.cross = db.prepare('SELECT COUNT(*) n FROM edges WHERE is_cross_repo = 1').get().n;
    stats.httpEdges = httpEdges;
    // stats.edges counts call edges only; the edges table also holds the HTTP edges added above.
    stats.edgesTotal = db.prepare('SELECT COUNT(*) n FROM edges').get().n;
    stats.mechanismEdges = mechanismEdges;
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
        serviceLinkCoverage: coverage.serviceLinkCoverage,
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
        const versions = require('./lib/toolkit-version');
        if (versions.skillVersion) cgArtifact.generatedWithSkillVersion = versions.skillVersion;
        if (versions.toolkitVersion) cgArtifact.toolboxVersion = versions.toolkitVersion;
      }
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 4) + '\n');
      console.log(`  ✓ Merged coverage scorecard into ${path.relative(ROOT, MANIFEST_PATH)}`);
    }
  }

  console.log(`\n  ─────────────────────────────────────────────`);
  console.log(`  Total: ${httpEdges} HTTP edges, ${mechanismEdges} other service links, ${importResult.rows} package-dependency rows`);
  console.log('');
}

main();

