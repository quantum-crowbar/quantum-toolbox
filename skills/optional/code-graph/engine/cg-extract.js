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

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs   = require('node:fs');
const { tierOf } = require('./cg-confidence');
const cgConfig = require('./lib/config');
const { engineHash } = require('./lib/engine-hash');
const { repoState, stateKey } = require('./lib/git');
const links = require('./lib/links');
const { SCHEMA_VERSION, collectFiles, REPO_EXCLUDE_PREFIXES, cov, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, REASON_MISSING_REPO } = require('./lib/common');

// One module per language (lib/lang-*.js), each exporting { id, EXTS, EXCLUDE_SUFFIXES, process }. Order matters: when a repo
// has no "language" field, the extension group with the most files wins and ties go to the earlier entry.
const LANGS = Object.fromEntries(['ts', 'java', 'kotlin', 'swift', 'go', 'ruby', 'objc', 'python'].map(id => [id, require(`./lib/lang-${id}`)]));

// ─── Config ──────────────────────────────────────────────────────────────────
const ROOT      = cgConfig.root;
const GRAPH_DIR = cgConfig.graphDir;
const DB_PATH   = cgConfig.dbPath;
const SUMMARY_PATH = cgConfig.summaryPath;
const STATS_PATH   = cgConfig.statsPath; // read by cg-cross-repo.js and cg-reports.js
const MANIFEST_PATH = cgConfig.manifestPath;


// Repos to scan come from specs/repos.json (the registry). A repo's language is its optional "language" field, else the
// extension group with the most source files; repos without source (assets only) are skipped. The optional
// "graphExcludePrefixes" field lists path prefixes inside a repo that are build tooling, not app code.
const LANG_EXTS = Object.fromEntries(Object.entries(LANGS).map(([id, l]) => [id, l.EXTS]));
const registry = require('./lib/registry');
const dirOf = registry.dirOf;
const REPOS = loadRepos();

function loadRepos() {
  const out = [];
  for (const r of registry.entries) {
    const dir = r.dir;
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
  route_path            TEXT DEFAULT NULL,
  is_tested             INTEGER DEFAULT NULL,   -- reserved: filled by an optional local coverage pass
  test_coverage_pct     REAL DEFAULT NULL       -- reserved: filled by an optional local coverage pass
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

-- What each repo offers to others and what it uses (lib/links). cg-cross-repo.js joins the two sides and fills status.
--   role   offer (route, consumer, gRPC service, GraphQL field) | use (request, producer, client, operation)
--          | bind (queue \`host\` receives what is sent to \`name\`) | define (gRPC service in a .proto file)
--   name   path, topic, queue, service or field; '*' stands for a part only known at runtime; NULL when nothing is readable
--   host   HTTP: the host of the address; bind: the queue or subscription; define: the proto package
CREATE TABLE offers_uses (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id   TEXT,
  repo      TEXT NOT NULL,
  role      TEXT NOT NULL,
  kind      TEXT NOT NULL,      -- http | queue | grpc | graphql
  mechanism TEXT NOT NULL,      -- http | openapi | kafka | amqp | sqs | sns | pubsub | grpc | graphql
  method    TEXT,
  name      TEXT,
  host      TEXT,
  hints     TEXT DEFAULT '[]',  -- names met while reading the address or topic, such as ORDERS_URL
  raw_text  TEXT,
  location  TEXT,
  source    TEXT DEFAULT 'code', -- code | config | openapi | proto | schema
  status    TEXT                 -- set by the cross-repo pass, see lib/links/match.js
);
CREATE VIEW http_calls AS
  SELECT id, node_id, repo, method, name AS path_literal, raw_text FROM offers_uses WHERE role = 'use' AND kind = 'http';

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


































// Languages of a file by extension, so a repo extracted with several languages is reported under each of them.
const LANG_BY_EXT = Object.entries(LANGS).flatMap(([id, l]) => l.EXTS.map(e => [e, id])).sort((a, b) => b[0].length - a[0].length);
const langOfFile = f => (LANG_BY_EXT.find(([e]) => f.endsWith(e)) || [null, 'other'])[1];

// A call whose name no function in the repo carries cannot be a call to the repo's own code, whatever the receiver is, so
// it is counted as a library call instead of a lookup that failed.
function reclassifyLibraryCalls(db, repo) {
  const own = new Set(db.prepare('SELECT DISTINCT name FROM nodes WHERE repo = ?').all(repo).map(r => r.name));
  const upd = db.prepare('UPDATE unresolved_calls SET reason = ? WHERE id = ?');
  db.exec('BEGIN');
  for (const u of db.prepare('SELECT id, callee_text t FROM unresolved_calls WHERE repo = ? AND reason = ? AND candidate_count = 0').all(repo, REASON_TYPE_ALIAS)) {
    if (!u.t || u.t.length >= 80) continue; // cut off: the called name may be missing
    const m = /([\w$]+[?!]?)\s*(<[^<>]*>)?$/.exec(u.t);
    if (m && !own.has(m[1])) upd.run(REASON_EXTERNAL, u.id);
  }
  db.exec('COMMIT');
}

// How many calls got a target. Library calls are counted apart: they are not a gap. `own` calls are the resolved ones plus
// every call that could be to the repo's own code, so the percentage is a lower bound. Each call site counts once, also when
// it was linked to several implementations.
function computeCallCoverage(db) {
  const blank = () => ({ resolved: 0, unknown: 0, dynamic: 0, missingRepo: 0, library: 0 });
  const overall = blank(), byLanguage = {};
  const add = (file, key, n) => {
    const lang = langOfFile(file);
    if (!byLanguage[lang]) byLanguage[lang] = blank();
    byLanguage[lang][key] += n; overall[key] += n;
  };
  for (const r of db.prepare(`SELECT f, COUNT(*) n FROM (SELECT DISTINCT a.file_path f, e.from_node, e.call_site, b.name
      FROM edges e JOIN nodes a ON a.id = e.from_node JOIN nodes b ON b.id = e.to_node WHERE e.type = 'call') GROUP BY f`).all()) add(r.f, 'resolved', r.n);
  const KEY = { [REASON_EXTERNAL]: 'library', [REASON_DYNAMIC]: 'dynamic', [REASON_MISSING_REPO]: 'missingRepo' };
  for (const r of db.prepare('SELECT n.file_path f, u.reason, COUNT(*) n FROM unresolved_calls u JOIN nodes n ON n.id = u.from_node GROUP BY 1, 2').all()) add(r.f, KEY[r.reason] || 'unknown', r.n);
  const pct = c => { const own = c.resolved + c.unknown + c.dynamic + c.missingRepo; return own ? `${Math.round(c.resolved / own * 100)}%` : 'n/a'; };
  for (const c of [overall, ...Object.values(byLanguage)]) c.ownCallCoverage = pct(c);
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
    const repoDir = dirOf(name);
    if (!fs.existsSync(repoDir)) continue;
    const l = LANGS[lang] || LANGS.ts;
    fileCount += collectFiles(repoDir, l.EXTS, l.EXCLUDE_SUFFIXES).length;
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
// Syntax trees live outside the memory Node watches, so without a nudge the trees of every earlier repo stay until the end.
let collectGarbage = null;
function freeSyntaxTrees() {
  if (process.memoryUsage().rss < 1e9) return;
  if (!collectGarbage) { require('node:v8').setFlagsFromString('--expose-gc'); collectGarbage = require('node:vm').runInNewContext('gc'); }
  collectGarbage();
}

function processRepoLanguage(lang, name, db, ins) {
  return (LANGS[lang] || LANGS.ts).process(name, db, ins);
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
  db.prepare('DELETE FROM offers_uses WHERE repo = ?').run(name);
  db.prepare('DELETE FROM nodes WHERE repo = ?').run(name);
  db.prepare('DELETE FROM parse_coverage WHERE repo = ?').run(name);
  if (dropRepoRow) db.prepare('DELETE FROM repos WHERE name = ?').run(name);
}

// ─── Main ─────────────────────────────────────────────────────────────────────
function main() {
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Code Graph Extraction v2 — tree-sitter');
  console.log(`  Started: ${new Date().toISOString()}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  require('./lib/structure-warning').print();
  const args = parseArgs(process.argv.slice(2));
  const hash = engineHash();
  const known = new Set(REPOS.map(r => r.name));
  const registryNames = new Set(registry.names);
  for (const n of args.repos || []) {
    if (!known.has(n) && !registryNames.has(n)) throw new Error(`Unknown repo "${n}" (not in the registry)`);
  }
  const scoped = args.refresh ? REPOS.filter(r => (args.repos || []).includes(r.name)) : null;
  const targets = scoped || REPOS;

  // A tree with tracked edits cannot be described by its commit SHA, so refuse unless explicitly allowed.
  const states = new Map(targets.map(r => [r.name, repoState(dirOf(r.name))]));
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

  // Populate the repos table from the registry (specs/repos.json or repos.json, any supported shape)
  if (fs.existsSync(cgConfig.reposJsonPath)) {
    const insRepo = db.prepare(`INSERT INTO repos
      (name, description, project, domains, tags, is_external, local_path, browse_url, clone_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET description=excluded.description, project=excluded.project,
        domains=excluded.domains, tags=excluded.tags, is_external=excluded.is_external,
        local_path=excluded.local_path, browse_url=excluded.browse_url, clone_url=excluded.clone_url`);
    for (const repo of registry.entries) {
      const domains = repo.domains;
      const isExternal = domains.includes('external') ? 1 : 0;
      // Registry "domains" become domain:<x> tags ("external" stays bare); explicit "tags" pass through.
      const tags = [...new Set([...repo.tags, ...domains.map(d => (d === 'external' ? d : `domain:${d}`))])];
      insRepo.run(
        repo.name,
        repo.description,
        repo.project,
        JSON.stringify(domains),
        JSON.stringify(tags),
        isExternal,
        repo.localPath,
        repo.browseUrl,
        repo.cloneUrl
      );
    }
    if (args.refresh) {
      const names = new Set(registry.names);
      for (const { name } of db.prepare('SELECT name FROM repos').all()) if (!names.has(name)) purgeRepo(db, name, true);
    }
    console.log(`  Loaded ${registry.entries.length} repos from ${path.relative(ROOT, cgConfig.reposJsonPath)}\n`);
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
    link: db.prepare(`INSERT INTO offers_uses (node_id,repo,role,kind,mechanism,method,name,host,hints,raw_text,location,source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`),
  };

  console.log(`\n  Database: ${path.relative(ROOT, DB_PATH)}\n  Extracting repos:\n`);

  const byLang = { ts: 0, java: 0, kotlin: 0, swift: 0, go: 0, ruby: 0, objc: 0, python: 0 };
  for (const { lang } of REPOS) byLang[lang in byLang ? lang : 'ts']++;

  const insCov = db.prepare(`INSERT OR REPLACE INTO parse_coverage
    (repo, discovered, read_failed, parse_failed, with_syntax_errors, with_nodes) VALUES (?,?,?,?,?,?)`);
  const updRepo = db.prepare('UPDATE repos SET language = ?, commit_sha = ?, engine_hash = ?, extracted_at = ? WHERE name = ?');
  for (const { name, lang, extra } of targets) {
    if (args.refresh) purgeRepo(db, name, false);
    for (const l of [lang, ...extra.filter(x => x !== lang)]) processRepoLanguage(l, name, db, ins);
    reclassifyLibraryCalls(db, name);
    links.finishRepo(name, db, ins);
    const c = cov(name);
    insCov.run(name, c.discovered, c.readFailed, c.parseFailed, c.withSyntaxErrors, c.withNodes);
    updRepo.run(lang, stateKey(states.get(name)), engineHash(name, [lang, ...extra]), new Date().toISOString(), name);
    freeSyntaxTrees();
  }
  const noSource = [...registryNames].filter(n => !known.has(n) && fs.existsSync(dirOf(n))
    && (!args.refresh || (args.repos || []).includes(n)));
  for (const name of noSource) {
    db.prepare('DELETE FROM offers_uses WHERE repo = ?').run(name);
    links.finishRepo(name, db, ins); // a repo that only holds .proto, OpenAPI or schema files
    updRepo.run(null, stateKey(repoState(dirOf(name))), engineHash(name, []), new Date().toISOString(), name);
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
    -- A module node is top-level code; a closure or a referenced function is handed over as a value, so no call to it is visible.
    UPDATE nodes SET is_dead_code = 1 WHERE fan_in = 0 AND is_entry_point = 0 AND type != 'module' AND tags NOT LIKE '%"abstract"%'
      AND tags NOT LIKE '%"closure"%' AND tags NOT LIKE '%"referenced"%' AND tags NOT LIKE '%"implicit"%';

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
  s.callCoverage = computeCallCoverage(db);
  s.resolveRate = parseInt(s.callCoverage.overall.ownCallCoverage, 10) || 0;
  s.unresolvedByReason = Object.fromEntries(
    db.prepare('SELECT reason, COUNT(*) n FROM unresolved_calls GROUP BY reason ORDER BY n DESC').all()
      .map(r => [r.reason, r.n])
  );
  s.edgeResolutionCoverage = {
    overall: s.callCoverage.overall.ownCallCoverage,
    byLanguage: Object.fromEntries(Object.entries(s.callCoverage.byLanguage).map(([l, c]) => [l, c.ownCallCoverage])),
  };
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
  {
    const c = s.callCoverage.overall;
    console.log(`  Own calls:    ${c.ownCallCoverage} linked (${c.resolved.toLocaleString()} linked, ${(c.unknown + c.dynamic + c.missingRepo).toLocaleString()} without a target; ${c.library.toLocaleString()} library calls counted apart)`);
  }
  console.log(`  Entry traces: ${s.entryTraces}  |  Cycles (SCC>1): ${s.cycles}  |  Largest cycle: ${s.largestCycleSize} nodes`);
  console.log(`  Backend tier: ${s.backendDecision.tier} (pre-flight ~${s.backendDecision.nodeEstimate.toLocaleString()} nodes est. vs. ${s.backendDecision.actualNodes.toLocaleString()} actual)`);
  console.log('  Own calls linked, by language:');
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
    method: 'tree-sitter (TS/JS, Java, Kotlin, Swift, Go, Ruby, Objective-C, Python grammars) + node:sqlite',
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
        'resolveRate alone is not sufficient to judge coverage quality.',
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
