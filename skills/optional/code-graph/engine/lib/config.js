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

const codeDir = path.resolve(process.env.CG_CODE_DIR || path.join(root, 'code'));
const graphDir = path.resolve(process.env.CG_GRAPH_DIR || path.join(root, 'code_graph'));
const docsDir = path.resolve(process.env.CG_DOCS_DIR || path.join(root, 'docs', 'architecture-docs'));

module.exports = {
  config,
  userConfig: user,
  configExists: fs.existsSync(configPath),
  root,
  codeDir,
  graphDir,
  docsDir,
  dbPath: path.join(graphDir, 'code_graph.sqlite'),
  summaryPath: path.join(graphDir, 'extraction-summary.json'),
  statsPath: path.join(graphDir, 'stats.json'),
  precisionSamplePath: path.join(graphDir, 'precision-sample.json'),
  manifestPath: path.resolve(process.env.CG_MANIFEST || path.join(root, 'specs', 'analysis-manifest.json')),
  reposJsonPath: path.resolve(process.env.CG_REPOS_JSON || path.join(root, 'specs', 'repos.json')),
};
