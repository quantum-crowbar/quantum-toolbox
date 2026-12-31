'use strict';
// Joins what repos use with what repos offer (the offers_uses table). HTTP pairs with a function on both sides become `http`
// edges; every other pair becomes a row in mechanism_edges. Each use gets a status, so a link that was not made is visible:
//   linked | ambiguous (several repos offer it) | same-repo | external (an outside host) | no-offer | unreadable
const { tierOf } = require('../../cg-confidence');

const GENERIC = new Set(['health', 'healthz', 'healthcheck', 'ready', 'readyz', 'live', 'livez', 'metrics', 'status', 'ping', 'info', 'version', 'actuator', 'graphql', 'favicon.ico', 'robots.txt']);
const isParam = s => /^(\*|:.*|\{.*\}|<.*>|\[.*\])$/.test(s);
const segments = p => p.toLowerCase().split('?')[0].split('/').filter(Boolean).map(s => (isParam(s) ? '*' : s));
const literals = segs => segs.filter(s => !s.includes('*')).length;
const looksLikeId = s => /^(\d+|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24})$/i.test(s);

// ─── Which repo a host or a configuration name points at ─────────────────────
const NOISE = new Set(['url', 'uri', 'host', 'hostname', 'base', 'address', 'addr', 'endpoint', 'service', 'services', 'svc', 'api', 'client', 'http', 'https', 'rest', 'port', 'path', 'root', 'domain', 'server', 'backend', 'app', 'ms', 'microservice', 'internal', 'external', 'default', 'config', 'env', 'the', 'my', 'get', 'baseurl', 'apiurl', 'basepath']);
const words = s => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const core = s => words(s).filter(w => !NOISE.has(w)).map(w => w.replace(/(url|uri|host|service|client|api)$/, '') || w).join('');
const singular = s => s.replace(/s$/, '');

function createDirectory(repos, serviceHosts) {
  const exact = new Map(), loose = new Map();
  const put = (m, k, repo) => { if (!k) return; if (!m.has(k)) m.set(k, new Set()); m.get(k).add(repo); };
  for (const { name, aliases } of repos) for (const a of [name, ...aliases]) { put(exact, a.toLowerCase(), name); put(loose, singular(core(a)), name); }
  const one = s => (s && s.size === 1 ? [...s][0] : null);
  return {
    host(h) {
      if (!h) return null;
      const low = h.toLowerCase();
      if (serviceHosts[h] || serviceHosts[low]) return serviceHosts[h] || serviceHosts[low];
      const label = low.split('.')[0];
      if (low.includes('*')) return null;
      return one(exact.get(low)) || one(exact.get(label)) || one(loose.get(singular(core(label))));
    },
    // A hint that is a service's address (ORDERS_URL, billingBaseUrl), not just a word that resembles its name
    address(list) { return this.hints(list.filter(h => words(h).some(w => /^(url|uri|host|hostname|addr|address|endpoint|baseurl)$/.test(w)) || /(url|uri|host|addr)$/i.test(h))); },
    hints(list) {
      for (const h of list) for (const part of h.split('.').reverse()) { const k = singular(core(part)); if (k.length > 2) { const r = one(loose.get(k)); if (r) return r; } }
      return null;
    },
  };
}
const isPublicHost = h => !!h && h.includes('.') && !/(^|\.)(localhost|local|internal|intranet|svc|lan|corp|consul|test)$/.test(h) && !/^\d+(\.\d+){3}$/.test(h);

// ─── HTTP ────────────────────────────────────────────────────────────────────
// Compares two aligned paths. -> { fit: literal segments that agree, guessed: a word stands where the route has a parameter }
function align(use, offer) {
  if (use.length !== offer.length) return null;
  let fit = 0, guessed = false;
  for (let i = 0; i < use.length; i++) {
    const u = use[i], o = offer[i];
    if (o === '*') { if (!u.includes('*') && !looksLikeId(u)) guessed = true; continue; }
    if (u === o) { fit++; continue; }
    if (u !== '*' && u.endsWith('*') && o.startsWith(u.slice(0, -1)) && u.slice(0, -1) === o) { fit++; continue; } // `/orders${query}`
    return null;
  }
  return { fit, guessed };
}
// `open` sides start with an unknown base, so only the ends of the paths are compared.
function pathMatch(use, offer, allowPrefix) {
  const uOpen = use[0] === '*' , oOpen = offer[0] === '*';
  const u = uOpen ? use.slice(1) : use, o = oOpen ? offer.slice(1) : offer;
  if (!uOpen && !oOpen) {
    const a = align(use, offer);
    if (a) return { ...a, open: false };
    // the service is known, so a prefix added by a gateway or ingress may be ignored
    if (allowPrefix && u.length > o.length && literals(o) && !u.slice(0, u.length - o.length).includes('*')) { const b = align(u.slice(u.length - o.length), o); return b && { ...b, open: true }; }
    return null;
  }
  const n = uOpen && !oOpen ? u.length : (oOpen && !uOpen ? o.length : Math.min(u.length, o.length));
  if (!n || (uOpen && !oOpen && o.length < n) || (oOpen && !uOpen && u.length < n)) return null;
  const a = align(u.slice(u.length - n), o.slice(o.length - n));
  return a && { ...a, open: true };
}

// A caller that leaves the start of its addresses open (`*/accounts/:id`) usually has one base for all of them. Each open call
// votes for the starts it could have, so `/api/v1` wins over `/admin` when both offer `/accounts/:id`.
function voteBases(uses, byLast) {
  const votes = new Map();
  for (const u of uses) {
    const segs = u.name ? segments(u.name) : [];
    if (segs[0] !== '*') continue;
    const seen = new Set();
    for (const o of byLast(segs)) {
      if (o.method !== u.method && o.method !== 'ALL' && u.method !== 'ALL') continue;
      const m = pathMatch(segs, o.segs);
      if (m && m.fit) seen.add(baseOf(u, o, segs));
    }
    for (const k of seen) votes.set(k, (votes.get(k) || 0) + 1);
  }
  return (u, o, segs) => votes.get(baseOf(u, o, segs)) || 0;
}
const baseOf = (u, o, segs) => `${u.repo} ${o.repo} /${o.segs.slice(0, Math.max(0, o.segs.length - segs.length + 1)).join('/')}`;

function matchHttp(u, offers, dir, byRepo, votes) {
  if (!u.name) {
    // The whole address comes from a setting. When the setting's name points at one service, the call is linked to the
    // service, and to a route only when that service has a single one for the method.
    const repo = dir.address(u.hints), served = (repo && byRepo.get(repo)) || [];
    if (!served.length || repo === u.repo) return { status: 'unreadable' };
    const fits = served.filter(o => o.method === u.method || o.method === 'ALL');
    return { status: 'linked', hits: [fits.length === 1 ? fits[0] : { repo, method: u.method, name: null, hints: u.hints, location: '', node_id: null, mechanism: 'http' }], how: 'http-config-name' };
  }
  const segs = segments(u.name);
  const named = dir.host(u.host), hinted = named || u.host ? null : dir.hints(u.hints);
  const target = named || hinted;
  let best = [];
  const consider = (list, allowPrefix) => {
    let top = null; best = [];
    for (const o of list) {
      if (o.method !== u.method && o.method !== 'ALL' && u.method !== 'ALL') continue;
      const m = pathMatch(segs, o.segs, allowPrefix);
      if (!m) continue;
      // With an open start, a word in the place of a parameter, or a start that itself holds a parameter, is a coincidence.
      if (segs[0] === '*' && !target && ((m.guessed && m.fit < 2) || o.segs.slice(1, Math.max(1, o.segs.length - segs.length + 1)).includes('*'))) continue;
      const score = m.fit * 4 + (m.guessed ? 0 : 2) + (m.open ? 0 : 1);
      if (top === null || score > top) { top = score; best = []; }
      if (score === top) best.push({ o, m });
    }
  };
  if (target) consider(offers.filter(o => o.repo === target), true);
  if (named && !best.length) return { status: 'no-offer', detail: `host names ${named}, which offers no such route` };
  if (!best.length) consider(offers, false);
  if (!best.length) return { status: isPublicHost(u.host) ? 'external' : 'no-offer' };

  const direct = !!target && best[0].o.repo === target;
  const { fit, open, guessed } = best[0].m;
  const known = segs.filter(s => !s.includes('*'));
  if (!direct && (!fit || known.every(s => GENERIC.has(s)))) return { status: isPublicHost(u.host) ? 'external' : 'no-offer' };
  if (segs[0] === '*' && best.length > 1) { const top = Math.max(...best.map(b => votes(u, b.o, segs))); best = best.filter(b => votes(u, b.o, segs) === top); }
  // A relative path that the repo serves itself is a call to itself.
  const own = best.filter(b => b.o.repo === u.repo);
  if (own.length && !direct) best = own;
  const repos = new Map();
  for (const b of best) if (!repos.has(b.o.repo)) repos.set(b.o.repo, b.o);
  const hits = [...repos.values()];
  if (hits.length === 1 && hits[0].repo === u.repo) return { status: 'same-repo', hits, how: 'http-exact' };
  let how;
  if (hits.length > 1) how = 'http-ambiguous';
  else if (isPublicHost(u.host) && !named) { if (fit < 2) return { status: 'external' }; how = 'http-public-host'; }
  else if (open && !direct) how = fit >= 2 ? 'http-base-url-suffix' : 'http-short-suffix';
  else if (guessed) how = 'http-param';
  else if (named) how = open ? 'http-base-url-suffix' : 'http-exact';
  else how = open ? 'http-base-url-suffix' : 'http-exact';
  return { status: hits.length > 1 ? 'ambiguous' : 'linked', hits: hits.slice(0, 10), how };
}

// ─── Queues ──────────────────────────────────────────────────────────────────
// AMQP topic patterns: `*` is one word, `#` any number of words. In a use, `*` stands for text known only at runtime.
function routeMatches(pattern, key) {
  if (pattern === key || pattern === '' || pattern === '#') return true;
  const re = pattern.split('.').map(w => (w === '#' ? '.*' : (w === '*' ? '[^.]+' : w.replace(/[^\w-]/g, '\\$&')))).join('\\.').replace(/\\\.\.\*/g, '(\\..*)?').replace(/\.\*\\\./g, '(.*\\.)?');
  return new RegExp(`^${re}$`).test(key);
}
const bareKey = hints => hints.map(h => words(h.split('.').pop()).filter(w => !['url', 'arn', 'name', 'topic', 'queue', 'id', 'value'].includes(w)).join('-')).filter(k => k.length > 5);

function matchQueue(u, offers, binds) {
  const same = offers.filter(o => o.mechanism === u.mechanism);
  let hits = [], how = 'queue-name';
  if (u.name) {
    hits = same.filter(o => o.name === u.name);
    const [ex, key] = u.name.includes('#') ? [u.name.slice(0, u.name.indexOf('#')), u.name.slice(u.name.indexOf('#') + 1)] : [u.name, ''];
    if (u.mechanism === 'amqp' || u.mechanism === 'pubsub') {
      const queues = new Set();
      for (const b of binds) {
        if (b.mechanism !== u.mechanism) continue;
        const i = b.name.indexOf('#'), bx = i < 0 ? b.name : b.name.slice(0, i), bk = i < 0 ? '' : b.name.slice(i + 1);
        if (bx === ex && routeMatches(bk, key)) queues.add(b.host);
      }
      hits = [...hits, ...same.filter(o => o.name && (queues.has(o.name) || (o.name.includes('#') && o.name.slice(0, o.name.indexOf('#')) === ex && routeMatches(o.name.slice(o.name.indexOf('#') + 1), key))))];
    }
    if (u.name.includes('*')) { how = 'queue-pattern'; if (u.name.replace(/[*#]/g, '').length < 4) hits = []; }
  } else {
    // Neither side has a readable name, but both read it from the same setting (ORDER_EVENTS_TOPIC).
    const keys = new Set(bareKey(u.hints));
    if (keys.size) { hits = same.filter(o => !o.name && bareKey(o.hints).some(k => keys.has(k))); how = 'config-name'; }
    if (!hits.length) return { status: 'unreadable' };
  }
  const byRepo = new Map();
  for (const o of hits) if (!byRepo.has(o.repo)) byRepo.set(o.repo, o);
  const others = [...byRepo.values()].filter(o => o.repo !== u.repo);
  if (others.length) return { status: 'linked', hits: others, how };   // several consumers are normal for a topic
  return { status: byRepo.size ? 'same-repo' : 'no-offer' };
}

// ─── gRPC and GraphQL ────────────────────────────────────────────────────────
function matchNamed(u, offers, sure, unsure, ambiguous) {
  const byRepo = new Map();
  for (const o of offers) if (o.name === u.name && (o.method || '') === (u.method || '') && (!byRepo.has(o.repo) || (!byRepo.get(o.repo).node_id && o.node_id))) byRepo.set(o.repo, o);
  if (byRepo.has(u.repo)) return { status: 'same-repo' };
  const hits = [...byRepo.values()];
  if (!hits.length) return { status: 'no-offer' };
  return hits.length > 1 ? { status: 'ambiguous', hits: hits.slice(0, 10), how: ambiguous } : { status: 'linked', hits, how: sure || unsure };
}

function run(db, { repos, serviceHosts = {}, log = () => {} }) {
  db.exec("DELETE FROM edges WHERE type = 'http'; DELETE FROM mechanism_edges; UPDATE offers_uses SET status = NULL;");
  const all = db.prepare('SELECT * FROM offers_uses').all().map(r => ({ ...r, hints: JSON.parse(r.hints || '[]') }));
  const dir = createDirectory(repos, serviceHosts);
  const of = (role, kind) => all.filter(r => r.role === role && r.kind === kind);
  const routes = of('offer', 'http').filter(r => r.name).map(r => ({ ...r, segs: segments(r.name) }));
  const code = routes.filter(r => r.source !== 'openapi'), documented = routes.filter(r => r.source === 'openapi');
  const byRepo = new Map();
  for (const r of routes) { if (!byRepo.has(r.repo)) byRepo.set(r.repo, []); byRepo.get(r.repo).push(r); }
  const byLast = indexRoutes(code), docByLast = indexRoutes(documented);

  const insEdge = db.prepare(`INSERT INTO edges (from_node, to_node, type, call_site, from_repo, to_repo, is_cross_repo, is_async, resolution) VALUES (?, ?, 'http', ?, ?, ?, ?, 0, ?)`);
  const insMech = db.prepare('INSERT INTO mechanism_edges (from_repo, to_repo, type, mechanism, evidence, location, from_node, to_node, resolution, confidence) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const setStatus = db.prepare('UPDATE offers_uses SET status = ? WHERE id = ?');
  const votes = voteBases(of('use', 'http'), byLast);
  const used = new Set();
  const protoPkgs = new Map();
  for (const d of of('define', 'grpc')) { if (!protoPkgs.has(d.name)) protoPkgs.set(d.name, new Set()); protoPkgs.get(d.name).add(d.host || ''); }
  const queueOffers = of('offer', 'queue'), binds = of('bind', 'queue').filter(b => b.name), grpcOffers = of('offer', 'grpc'), gqlOffers = of('offer', 'graphql');
  const links = {}, seen = new Set();
  const count = (mech, how) => { links[mech] = links[mech] || {}; links[mech][how] = (links[mech][how] || 0) + 1; };

  db.exec('BEGIN');
  for (const u of all) {
    if (u.role !== 'use') continue;
    let r;
    if (u.kind === 'http') {
      const target = u.name ? segments(u.name) : [];
      r = matchHttp(u, byLast(target), dir, byRepo, votes);
      if (r.status === 'no-offer' && documented.length) { const d = matchHttp(u, docByLast(target), dir, byRepo, votes); if (d.hits && d.status === 'linked') r = { ...d, how: 'openapi' }; }
    } else if (u.kind === 'queue') r = matchQueue(u, queueOffers, binds);
    else if (u.kind === 'grpc') r = matchNamed(u, grpcOffers, protoPkgs.has(u.name) && protoPkgs.get(u.name).size === 1 ? 'grpc-proto' : null, 'grpc-name', 'grpc-ambiguous');
    else r = matchNamed(u, gqlOffers, null, 'graphql-field', 'graphql-ambiguous');
    setStatus.run(r.status, u.id);
    for (const o of r.hits || []) {
      used.add(o.id);
      const what = `${u.method ? `${u.method} ` : ''}${o.name || `(${o.hints.join(', ')})`}`;
      if (u.kind === 'http' && u.node_id && o.node_id) {
        const site = `${u.location} ${u.method} ${u.host ? `//${u.host}` : ''}${u.name || `(${u.hints.join(', ')})`} -> ${o.method} ${o.name}`;
        insEdge.run(u.node_id, o.node_id, site.slice(0, 200), u.repo, o.repo, u.repo === o.repo ? 0 : 1, r.how);
        if (u.repo !== o.repo) count('http', r.how);
      } else if (u.repo !== o.repo) {
        const key = [u.repo, o.repo, u.mechanism, what, u.location, o.location].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        const verb = { http: 'calls', queue: 'sends to', grpc: 'calls', graphql: 'queries' }[u.kind];
        insMech.run(u.repo, o.repo, u.kind, u.kind === 'http' ? o.mechanism : u.mechanism, `${u.repo} ${verb} \`${what}\` ${u.kind === 'queue' ? 'consumed' : 'offered'} by ${o.repo}`, `${u.repo}/${u.location} -> ${o.repo}${o.location ? `/${o.location}` : ''}`,
          u.node_id, o.node_id, r.how, tierOf(r.how));
        count(u.kind === 'http' ? 'http' : u.mechanism, r.how);
      }
    }
  }
  for (const o of all) if (o.role === 'offer') setStatus.run(used.has(o.id) ? 'used' : 'unused', o.id);
  db.exec('COMMIT');
  const summary = summarise(db, links);
  const near = nearMisses(db, code);
  if (near.length) log(`  closest routes to calls that nothing offers:\n${near.map(n => `    ${n.use}  ~  ${n.offer}`).join('\n')}`);
  for (const [m, s] of Object.entries(summary)) log(`  ${m.padEnd(9)} ${s.offers} offered, ${s.uses} used: ${s.linked} linked, ${s.ambiguous} ambiguous, ${s.noOffer} without an offer, ${s.unreadable} unreadable, ${s.sameRepo} within the repo, ${s.external} to outside hosts`);
  return summary;
}

// The five unmatched calls that come closest to a route of another repo: a rewritten prefix or a spelling shows up here first.
function nearMisses(db, routes) {
  const out = [], seen = new Set();
  for (const u of db.prepare("SELECT repo, method, name, location FROM offers_uses WHERE role = 'use' AND kind = 'http' AND status = 'no-offer' AND name IS NOT NULL LIMIT 500").all()) {
    const words = new Set(segments(u.name).filter(s => !s.includes('*') && !GENERIC.has(s)));
    let best = null;
    for (const r of routes) {
      if (r.repo === u.repo) continue;
      const theirs = r.segs.filter(s => !s.includes('*')), same = theirs.filter(s => words.has(s)).length;
      const score = same / Math.max(1, new Set([...words, ...theirs]).size);
      if (same && (!best || score > best.score)) best = { score, r };
    }
    const key = best && `${u.repo} ${u.name} ${best.r.id}`;
    if (!best || seen.has(key)) continue;
    seen.add(key);
    out.push({ score: best.score, use: `${u.repo}/${u.location} ${u.method} ${u.name}`, offer: `${best.r.repo} ${best.r.method} ${best.r.name}` });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 5);
}

// Routes that can match a path: same last literal segment, or a parameter at the end.
function indexRoutes(routes) {
  const map = new Map();
  for (const r of routes) { const k = r.segs[r.segs.length - 1] || ''; if (!map.has(k)) map.set(k, []); map.get(k).push(r); }
  return segs => {
    const last = segs[segs.length - 1] || '';
    if (last !== '*' && last.includes('*')) return [...(map.get(last.replace(/\*.*$/, '')) || []), ...(map.get('*') || [])];
    return last === '*' || last === '' ? map.get(last) || [] : [...(map.get(last) || []), ...(map.get('*') || [])];
  };
}

function summarise(db, links) {
  const out = {};
  const row = m => out[m] || (out[m] = { offers: 0, uses: 0, readable: 0, linked: 0, ambiguous: 0, sameRepo: 0, external: 0, noOffer: 0, unreadable: 0, repos: [], links: links[m] || {} });
  const KEY = { linked: 'linked', ambiguous: 'ambiguous', 'same-repo': 'sameRepo', external: 'external', 'no-offer': 'noOffer', unreadable: 'unreadable' };
  for (const r of db.prepare("SELECT CASE kind WHEN 'http' THEN 'http' ELSE mechanism END m, role, status, COUNT(*) n, COUNT(name) named FROM offers_uses WHERE role IN ('offer','use') GROUP BY 1, 2, 3").all()) {
    const s = row(r.m);
    if (r.role === 'offer') s.offers += r.n; else { s.uses += r.n; s.readable += r.named; s[KEY[r.status]] += r.n; }
  }
  for (const r of db.prepare("SELECT DISTINCT CASE kind WHEN 'http' THEN 'http' ELSE mechanism END m, repo FROM offers_uses WHERE role IN ('offer','use') ORDER BY 1, 2").all()) row(r.m).repos.push(r.repo);
  return out;
}

module.exports = { run, segments, pathMatch, routeMatches, createDirectory };
