'use strict';
// Deterministic checks of one document fact against one repository. No model is involved here: a fact comes in, a
// verdict with evidence comes out. Everything is read from the repo's HEAD commit, never from the working tree.
//
// confirmed     the code shows it
// contradicted  the code shows something else, or the search was complete and the thing is not there
// not-found     not seen, but the search cannot prove absence
// not-checkable no script can decide it
//
// Absence is only a contradiction when the search is complete. That rule keeps the engine's own blind spots (languages,
// frameworks and links it does not extract) off the review lists.
const { execFileSync } = require('node:child_process');
const { tierOf } = require('../cg-confidence');
const path = require('node:path');

const CHECKABLE = ['file', 'command', 'technology', 'setting', 'table', 'column', 'endpoint', 'dependency'];
const LISTED_ONLY = ['behaviour', 'ownership', 'other'];
// Claim fields each checkable type must carry.
const REQUIRED = {
  file: ['path'], command: ['command'], technology: ['package'], setting: ['key'], table: ['name'],
  column: ['table', 'name'], endpoint: ['path'], dependency: ['to'],
};

const verdict = (result, reason, evidence = []) => ({ result, reason, evidence });
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Documentation cannot confirm documentation, so prose files are not searched.
const PROSE = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const NOT_PROSE_PATHSPEC = ['.', ...['md', 'mdx', 'markdown', 'rst', 'adoc', 'txt'].map(e => `:(exclude,icase)*.${e}`)];
const LOCK_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Gemfile\.lock|go\.sum|Podfile\.lock)$/;

// Read-only view of a repository at HEAD, with file contents cached for the run.
class RepoView {
  constructor(name, dir) {
    this.name = name;
    this.dir = dir;
    this.commit = this.git(['rev-parse', 'HEAD']).trim();
    this.files = this.git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).split('\0').filter(Boolean);
    this.fileSet = new Set(this.files);
    this.dirSet = new Set();
    for (const f of this.files) {
      for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) {
        if (this.dirSet.has(d)) break;
        this.dirSet.add(d);
      }
    }
    this.cache = new Map();
  }

  git(args, okStatus = [0]) {
    try {
      return execFileSync('git', ['-C', this.dir, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      if (okStatus.includes(e.status)) return e.stdout || '';
      throw e;
    }
  }

  read(file) {
    if (!this.cache.has(file)) this.cache.set(file, this.git(['show', `HEAD:${file}`]));
    return this.cache.get(file);
  }

  isIgnored(p) {
    return this.git(['check-ignore', '--no-index', '--', p], [0, 1]).trim() !== '';
  }

  // Lines outside prose files that contain the word -> [{ file, line, text }]
  grepWord(word) {
    const key = `\0grep:${word}`;
    if (!this.cache.has(key)) {
      const out = this.git(['grep', '-I', '-n', '-z', '-w', '-i', '-F', '-e', word, 'HEAD', '--', ...NOT_PROSE_PATHSPEC], [0, 1]);
      // -z output: HEAD:<file> NUL <line> NUL <text> LF
      this.cache.set(key, out.split('\n').filter(Boolean).map(l => {
        const [file, line, text] = l.split('\0');
        return { file: file.replace(/^HEAD:/, ''), line: Number(line), text: text || '' };
      }).filter(h => !LOCK_FILE.test(h.file)));
    }
    return this.cache.get(key);
  }
}

const at = (repo, file, line) => `${repo.name}/${file}${line ? `:${line}` : ''}`;
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ── file ────────────────────────────────────────────────────────────────────
function checkPath(repo, raw) {
  if (/^\w+:\/\//.test(raw)) return verdict('not-checkable', 'a URL, not a path in the repository');
  const p = raw.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!p || /[<>{}$*?]|\.\.\./.test(p)) return verdict('not-checkable', 'the path has a placeholder or a pattern');
  if (p.startsWith('../') || p.startsWith('~')) return verdict('not-checkable', 'the path is outside the repository');
  if (repo.fileSet.has(p) || repo.dirSet.has(p)) return verdict('confirmed', 'path exists', [at(repo, p)]);
  if (raw.startsWith('/')) return verdict('not-checkable', 'an absolute path that may be outside the repository');
  const elsewhere = [...repo.files, ...repo.dirSet].filter(f => f.endsWith(`/${p}`));
  // "lib/git.js" in the document of a subdirectory names that file; a bare file name elsewhere is only a hint.
  if (elsewhere.length && p.includes('/')) return verdict('confirmed', 'path exists below a subdirectory', elsewhere.slice(0, 3).map(f => at(repo, f)));
  if (elsewhere.length) return verdict('not-found', 'not at this path, but the name exists elsewhere', elsewhere.slice(0, 3).map(f => at(repo, f)));
  if (repo.isIgnored(p) || repo.isIgnored(`${p}/`)) return verdict('not-found', 'ignored by git, so the repository cannot show it');
  return verdict('contradicted', 'no such path in the repository');
}

// ── command ─────────────────────────────────────────────────────────────────
function checkCommand(repo, command) {
  const words = command.trim().replace(/^\$\s+/, '').split(/\s+/);
  while (words.length && (/^[A-Z_][A-Z0-9_]*=/.test(words[0]) || words[0] === 'sudo')) words.shift();
  const [tool, sub, arg] = words;
  if (!tool) return verdict('not-checkable', 'empty command');

  if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) {
    const viaRun = sub === 'run' || sub === 'run-script';
    const script = viaRun ? arg : sub;
    if (!script || script.startsWith('-')) return verdict('not-checkable', 'no script name in the command');
    if (!viaRun && (!(['test', 'start'].includes(script) || tool === 'yarn' || tool === 'pnpm') || /^(install|add|remove|init|create|dlx|exec|publish|link|up|upgrade|why|global|config|set)$/.test(script))) return verdict('not-checkable', `built-in ${tool} command`);
    const manifests = repo.files.filter(f => path.posix.basename(f) === 'package.json');
    let unreadable = false;
    for (const f of manifests) {
      try {
        if (Object.hasOwn(JSON.parse(repo.read(f)).scripts || {}, script)) return verdict('confirmed', 'script is defined', [at(repo, f)]);
      } catch { unreadable = true; }
    }
    if (viaRun && !unreadable) return verdict('contradicted', manifests.length ? `no "${script}" script in any package.json` : 'no package.json in the repository');
    return verdict('not-found', `"${script}" is not a package.json script; it may be a built-in or an installed binary`);
  }

  if (tool === 'make') {
    if (!sub || sub.startsWith('-') || sub.includes('=')) return verdict('not-checkable', 'no make target in the command');
    const makefiles = repo.files.filter(f => /(^|\/)(GNUmakefile|[Mm]akefile)$|\.mk$/.test(f));
    const target = new RegExp(`^(?:[^\\s:#=][^:#=\\n]*\\s)?${escapeRe(sub)}(?:\\s[^:=\\n]*)?::?(?!=)`, 'm');
    for (const f of makefiles) {
      const m = target.exec(repo.read(f));
      if (m) return verdict('confirmed', 'make target is defined', [at(repo, f, lineOf(repo.read(f), m.index))]);
    }
    if (!makefiles.length) return verdict('contradicted', 'no Makefile in the repository');
    // Pattern rules and variables can define targets this reader does not see.
    const dynamic = makefiles.some(f => /^[^\s#][^:=\n]*[%$][^:=\n]*:/m.test(repo.read(f)));
    return verdict(dynamic ? 'not-found' : 'contradicted', `no "${sub}" target in a Makefile`);
  }

  const interpreters = ['node', 'python', 'python3', 'ruby', 'bash', 'sh', 'zsh', 'source', '.'];
  const target = interpreters.includes(path.posix.basename(tool)) ? words.slice(1).find(w => !w.startsWith('-')) : tool;
  if (target && !words.includes('-m') && !words.includes('-c') && !words.includes('-e') && !target.startsWith('/') && (target.includes('/') || /\.(sh|js|mjs|cjs|ts|py|rb)$/.test(target))) return checkPath(repo, target);
  return verdict('not-checkable', 'not a script of this repository');
}

// ── technology ──────────────────────────────────────────────────────────────
// Declared dependencies as { name, version, file }. A manifest type this function cannot read makes the search incomplete.
function declaredPackages(repo) {
  if (repo.packages) return repo.packages;
  const found = []; const unreadable = [];
  const add = (name, version, file) => found.push({ name: name.toLowerCase(), version: version || null, file });
  const all = (text, re, fn) => { for (const m of text.matchAll(re)) fn(m); };
  let manifests = 0;
  for (const f of repo.files) {
    const base = path.posix.basename(f);
    const known = /^(package\.json|pom\.xml|build\.gradle(\.kts)?|go\.mod|requirements[\w.-]*\.txt|Gemfile)$/.test(base);
    if (!known) {
      if (/^(pyproject\.toml|setup\.(py|cfg)|Pipfile|libs\.versions\.toml|Podfile|Package\.swift|Cargo\.toml|composer\.json|[\w.-]+\.(csproj|gemspec))$/.test(base)) unreadable.push(f);
      continue;
    }
    manifests++;
    const text = repo.read(f);
    if (base === 'package.json') {
      try {
        const p = JSON.parse(text);
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const [n, v] of Object.entries(p[k] || {})) add(n, String(v), f);
      } catch { unreadable.push(f); }
    } else if (base === 'pom.xml') {
      const props = {};
      all(text, /<([\w.-]+)>([^<>]*)<\/\1>/g, m => { props[m[1]] = m[2].trim(); });
      all(text, /<(?:dependency|plugin|parent)>([\s\S]*?)<\/(?:dependency|plugin|parent)>/g, m => {
        const field = n => (new RegExp(`<${n}>\\s*([^<]+?)\\s*</${n}>`).exec(m[1]) || [])[1];
        const version = (field('version') || '').replace(/\$\{([\w.-]+)\}/g, (_, k) => props[k] || '');
        const artifact = field('artifactId');
        if (artifact) { add(artifact, version, f); if (field('groupId')) add(`${field('groupId')}:${artifact}`, version, f); }
      });
    } else if (base.startsWith('build.gradle')) {
      all(text, /['"]([\w.-]+):([\w.-]+)(?::([\w.$[{}-]+))?['"]/g, m => { const v = /\$/.test(m[3] || '') ? null : m[3]; add(m[2], v, f); add(`${m[1]}:${m[2]}`, v, f); });
      all(text, /id\s*\(?\s*['"]([\w.-]+)['"]\s*\)?(?:\s*version\s*['"]([\w.-]+)['"])?/g, m => add(m[1], m[2], f));
      if (/\blibs\./.test(text)) unreadable.push(f); // version catalog
    } else if (base === 'go.mod') {
      all(text, /^\s*(?:require\s+)?([\w.-]+\.[\w-]+\/[\w./~-]+)\s+(v[\w.+-]+)/gm, m => add(m[1], m[2], f));
    } else if (base === 'Gemfile') {
      all(text, /^\s*gem\s+['"]([\w-]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm, m => add(m[1], m[2], f));
    } else {
      all(text, /^\s*([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*((?:[=<>~!]=?=?\s*[\w.*]+\s*,?\s*)*)/gm, m => add(m[1], m[2].trim(), f));
    }
  }
  repo.packages = { found, manifests, unreadable };
  return repo.packages;
}

// Compares only as precisely as the document does: "4" matches ^4.18.2. Ranges with alternatives are not judged.
function versionAgrees(documented, declared) {
  const want = (/\d+(?:\.\d+)*/.exec(String(documented)) || [])[0];
  if (!want || !declared || /\|\||\s-\s|[<>*!]|,|\bx\b|workspace:|file:|git|latest/.test(declared)) return null;
  const have = (/\d+(?:\.\d+)*/.exec(declared) || [])[0];
  if (!have) return null;
  const w = want.split('.'); const h = have.split('.');
  // ^ and ~ let the installed version move past the declared one, so only the fixed part can disagree.
  const fixed = /^\^/.test(declared) ? (h[0] === '0' ? 2 : 1) : /^~/.test(declared) ? 2 : Infinity;
  for (let i = 0; i < w.length; i++) {
    if (w[i] === h[i]) continue;
    return i >= h.length || i >= fixed ? null : false;
  }
  return true;
}

function checkTechnology(repo, { package: pkg, version }) {
  const { found, manifests, unreadable } = declaredPackages(repo);
  const hits = found.filter(p => p.name === pkg.toLowerCase());
  if (hits.length) {
    const where = [...new Set(hits.map(h => `${at(repo, h.file)}${h.version ? ` (${h.version})` : ''}`))].slice(0, 3);
    if (!version) return verdict('confirmed', 'declared as a dependency', where);
    const answers = hits.map(h => versionAgrees(version, h.version));
    if (answers.includes(true)) return verdict('confirmed', 'declared with this version', where);
    if (answers.every(a => a === false)) return verdict('contradicted', `declared with another version than ${version}`, where);
    return verdict('not-found', 'declared, but the version cannot be compared', where);
  }
  if (!manifests) return verdict('not-found', 'no dependency manifest the checker can read');
  if (unreadable.length) return verdict('not-found', 'some dependency manifests cannot be read by the checker', unreadable.slice(0, 3).map(f => at(repo, f)));
  const mentions = repo.grepWord(pkg);
  if (mentions.length) return verdict('not-found', 'not declared, but the name appears in the code', mentions.slice(0, 3).map(h => at(repo, h.file, h.line)));
  return verdict('contradicted', 'not declared in any dependency manifest and not named in the code');
}

// ── setting ─────────────────────────────────────────────────────────────────
const CONFIG_FILE = /\.(json|ya?ml|properties|toml|ini|conf|env)$|(^|\/)\.env[\w.-]*$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|fixtures?|examples?)(\/|$)/i;
const unquote = s => s.trim().replace(/^(['"])(.*)\1$/, '$2');

// Flat "a.b.c" -> value pairs with line numbers. YAML is read by indentation, which covers ordinary config files;
// anything it cannot follow is simply not returned, and a missing key alone never contradicts a fact.
function settingsIn(file, text) {
  const out = [];
  if (/\.json$/i.test(file)) {
    let data; try { data = JSON.parse(text); } catch { return out; }
    (function walk(v, key) {
      if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, key ? `${key}.${k}` : k); return; }
      out.push({ key, value: String(v), line: null });
    })(data, '');
    return out;
  }
  const yaml = /\.ya?ml$/i.test(file);
  const stack = []; let section = '';
  text.split('\n').forEach((raw, i) => {
    if (/^\s*([#;!]|$)/.test(raw)) return;
    if (yaml) {
      const m = /^(\s*)(?:-\s+)?["']?([\w./-]+)["']?\s*:(?:\s+(.*))?$/.exec(raw.replace(/\s+#.*$/, ''));
      if (!m) return;
      const indent = m[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const key = [...stack.map(s => s.key), m[2]].join('.');
      if (m[3] === undefined || m[3].trim() === '') stack.push({ indent, key: m[2] });
      else if (!/^[|>&*{[]/.test(m[3])) out.push({ key, value: unquote(m[3]), line: i + 1 });
      return;
    }
    const s = /^\s*\[([^\]]+)\]\s*$/.exec(raw);
    if (s) { section = s[1]; return; }
    const m = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]\s*(.*)$/.exec(raw);
    if (m) out.push({ key: section ? `${section}.${m[1]}` : m[1], value: unquote(m[2].replace(/\s+#.*$/, '')), line: i + 1 });
  });
  return out;
}

function checkSetting(repo, { key, value, file }) {
  const wanted = key.toLowerCase();
  if (!repo.settings) {
    repo.settings = repo.files.filter(f => CONFIG_FILE.test(f) && !LOCK_FILE.test(f) && !TEST_PATH.test(f))
      .flatMap(f => settingsIn(f, repo.read(f)).map(s => ({ ...s, file: f })));
  }
  const same = s => s.key.toLowerCase() === wanted || s.key.toLowerCase().endsWith(`.${wanted}`);
  const hits = repo.settings.filter(s => same(s) && (!file || s.file === file || s.file.endsWith(`/${file}`)));
  const show = list => list.slice(0, 3).map(s => `${at(repo, s.file, s.line)} = ${/secret|password|token|credential|private|api_?key/i.test(s.key) ? '(hidden)' : s.value.slice(0, 80)}`);
  if (hits.length) {
    if (value === undefined || value === null) return verdict('confirmed', 'setting exists', show(hits));
    const equal = hits.filter(s => s.value.toLowerCase() === String(value).toLowerCase());
    if (equal.length) return verdict('confirmed', equal.length === hits.length ? 'setting has this value' : 'setting has this value in some files; others differ', show(equal));
    if (hits.some(s => /\$\{|\{\{|%\w+%/.test(s.value))) return verdict('not-found', 'the value is filled in at deploy time', show(hits));
    // A bare key such as "timeout" can belong to several unrelated settings.
    if (new Set(hits.map(s => s.key.toLowerCase())).size > 1) return verdict('not-found', 'several settings end in this key and none has the value', show(hits));
    return verdict('contradicted', `setting has another value than ${value}`, show(hits));
  }
  const leaf = key.split('.').pop();
  const mentions = repo.grepWord(leaf);
  if (mentions.length) {
    const where = mentions.slice(0, 3).map(h => at(repo, h.file, h.line));
    // An environment variable is spelled the same everywhere, so reading it in code shows that it exists.
    if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(key) && (value === undefined || value === null)) return verdict('confirmed', 'named in the code', where);
    return verdict('not-found', 'the name appears in the code, but not as a readable setting', where);
  }
  return verdict('contradicted', 'the name does not appear anywhere in the repository');
}

// ── table, column ───────────────────────────────────────────────────────────
const TABLE_PATTERNS = [
  /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?((?:["'`[]?[\w$]+["'`\]]?\.)*["'`[]?[\w$]+["'`\]]?)/gi,
  /@Table\s*\([^)]*?\bname\s*=\s*"([\w.$]+)"/g,
  /__tablename__\s*=\s*['"]([\w.$]+)['"]/g,
  /\bcreate_table\s*\(?\s*[:'"]([\w.$]+)/g,
  /\.createTable\(\s*['"`]([\w.$]+)/g,
  /@Entity\(\s*(?:\{[^}]*?\bname\s*:\s*)?['"`]([\w.$]+)/g,
  /@@map\(\s*"([\w.$]+)"/g,
];
const bare = n => n.replace(/["'`[\]]/g, '').split('.').pop().toLowerCase();

function tableDefinitions(repo) {
  if (repo.tables) return repo.tables;
  repo.tables = [];
  for (const f of repo.files) {
    if (!/\.(sql|js|ts|py|rb|java|kt|go|prisma|xml)$/i.test(f) || TEST_PATH.test(f)) continue;
    const text = repo.read(f);
    for (const re of TABLE_PATTERNS) for (const m of text.matchAll(re)) repo.tables.push({ name: bare(m[1]), file: f, index: m.index, line: lineOf(text, m.index), sql: /^create\s/i.test(m[0]) });
  }
  return repo.tables;
}

function checkTable(repo, { name }) {
  const wanted = bare(name);
  const tables = tableDefinitions(repo);
  const hits = tables.filter(t => t.name === wanted);
  if (hits.length) {
    // "drop if exists, then create" in one script still leaves the table there.
    const dropped = repo.grepWord(wanted).find(h => /\bdrop[\s_]*table\b/i.test(h.text) && !hits.some(t => t.file === h.file && t.line >= h.line));
    if (dropped) return verdict('not-found', 'the table is created and also dropped; the order decides', [at(repo, hits[0].file, hits[0].line), at(repo, dropped.file, dropped.line)]);
    return verdict('confirmed', 'table is defined', hits.slice(0, 3).map(t => at(repo, t.file, t.line)));
  }
  if (!tables.length) return verdict('not-found', 'no table definitions the checker can read');
  const mentions = repo.grepWord(wanted);
  if (mentions.length) return verdict('not-found', 'no definition, but the name appears in the code', mentions.slice(0, 3).map(h => at(repo, h.file, h.line)));
  return verdict('contradicted', 'no such table, and the name does not appear anywhere in the repository');
}

function checkColumn(repo, { table, name }) {
  const hits = tableDefinitions(repo).filter(t => t.name === bare(table));
  if (!hits.length) return checkTable(repo, { name: table });
  const wanted = bare(name);
  for (const t of hits.filter(x => x.sql)) {
    const text = repo.read(t.file);
    const open = text.indexOf('(', t.index);
    let depth = 0; let end = open;
    for (; end >= 0 && end < text.length; end++) { if (text[end] === '(') depth++; else if (text[end] === ')' && --depth === 0) break; }
    const body = open < 0 ? '' : text.slice(open + 1, end).replace(/--[^\n]*/g, c => ' '.repeat(c.length));
    const m = new RegExp(`(?:^|,)\\s*["'\`[]?${escapeRe(wanted)}["'\`\\]]?\\s`, 'i').exec(body);
    if (m) return verdict('confirmed', 'column is defined', [at(repo, t.file, lineOf(text, open + 1 + m.index + m[0].search(/\w/)))]);
  }
  const mentions = repo.grepWord(wanted);
  if (mentions.length) return verdict('not-found', 'not in the table definition, but the name appears in the code', mentions.slice(0, 3).map(h => at(repo, h.file, h.line)));
  return verdict('contradicted', 'the table is defined without this column, and the name does not appear anywhere in the repository', [at(repo, hits[0].file, hits[0].line)]);
}

// ── endpoint, dependency (code graph) ───────────────────────────────────────
const normalRoute = p => `/${p.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '').split('/').filter(Boolean)
  .map(s => (/^[:{<$*]|^\[/.test(s) ? '*' : s.toLowerCase())).join('/')}`;

function checkEndpoint(repo, { method, path: route }, graph) {
  if (!graph) return verdict('not-found', 'no code graph; run cg-extract.js first');
  const wanted = normalRoute(route);
  const verb = (method || '').toUpperCase();
  const routes = graph.routes(repo.name).map(r => ({ ...r, norm: normalRoute(r.route_path) }));
  const show = list => list.slice(0, 3).map(r => `${at(repo, r.location)} ${r.route_method || 'ANY'} ${r.route_path}`);
  const exact = routes.filter(r => r.norm === wanted);
  const anyVerb = r => !r.route_method || /^(all|any|use|\*|request)$/i.test(r.route_method);
  if (exact.length) {
    if (!verb || exact.some(r => anyVerb(r) || r.route_method.toUpperCase() === verb)) return verdict('confirmed', 'route is defined', show(exact));
    // The same path with another verb can still be served by a route the extractor missed, so say what was seen.
    return verdict(graph.isCurrent(repo) ? 'contradicted' : 'not-found', `the route exists, but not for ${verb}`, show(exact));
  }
  // A route whose prefix is set at runtime is stored with `*` in front. The rest has to match in full.
  const open = routes.filter(r => { const rest = r.norm.replace(/^\/\*/, ''); return /^\/?\*\//.test(r.route_path) && /\/[^/*]/.test(rest) && (wanted === rest || wanted.endsWith(rest)); });
  const fits = open.filter(r => !verb || anyVerb(r) || r.route_method.toUpperCase() === verb);
  if (fits.length) return verdict('confirmed', 'route is defined; the start of its path is only known at runtime', show(fits));
  // A gateway or a global prefix often adds segments in front, which the repository does not show.
  const tail = routes.filter(r => r.norm.split('/').filter(s => s && s !== '*').length >= 2 && wanted.endsWith(r.norm));
  if (tail.length) return verdict('not-found', 'a route matches without the leading segments', show(tail));
  if (!graph.isCurrent(repo)) return verdict('not-found', 'the code graph was built from another commit');
  if (!routes.length) return verdict('not-found', 'the code graph has no routes for this repository');
  const literal = wanted.split('/').filter(s => s && s !== '*').pop();
  const mentions = literal ? repo.grepWord(literal) : [];
  if (!literal || mentions.length) return verdict('not-found', 'no such route, but part of the path appears in the code', mentions.slice(0, 3).map(h => at(repo, h.file, h.line)));
  return verdict('contradicted', 'no such route, and its last segment does not appear anywhere in the repository');
}

// The graph never holds every link between services, so a missing link is never a contradiction.
function checkDependency(repo, { to, via }, graph) {
  if (!graph) return verdict('not-found', 'no code graph; run cg-extract.js first');
  const links = graph.links(repo.name, to).filter(l => !via || l.kind === via.toLowerCase());
  const strong = links.filter(l => (l.kind === 'import' ? via : tierOf(l.resolution) !== 'low'));
  const show = list => list.slice(0, 3).map(l => `${repo.name} -> ${to} ${l.kind}: ${l.evidence}`);
  if (strong.length) return verdict('confirmed', 'the code graph has this link', show(strong));
  if (links.length) return verdict('not-found', 'the code graph has only weak evidence for this link', show(links));
  if (graph.links(to, repo.name).length) return verdict('not-found', 'the code graph shows only the opposite direction', graph.links(to, repo.name).slice(0, 3).map(l => `${to} -> ${repo.name} ${l.kind}: ${l.evidence}`));
  return verdict('not-found', 'the code graph has no such link; it does not see every kind of link');
}

function checkFact(fact, repo, graph) {
  const c = fact.claim || {};
  switch (fact.type) {
    case 'file': return checkPath(repo, c.path);
    case 'command': return checkCommand(repo, c.command);
    case 'technology': return checkTechnology(repo, c);
    case 'setting': return checkSetting(repo, c);
    case 'table': return checkTable(repo, c);
    case 'column': return checkColumn(repo, c);
    case 'endpoint': return checkEndpoint(repo, c, graph);
    case 'dependency': return checkDependency(repo, c, graph);
    default: return verdict('not-checkable', 'no script can decide this kind of fact');
  }
}

module.exports = { CHECKABLE, LISTED_ONLY, REQUIRED, PROSE, RepoView, checkFact, versionAgrees, normalRoute, settingsIn };
