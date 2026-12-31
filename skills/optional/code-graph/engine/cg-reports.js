#!/usr/bin/env node
'use strict';
/**
 * Code Graph Report Generator (tree-sitter pipeline)
 * Generates markdown docs from code_graph/code_graph.sqlite
 *
 * Run from the metarepo root (or set CG_ROOT); see lib/config.js.
 */

const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs   = require('node:fs');
const cgConfig = require('./lib/config');

const DB_PATH      = cgConfig.dbPath;
const STATS_PATH   = cgConfig.statsPath;
const SUMMARY_PATH = cgConfig.summaryPath;
const DOCS_DIR     = cgConfig.docsDir;
const REPORTS_DIR  = path.join(DOCS_DIR, 'reports');
const ANALYSIS_DIR = path.join(DOCS_DIR, 'analysis');

fs.mkdirSync(REPORTS_DIR, { recursive: true });
fs.mkdirSync(ANALYSIS_DIR, { recursive: true });

const db      = new DatabaseSync(DB_PATH);
const stats   = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
const summary = fs.existsSync(SUMMARY_PATH) ? JSON.parse(fs.readFileSync(SUMMARY_PATH, 'utf8')) : null;
const TODAY   = new Date().toISOString().slice(0, 10);

// Dead-code "git dates attempted" (checklist Phase 3) — best-effort, per
// unique file, cached; uses execFileSync (no shell) to avoid any command
// injection risk from a repo-sourced file path.
const gitDateCache = new Map();
function gitLastModified(repo, filePath) {
  const key = `${repo}::${filePath}`;
  if (gitDateCache.has(key)) return gitDateCache.get(key);
  let date = null;
  try {
    const repoDir = require('./lib/registry').dirOf(repo);
    const out = execFileSync(
      'git', ['log', '-1', '--format=%cd', '--date=short', '--', filePath],
      { cwd: repoDir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
    ).toString().trim();
    date = out || null;
  } catch { date = null; }
  gitDateCache.set(key, date);
  return date;
}
const METHOD  = summary?.method || 'tree-sitter static AST extraction + node:sqlite';
const REPO_COUNT = summary?.reposScanned || stats.byRepo.length;

function q(sql, ...args) { return db.prepare(sql).all(...args); }
const REPOS_DETAIL = summary?.reposDetail || [];
const reposNamed = lang => REPOS_DETAIL.filter(r => r.lang === lang).map(r => `\`${r.name}\``).join(', ') || 'none';
const EXAMPLE_REPO = cgConfig.config.reports.exampleRepo
  || (db.prepare('SELECT from_repo r FROM edges WHERE is_cross_repo = 1 GROUP BY from_repo ORDER BY COUNT(*) DESC LIMIT 1').get() || {}).r
  || 'your-repo';

// Consumer-authored cross-reference to other analysis views (code-graph.config.json -> reports.sreCrossReference).
function sreCrossReferenceLines() {
  const x = cgConfig.config.reports.sreCrossReference;
  if (!x) return [];
  return [
    `## ${x.heading}`,
    ``,
    x.intro,
    ``,
    `| Known Gap | Code Graph Signal |`,
    `|-----------|------------------|`,
    ...x.rows.map(([gap, signal]) => `| ${gap} | ${signal} |`),
    ``,
    ...(x.sql ? ['```sql', ...x.sql, '```'] : []),
  ];
}
function tableExists(name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

// ─── Mermaid flowchart for a single entry-point trace ───────────────────────
function traceToMermaid(trace) {
  const edges = JSON.parse(trace.trace_json || '[]');
  const idMap = new Map(); // raw node id -> short, guaranteed-unique mermaid id
  const idOf = (raw) => {
    if (!idMap.has(raw)) idMap.set(raw, 'n' + idMap.size);
    return idMap.get(raw);
  };
  const nameOf = (raw) => {
    const node = q('SELECT qualified_name FROM nodes WHERE id = ?', raw)[0];
    return node ? node.qualified_name.split('.').pop() : raw.split(':').pop();
  };
  const lines = ['```mermaid', 'flowchart TD'];
  const seen = new Set();
  const label = (raw) => {
    if (!seen.has(raw)) {
      lines.push(`  ${idOf(raw)}["${nameOf(raw).replace(/"/g, "'")}"]`);
      seen.add(raw);
    }
    return idOf(raw);
  };
  label(trace.entry_id);
  for (const e of edges.slice(0, 30)) {
    lines.push(`  ${label(e.from)} --> ${label(e.to)}`);
  }
  lines.push('```');
  return lines.join('\n');
}

// ─── View 09: 09-code-graph.md ───────────────────────────────────────────────
function genView09() {
  const hotNodes   = q('SELECT * FROM vw_hot_nodes LIMIT 30');
  const fanOutNodes = q(`
    SELECT id, name, qualified_name, repo, location, fan_in, fan_out
    FROM nodes WHERE fan_out > 0 ORDER BY fan_out DESC LIMIT 30`);
  const crossRepos = q(`
    SELECT from_repo, to_repo, COUNT(*) n
    FROM vw_cross_repo GROUP BY from_repo, to_repo ORDER BY n DESC LIMIT 20`);
  const complexity = q('SELECT * FROM vw_complexity LIMIT 20');
  const entryByRepo = q(`
    SELECT repo, COUNT(*) n FROM vw_entry_points GROUP BY repo ORDER BY n DESC`);
  const hasTraces = tableExists('vw_entry_traces');
  const hasCycles = tableExists('vw_cycles');
  const entryTraces = hasTraces
    ? q('SELECT * FROM vw_entry_traces ORDER BY node_count DESC LIMIT 15') : [];
  const topTraces = hasTraces ? entryTraces.slice(0, 3) : [];
  const cycles = hasCycles
    ? q('SELECT * FROM vw_cycles ORDER BY size DESC LIMIT 30') : [];

  const lines = [
    `# View 09 — Code Graph`,
    ``,
    `> **Generated**: ${TODAY}  `,
    `> **Method**: ${METHOD}  `,
    `> **Source**: \`code_graph/code_graph.sqlite\``,
    ``,
    `---`,
    ``,
    `## Summary`,
    ``,
    `| Metric | Value |`,
    `|--------|-------|`,
    `| Total nodes (functions/methods) | ${stats.nodes.toLocaleString()} |`,
    `| Total call edges | ${stats.edges.toLocaleString()} |`,
    `| Entry points | ${stats.entry} |`,
    `| Dead code nodes | ${stats.dead.toLocaleString()} (${stats.deadRate}%) |`,
    `| Cross-repo call edges | ${stats.cross.toLocaleString()} |`,
    `| Cross-repo dependency rows (import) | ${(stats.crossRepoDependencies ?? 0).toLocaleString()} |`,
    `| Cross-repo HTTP links | ${(stats.httpEdges ?? 0).toLocaleString()} |`,
    `| Cross-repo queue, gRPC and GraphQL links | ${(stats.mechanismEdges ?? 0).toLocaleString()} |`,
    `| High-complexity nodes (CC > 10) | ${stats.complex} |`,
    `| Own calls linked (all languages) | ${stats.resolveRate}% |`,
    `| Calls without a target, library calls included | ${stats.unresolved.toLocaleString()} |`,
    `| Entry-point traces computed | ${(stats.entryTraces ?? 0).toLocaleString()} |`,
    `| Circular dependencies (SCC > 1 node) | ${(stats.cycles ?? 0).toLocaleString()} |`,
    ``,
    `---`,
    ``,
    `## Coverage Scorecard`,
    ``,
    `What the graph holds and what it misses. A mechanism counts as covered only when at least one link was made with it.`,
    `Calls and links that could not be made are listed as gaps, so read every list of callers or consumers as a lower bound.`,
    ``,
    ...(stats.coverageScorecard ? [
      `| Metric | Value |`,
      `|--------|-------|`,
      `| \`repoCoverage\` | ${stats.coverageScorecard.repoCoverage} |`,
      `| \`languageCoverage\` | ${stats.coverageScorecard.languageCoverage} |`,
      `| \`ownCallCoverage\` | ${stats.coverageScorecard.ownCallCoverage} |`,
      `| \`crossRepoMechanismCoverage\` | ${stats.coverageScorecard.crossRepoMechanismCoverage} |`,
      `| \`serviceLinkCoverage\` | ${stats.coverageScorecard.serviceLinkCoverage} |`,
      ``,
      `**Named gaps**`,
      ``,
      ...stats.coverageScorecard.gaps.map(g => `- ${g}`),
      ``,
      `### Service links`,
      ``,
      `| Mechanism | Offered | Used | Name readable | Linked | Several candidates | Within the repo | Outside host | Nothing offers it | Not readable |`,
      `|-----------|--------:|-----:|--------------:|-------:|-------------------:|----------------:|-------------:|------------------:|-------------:|`,
      ...Object.entries(stats.coverageScorecard.mechanismSummary || {}).filter(([, s]) => s.uses !== undefined).map(([m, s]) => `| ${m} | ${[s.offers, s.uses, s.readable, s.linked, s.ambiguous, s.sameRepo, s.external, s.noOffer, s.unreadable].map(n => n.toLocaleString()).join(' | ')} |`),
      ``,
    ] : [
      `> **Named gap**: \`repoCoverage\`, \`languageCoverage\`, and \`crossRepoMechanismCoverage\` (the`,
      `> "coverage maximization" half of quantum-toolbox v3.3.0 — Phase 2.6 cross-repo mechanism`,
      `> detection, Phase 3.6 full scorecard) are not yet computed by this pipeline. Only the`,
      `> "resolution quality" half (reason enum, resolution heuristics, \`edgeResolutionCoverage\`,`,
      `> near-miss diagnostics) has been implemented so far.`,
      ``,
    ]),
    `### Edge Resolution Coverage — by language`,
    ``,
    `| Language | Coverage |`,
    `|----------|----------|`,
    ...Object.entries(stats.edgeResolutionCoverage?.byLanguage || {}).map(([lang, pct]) => `| ${lang} | ${pct} |`),
    `| **Blended (all languages)** | **${stats.edgeResolutionCoverage?.overall ?? stats.resolveRate + '%'}** |`,
    ``,
    `### Unresolved Calls — by reason`,
    ``,
    `| Reason | Count | Meaning |`,
    `|--------|-------|---------|`,
    `| \`external-package\` | ${(stats.unresolvedByReason?.['external-package'] ?? 0).toLocaleString()} | A framework or library call; expected, not a gap |`,
    `| \`missing-repo\` | ${(stats.unresolvedByReason?.['missing-repo'] ?? 0).toLocaleString()} | Callee lives in a repo not cloned/accessible |`,
    `| \`dynamic\` | ${(stats.unresolvedByReason?.['dynamic'] ?? 0).toLocaleString()} | Dynamic dispatch, reflection, or otherwise unresolvable statically |`,
    `| \`type-alias\` | ${(stats.unresolvedByReason?.['type-alias'] ?? 0).toLocaleString()} | The receiver's type is unknown; the ones to investigate |`,
    ``,
    ...(stats.edgeConfidence ? [
      `### Edge Confidence — by language`,
      ``,
      `Each kept call edge is labelled with how its callee was found. **High**: same class, same-file plain call, import, exact route. **Medium**: an unambiguous repo-wide name. **Low**: a member call (\`obj.foo()\`) matched by name only, receiver type unknown.`,
      ``,
      `| Language | High | Medium | Low | Unlabelled |`,
      `|----------|-----:|-------:|----:|-----------:|`,
      ...Object.entries(stats.edgeConfidence.byLanguage).map(([lang, c]) => `| ${lang} | ${c.high.toLocaleString()} | ${c.medium.toLocaleString()} | ${c.low.toLocaleString()} | ${c.unknown.toLocaleString()} |`),
      `| **All** | **${stats.edgeConfidence.overall.high.toLocaleString()}** | **${stats.edgeConfidence.overall.medium.toLocaleString()}** | **${stats.edgeConfidence.overall.low.toLocaleString()}** | **${stats.edgeConfidence.overall.unknown.toLocaleString()}** |`,
      ``,
      ...(stats.ambiguousCalls ? [
        `**Ambiguous calls:** ${stats.ambiguousCalls.total.toLocaleString()} calls were dropped because the callee name matched several nodes (by language: ${Object.entries(stats.ambiguousCalls.byLanguage).map(([l, n]) => `${l} ${n.toLocaleString()}`).join(', ')}). They stay in \`unresolved_calls\` (\`candidate_count > 1\`) with up to 5 competing nodes in \`edge_candidates\`; none of them is guessed into \`edges\`.`,
        ``,
      ] : []),
      ...(stats.edgePrecisionSample ? [
        `### Edge Precision — reviewed sample`,
        ``,
        `${stats.edgePrecisionSample.method}`,
        ``,
        `| Stratum | Reviewed | Correct | Incorrect | Unclear | Precision |`,
        `|---------|---------:|--------:|----------:|--------:|----------:|`,
        ...Object.entries(stats.edgePrecisionSample.byLanguage).map(([k, v]) => `| ${k} | ${v.n} | ${v.correct} | ${v.incorrect} | ${v.unclear} | ${v.precision} |`),
        ...Object.entries(stats.edgePrecisionSample.byTier).map(([k, v]) => `| tier: ${k} | ${v.n} | ${v.correct} | ${v.incorrect} | ${v.unclear} | ${v.precision} |`),
        `| **All** | **${stats.edgePrecisionSample.overall.n}** | **${stats.edgePrecisionSample.overall.correct}** | **${stats.edgePrecisionSample.overall.incorrect}** | **${stats.edgePrecisionSample.overall.unclear}** | **${stats.edgePrecisionSample.overall.precision}** |`,
        ``,
        `Weighted by the real number of edges in each language and tier stratum, estimated precision of all call edges is **${stats.edgePrecisionSample.weightedPrecision}**.`,
        ``,
      ] : [
        `### Edge Precision`,
        ``,
        `Not sampled on this graph. Run \`npm run cg:precision-draw\`, fill in the verdicts in \`code_graph/precision-sample.json\`, then \`npm run cg:precision-score\`.`,
        ``,
      ]),
    ] : []),
    ...(stats.parseCoverage ? [
      `### Parse Coverage — by repository`,
      ``,
      `Every source file the extractor discovers (tests excluded by design) is either parsed or counted as a failure. *Syntax errors* are files the grammar parsed with recovery nodes; their members are still collected. *No nodes* means the file declares no executable function or method (data classes, enums, abstract interfaces and protocols, constants).`,
      ``,
      `| Repository | Files | Unreadable | Parse failed | Syntax errors | With nodes | No nodes |`,
      `|-----------|------:|-----------:|-------------:|--------------:|-----------:|---------:|`,
      ...Object.entries(stats.parseCoverage).map(([repo, c]) => `| ${repo} | ${c.discovered.toLocaleString()} | ${c.readFailed} | ${c.parseFailed} | ${c.withSyntaxErrors.toLocaleString()} | ${c.withNodes.toLocaleString()} | ${(c.discovered - c.readFailed - c.parseFailed - c.withNodes).toLocaleString()} |`),
      ...(stats.parseCoverageTotal ? [`| **Total** | **${stats.parseCoverageTotal.discovered.toLocaleString()}** | **${stats.parseCoverageTotal.readFailed}** | **${stats.parseCoverageTotal.parseFailed}** | **${stats.parseCoverageTotal.withSyntaxErrors.toLocaleString()}** | **${stats.parseCoverageTotal.withNodes.toLocaleString()}** | **${(stats.parseCoverageTotal.discovered - stats.parseCoverageTotal.readFailed - stats.parseCoverageTotal.parseFailed - stats.parseCoverageTotal.withNodes).toLocaleString()}** |`] : []),
      ``,
    ] : []),
    `---`,
    ``,
    `## Nodes per Repository`,
    ``,
    `| Repository | Nodes |`,
    `|-----------|-------|`,
    ...stats.byRepo.map(r => `| ${r.repo} | ${r.n.toLocaleString()} |`),
    ``,
    `---`,
    ``,
    `## Entry Points by Repository`,
    ``,
    `| Repository | Entry Points |`,
    `|-----------|-------------|`,
    ...entryByRepo.map(r => `| ${r.repo} | ${r.n} |`),
    ``,
    `---`,
    ``,
    `## Top 30 Hot Nodes (Highest Fan-in)`,
    ``,
    `These functions/methods are called by the most consumers — highest change risk.`,
    ``,
    `| Rank | Node | Repo | Location | Fan-in | Fan-out |`,
    `|------|------|------|----------|--------|---------|`,
    ...hotNodes.map((n, i) =>
      `| ${i + 1} | \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.fan_in} | ${n.fan_out} |`),
    ``,
    `---`,
    ``,
    `## Top 30 High Fan-out Nodes (Most Outgoing Calls)`,
    ``,
    `These functions/methods call out to the most other functions — highest orchestration/`,
    `complexity concentration, and the first place to look when tracing an end-to-end flow`,
    `or assessing the blast radius of a downstream dependency change.`,
    ``,
    `| Rank | Node | Repo | Location | Fan-out | Fan-in |`,
    `|------|------|------|----------|---------|--------|`,
    ...fanOutNodes.map((n, i) =>
      `| ${i + 1} | \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.fan_out} | ${n.fan_in} |`),
    ``,
    `---`,
    ``,
    `## Cross-Repo Call Dependencies`,
    ``,
    `| From | To | Calls |`,
    `|------|----|-------|`,
    ...crossRepos.map(r => `| ${r.from_repo} | ${r.to_repo} | ${r.n} |`),
    ``,
    `---`,
    ``,
    `## High Complexity Nodes (Cyclomatic > 10)`,
    ``,
    `| Node | Repo | Location | Complexity |`,
    `|------|------|----------|-----------|`,
    ...complexity.map(n => `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.cyclomatic_complexity} |`),
    ``,
    `---`,
    ``,
    `## Entry Point Traces`,
    ``,
    hasTraces
      ? `Depth-limited (max 6 hops) DFS from each entry point, flagging external-service and`
      : `> **Named gap**: entry-point traces not yet computed (older code_graph.sqlite — re-run`,
    hasTraces
      ? `data-store touchpoints reached along the way. Top 15 by reachable node count shown below.`
      : `\`node scripts/cg-extract.js\` to populate \`vw_entry_traces\`).`,
    ``,
    ...(hasTraces ? [
      `| Entry Point | Repo | Depth Reached | Nodes Reached | External Calls | Data Stores |`,
      `|------------|------|---------------|---------------|-----------------|-------------|`,
      ...entryTraces.map(t => {
        const ext = JSON.parse(t.external_calls_json || '[]').length;
        const ds = JSON.parse(t.data_stores_json || '[]').length;
        return `| \`${t.entry_name}\` | ${t.repo} | ${t.depth_reached} | ${t.node_count} | ${ext} | ${ds} |`;
      }),
      ``,
      `### Top 3 Entry-Point Traces (diagram)`,
      ``,
      ...topTraces.flatMap(t => [
        `#### \`${t.entry_name}\` (${t.repo})`,
        ``,
        traceToMermaid(t),
        ``,
      ]),
    ] : []),
    `---`,
    ``,
    `## Circular Dependencies`,
    ``,
    hasCycles
      ? `Strongly-connected components (size > 1 node) found via an iterative Tarjan's SCC pass`
      : `> **Named gap**: cycle detection not yet computed (older code_graph.sqlite — re-run`,
    hasCycles
      ? `over the full call graph. Top 30 by size shown below — large cycles crossing repo`
      : `\`node scripts/cg-extract.js\` to populate \`vw_cycles\`).`,
    hasCycles ? `boundaries are the highest-risk (hidden coupling, hard-to-reason-about blast radius).` : ``,
    ``,
    ...(hasCycles ? (cycles.length ? [
      `| Size | Repos Involved | Sample Nodes |`,
      `|------|-----------------|--------------|`,
      ...cycles.map(c => {
        const repos = JSON.parse(c.repos_json || '[]').join(', ');
        const nodes = JSON.parse(c.nodes_json || '[]').slice(0, 5).join('; ');
        return `| ${c.size} | ${repos} | ${nodes} |`;
      }),
    ] : [`No circular dependencies (SCCs with size > 1) found.`]) : []),
    ``,
    `---`,
    ``,
    `## How to Query the Graph`,
    ``,
    `\`\`\`bash`,
    `sqlite3 code_graph/code_graph.sqlite`,
    `\`\`\``,
    ``,
    `### Example queries`,
    ``,
    `\`\`\`sql`,
    `-- Top 20 most-called functions (change blast radius)`,
    `SELECT qualified_name, repo, fan_in, fan_out FROM nodes ORDER BY fan_in DESC LIMIT 20;`,
    ``,
    `-- All entry points with their direct callee count`,
    `SELECT n.qualified_name, n.repo, n.fan_out as direct_callees`,
    `FROM nodes n WHERE n.is_entry_point = 1 ORDER BY n.fan_out DESC;`,
    ``,
    `-- Cross-repo calls: what does ${EXAMPLE_REPO} call in other repos?`,
    `SELECT from_node, to_node, call_site FROM edges`,
    `WHERE from_repo = '${EXAMPLE_REPO}' AND is_cross_repo = 1;`,
    ``,
    `-- Find all callers of a specific function`,
    `SELECT e.from_node, e.call_site FROM edges e`,
    `WHERE e.to_node LIKE '%:YourFunction';`,
    ``,
    `-- High-complexity external-calling functions (reliability risk)`,
    `SELECT n.qualified_name, n.repo, n.cyclomatic_complexity, n.tags`,
    `FROM nodes n`,
    `WHERE n.cyclomatic_complexity > 10 AND n.tags LIKE '%external%'`,
    `ORDER BY n.cyclomatic_complexity DESC;`,
    `\`\`\``,
    ``,
    `---`,
    ``,
    `## Notes`,
    ``,
    `- **Extraction method**: tree-sitter (syntax-only, no type checker). Direct function calls resolve via same-file scope + relative-import graph; member/instance`,
    `  calls (\`this.x.method()\`, DI-injected services) resolve through receiver typing where a type is declared, and otherwise only when the method name is unambiguous`,
    `  repo-wide. Expect more \`unresolved_calls\` on DI-heavy code than a type-aware pipeline would give`,
    `- **Dead code rate (${stats.deadRate}%)** — nodes with \`fan_in = 0\` and \`is_entry_point = 0\`;`,
    `  some may be framework-invoked (NestJS lifecycle hooks, middleware) and are false positives`,
    `- **Cross-repo links** — join what a repo sends (HTTP calls, queue messages, gRPC stubs, GraphQL operations) with what another repo offers. Table \`offers_uses\``,
    `  holds both sides with a status per use. When the host is unknown, HTTP calls are matched by path only. Imports of another repo's package are dependency rows, not call edges`,
    `- **Java** (${reposNamed('java')}) uses same-file + repo-wide heuristic resolution plus receiver typing; no`,
    `  classpath-based cross-file import resolution. Spring entry points (\`@*Mapping\`,`,
    `  \`@RequestMapping\`, \`@KafkaListener\`, \`@MessageMapping\`, \`@Scheduled\`, \`@EventListener\`)`,
    `  ARE detected`,
    `- **Kotlin/Swift mobile entry points** — detected from framework lifecycle callbacks and deep-link handlers;`,
    `  SwiftUI \`@main struct X: App\` (no function node) and Compose navigation deep links are not modeled`,
  ];

  fs.writeFileSync(path.join(ANALYSIS_DIR, '09-code-graph.md'), lines.join('\n'));
  console.log('  ✓ docs/architecture-docs/analysis/09-code-graph.md');
}

// ─── Entry Point Map ─────────────────────────────────────────────────────────
function genEntryPointMap() {
  const entries = q('SELECT * FROM vw_entry_points ORDER BY repo, qualified_name');

  const byRepo = {};
  for (const e of entries) {
    if (!byRepo[e.repo]) byRepo[e.repo] = [];
    const callees = q(
      'SELECT to_node FROM edges WHERE from_node = ? LIMIT 5', e.id
    ).map(r => '`' + r.to_node.split(':').pop() + '`').join(', ');
    byRepo[e.repo].push({ ...e, callees });
  }

  const lines = [
    `# Entry Point Map`,
    ``,
    `> **Generated**: ${TODAY}  `,
    `> All HTTP/event/CLI entry points extracted from ${stats.nodes.toLocaleString()} functions across ${REPO_COUNT} repos.`,
    ``,
    `**Total entry points**: ${stats.entry}`,
    ``,
    `---`,
    ``,
  ];

  for (const [repo, eps] of Object.entries(byRepo)) {
    lines.push(`## ${repo}`, ``, `| Entry Point | Location | Direct Callees (sample) |`,
      `|------------|----------|------------------------|`);
    for (const ep of eps) {
      lines.push(`| \`${ep.qualified_name}\` | ${ep.location} | ${ep.callees || '—'} |`);
    }
    lines.push('');
  }

  fs.writeFileSync(path.join(REPORTS_DIR, 'entry-point-map.md'), lines.join('\n'));
  console.log('  ✓ docs/architecture-docs/reports/entry-point-map.md');
}

// ─── Dead Code ───────────────────────────────────────────────────────────────
function genDeadCode() {
  const byRepo = q(`
    SELECT repo, COUNT(*) n, SUM(cyclomatic_complexity) total_cc
    FROM vw_dead_code GROUP BY repo ORDER BY n DESC`);
  const highRisk = q(`
    SELECT qualified_name, repo, location, file_path, cyclomatic_complexity
    FROM vw_dead_code WHERE cyclomatic_complexity > 5
    ORDER BY cyclomatic_complexity DESC LIMIT 50`);
  const sample = q(`
    SELECT qualified_name, repo, location, file_path
    FROM vw_dead_code ORDER BY repo, file_path LIMIT 100`);

  const lines = [
    `# Dead Code Inventory`,
    ``,
    `> **Generated**: ${TODAY}  `,
    `> Dead code = nodes with \`fan_in = 0\` AND \`is_entry_point = 0\`.  `,
    `> Note: framework-invoked hooks (NestJS lifecycle, middleware callbacks) may appear as false positives.`,
    ``,
    `**Total dead code nodes**: ${stats.dead.toLocaleString()} of ${stats.nodes.toLocaleString()} (${stats.deadRate}%)`,
    ``,
    ...(stats.deadOnlyLowConfidence != null ? [
      `**Alive only through low-confidence callers**: ${stats.deadOnlyLowConfidence.toLocaleString()} further nodes have callers, but every caller is a name-only member-call match (\`unique-member-name\`, \`same-file-name\`) or an ambiguous HTTP match. They are probably dead too; query \`vw_dead_code_strict\`. Together with the figure above this gives a ${(((stats.dead + stats.deadOnlyLowConfidence) / stats.nodes) * 100).toFixed(0)}% upper bound.`,
      ``,
    ] : []),
    `---`,
    ``,
    `## Dead Code by Repository`,
    ``,
    `| Repository | Dead Nodes | Total CC (complexity) |`,
    `|-----------|-----------|----------------------|`,
    ...byRepo.map(r => `| ${r.repo} | ${r.n.toLocaleString()} | ${(r.total_cc || 0).toLocaleString()} |`),
    ``,
    `---`,
    ``,
    `## High-Risk Dead Code (Complexity > 5)`,
    ``,
    `These nodes have significant logic but no known callers — highest removal value.`,
    ``,
    `| Node | Repo | Location | Complexity | Last Modified |`,
    `|------|------|----------|-----------|---------------|`,
    ...highRisk.map(n => `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.cyclomatic_complexity} | ${gitLastModified(n.repo, n.file_path) || '—'} |`),
    ``,
    `---`,
    ``,
    `## Sample Dead Code Nodes`,
    ``,
    `| Node | Repo | Location | Last Modified |`,
    `|------|------|----------|---------------|`,
    ...sample.map(n => `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${gitLastModified(n.repo, n.file_path) || '—'} |`),
    ``,
    `---`,
    ``,
    `## Removal Guidance`,
    ``,
    `Before deleting any dead code node:`,
    `1. Verify it is not invoked via reflection, dynamic import, or DI container registration`,
    `2. Check for \`// @ts-ignore\` or conditional requires that static analysis doesn't follow`,
    `3. Search for string-based invocations (especially DI container registrations)`,
    `4. Run tests after removal`,
    ``,
    `\`\`\`bash`,
    `# Find all callers of a "dead" function by name`,
    `sqlite3 code_graph/code_graph.sqlite \\`,
    `  "SELECT from_node, call_site FROM edges WHERE to_node LIKE '%:FunctionName'"`,
    `\`\`\``,
  ];

  fs.writeFileSync(path.join(REPORTS_DIR, 'dead-code.md'), lines.join('\n'));
  console.log('  ✓ docs/architecture-docs/reports/dead-code.md');
}

// ─── SRE Hot Paths ───────────────────────────────────────────────────────────
function genSreHotPaths() {
  const extHot = q(`
    SELECT id, qualified_name, repo, location, fan_in, tags
    FROM nodes
    WHERE (tags LIKE '%external%' OR tags LIKE '%db%') AND fan_in > 3
    ORDER BY fan_in DESC LIMIT 30`);

  const asyncExternal = q(`
    SELECT n.qualified_name, n.repo, n.location, n.fan_in,
           COUNT(e.id) as async_callers
    FROM nodes n
    JOIN edges e ON e.to_node = n.id AND e.is_async = 1
    WHERE n.tags LIKE '%external%'
    GROUP BY n.id ORDER BY async_callers DESC LIMIT 20`);

  const deepComplex = q(`
    SELECT n.qualified_name, n.repo, n.location,
           n.cyclomatic_complexity, n.fan_in, n.tags
    FROM nodes n
    WHERE n.cyclomatic_complexity > 8 AND n.tags LIKE '%external%'
    ORDER BY n.cyclomatic_complexity DESC LIMIT 20`);

  const crossRepoCounts = q(`
    SELECT from_repo, to_repo, COUNT(*) n
    FROM vw_cross_repo GROUP BY from_repo, to_repo ORDER BY n DESC LIMIT 15`);

  const lines = [
    `# SRE Hot Paths`,
    ``,
    `> **Generated**: ${TODAY}  `,
    `> Critical call chains enriched with reliability signals from View 08 (SRE & Reliability).`,
    ``,
    `---`,
    ``,
    `## External Integration Hot Nodes`,
    ``,
    `Functions calling external services (HTTP clients, downstream APIs) with highest fan-in.`,
    `These are the most critical paths for reliability — failures here impact the most callers.`,
    ``,
    `| Node | Repo | Location | Fan-in | Tags |`,
    `|------|------|----------|--------|------|`,
    ...extHot.map(n => {
      const t = (() => { try { return JSON.parse(n.tags).join(', '); } catch { return n.tags; } })();
      return `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.fan_in} | ${t} |`;
    }),
    ``,
    `---`,
    ``,
    `## Async External Calls (Await Chains)`,
    ``,
    `External-facing nodes with the most async callers — these are on the critical latency path.`,
    ``,
    `| Node | Repo | Location | Total Callers | Async Callers |`,
    `|------|------|----------|-------------|--------------|`,
    ...asyncExternal.map(n =>
      `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.fan_in} | ${n.async_callers} |`),
    ``,
    `---`,
    ``,
    `## High Complexity + External (Dual Risk Nodes)`,
    ``,
    `Nodes that are both complex (CC > 8) AND call external services — highest bug + failure surface.`,
    ``,
    `| Node | Repo | Location | CC | Fan-in | Tags |`,
    `|------|------|----------|-----|--------|------|`,
    ...deepComplex.map(n => {
      const t = (() => { try { return JSON.parse(n.tags).join(', '); } catch { return n.tags; } })();
      return `| \`${n.qualified_name}\` | ${n.repo} | ${n.location} | ${n.cyclomatic_complexity} | ${n.fan_in} | ${t} |`;
    }),
    ``,
    `---`,
    ``,
    `## Cross-Repo Call Volume`,
    ``,
    `| From Repo | To Repo | Call Count |`,
    `|----------|---------|-----------|`,
    ...crossRepoCounts.map(r => `| ${r.from_repo} | ${r.to_repo} | ${r.n} |`),
    ``,
    `---`,
    ``,
    ...sreCrossReferenceLines(),
  ];

  fs.writeFileSync(path.join(REPORTS_DIR, 'sre-hot-paths.md'), lines.join('\n'));
  console.log('  ✓ docs/architecture-docs/reports/sre-hot-paths.md');
}

// ─── Update findings-summary.md ──────────────────────────────────────────────
function updateFindingsSummary() {
  const summaryPath = path.join(REPORTS_DIR, 'findings-summary.md');
  if (!fs.existsSync(summaryPath)) {
    console.log('  ⚠ findings-summary.md not found, skipping update');
    return;
  }

  let content = fs.readFileSync(summaryPath, 'utf8');

  const existingHeader = `## Code Graph — Added `;
  const codeGraphBlock = [
    ``,
    `## Code Graph — Updated ${TODAY}`,
    ``,
    `| Metric | Value |`,
    `|--------|-------|`,
    `| Nodes | ${stats.nodes.toLocaleString()} |`,
    `| Edges | ${stats.edges.toLocaleString()} |`,
    `| Entry Points | ${stats.entry} |`,
    `| Dead Code | ${stats.dead.toLocaleString()} (${stats.deadRate}%) |`,
    `| Cross-Repo Calls | ${stats.cross.toLocaleString()} |`,
    `| High Complexity Nodes | ${stats.complex} |`,
    ``,
    `See [09-code-graph.md](../analysis/09-code-graph.md) for full view.`,
    ``,
    `---`,
    ``,
  ].join('\n');

  // Remove a previously-injected block (idempotent re-run) before inserting the fresh one
  content = content.replace(
    /## Code Graph — (Added|Updated) [\d-]+\n\n(?:.*\n)*?See \[09-code-graph\.md\][^\n]*\n\n---\n\n/,
    ''
  );
  content = content.replace(/^---\n/m, `---\n${codeGraphBlock}`);
  fs.writeFileSync(summaryPath, content);
  console.log('  ✓ docs/architecture-docs/reports/findings-summary.md  (updated)');
}

// ─── Main ─────────────────────────────────────────────────────────────────────
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('  Code Graph Report Generator v2 (tree-sitter)');
console.log(`  ${new Date().toISOString()}`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

genView09();
genEntryPointMap();
genDeadCode();
genSreHotPaths();
updateFindingsSummary();

db.close();

console.log('\n  ✓ All reports generated');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
