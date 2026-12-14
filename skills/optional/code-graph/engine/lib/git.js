'use strict';
// Repository state used to decide what is stale. execFileSync (no shell) so a repo path can never inject a command.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

// -> { sha, dirty } or null when `dir` is not the root of a git repository.
function repoState(dir) {
  try {
    if (fs.realpathSync(git(dir, ['rev-parse', '--show-toplevel'])) !== fs.realpathSync(dir)) return null;
    const sha = git(dir, ['rev-parse', 'HEAD']);
    if (!/^[a-f0-9]{40,64}$/.test(sha)) return null;
    const dirty = git(dir, ['status', '--porcelain', '--untracked-files=no']) !== '';
    return { sha, dirty };
  } catch {
    return null;
  }
}

// Stored form: a dirty tree never compares equal to its clean commit.
function stateKey(state) {
  return state ? (state.dirty ? `${state.sha}+dirty` : state.sha) : null;
}

module.exports = { repoState, stateKey, repoDir: (codeDir, name) => path.join(codeDir, name) };
