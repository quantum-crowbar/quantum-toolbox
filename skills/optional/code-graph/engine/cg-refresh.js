#!/usr/bin/env node
'use strict';
/**
 * Incremental driver: re-extracts only repos whose HEAD or the engine changed, then reruns the global passes.
 *
 *   node cg-refresh.js [--dry-run] [--allow-dirty] [--reports] [--full]
 *
 * A missing graph, a schema mismatch or --full runs a complete extraction instead.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const cgConfig = require('./lib/config');
const { engineHash } = require('./lib/engine-hash');
const { repoState, stateKey } = require('./lib/git');
const { SCHEMA_VERSION } = require('./lib/common');

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
for (const a of argv) {
  if (!['--dry-run', '--allow-dirty', '--reports', '--full', '--quiet'].includes(a)) throw new Error(`Unknown argument: ${a}`);
}

function run(script, extra = []) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script), ...extra], { stdio: 'inherit', env: { ...process.env, CG_QUIET: '1' } });
  if (r.status !== 0) {
    console.error(`${script} failed (exit ${r.status})`);
    process.exit(r.status || 1);
  }
}

function plan() {
  if (flag('--full') || !fs.existsSync(cgConfig.dbPath)) return { full: true, why: flag('--full') ? '--full' : 'no existing graph' };
  const db = new DatabaseSync(cgConfig.dbPath, { readOnly: true });
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const meta = hasMeta ? db.prepare("SELECT value v FROM meta WHERE key = 'schemaVersion'").get() : null;
    if (!meta || meta.v !== SCHEMA_VERSION) return { full: true, why: `schema ${meta ? meta.v : 'unknown'} != ${SCHEMA_VERSION}` };

    const stored = new Map(db.prepare('SELECT name, commit_sha, engine_hash, language FROM repos').all().map(r => [r.name, r]));
    const reg = require('./lib/registry');
    const cloned = reg.cloned().map(e => e.name);

    const stale = [];
    for (const name of cloned) {
      const row = stored.get(name);
      const key = stateKey(repoState(reg.dirOf(name)));
      const langs = row && row.language ? [row.language, ...((cgConfig.config.extraLanguages || {})[name] || [])] : [];
      if (!row || row.engine_hash !== engineHash(name, langs) || row.commit_sha !== key) stale.push(name);
    }
    const removed = db.prepare('SELECT DISTINCT repo FROM nodes').all().map(r => r.repo).filter(n => !cloned.includes(n));
    return { full: false, stale, removed };
  } finally {
    db.close();
  }
}

require('./lib/structure-warning').print();
const p = plan();
if (p.full) {
  console.log(`Full extraction (${p.why})`);
  if (flag('--dry-run')) process.exit(0);
  run('cg-extract.js', flag('--allow-dirty') ? ['--allow-dirty'] : []);
} else {
  console.log(`Stale: ${p.stale.length ? p.stale.join(', ') : 'none'}  |  Removed: ${p.removed.length ? p.removed.join(', ') : 'none'}`);
  if (!p.stale.length && !p.removed.length) {
    console.log('Graph is up to date.');
    process.exit(0);
  }
  if (flag('--dry-run')) process.exit(0);
  run('cg-extract.js', ['--refresh', '--repo', p.stale.join(','), ...(flag('--allow-dirty') ? ['--allow-dirty'] : [])]);
}
run('cg-cross-repo.js');
// Declared project-specific tools; no shell, so a config value cannot inject a command line.
for (const pass of cgConfig.config.localPasses || []) {
  console.log(`Local pass: ${pass.name}`);
  const r = spawnSync(pass.command, pass.args || [], { stdio: 'inherit', cwd: cgConfig.root, env: process.env });
  if (r.status !== 0) {
    console.error(`local pass "${pass.name}" failed (exit ${r.status})`);
    process.exit(r.status || 1);
  }
}
if (flag('--reports')) run('cg-reports.js');
