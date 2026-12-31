'use strict';
// Service links: what each repo offers (routes, consumers, gRPC services, GraphQL fields) and what it uses, written to the
// `offers_uses` table. cg-cross-repo.js joins the two sides. Each language extractor hands its parsed files to `scan`.
const fs = require('node:fs');
const path = require('node:path');
const { dirOf } = require('../registry');
const { EXCLUDE_DIRS } = require('../common');
const { SUPPORTED, toFile } = require('./ir');
const { Env, dotted } = require('./env');
const { loadConfig } = require('./config-values');
const { findSpecs, parseProto, parseOpenapi } = require('./specs');
const http = require('./http');
const apple = require('./apple');
const messaging = require('./messaging');
const rpc = require('./rpc');

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|e2e|cypress|__mocks__|mocks?|fixtures?|androidTest|testFixtures)\/|[._-](test|spec|e2e|stories)\.[a-z]+$|(^|\/)(test_[^/]*|conftest)\.py$|(Test|Tests|IT|Spec)\.(java|kt)$/;
const MANIFESTS = ['package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'libs.versions.toml', 'go.mod', 'Gemfile', 'requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'setup.cfg'];
const SPRING = new Set(['java', 'kotlin']);

const cache = new Map(); // repo -> { config, specs, manifests }
function repoFacts(repo) {
  if (!cache.has(repo)) {
    const dir = dirOf(repo);
    const manifests = [];
    (function walk(d, depth) {
      if (depth > 4) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) { if (!EXCLUDE_DIRS.has(e.name)) walk(path.join(d, e.name), depth + 1); }
        else if (MANIFESTS.includes(e.name) || /^requirements[\w.-]*\.txt$|\.gemspec$/.test(e.name)) { try { manifests.push(fs.readFileSync(path.join(d, e.name), 'utf8')); } catch { /* unreadable */ } }
      }
    })(dir, 0);
    cache.set(repo, { config: loadConfig(dir), specs: findSpecs(dir), manifests: manifests.join('\n') });
  }
  return cache.get(repo);
}

// Address of a request -> { host, name }. An unknown base address stays in front of the path as `*`.
function splitUrl(text) {
  let t = text.trim().replace(/^url:/, '');
  const m = /^(?:[a-z][a-z0-9+.-]*:|\*:?)?\/\/([^/?#]*)(.*)$/i.exec(t);
  let host = null;
  if (m) { host = m[1].replace(/^[^@]*@/, '').replace(/:(\d+|\*)$/, ''); t = m[2] || '/'; if (/^\*?$/.test(host)) { host = null; if (!m[2]) t = '*'; } }
  t = t.replace(/[?#].*$/, '');
  if (t.startsWith('*') && t[1] && t[1] !== '/') t = `*/${t.slice(1)}`;
  if (!t.startsWith('/') && !t.startsWith('*')) t = `/${t}`;
  t = t.replace(/\/{2,}/g, '/');
  return { host, name: t, readable: t.split('/').some(s => s && !/^(\*|:.*|\{.*\}|<.*>)$/.test(s)) };
}

function lineIndex(root) {
  let starts = null;
  return at => {
    if (!starts) { starts = [0]; const s = root.text; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) starts.push(i + 1); }
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}

// files: [{ fp, root, decls: [{ id, name, node, className }], moduleNode? }]; resolveModule(fp, spec, name) -> { fp, whole } | null
function scan({ lang, repoName, db, ins, files, resolveModule }) {
  if (!SUPPORTED.includes(lang)) return;
  const facts = repoFacts(repoName);
  const list = [];
  for (const f of files) {
    if (TEST_PATH.test(f.fp)) continue;
    list.push({ ...toFile(lang, f.root), fp: f.fp, root: f.root, decls: f.decls, moduleNode: f.moduleNode, lang, lineOf: lineIndex(f.root) });
  }
  const byPath = new Map(list.map(f => [f.fp, f]));
  const env = new Env(facts.config, SPRING.has(lang));
  for (const f of list) env.addFile(f);

  const declsByName = new Map();
  for (const f of list) for (const d of f.decls) { if (!declsByName.has(d.name)) declsByName.set(d.name, []); declsByName.get(d.name).push({ d, f }); }
  const declAt = (file, at) => {
    let best = null;
    for (const d of file.decls) {
      if (d.lazy) continue;
      if (d.start === undefined) { d.start = d.node.startIndex; d.end = d.node.endIndex; }
      if (d.start <= at && at < d.end && (!best || d.end - d.start <= best.end - best.start)) best = d;
    }
    return best;
  };
  const functionFor = (file, e, at) => {
    if (!e) return null;
    if (e.k === 'fn') { const d = declAt(file, e.node.startIndex); return d && Math.abs(d.start - e.node.startIndex) < 2 ? d : null; }
    const n = e.k === 'call' ? (/^(asyncHandler|catchAsync|wrap|HandlerFunc|catchErrors|asyncMiddleware)$/i.test(e.name) && e.args[0] ? functionFor(file, e.args[0], at) : e.name) : dotted(e);
    if (!n || typeof n !== 'string') return n;
    const last = n.split('.').pop(), all = declsByName.get(last) || [];
    const here = all.filter(x => x.f === file);
    return here.length ? here[0].d : (all.length === 1 ? all[0].d : null);
  };

  const seen = new Set();
  const markRoute = db.prepare('UPDATE nodes SET is_entry_point = 1, route_method = ?, route_path = ? WHERE id = ?');
  const unmark = db.prepare('UPDATE nodes SET is_entry_point = 0, route_method = NULL, route_path = NULL WHERE id = ?');
  const markEntry = db.prepare('UPDATE nodes SET is_entry_point = 1 WHERE id = ?');
  const routed = new Set();
  function store(role, file, at, r) {
    if (r.kind === 'grpc' && /^health$/i.test(r.name || '')) return; // the standard health check says nothing about services
    let node = r.owner && file ? declAt(file, (r.owner.start !== undefined ? r.owner.start : r.owner.node.startIndex)) : null;
    if (!node && r.handler && file) node = functionFor(file, r.handler, at && at.at);
    const own = !!node;
    if (!node && file && at) node = declAt(file, at.at);
    const id = node ? node.id : (role === 'use' && file && file.moduleNode ? file.moduleNode().id : null);
    const location = file ? `${file.fp}:${own && role === 'offer' && !(at && at.line) ? node.node.startPosition.row + 1 : (at ? at.line : 1)}` : null;
    const key = [role, r.kind, r.method, r.name, r.host, location, id].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    const raw = at && at.node && at.node !== (file && file.root) ? at.node.text.replace(/\s+/g, ' ').slice(0, 160) : '';
    ins.link.run(id, repoName, role, r.kind, r.mechanism, r.method || null, r.name || null, r.host || null, JSON.stringify([...new Set(r.hints || [])].slice(0, 5)), raw, location, r.source || 'code');
    if (role === 'offer' && own && id) {
      if (r.kind === 'http' && !routed.has(id)) { routed.add(id); markRoute.run(r.method, r.name, id); } else if (r.kind !== 'http') markEntry.run(id);
    }
    if (role === 'use' && r.owner && own && r.kind === 'http') unmark.run(id);
  }

  const cx = {
    lang, files: list, env, config: facts.config, specs: facts.specs,
    protoServices: new Set(facts.specs.proto.flatMap(p => parseProto(p.text).map(s => s.service))),
    hasDependency: re => re.test(facts.manifests),
    classNamed: name => { for (const f of list) { const c = f.classes.find(x => x.name === name); if (c) return { name, file: f }; } return null; },
    resolveModule: (file, imp) => {
      const t = resolveModule ? resolveModule(file.fp, imp.spec, imp.name) : null;
      const f = t && byPath.get(t.fp);
      return f ? { file: f, name: imp.name, whole: t.whole || !imp.name || imp.name === '*' } : null;
    },
    offer: (file, at, r) => store('offer', file, at, r.kind === 'http' ? { ...r, name: r.name.replace(/\/{2,}/g, '/').replace(/^(?![/*])/, '/').replace(/(.)\/$/, '$1') } : r),
    bind: (file, at, r) => store('bind', file, at, { ...r, host: r.to }),
    use: (file, at, r) => {
      if (r.kind !== 'http') return store('use', file, at, r);
      const u = splitUrl(r.target.text);
      return store('use', file, at, { ...r, name: u.readable || u.host || u.name === '/' ? u.name : null, host: u.host, hints: r.target.hints });
    },
    spec: () => {},
  };
  if (lang === 'swift' || lang === 'objc') apple.run(cx); else http.run(cx);
  messaging.run(cx);
  rpc.grpc(cx);
  rpc.graphql(cx);
}

// Runs once per repo after its languages: interface files, and routes found by a language's own route detection.
function finishRepo(repoName, db, ins) {
  const facts = repoFacts(repoName);
  const put = (role, kind, mechanism, method, name, fp, line, source, host) => ins.link.run(null, repoName, role, kind, mechanism, method, name, host || null, '[]', '', `${fp}:${line}`, source);
  for (const f of facts.specs.proto) {
    if (/(^|\/)(google|third_party|validate)\//.test(f.fp)) continue;
    for (const s of parseProto(f.text)) put('define', 'grpc', 'grpc', null, s.service, f.fp, s.line, 'proto', s.pkg);
  }
  for (const f of facts.specs.openapi) {
    if (TEST_PATH.test(f.fp)) continue;
    const doc = parseOpenapi(f.text);
    for (const o of doc ? doc.operations : []) put('offer', 'http', 'openapi', o.method, `${doc.base}${o.path}`, f.fp, o.line, 'openapi', doc.title || null);
  }
  const specFiles = { ...facts.specs, graphql: facts.specs.graphql.filter(f => !TEST_PATH.test(f.fp)) };
  rpc.graphql({ files: [], specs: specFiles, hasDependency: re => re.test(facts.manifests),
    spec: (f, line, r) => { if (r.role !== 'copy') put(r.role, r.kind, r.mechanism, r.method, r.name, f.fp, line, 'schema'); } });

  for (const n of db.prepare(`SELECT id, route_method m, route_path p, location l FROM nodes WHERE repo = ? AND route_path IS NOT NULL AND route_method IS NOT NULL
      AND id NOT IN (SELECT node_id FROM offers_uses WHERE repo = ? AND role = 'offer' AND kind = 'http' AND node_id IS NOT NULL)`).all(repoName, repoName)) {
    ins.link.run(n.id, repoName, 'offer', 'http', 'http', n.m, n.p.startsWith('/') || n.p.startsWith('*') ? n.p : `/${n.p}`, null, '[]', '', n.l, 'code');
  }
}

module.exports = { scan, finishRepo, splitUrl, repoFacts };
