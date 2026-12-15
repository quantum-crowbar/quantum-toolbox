'use strict';
// Builds a throwaway metarepo (git repos under code/ plus a registry) and runs engine scripts against it.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ENGINE = path.resolve(__dirname, '..');
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

// repos: { name: { language, domains?, tags?, files: { 'src/a.ts': '...' } } }
// layout.registry: 'specs' ({repositories} in specs/repos.json, default), 'root' ({repos} in repos.json,
// no language field) or 'list' (bare list of service_name/service_repo in repos.json);
// layout.nested puts every repo under code/group/<name> (registry "path" says where).
function makeMetarepo(repos, config = {}, layout = {}) {
  const style = layout.registry || 'specs';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-test-'));
  fs.mkdirSync(path.join(root, 'specs'), { recursive: true });
  const rel = name => (layout.nested ? `group/${name}` : name);
  const entries = [];
  for (const [name, def] of Object.entries(repos)) {
    const dir = path.join(root, 'code', rel(name));
    writeFiles(dir, def.files);
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
    const url = `git@example.com:org/${name}.git`;
    if (style === 'specs') {
      entries.push({ name, language: def.language, domains: def.domains || [], tags: def.tags || [],
        localPath: `code/${rel(name)}`, cloneUrl: url });
    } else if (style === 'root') {
      entries.push({ name, path: rel(name), url, defaultBranch: 'main', description: '' });
    } else {
      entries.push({ service_name: name, service_repo: url, service_description: '' });
    }
  }
  if (style === 'specs') fs.writeFileSync(path.join(root, 'specs', 'repos.json'), JSON.stringify({ repositories: entries }));
  else if (style === 'root') fs.writeFileSync(path.join(root, 'repos.json'), JSON.stringify({ repos: entries }));
  else fs.writeFileSync(path.join(root, 'repos.json'), JSON.stringify(entries));
  fs.writeFileSync(path.join(root, 'code-graph.config.json'), JSON.stringify(config));
  return { root, repoDir: name => path.join(root, 'code', rel(name)), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function commit(repoDir, files, msg = 'change') {
  writeFiles(repoDir, files);
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-q', '-m', msg);
}

// Runs an engine script; returns { status, stdout, stderr }. Grammar packages come from NODE_PATH or engine/node_modules.
function run(root, script, args = []) {
  const r = spawnSync(process.execPath, [path.join(ENGINE, script), ...args], {
    cwd: root, encoding: 'utf8', env: { ...GIT_ENV, CG_ROOT: root }, maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function openGraph(root) {
  return new DatabaseSync(path.join(root, 'code_graph', 'code_graph.sqlite'), { readOnly: true });
}

// Node ids end in a per-run sequence (#n); strip it so two runs can be compared.
const norm = id => (typeof id === 'string' ? id.replace(/#\d+$/, '') : id);

function snapshot(root) {
  const db = openGraph(root);
  try {
    const rows = sql => db.prepare(sql).all();
    return {
      nodes: rows('SELECT id, qualified_name, repo, is_entry_point, fan_in, fan_out, route_path FROM nodes')
        .map(n => ({ ...n, id: norm(n.id) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
      edges: rows('SELECT from_node, to_node, resolution, type, is_cross_repo FROM edges')
        .map(e => `${norm(e.from_node)}>${norm(e.to_node)}|${e.resolution}|${e.type}|${e.is_cross_repo}`).sort(),
      unresolved: rows('SELECT from_node, callee_text, reason, repo FROM unresolved_calls')
        .map(u => `${norm(u.from_node)}|${u.callee_text}|${u.reason}|${u.repo}`).sort(),
      coverage: rows('SELECT * FROM parse_coverage ORDER BY repo'),
    };
  } finally {
    db.close();
  }
}

module.exports = { ENGINE, makeMetarepo, commit, run, openGraph, snapshot, git, writeFiles, norm };
