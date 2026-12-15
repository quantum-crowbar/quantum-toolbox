'use strict';
// Advisory notice about the preferred code-graph knowledge and structure. Never blocks and never changes the exit code.
const fs = require('node:fs');
const path = require('node:path');
const cgConfig = require('./config');
const { validate } = require('./validate-config');

const SCHEMA_DIR = path.join(__dirname, '..', 'schema');

function collect() {
  const warnings = [];
  const scriptsDir = path.join(cgConfig.root, 'scripts');
  let forks = [];
  try {
    forks = fs.readdirSync(scriptsDir).filter(f => /^cg-.*\.js$/.test(f) || f === 'extract-graph.js');
  } catch { /* no scripts directory */ }
  if (forks.length) {
    warnings.push(`local code-graph scripts found (scripts/${forks.join(', scripts/')}): knowledge in a local fork is not reusable by other metarepos; move it into code-graph.config.json and use the engine`);
  }

  if (!cgConfig.configExists) {
    warnings.push('no code-graph.config.json: project-specific knowledge (excludes, gaps, extra languages) has nowhere to live yet');
  } else {
    const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'code-graph.config.schema.json'), 'utf8'));
    for (const p of validate(cgConfig.userConfig, schema)) {
      warnings.push(`code-graph.config.json ${p.path}: ${p.message}`);
    }
  }

  for (const f of ['libs.sqlite', 'consumers.sqlite']) {
    if (fs.existsSync(path.join(cgConfig.graphDir, f))) {
      warnings.push(`legacy database code_graph/${f}: the preferred structure is one code_graph.sqlite with repo role and domain as tags`);
    }
  }

  const info = (cgConfig.config.localPasses || []).map(p => `declared local pass: ${p.name}${p.reason ? ` (${p.reason})` : ''}`);
  return { warnings, info };
}

function print() {
  if (process.argv.includes('--quiet') || process.env.CG_QUIET === '1') return;
  const { warnings, info } = collect();
  if (!warnings.length && !info.length) return;
  const explanation = fs.readFileSync(path.join(SCHEMA_DIR, 'preferred-structure.txt'), 'utf8');
  const lines = ['', 'code-graph structure notice'];
  for (const w of warnings) lines.push(`  WARN ${w}`);
  for (const i of info) lines.push(`  INFO ${i}`);
  if (warnings.length) lines.push('', explanation.trimEnd());
  lines.push('');
  process.stderr.write(lines.join('\n'));
}

module.exports = { collect, print };
