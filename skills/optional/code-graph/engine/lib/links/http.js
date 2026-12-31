'use strict';
// HTTP: the routes a service offers and the requests it sends, from the common file shape of ir.js.
const { dotted, rootName, enclosing } = require('./env');

const VERB = { get: 'GET', post: 'POST', put: 'PUT', delete: 'DELETE', patch: 'PATCH', head: 'HEAD', options: 'OPTIONS', del: 'DELETE', all: 'ALL', any: 'ALL' };
const pick = (map, key) => (Object.hasOwn(map, key) ? map[key] : null); // `toString` is a name code uses
const verbOf = n => pick(VERB, String(n).toLowerCase());
const isStr = e => !!e && e.k === 'str';
const join = (a, b) => { const l = a.replace(/\/+$/, ''), r = b.replace(/^\/+/, ''); return r ? `${l}/${r}` : (l || '/'); };

// ─── Routers and the prefix they are mounted under ───────────────────────────
const ROOT_ROUTER = /^(express|fastify|Fastify|Hono|Koa|Default|New|NewServeMux|NewRouter|NewWithConfig|FastAPI|Flask|Sanic|Starlette|Application|Bottle|Quart|restify\.createServer|createServer|OpenAPIHono|Elysia)$/;
const ROOT_PACKAGE = /^(express|fastify|gin|echo|fiber|chi|mux|http|web|restify|hono|httprouter)$/i;
const CHILD_ROUTER = /^(Router|APIRouter|Blueprint|KoaRouter|FastifyPluginAsync)$/;
const GROUPING = /^(Group|group|Route|route|PathPrefix|basePath|prefix|Subrouter|With|Use|scope)$/;
const ROUTER_NAME = /^(app|server|router|route[rs]?|r|e|mux|srv|engine|fastify|api|instance|v\d+|\w*(Router|Routes|RouterGroup|Group|App))$/;
const ROUTER_TYPE = /(gin\.(Engine|RouterGroup|IRouter|IRoutes)|echo\.(Echo|Group)|fiber\.(App|Router)|chi\.(Router|Mux)|mux\.Router|http\.ServeMux|FastifyInstance|\bRouter\b|\bApplication\b|\bExpress\b|\bHono\b|FastAPI|APIRouter)/;
const MOUNTS = /^(use|register|include_router|register_blueprint|mount|Mount|route|include)$/;

const nameKey = (file, name) => `${file.fp}\0${name}`;
// Functions of a file by name
function named(file, name) {
  if (!file.fnsNamed) { file.fnsNamed = new Map(); for (const f of file.fns) { if (!file.fnsNamed.has(f.name)) file.fnsNamed.set(f.name, []); file.fnsNamed.get(f.name).push(f); } }
  return file.fnsNamed.get(name) || [];
}

class Routers {
  constructor(cx) {
    this.cx = cx;
    this.mounts = new Map(); // function, or file and name, of the mounted router -> [{ file, call, prefix }]
    this.known = new Map();  // call or parameter -> its prefixes; set to null while being worked out, so cycles end
    this.callsByName = null;
    for (const file of cx.files) for (const c of file.calls) if (MOUNTS.test(c.name) && c.recv) this.addMount(file, c);
  }
  addMount(file, c) {
    const kw = c.kw.prefix || c.kw.url_prefix || c.args.filter(a => a.k === 'obj').map(o => o.props.prefix)[0];
    const fromSetting = e => { const v = this.cx.env.eval(e, file, c.at); return /^\//.test(v.text) || (/^\*/.test(v.text) && v.hints.some(h => /path|prefix|base|root|url/i.test(h))); };
    const lead = isStr(c.args[0]) || (c.args.length > 1 && (c.args[0].k === 'id' || c.args[0].k === 'mem') && /^(use|mount|Mount|route)$/.test(c.name) && fromSetting(c.args[0])) ? c.args[0] : null;
    const prefix = kw || lead;
    for (const a of lead ? c.args.slice(1) : c.args) {
      if (!['id', 'mem', 'call'].includes(a.k)) continue;
      const child = this.identify(a, file, c.at);
      if (!child) continue;
      const key = child.fn || nameKey(child.file, child.name);
      if (!this.mounts.has(key)) this.mounts.set(key, []);
      this.mounts.get(key).push({ file, call: c, prefix });
    }
  }
  // What a mounted expression is: { file, name } a variable, { fn } a function that receives or returns the router
  identify(e, file, at) {
    if (e.k === 'call') { const f = this.identify({ k: e.recv ? 'mem' : 'id', name: e.name, obj: e.recv }, file, at); return f && f.fn ? { fn: f.fn } : null; }
    const name = dotted(e);
    if (!name) return null;
    const short = name.replace(/^(this|self)\./, '');
    const [head, ...rest] = short.split('.');
    const imp = file.imports.find(i => i.local === head);
    if (imp) {
      const target = this.cx.resolveModule(file, imp);
      if (!target) return null;
      let want = target.whole ? rest.join('.') : [target.name, ...rest].join('.');
      if (!want || want === 'default') { const d = (target.file.byName.get('module.exports') || [])[0]; if (!d) return null; if (d.value.k === 'fn') { const f = target.file.fns.find(x => x.node.id === d.value.node.id); return f ? { fn: f } : null; } want = dotted(d.value) || ''; }
      const f = named(target.file, want).find(x => !x.className);
      return f ? { fn: f } : { file: target.file, name: want };
    }
    const f = named(file, short).find(x => !x.lambda);
    return f ? { fn: f } : { file, name: short };
  }
  mountPrefixes(key, depth) {
    const out = [];
    for (const m of this.mounts.get(key) || []) {
      const base = this.prefixes(m.call.recv, m.file, m.call.at, depth + 1) || ['*'];
      const p = m.prefix ? this.cx.env.eval(m.prefix, m.file, m.call.at).text : '';
      for (const b of base) out.push(join(b, p));
    }
    return out;
  }
  // -> the prefixes a router serves under (`*` when unknown), or null when the expression is not known to be a router
  prefixes(e, file, at, depth = 0) {
    if (!e || depth > 7) return null;
    if (e.k === 'call') return this.fromCall(e, file, at, depth, null);
    const name = (dotted(e) || '').replace(/^(this|self)\./, '');
    if (!name) return null;
    const v = this.cx.env.valueOf(name, file, at);
    if (v && v.k === 'call') return this.fromCall(v, file, v.at, depth, name);
    if (v && (v.k === 'id' || v.k === 'mem') && dotted(v) !== name) return this.prefixes(v, file, at, depth + 1);
    if (v && v.k === 'typed') return ROUTER_TYPE.test(v.type) ? ['*'] : null;
    if (v) return null;
    const imp = file.imports.find(i => i.local === name.split('.')[0]);
    if (imp) {
      const t = this.identify(e, file, at);
      if (t && t.file && t.file !== file) return this.prefixes({ k: 'id', name: t.name }, t.file, Infinity, depth + 1);
      return /^http$/.test(name) && file.lang === 'go' ? [''] : null;
    }
    for (let f = enclosing(file, at); f; f = f.parent) {
      const i = f.params.indexOf(name);
      if (i < 0) continue;
      const key = `${file.fp}@${f.start}#${i}`;
      if (this.known.has(key)) return this.known.get(key);
      this.known.set(key, null);
      const answer = this.ofParameter(f, i, name, file, depth);
      this.known.set(key, answer);
      return answer;
    }
    return null;
  }
  ofParameter(f, i, name, file, depth) {
    const group = f.lambda ? file.calls.find(c => GROUPING.test(c.name) && c.recv && c.args.some(a => a.k === 'fn' && a.node.id === f.node.id)) : null;
    if (group) return this.fromCall(group, file, group.at, depth + 1, null);
    const found = this.mountPrefixes(f, depth);
    if (!found.length && f.name) {
      for (const { file: cf, call } of this.callers(f.name)) { const p = call.args[i] && this.prefixes(call.args[i], cf, call.at, depth + 1); if (p) found.push(...p); }
    }
    if (found.length) return [...new Set(found)];
    return ROUTER_TYPE.test(f.types[name] || '') || ROUTER_NAME.test(name) ? ['*'] : null;
  }
  callers(name) {
    if (!this.callsByName) {
      this.callsByName = new Map();
      for (const file of this.cx.files) for (const c of file.calls) { if (!this.callsByName.has(c.name)) this.callsByName.set(c.name, []); this.callsByName.get(c.name).push({ file, call: c }); }
    }
    return (this.callsByName.get(name) || []).slice(0, 30);
  }
  fromCall(c, file, at, depth, varName) {
    if (this.known.has(c)) return this.known.get(c);
    this.known.set(c, null);
    const answer = this.readCall(c, file, at, depth, varName);
    this.known.set(c, answer);
    return answer;
  }
  readCall(c, file, at, depth, varName) {
    const own = c.kw.prefix || c.kw.url_prefix || (c.args[0] && c.args[0].k === 'obj' ? c.args[0].props.prefix || c.args[0].props.basePath : null);
    const pkg = c.recv ? rootName(c.recv) : null;
    const isChild = CHILD_ROUTER.test(c.name);
    if (isChild || (ROOT_ROUTER.test(c.name) && (!c.recv || ROOT_PACKAGE.test(pkg)))) {
      const f = enclosing(file, at);
      let base = varName ? this.mountPrefixes(nameKey(file, varName), depth) : [];
      if (!base.length && f) base = this.mountPrefixes(f, depth);
      if (!base.length) base = isChild ? ['*'] : [''];
      const p = own ? this.cx.env.eval(own, file, at).text : '';
      return [...new Set(base.map(b => join(b, p)))].map(x => (x === '/' ? '' : x));
    }
    if (GROUPING.test(c.name) && c.recv) {
      const base = this.prefixes(c.recv, file, at, depth + 1);
      const p = isStr(c.args[0]) || (c.args[0] && (c.args[0].k === 'id' || c.args[0].k === 'mem')) ? this.cx.env.eval(c.args[0], file, at).text : '';
      return base ? base.map(b => (p ? join(b, p) : b)) : null;
    }
    if (verbOf(c.name) && c.recv && c.recv.k === 'call') return this.prefixes(c.recv, file, at, depth + 1); // app.route('/x').get(a).post(b)
    if (/^(Name|Methods|Host|Schemes|StrictSlash)$/.test(c.name) && c.recv) return this.prefixes(c.recv, file, at, depth + 1);
    return null;
  }
}

function methodsOf(e, cx, file, at) {
  return e ? cx.env.evalAll(e, file, at).map(v => v.text.replace(/^.*\./, '').replace(/^Method/, '').toUpperCase()).filter(m => /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(m)) : [];
}
// A name such as HttpMethod.POST or http.MethodPost, read without evaluating it
function methodName(e, cx, file, at) {
  if (!e) return null;
  const d = dotted(e) || (isStr(e) ? e.parts.join('') : '') || cx.env.eval(e, file, at).text;
  const m = /(?:^|\.)(?:Method)?(get|post|put|delete|patch|head|options)$/i.exec(d);
  return m ? m[1].toUpperCase() : null;
}

function handlerOf(args) {
  for (let i = args.length - 1; i > 0; i--) if (['fn', 'id', 'mem', 'call'].includes(args[i].k)) return args[i];
  return null;
}

function routeCalls(cx, routers) {
  for (const file of cx.files) {
    for (const c of file.calls) {
      const offer = (method, prefixes, path, handler) => { for (const p of prefixes) cx.offer(file, c, { kind: 'http', mechanism: 'http', method, name: join(p || '/', path), handler }); };
      const verb = verbOf(c.name), first = c.args[0];
      const pathText = e => cx.env.eval(e, file, c.at).text;

      if (verb && c.args.length && c.recv) {
        // app.route('/x').get(handler)
        if (c.recv.k === 'call' && ['fn', 'id', 'mem'].includes(first.k)) {
          let r = c.recv; while (r && r.k === 'call' && verbOf(r.name)) r = r.recv;
          if (r && r.k === 'call' && r.name === 'route' && isStr(r.args[0])) { const p = routers.prefixes(r.recv, file, c.at); if (p) { offer(verb, p, pathText(r.args[0]), handlerOf([null, ...c.args])); c.used = true; continue; } }
        }
        const h = c.args.length > 1 ? handlerOf(c.args) : null;
        if (h && first.k !== 'fn' && first.k !== 'obj') {
          const known = routers.prefixes(c.recv, file, c.at);
          const byName = !known && ROUTER_NAME.test(String(dotted(c.recv)).split('.').pop()) && isStr(first) && (h.k === 'fn' || (h.k !== 'call' && !cx.isClient(c.recv, file, c.at)));
          if (known || byName) {
            const p = pathText(first);
            if (known || /^(\/|$)/.test(p)) { offer(verb, known || ['*'], p, h); c.used = true; continue; }
          }
        }
      }
      // Ktor: routing { route("/x") { get("/y") { ... } } }
      if (file.lang === 'kotlin' && verb && !c.recv && isStr(first) && c.args.length > 1 && c.args[c.args.length - 1].k === 'fn') {
        const outer = file.calls.filter(o => !o.recv && o !== c && o.node.startIndex <= c.at && c.node.endIndex <= o.node.endIndex);
        if (outer.some(o => /^(routing|route|authenticate)$/.test(o.name))) {
          const p = outer.filter(o => o.name === 'route' && isStr(o.args[0])).map(o => pathText(o.args[0])).reduce((a, b) => join(a, b), outer.some(o => o.name === 'routing') ? '' : '*');
          offer(verb, [p], pathText(first), c.args[c.args.length - 1]); c.used = true; continue;
        }
      }
      // Go: HandleFunc("/x", h).Methods("GET"), Handle("GET /x", h), http.HandleFunc
      if (/^(HandleFunc|Handle|Method|MethodFunc|HandlerFunc)$/.test(c.name) && c.args.length > 1 && file.lang === 'go') {
        const shift = /^Method/.test(c.name) ? 1 : 0;
        const p = routers.prefixes(c.recv, file, c.at) || (c.recv && ROUTER_NAME.test(dotted(c.recv) || '') ? ['*'] : null);
        const m = p && /^(?:([A-Z]+)\s+)?(\S*)$/.exec(pathText(c.args[shift]));
        if (m && /^[/*]/.test(m[2])) {
          let o = c.outer; while (o && o.name !== 'Methods') o = o.outer;
          const ms = shift ? [methodName(c.args[0], cx, file, c.at) || 'ALL'] : (m[1] ? [m[1]] : (o ? o.args.map(a => methodName(a, cx, file, c.at)).filter(Boolean) : ['ALL']));
          for (const x of ms) offer(x, p, m[2], c.args[shift + 1]);
          c.used = true; continue;
        }
      }
      // fastify / hapi: server.route({ method, url|path, handler })
      if (c.name === 'route' && c.recv) {
        const defs = first && first.k === 'arr' ? first.items : [first];
        for (const d of defs) {
          if (!d || d.k !== 'obj' || !(d.props.url || d.props.path) || !d.props.method) continue;
          const p = routers.prefixes(c.recv, file, c.at) || ['*'];
          for (const m of methodsOf(d.props.method, cx, file, c.at)) offer(m, p, pathText(d.props.url || d.props.path), d.props.handler || null);
          c.used = true;
        }
      }
      if (file.lang === 'python') {
        const add = /^add_(get|post|put|delete|patch|route|api_route|url_rule)$/.exec(c.name);
        if (add && c.args.length > 1) {
          const v = verbOf(add[1]), shift = add[1] === 'route' && isStr(first) && /^[A-Z*]+$/.test(first.parts.join('')) ? 1 : 0;
          const ms = v ? [v] : (shift ? [methodName(first, cx, file, c.at) || 'ALL'] : (methodsOf(c.kw.methods, cx, file, c.at).length ? methodsOf(c.kw.methods, cx, file, c.at) : ['GET']));
          for (const m of ms) offer(m, routers.prefixes(c.recv, file, c.at) || ['*'], pathText(c.args[shift]), c.kw.view_func || c.args[c.args.length - 1]);
          c.used = true;
        }
      }
    }
    if (file.lang === 'python') pythonRoutes(cx, routers, file);
    if (file.lang === 'ts') fileRoutes(cx, file);
  }
  djangoRoutes(cx);
}

// Next.js: the address is the file's place. pages/api/x/[id].ts exports one handler, app/x/route.ts one function per method.
function fileRoutes(cx, file) {
  const m = /(?:^|\/)(?:pages\/(api(?:\/.+)?)|app\/(?:(.+)\/)?route)\.[jt]sx?$/.exec(file.fp);
  if (!m || !cx.hasDependency(/"next"\s*:/)) return;
  const name = `/${(m[1] || m[2] || '').replace(/\/?index$/, '').split('/').filter(s => s && !/^[(@]/.test(s)).map(s => s.replace(/^\[+(?:\.\.\.)?(\w+)\]+$/, ':$1')).join('/')}`;
  const offer = (method, owner) => cx.offer(file, { at: owner ? owner.start : 0, line: owner ? owner.node.startPosition.row + 1 : 1, node: file.root }, { kind: 'http', mechanism: 'http', method, name, owner });
  if (m[1]) {
    const main = /export\s+default\s+(?:async\s+)?(?:function\s+)?(?:\w+\()*(\w+)/.exec(file.root.text);
    offer('ALL', (main && file.fns.find(f => f.name === main[1])) || null);
  } else for (const f of file.fns) if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(f.name || '')) offer(f.name, f);
}

function pythonRoutes(cx, routers, file) {
  for (const a of file.annos) {
    if (!a.recv || !a.args.length) continue;
    const verb = verbOf(a.name), generic = /^(route|api_route)$/.test(a.name);
    if (!verb && !generic) continue;
    const prefixes = routers.prefixes(a.recv, file, a.call.at) || (ROUTER_NAME.test(dotted(a.recv) || '') || /(^|_)(bp|blueprint|router|app|api)$/.test(dotted(a.recv) || '') ? ['*'] : null);
    if (!prefixes) continue;
    const ms = verb ? [verb] : methodsOf(a.kw.methods, cx, file, a.call.at);
    for (const m of ms.length ? ms : ['GET']) for (const p of prefixes) cx.offer(file, a.call, { kind: 'http', mechanism: 'http', method: m, name: join(p || '/', cx.env.eval(a.args[0], file, a.call.at).text), owner: a.target });
  }
}

// Django urls.py: path('orders/<int:id>/', view) with include('app.urls'), and DRF routers
function djangoRoutes(cx) {
  const urls = cx.files.filter(f => f.lang === 'python' && f.byName.has('urlpatterns'));
  const include = new Map(); // module suffix -> prefixes
  const own = f => f.fp.replace(/\.py$/, '').replace(/\//g, '.');
  const pathCalls = f => f.calls.filter(c => /^(path|re_path|url)$/.test(c.name) && !c.recv && c.args.length > 1);
  const literal = (c, f) => cx.env.eval(c.args[0], f, c.at).text.replace(/^\^/, '').replace(/\$$/, '').replace(/\(\?P<(\w+)>[^)]*\)/g, '<$1>');
  for (const f of urls) for (const c of pathCalls(f)) {
    const inc = c.args[1];
    if (inc.k === 'call' && inc.name === 'include' && isStr(inc.args[0])) include.set(inc.args[0].parts.join(''), { file: f, prefix: literal(c, f) });
  }
  const prefixOf = (f, depth = 0) => {
    for (const [mod, i] of include) if (depth < 5 && (own(f) === mod || own(f).endsWith(`.${mod}`))) return join(prefixOf(i.file, depth + 1), i.prefix);
    return '/';
  };
  for (const f of urls) {
    const base = prefixOf(f);
    for (const c of pathCalls(f)) {
      if (c.args[1].k === 'call' && c.args[1].name === 'include') continue;
      const view = c.args[1].k === 'call' && c.args[1].name === 'as_view' ? c.args[1].recv : c.args[1];
      const cls = view && cx.classNamed((dotted(view) || '').split('.').pop());
      const verbs = cls ? cls.file.fns.filter(m => m.className === cls.name && verbOf(m.name)) : [];
      if (verbs.length) for (const m of verbs) cx.offer(cls.file, null, { kind: 'http', mechanism: 'http', method: verbOf(m.name), name: join(base, literal(c, f)), owner: m });
      else cx.offer(f, c, { kind: 'http', mechanism: 'http', method: 'ALL', name: join(base, literal(c, f)), handler: view });
    }
    for (const c of f.calls) {
      if (c.name !== 'register' || c.args.length < 2 || !isStr(c.args[0])) continue;
      const p = join(base, cx.env.eval(c.args[0], f, c.at).text);
      for (const [m, x] of [['GET', p], ['POST', p], ['GET', `${p}/:pk`], ['PUT', `${p}/:pk`], ['PATCH', `${p}/:pk`], ['DELETE', `${p}/:pk`]]) cx.offer(f, c, { kind: 'http', mechanism: 'http', method: m, name: x, handler: c.args[1] });
    }
  }
}

// ─── Annotated controllers and declarative clients (Java, Kotlin) ────────────
const SPRING = { GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', DeleteMapping: 'DELETE', PatchMapping: 'PATCH', RequestMapping: null };
const EXCHANGE = { GetExchange: 'GET', PostExchange: 'POST', PutExchange: 'PUT', DeleteExchange: 'DELETE', PatchExchange: 'PATCH', HttpExchange: null };
const BARE = { GET: 'GET', POST: 'POST', PUT: 'PUT', DELETE: 'DELETE', PATCH: 'PATCH', HEAD: 'HEAD' };
const MICRONAUT = { Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE', Patch: 'PATCH' };

function annotated(cx) {
  const context = cx.config.get('server.servlet.context-path') || cx.config.get('spring.webflux.base-path') || cx.config.get('server.servlet.contextPath') || '';
  for (const file of cx.files) {
    if (file.lang !== 'java' && file.lang !== 'kotlin') continue;
    const of = t => file.annos.filter(a => a.target === t);
    const paths = a => { const e = a && (a.kw.value || a.kw.path || a.kw.url || a.args[0]); return e ? cx.env.evalAll(e, file, 0).map(v => v.text) : ['']; };
    for (const cls of file.classes) {
      const annos = of(cls), get = n => annos.find(a => a.name === n);
      const base = get('RequestMapping') || get('Path') || get('HttpExchange') || (get('Controller') && annos.length ? get('Controller') : null);
      const feign = get('FeignClient'), rest = get('RegisterRestClient');
      const methods = file.fns.filter(f => f.className === cls.name && f.start >= cls.node.startIndex && f.end <= cls.node.endIndex);
      for (const f of methods) {
        for (const a of of(f)) {
          const table = a.name in SPRING ? SPRING : (a.name in EXCHANGE ? EXCHANGE : (a.name in BARE ? BARE : (a.name in MICRONAUT && get('Controller') ? MICRONAUT : null)));
          if (!table) continue;
          const line = a.target.node.startPosition.row + 1;
          const at = { node: a.target.node, at: a.target.start, line };
          const methods1 = table[a.name] ? [table[a.name]] : (methodsOf(a.kw.method, cx, file, 0).length ? methodsOf(a.kw.method, cx, file, 0) : (a.kw.method ? [methodName(a.kw.method, cx, file, 0) || 'ALL'] : ['ALL']));
          const sub = table === BARE && !a.args.length ? paths(of(f).find(x => x.name === 'Path')) : paths(a);
          const client = feign || rest || table === EXCHANGE || (table === BARE && (a.args.length || of(f).length) && cls.isInterface && !get('Path'));
          for (const m of methods1) for (const s of sub) for (const b of paths(base)) {
            if (client) {
              const fp = feign ? [feign.kw.url, feign.kw.name || feign.kw.value || feign.args[0], feign.kw.path].map(e => (e ? cx.env.eval(e, file, 0) : null)) : [null, null, null];
              const url = fp[0] && /[^*]/.test(fp[0].text) ? fp[0].text.replace(/^(?!https?:|\*)/, 'http://') : (fp[1] ? `http://${fp[1].text}` : (table === BARE ? '' : '*'));
              cx.use(file, at, { kind: 'http', mechanism: 'http', method: m, target: { text: join(join(url, fp[2] ? fp[2].text : ''), join(b || '/', s)), hints: [cls.name, ...(fp[0] ? fp[0].hints : [])] }, owner: f });
            } else if (table !== BARE || get('Path') || !cls.isInterface) cx.offer(file, at, { kind: 'http', mechanism: 'http', method: m, name: join(join(context || '/', b), s), owner: f });
          }
        }
      }
    }
  }
}

// ─── Requests ────────────────────────────────────────────────────────────────
const CLIENT_NAME = /(axios|https?|client|api|fetch(er)?|\bgot|\bky|superagent|requests?|requestor|rest|gateway|httpx|faraday|httparty|resty|agent|conn(ection)?|session)$/i;
const SURE_CLIENT = /^(axios|got|ky|superagent|requests|httpx|https?|Faraday|HTTParty|RestClient|HTTP|Net\.HTTP|Excon|Typhoeus|resty)$/;
const CLIENT_TYPE = /(HttpService|HttpClient|RestTemplate|RestClient|WebClient|AxiosInstance|OkHttpClient|ClientSession|AsyncClient|Got|KyInstance|TestRestTemplate)/;
const CLIENT_MAKER = /^(create|extend|Client|AsyncClient|Session|ClientSession|new|New|RestTemplate|WebClient|RestClient|build|HttpClient|defaults|instance)$/;
const FETCHERS = /^(fetch|\$fetch|ofetch|axios|got|ky|request|nodeFetch|useFetch|fetchJson|crossFetch)$/;
const BASE_KEYS = ['baseURL', 'baseUrl', 'base_url', 'prefixUrl', 'url', 'BaseURL', 'rootUri', 'root_url', 'site'];
const REST_TEMPLATE = { getForObject: 'GET', getForEntity: 'GET', postForObject: 'POST', postForEntity: 'POST', postForLocation: 'POST', patchForObject: 'PATCH', headForHeaders: 'HEAD' };

// Address a client object was created with, or null
function clientBase(cx, e, file, at, depth = 0) {
  if (!e || depth > 5) return null;
  if (e.k === 'call') {
    if (e.isNew || CLIENT_MAKER.test(e.name) || CLIENT_TYPE.test(e.name)) for (const src of [e.kw, ...e.args.filter(a => a.k === 'obj').map(a => a.props)]) for (const k of BASE_KEYS) if (src[k]) return cx.env.eval(src[k], file, at);
    if (/^(baseUrl|rootUri|baseURL|SetBaseURL|SetHostURL|target|base_url)$/.test(e.name) && e.args[0]) return cx.env.eval(e.args[0], file, at);
    if (/^(create|new|url_for)$/.test(e.name) && isStr(e.args[0])) return cx.env.eval(e.args[0], file, at);
    return e.recv ? clientBase(cx, e.recv, file, at, depth + 1) : null;
  }
  const name = (dotted(e) || '').replace(/^(this|self)\./, '');
  const v = name && cx.env.valueOf(name, file, at);
  if (v && v.k !== 'typed') { const b = clientBase(cx, v, file, at, depth + 1); if (b) return b; }
  // http.baseURL = '...'; client.SetBaseURL('...') on the same variable
  for (const n of [`${name}.defaults.baseURL`, `${name}.baseURL`]) { const d = file.byName.get(n); if (d) return cx.env.eval(d[0].value, file, d[0].at); }
  const set = file.calls.find(c => /^(SetBaseURL|SetHostURL|setBaseUrl)$/.test(c.name) && c.recv && dotted(c.recv) === dotted(e));
  if (set) return cx.env.eval(set.args[0], file, set.at);
  const imp = file.imports.find(i => i.local === name.split('.')[0]);
  const t = imp && cx.resolveModule(file, imp);
  if (t && (t.whole || !name.includes('.'))) { // sdk.orders.delete(id) is a method of the sdk, not a request
    const n = t.whole ? name.split('.').slice(1).join('.') : t.name;
    const d = n && n !== 'default' ? (t.file.byName.get(n) || [])[0] : (t.file.byName.get('module.exports') || [])[0];
    if (d) return clientBase(cx, d.value.k === 'id' ? ((t.file.byName.get(d.value.name) || [])[0] || d).value : d.value, t.file, d.at, depth + 1);
  }
  return null;
}

function isClient(cx, e, file, at) {
  const name = dotted(e);
  if (!name) return !!e && e.k === 'call' && (CLIENT_NAME.test(rootName(e) || '') || isClient(cx, e.recv, file, at));
  if (SURE_CLIENT.test(name)) return true;
  const v = cx.env.valueOf(name.replace(/^(this|self)\./, ''), file, at);
  if (v && v.k === 'typed') return CLIENT_TYPE.test(v.type);
  if (v && v.k === 'call') { const r = rootName(v); if (CLIENT_TYPE.test(v.name) || SURE_CLIENT.test(r || '') || (CLIENT_MAKER.test(v.name) && CLIENT_NAME.test(r || ''))) return true; }
  for (let f = enclosing(file, at); f; f = f.parent) if (f.types[name]) return CLIENT_TYPE.test(f.types[name]);
  if (CLIENT_NAME.test(name.split('.').pop())) return true;
  // any other name counts when the object was created with an address (and not that of a cache or a database)
  const base = clientBase(cx, e, file, at);
  return !!base && !/^(?!https?:)[a-z+]+:\/\//.test(base.text);
}

// class GetOrders extends ApiRequest { GetOrders() { super(Method.GET, "/orders"); } }
function extendsRequest(file, c) {
  if (c.name !== 'super') return false;
  const cls = file.classes.filter(k => k.node.startIndex <= c.at && c.at < k.node.endIndex).pop();
  return !!cls && (cls.supers || []).some(s => /(Request|Call|Command|Endpoint|Resource)$/.test(s.trim().replace(/<[\s\S]*$/, '')));
}

// The start of the path when the request class or one it extends has a method for it, such as `getPathPrefix() { return "/api/v1"; }`
function pathPrefix(cx, file, c) {
  let cls = file.classes.filter(k => k.node.startIndex <= c.at && c.at < k.node.endIndex).pop(), f = file;
  for (let i = 0; cls && i < 5; i++) {
    const fn = f.fns.find(x => x.className === cls.name && /^(get|build)?(path|url|base|api)*(prefix|base(path|url)?)$/i.test(x.name || ''));
    for (const r of fn ? f.returnsOf(fn) : []) { const v = cx.env.eval(r, f, fn.end - 1); if (/^\/|^https?:|^$/.test(v.text)) return v.text.replace(/\/$/, ''); }
    const up = (cls.supers || [])[0] && cx.classNamed(cls.supers[0].trim().replace(/<[\s\S]*$/, ''));
    f = up && up.file; cls = up && f.classes.find(k => k.name === up.name);
  }
  return null;
}

function requests(cx) {
  for (const file of cx.files) {
    for (const c of file.calls) {
      if (c.used) continue;
      const ev = e => cx.env.eval(e, file, c.at);
      const use = (method, target, base) => {
        if (!target) return;
        let { text, hints } = target;
        if (base && !/^(https?:|\*?:?\/\/)/.test(text) && !(text.startsWith('*') && /url|host|base/i.test(hints[0] || ''))) { text = join(base.text, text); hints = [...base.hints, ...hints]; }
        cx.use(file, c, { kind: 'http', mechanism: 'http', method, target: { text, hints } });
        c.used = true;
      };
      const first = c.args[0], opts = c.args.find(a => a && a.k === 'obj');

      // fetch(url, { method }), axios({ url, method }), axios.request({...})
      if ((!c.recv && FETCHERS.test(c.name) && file.lang === 'ts') || (c.recv && /^(request|fetch)$/.test(c.name) && first && (first.k === 'obj' || /window|globalThis/.test(dotted(c.recv) || '')))) {
        if (!first) continue;
        const o = first.k === 'obj' ? first : opts;
        const url = first.k === 'obj' ? first.props.url || first.props.uri : first;
        if (url) use((o && methodName(o.props.method, cx, file, c.at)) || 'GET', ev(url), (o && o.props.baseURL ? ev(o.props.baseURL) : null) || (c.recv ? clientBase(cx, c.recv, file, c.at) : null));
        continue;
      }
      // NewRequest("GET", url), requests.request("GET", url), this.send("POST", "/x")
      const mi = c.args.findIndex(a => a && (isStr(a) || a.k === 'mem') && methodName(a, cx, file, c.at));
      if (mi >= 0 && mi < 2 && c.args[mi + 1] && (/request|send|call|fetch|exchange|execute|invoke|open|do$/i.test(c.name) || extendsRequest(file, c)) && !/Matcher|Mapping|Filter|Handler/.test(c.name)) {
        const t = ev(c.args[mi + 1]);
        if (/\//.test(t.text)) { use(methodName(c.args[mi], cx, file, c.at), c.name === 'super' && t.text.startsWith('/') ? { ...t, text: `${pathPrefix(cx, file, c) ?? '*'}${t.text}` } : t, c.recv ? clientBase(cx, c.recv, file, c.at) : null); continue; }
      }
      if (pick(REST_TEMPLATE, c.name) && first) { use(REST_TEMPLATE[c.name], ev(first), clientBase(cx, c.recv, file, c.at)); continue; }
      if (c.name === 'exchange' && first && c.args[1]) { const m = methodName(c.args[1], cx, file, c.at); if (m) { use(m, ev(first), clientBase(cx, c.recv, file, c.at)); continue; } }
      // builder chains: client.get().uri("/x"), Request.Builder().url("x").post(b), newBuilder().uri(URI.create("x")).GET()
      if (/^(uri|url)$/.test(c.name) && first && c.recv) {
        let verb = null;
        for (let r = c.recv; r && r.k === 'call' && !verb; r = r.recv) verb = r.name === 'method' ? methodName(r.args[0], cx, file, c.at) : (!r.args.length ? verbOf(r.name) : null);
        for (let o = c.outer; o && !verb; o = o.outer) verb = o.name === 'method' ? methodName(o.args[0], cx, file, c.at) : verbOf(o.name);
        const t = first.k === 'fn' ? uriBuilder(cx, file, first) : ev(first);
        if (t && /[/*]/.test(t.text) && (verb || /Builder|request/i.test(rootName(c.recv) || c.recv.name || ''))) use(verb || 'GET', t, clientBase(cx, c.recv, file, c.at));
        continue;
      }
      // JAX-RS client: target(base).path("/x").request().get()
      if (c.name === 'request' && c.recv && c.recv.k === 'call' && c.outer && verbOf(c.outer.name)) {
        let text = '', r = c.recv; const hints = [];
        while (r && r.k === 'call') { if (/^(path|target)$/.test(r.name) && r.args[0]) { const v = ev(r.args[0]); text = text ? join(v.text, text) : v.text; hints.push(...v.hints); if (r.name === 'target') break; } r = r.recv; }
        if (text) { use(verbOf(c.outer.name), { text, hints }, null); c.outer.used = true; continue; }
      }
      // Ruby Net::HTTP
      if (file.lang === 'ruby' && /^Net\.HTTP/.test(dotted(c.recv) || '')) {
        const m = pick({ get: 'GET', get_response: 'GET', post: 'POST', post_form: 'POST' }, c.name) || (c.isNew ? verbOf((dotted(c.recv) || '').split('.').pop()) : null);
        if (m && first) use(m, ev(first), null);
        continue;
      }
      const verb = verbOf(c.name === 'getJSON' ? 'get' : c.name);
      if (!verb || verb === 'ALL' || !c.recv || !first || first.k === 'fn' || first.k === 'obj') continue;
      if (file.lang === 'ruby' && dotted(c.recv) === 'self.class') {
        const base = file.calls.find(x => x.name === 'base_uri');
        if (base) use(verb, ev(first), ev(base.args[0]));
        continue;
      }
      if (!isClient(cx, c.recv, file, c.at)) continue;
      const t = ev(first), base = clientBase(cx, c.recv, file, c.at);
      const sure = base || SURE_CLIENT.test(rootName(c.recv) || '');
      if (/^(https?:|\/|\*\/)/.test(t.text) || (sure && (t.text.includes('/') || base)) || (t.text === '*' && /ur[il]|endpoint|path/i.test(t.hints.join(' ')))) use(verb, t, base);
    }
  }
}

// WebClient: uri(b -> b.path("/x/{id}").build(id))
function uriBuilder(cx, file, fn) {
  const calls = file.calls.filter(c => c.name === 'path' && c.at >= fn.node.startIndex && c.node.endIndex <= fn.node.endIndex);
  return calls.length ? cx.env.eval(calls[0].args[0], file, calls[0].at) : null;
}

function run(cx) {
  cx.isClient = (e, file, at) => { const n = dotted(e) || ''; return SURE_CLIENT.test(n) || !!clientBase(cx, e, file, at); };
  routeCalls(cx, new Routers(cx));
  annotated(cx);
  requests(cx);
}

module.exports = { run, join };
