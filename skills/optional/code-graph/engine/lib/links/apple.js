'use strict';
// Requests of iOS and macOS code: URLSession, Alamofire, AFNetworking, and the request types that most apps write themselves
// (Moya's TargetType and look-alikes: a type with a `path` and a `method`).
const { dotted, enclosing } = require('./env');
const { join } = require('./http');

const VERB = /^(get|post|put|patch|delete|head)$/i;
const PATH = /^(path|endpoint|urlPath|route|uri|resourcePath|relativePath|url)$/;
const METHOD = /^(method|httpMethod|requestMethod|verb)$/;
const REQUEST_TYPE = /(Target|Request|Endpoint|Route|Router|Resource|API|Api)(Type|Protocol|Convertible)?$/;
const hasWord = t => t.split('/').some(s => /[a-z]{2}/i.test(s));

function run(cx) {
  const read = (e, file, at) => cx.env.eval(e, file, at);
  const verbIn = (e, file, at) => {
    if (!e) return null;
    const m = /(?:^|\.)(get|post|put|patch|delete|head)$/i.exec((dotted(e) || read(e, file, at).text).replace(/\.rawValue$/, ''));
    return m ? m[1].toUpperCase() : null;
  };
  const use = (file, at, method, target, owner) => cx.use(file, at, { kind: 'http', mechanism: 'http', method, target, owner });

  requestTypes(cx, { read, verbIn, use, join });

  for (const file of cx.files) {
    for (const c of file.calls) {
      if (c.used) continue;
      const first = c.args[0];
      // A value that was built as a request elsewhere is counted there.
      const isRequest = e => { const v = e && dotted(e) && cx.env.valueOf(dotted(e).replace(/^self\./, ''), file, c.at); const t = v && v.k === 'typed' ? v.type : (v && v.k === 'call' ? v.name : typeOfParam(file, c.at, dotted(e))); return /Request/.test(t || ''); };

      // URLRequest(url: x); request.httpMethod = "POST"   |   [NSMutableURLRequest requestWithURL:x]
      if ((c.name === 'URLRequest' && c.kw.url) || (/^(requestWithURL|initWithURL)$/.test(c.name) && first && /URLRequest/.test(receiver(c)))) {
        const target = read(c.kw.url || first, file, c.at);
        use(file, c, methodSetOn(file, c, verbIn) || 'GET', target);
        c.used = true; continue;
      }
      const kwPath = Object.keys(c.kw).find(k => PATH.test(k)), kwMethod = Object.keys(c.kw).find(k => METHOD.test(k));
      // AF.request(url, method: .post), Endpoint(path: "/x", method: .get), manager.upload(..., to: url, method: .put)
      const place = kwPath ? c.kw[kwPath] : (c.kw.to || first);
      if (place && !isRequest(place) && ((/^(request|download|upload|streamRequest|dataRequest)$/.test(c.name) && c.recv) || (kwMethod && kwPath) || (kwPath && c.isNew && REQUEST_TYPE.test(c.name)))) {
        const t = read(place, file, c.at);
        if (hasWord(t.text) && /\//.test(t.text)) { use(file, c, verbIn(c.kw[kwMethod], file, c.at) || 'GET', based(cx, file, c, t, join)); c.used = true; continue; }
      }
      // session.data(from: url), session.dataTask(with: url), [session dataTaskWithURL:url]
      if ((/^(data|dataTask|download|downloadTask|dataTaskPublisher|bytes)$/.test(c.name) && c.recv && (c.kw.from || c.kw.with || c.kw.for)) || /^(dataTaskWithURL|downloadTaskWithURL)$/.test(c.name)) {
        const e = c.kw.from || c.kw.with || c.kw.for || first;
        const t = e && !isRequest(e) ? read(e, file, c.at) : null;
        if (t && hasWord(t.text)) { use(file, c, 'GET', t); c.used = true; }
        continue;
      }
      // client.get("/x"), API.post(url: x), [manager GET:@"/x" parameters:nil]
      if (VERB.test(c.name) && c.recv && first) {
        const t = read(kwPath ? c.kw[kwPath] : first, file, c.at);
        const sure = kwPath || c.name === c.name.toUpperCase();
        if (hasWord(t.text) && (/^(https?:|\/|\*:?\/)/.test(t.text) || (sure && /\//.test(t.text)) || c.name === c.name.toUpperCase())) { use(file, c, c.name.toUpperCase(), based(cx, file, c, t, join)); c.used = true; }
      }
    }
  }
}

// A path without a host belongs to an address that is set elsewhere.
function based(cx, file, c, t, join) {
  if (/^(https?:|\*|\/)/.test(t.text)) return t;
  return { text: join('*', t.text), hints: t.hints };
}
const receiver = c => { let r = c.recv; while (r && r.k === 'call') r = r.recv; return dotted(r) || ''; };
function typeOfParam(file, at, name) { for (let f = enclosing(file, at); f; f = f.parent) if (name && f.types[name]) return f.types[name]; return null; }

// The method given to a request after it was created, on the same variable in the same function
function methodSetOn(file, call, verbIn) {
  const a = file.assigns.find(x => x.value === call);
  if (!a) return null;
  const scope = enclosing(file, call.at);
  const same = at => at > call.at && enclosing(file, at) === scope;
  const set = file.assigns.find(x => same(x.at) && x.name.toLowerCase() === `${a.name}.httpmethod`.toLowerCase());
  if (set) return verbIn(set.value, file, set.at) || 'ALL';
  const msg = file.calls.find(x => x.name === 'setHTTPMethod' && same(x.at) && dotted(x.recv) === a.name);
  return msg ? verbIn(msg.args[0], file, msg.at) || 'ALL' : null;
}

// Types that describe a request: one request for each `case` of `path`, with the method and base address of the same case
function requestTypes(cx, { read, verbIn, use, join }) {
  const types = new Map();
  for (const file of cx.files) for (const p of file.props) {
    if (!types.has(p.cls)) types.set(p.cls, { props: new Map(), supers: [] });
    const t = types.get(p.cls);
    if (!t.props.has(p.name) || p.values.length) t.props.set(p.name, { ...p, file });
  }
  for (const file of cx.files) for (const c of file.classes) if (types.has(c.name) && !c.isInterface) types.get(c.name).supers.push(...c.supers);
  // client.get(endpoint: Timelines.home) says which method the case `home` of Timelines is sent with
  const sentWith = new Map();
  for (const file of cx.files) for (const c of file.calls) {
    if (!VERB.test(c.name) || !c.recv) continue;
    for (const a of c.args) {
      const type = a.k === 'call' ? dotted(a.recv) : (a.k === 'mem' ? dotted(a.obj) : null);
      if (!type) continue;
      const key = `${type.split('.').pop()}.${a.name}`;
      if (!sentWith.has(key)) sentWith.set(key, new Set());
      sentWith.get(key).add(c.name.toUpperCase());
    }
  }
  for (const [name, t] of types) {
    // return (.GET, "/v1/orders", params)
    for (const p of t.props.values()) for (const v of p.values) {
      if (v.value.k !== 'arr') continue;
      const m = v.value.items.map(x => (x.k === 'id' || x.k === 'mem' ? verbIn(x, p.file, v.node.startIndex) : null)).find(Boolean), s = v.value.items.find(x => x.k === 'str');
      const target = m && s ? read(s, p.file, v.node.startIndex) : null;
      if (target && /^(\/|https?:)/.test(target.text) && hasWord(target.text)) use(p.file, { at: v.node.startIndex, line: v.node.startPosition.row + 1, node: v.node }, m, target);
    }
    const by = re => [...t.props.entries()].filter(([k, p]) => re.test(k) && p.values.length).map(x => x[1])[0];
    const path = by(/^(path|endpoint|urlPath|route|resourcePath|relativePath|endpointPath)$/), method = by(METHOD), base = by(/^(baseURL|baseUrl|host|basePath|baseURLString)$/);
    if (!path || !(method || t.supers.some(s => REQUEST_TYPE.test(s)))) continue;
    const forCase = (prop, name) => prop && (prop.values.find(v => v.cases && name && v.cases.includes(name)) || prop.values.find(v => !v.cases) || (prop.values.length === 1 ? prop.values[0] : null) || prop.values.find(v => v.cases && v.cases.includes('default')));
    for (const v of path.values) {
      const text = read(v.value, path.file, v.node.startIndex);
      if (!hasWord(text.text) || /\s/.test(text.text)) continue;
      const at = { at: v.node.startIndex, line: v.node.startPosition.row + 1, node: v.node };
      const methods = new Set((v.cases || [null]).map(n => { const m = forCase(method, n); return m ? verbIn(m.value, method.file, m.node.startIndex) || 'ALL' : null; }));
      if (methods.delete(null)) { const known = (v.cases || []).flatMap(n => [...(sentWith.get(`${name}.${n}`) || [])]); for (const m of known.length ? known : [method || !sentWith.size ? 'GET' : 'ALL']) methods.add(m); }
      const b = forCase(base, (v.cases || [])[0]), root = b ? read(b.value, base.file, b.node.startIndex) : { text: '*', hints: [] };
      const target = /^https?:/.test(text.text) ? text : { text: join(root.text, text.text), hints: [...root.hints, ...text.hints] };
      for (const m of methods) use(path.file, at, m, target);
    }
  }
}

module.exports = { run };
