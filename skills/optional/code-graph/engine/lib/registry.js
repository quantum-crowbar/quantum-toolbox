'use strict';
// Reads the consuming metarepo's repository registry and normalises it, so the engine works on
// every registry layout in use: specs/repos.json or repos.json, shaped as {repositories:[...]},
// {repos:[...]} or a bare list. Where a repo lives under code/ comes from the registry
// (path, else localPath), not from the repo name, so nested layouts (code/backend/<repo>) work.
const fs = require('node:fs');
const path = require('node:path');
const cgConfig = require('./config');

function entriesOf(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return raw.repositories || raw.repos || [];
  return [];
}

function normalise(r) {
  const name = r.name || r.service_name;
  if (!name) return null;
  const relDir = r.path || (r.localPath ? r.localPath.replace(/^code\//, '') : '') || name;
  return {
    name,
    relDir,
    dir: path.resolve(cgConfig.codeDir, relDir),
    description: r.description || r.service_description || '',
    project: r.project || '',
    domains: r.domains || [],
    tags: r.tags || [],
    language: r.language || null,
    graphExcludePrefixes: r.graphExcludePrefixes || null,
    localPath: r.localPath || (r.path ? `code/${r.path}` : ''),
    browseUrl: r.browseUrl || '',
    cloneUrl: r.cloneUrl || r.url || r.service_repo || '',
  };
}

function load() {
  if (!fs.existsSync(cgConfig.reposJsonPath)) return [];
  const raw = JSON.parse(fs.readFileSync(cgConfig.reposJsonPath, 'utf8'));
  return entriesOf(raw).map(normalise).filter(Boolean);
}

const entries = load();
const byName = new Map(entries.map(e => [e.name, e]));

module.exports = {
  entries,
  names: entries.map(e => e.name),
  has: name => byName.has(name),
  // Absolute directory of a repo; falls back to code/<name> for names not in the registry.
  dirOf: name => (byName.get(name) ? byName.get(name).dir : path.join(cgConfig.codeDir, name)),
  // Registry repos that are cloned locally.
  cloned: () => entries.filter(e => fs.existsSync(e.dir)),
};
