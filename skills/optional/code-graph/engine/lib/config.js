'use strict';
// Resolves the consuming metarepo's paths and optional code-graph.config.json.
// Everything consumer-specific lives in that file; the engine holds no organisation names.
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(process.env.CG_ROOT || process.cwd());
const configPath = path.resolve(process.env.CG_CONFIG || path.join(root, 'code-graph.config.json'));
const user = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};

const config = {
  exclude: [],
  knownGaps: { repos: [], languages: [], mechanisms: [] },
  reports: { exampleRepo: null, sreCrossReference: null },
  ...user,
};
config.knownGaps = { repos: [], languages: [], mechanisms: [], ...(user.knownGaps || {}) };
config.reports = { exampleRepo: null, sreCrossReference: null, ...(user.reports || {}) };

// Locations: environment variable, then the config `paths` slot, then the common layout.
const paths = user.paths || {};
const at = (env, key, ...fallback) => path.resolve(env || (paths[key] ? path.join(root, paths[key]) : path.join(root, ...fallback)));
const codeDir = at(process.env.CG_CODE_DIR, 'code', 'code');
const graphDir = at(process.env.CG_GRAPH_DIR, 'graph', 'code_graph');
const docCheckDir = at(process.env.CG_DOC_CHECK_DIR, 'docCheck', 'doc_check');
const docsDir = at(process.env.CG_DOCS_DIR, 'docs', 'docs', 'architecture-docs');

// The registry sits in specs/repos.json or repos.json depending on the metarepo; first one that exists wins.
const registryCandidates = [
  process.env.CG_REPOS_JSON && path.resolve(process.env.CG_REPOS_JSON),
  paths.registry && path.join(root, paths.registry),
  path.join(root, 'specs', 'repos.json'),
  path.join(root, 'repos.json'),
].filter(Boolean);
const reposJsonPath = registryCandidates.find(p => fs.existsSync(p)) || registryCandidates[0];

module.exports = {
  config,
  userConfig: user,
  configExists: fs.existsSync(configPath),
  root,
  codeDir,
  graphDir,
  docsDir,
  docCheckDir,
  dbPath: path.join(graphDir, 'code_graph.sqlite'),
  summaryPath: path.join(graphDir, 'extraction-summary.json'),
  statsPath: path.join(graphDir, 'stats.json'),
  precisionSamplePath: path.join(graphDir, 'precision-sample.json'),
  manifestPath: at(process.env.CG_MANIFEST, 'manifest', 'specs', 'analysis-manifest.json'),
  reposJsonPath,
};
