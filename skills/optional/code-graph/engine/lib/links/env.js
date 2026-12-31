'use strict';
// Reads the text of a string expression as far as it is written down: constants of the file and the repo, configuration,
// and the usual ways to build a string. What is only known at runtime becomes `*`, and the names met on the way are kept as
// hints ("ORDERS_URL"), because they often say which service is meant.
const ENV_READERS = new Set(['getenv', 'Getenv', 'LookupEnv', 'getProperty', 'env', 'config', 'require', 'getOrThrow', 'fetch', 'get', 'GetString', 'getString', 'property', 'getRequiredProperty', 'mustGetenv', 'getEnv', 'GetEnv']);
const PASS_THROUGH = new Set(['URI', 'URL', 'create', 'parse', 'toString', 'String', 'str', 'valueOf', 'fromUriString', 'fromHttpUrl', 'toUriString', 'build', 'expand', 'encode', 'newURI', 'from', 'asList', 'List', 'of', 'singletonList', 'listOf', 'Url', 'trim', 'strip', 'toURL', 'freeze', 'to_s', 'baseUrl', 'format', 'Sprintf', 'URLWithString', 'fileURLWithPath', 'URLRequest', 'URLComponents', 'componentsWithString', 'absoluteString', 'NewStringPtr', 'StringPtr', 'Ptr']);
const FORMATTERS = new Set(['stringWithFormat', 'initWithFormat', 'format', 'Sprintf', 'sprintf', 'formatted']);

const dotted = e => {
  if (!e) return null;
  if (e.k === 'id') return e.name;
  if (e.k === 'mem') { const o = dotted(e.obj); return o ? `${o}.${e.name}` : null; }
  return null;
};
const rootName = e => { while (e) { if (e.k === 'id') return e.name; e = e.k === 'mem' ? e.obj : (e.k === 'call' ? e.recv : null); } return null; };

class Env {
  constructor(config, springStyle) {
    this.config = config;
    this.springStyle = springStyle;  // `${key}` inside a plain string is a configuration placeholder
    this.fnsByName = new Map();
    this.repoConsts = new Map();     // dotted name and last segment -> [{ expr, file }]
  }
  // Top-level and class-level names are visible from other files; `cls.NAME` too.
  addFile(file) {
    file.byName = new Map();
    for (const fn of file.fns) if (fn.name) { if (!this.fnsByName.has(fn.name)) this.fnsByName.set(fn.name, []); this.fnsByName.get(fn.name).push({ fn, file }); }
    for (const a of file.assigns) {
      a.scope = enclosing(file, a.at);
      const put = k => { if (!file.byName.has(k)) file.byName.set(k, []); file.byName.get(k).push(a); };
      put(a.name);
      if (!a.scope) for (const [k, v] of flat(a.name, a.value)) {
        if (k !== a.name) file.byName.set(k, [{ ...a, name: k, value: v }]);
        this.repoConst(k, v, file); if (a.cls) this.repoConst(`${a.cls}.${k}`, v, file);
      }
    }
  }
  repoConst(name, expr, file) {
    if (expr.k !== 'str' && expr.k !== 'or' && expr.k !== 'call' && expr.k !== 'mem') return;
    const keys = new Set([name, name.split('.').pop()]);
    for (const k of keys) { if (!this.repoConsts.has(k)) this.repoConsts.set(k, []); this.repoConsts.get(k).push({ expr, file }); }
  }
  // The one function of that name, in the file or else in the repo
  helper(name, file) {
    if (!name || name.length < 4) return null;
    const here = file.fns.filter(f => f.name === name);
    if (here.length) return here.length === 1 ? { fn: here[0], file } : null;
    const all = this.fnsByName.get(name) || [];
    return all.length === 1 ? all[0] : null;
  }
  // The value a name has at a position: the last assignment before it in the same function, else one outside any function.
  valueOf(name, file, at) {
    const list = (file.byName.get(name) || []).filter(a => !(a.at < at && at < a.end)); // `url = url + "/x"` reads the earlier url
    const scope = enclosing(file, at);
    let best = null;
    for (let s = scope; s; s = s.parent) { for (const a of list) if (a.scope === s && a.at <= at) best = a; if (best) return best.value; if (s.params.includes(name)) return null; }
    const outer = list.filter(a => !a.scope);
    if (outer.length) return outer[outer.length - 1].value;
    const inClass = list.filter(a => a.cls);
    return inClass.length ? inClass[0].value : null;
  }
  // -> { text, hints } where unknown parts are `*`
  eval(e, file, at, depth = 0) {
    const star = (...hints) => ({ text: '*', hints: hints.filter(Boolean) });
    if (depth === 0) this.steps = 0;
    if (!e || depth > 8 || ++this.steps > 4000) return star();
    switch (e.k) {
      case 'str': {
        let text = ''; const hints = [];
        for (const p of e.parts) {
          if (typeof p === 'string') text += this.springStyle ? this.config.expand(p) : p;
          else { const v = this.eval(p, file, at, depth + 1); text += v.text; hints.push(...v.hints); }
        }
        text = text.replace(/\u0001([^\u0001]*)\u0001/g, (_, k) => { hints.push(k); return '*'; });
        return { text: text.replace(/\*{2,}/g, '*'), hints };
      }
      case 'or': { const hints = []; for (const x of e.items) { const v = this.eval(x, file, at, depth + 1); if (!/^\**$/.test(v.text)) return { text: v.text, hints: [...hints, ...v.hints] }; hints.push(...v.hints); } return star(...hints); }
      case 'id': case 'mem': {
        if (e.k === 'mem' && /^(rawValue|absoluteString|absoluteURL)$/.test(e.name)) return this.eval(e.obj, file, at, depth + 1);
        const name = dotted(e);
        if (!name) return e.k === 'mem' && e.obj.k === 'call' && /^(url|uri|href)$/i.test(e.name) ? this.eval(e.obj, file, at, depth + 1) : star(e.name);
        const short = name.replace(/^(this|self|cls|@)\.?/, '');
        const envName = /^(process\.env|import\.meta\.env|os\.environ|ENV|Bun\.env)\.(.+)$/.exec(name);
        if (envName) { const v = this.config.get(envName[2]); return v ? { text: v.replace(/\u0001[^\u0001]*\u0001/g, '*'), hints: [envName[2]] } : star(envName[2]); }
        const local = this.valueOf(short, file, at);
        if (local && local.k !== 'typed') { const v = this.eval(local, file, local.at || at, depth + 1); return { text: v.text, hints: [short, ...v.hints] }; }
        const last = short.split('.').pop();
        for (let s = enclosing(file, at); s; s = s.parent) if (s.params.includes(short)) return star(last); // a parameter, whatever else has that name
        for (const key of short === last ? [short] : [short, last]) {
          const found = this.repoConsts.get(key);
          if (!found) continue;
          const vals = new Map();
          for (const f of found.slice(0, 20)) { const v = this.eval(f.expr, f.file, Infinity, depth + 1); if (!/^\**$/.test(v.text)) vals.set(v.text, v); }
          if (vals.size === 1) { const v = [...vals.values()][0]; return { text: v.text, hints: [last, ...v.hints] }; }
          if (vals.size > 1) return star(last);
        }
        return star(last);
      }
      case 'call': {
        if (FORMATTERS.has(e.name)) {
          const own = e.recv && e.recv.k === 'str';
          const args = own ? e.args : e.args.slice(1);
          const f = this.eval(own ? e.recv : e.args[0], file, at, depth + 1);
          if (/^\**$/.test(f.text)) return f;
          let i = 0; const hints = [...f.hints];
          const next = () => { const a = args[i++]; if (!a) return '*'; const v = this.eval(a, file, at, depth + 1); hints.push(...v.hints); return v.text; };
          const text = f.text.replace(/%(?:\d+\$)?[-+0-9.]*(?:ll?)?[sdvfiqxtu@]|\{\w*\}/g, m => { const nm = /^\{(\w+)\}$/.exec(m); if (nm && !/^\d+$/.test(nm[1])) { const v = e.kw[nm[1]]; if (!v) return e.name === 'format' && own ? '*' : m; const r = this.eval(v, file, at, depth + 1); hints.push(...r.hints); return r.text; } return next(); });
          return { text: text.replace(/\*{2,}/g, '*'), hints };
        }
        if (/^(urljoin|JoinPath|join|resolve)$/.test(e.name) && e.args.length > 1) {
          const vs = e.args.map(a => this.eval(a, file, at, depth + 1));
          return { text: vs.map(v => v.text.replace(/\/+$/, '')).reduce((l, r) => `${l}/${r.replace(/^\/+/, '')}`), hints: vs.flatMap(v => v.hints) };
        }
        if (e.recv && /^(appendingPathComponent|appending|appendingPathExtension|URLByAppendingPathComponent|stringByAppendingPathComponent|stringByAppendingString)$/.test(e.name) && e.args[0]) {
          const b = this.eval(e.recv, file, at, depth + 1), p = this.eval(e.args[0], file, at, depth + 1);
          if (e.kw.queryItems) return b;
          if (e.kw.components) for (const x of e.args.slice(1)) { const more = this.eval(x, file, at, depth + 1); p.text += `/${more.text}`; p.hints.push(...more.hints); }
          return { text: e.name === 'stringByAppendingString' ? b.text + p.text : `${b.text.replace(/\/+$/, '')}/${p.text.replace(/^\/+/, '')}`, hints: [...b.hints, ...p.hints] };
        }
        if (e.name === 'String' && e.kw.format) return this.eval({ ...e, name: 'format', recv: e.kw.format, args: e.args.slice(1) }, file, at, depth + 1);
        if (e.name === 'init' && e.kw.string) return this.eval(e.kw.string, file, at, depth + 1);                         // .init(string: "...")
        const relative = e.kw.relativeTo || e.kw.relativeToURL;
        if (relative) { const p = this.eval(e.args[0], file, at, depth + 1), b = this.eval(relative, file, at, depth + 1); return { text: `${b.text.replace(/\/+$/, '')}/${p.text.replace(/^\/+/, '')}`, hints: [...b.hints, ...p.hints] }; }
        if (e.isNew && e.name === 'URL' && e.args.length > 1) { const p = this.eval(e.args[0], file, at, depth + 1), b = this.eval(e.args[1], file, at, depth + 1); return { text: b.text.replace(/\/+$/, '') + (p.text.startsWith('/') ? '' : '/') + p.text, hints: [...b.hints, ...p.hints] }; }
        if (ENV_READERS.has(e.name) && e.args[0] && e.args[0].k === 'str' && /^[\w.-]+$/.test(String(e.args[0].parts[0]))) {
          const key = String(e.args[0].parts[0]), v = this.config.get(key);
          if (v) return { text: v.replace(/\u0001[^\u0001]*\u0001/g, '*'), hints: [key] };
          const d = e.args[1] || e.kw.default;
          if (d && d.k !== 'fn') { const r = this.eval(d, file, at, depth + 1); return { text: r.text, hints: [key, ...r.hints] }; }
          return star(key);
        }
        if (PASS_THROUGH.has(e.name)) { const v = this.eval(e.args[0] || e.recv, file, at, depth + 1); return v; }
        if (e.recv && (/^(trimEnd|replace|rstrip|lstrip|removesuffix|concat|toLowerCase|orElse|or|as_deref|unwrap)$/.test(e.name))) return this.eval(e.recv, file, at, depth + 1);
        const f = this.helper(e.name, file);
        if (f) {
          const hints = [];
          for (const r of f.file.returnsOf(f.fn)) { const v = this.eval(r, f.file, f.fn.end - 1, depth + 2); if (!/^\**$/.test(v.text)) return { text: v.text, hints: [...v.hints, ...hints] }; hints.push(...v.hints); }
          return star(...hints, e.name);
        }
        return star(e.name);
      }
      case 'arr': return e.items.length === 1 ? this.eval(e.items[0], file, at, depth + 1) : star();
      default: return star();
    }
  }
  // Every value of a list, or the one value
  evalAll(e, file, at) {
    if (!e) return [];
    if (e.k === 'arr') return e.items.flatMap(x => this.evalAll(x, file, at));
    if (e.k === 'call' && /^(of|asList|listOf|singletonList|singleton|setOf|arrayOf)$/.test(e.name)) return e.args.flatMap(x => this.evalAll(x, file, at));
    if (e.k === 'id' || e.k === 'mem') { const v = this.valueOf((dotted(e) || '').replace(/^(this|self)\./, ''), file, at); if (v && v.k === 'arr') return this.evalAll(v, file, at); }
    const v = this.eval(e, file, at);
    // a comma-separated list is common in Spring configuration
    return v.text.includes(',') && !v.text.includes('/') ? v.text.split(',').map(t => ({ text: t.trim(), hints: v.hints })) : [v];
  }
}

function flat(name, value, depth = 0) {
  const out = [[name, value]];
  if (value.k === 'obj' && depth < 4) for (const [k, v] of Object.entries(value.props)) out.push(...flat(`${name}.${k}`, v, depth + 1));
  return out;
}

// Innermost function around a position. Functions get a `parent` link the first time a file is asked.
function enclosing(file, at) {
  if (!file.fnTree) {
    file.fnTree = [...file.fns].sort((a, b) => a.start - b.start || b.end - a.end);
    const stack = [];
    for (const f of file.fnTree) { while (stack.length && stack[stack.length - 1].end < f.end) stack.pop(); f.parent = stack[stack.length - 1] || null; stack.push(f); }
  }
  let best = null;
  for (const f of file.fnTree) { if (f.start > at) break; if (at < f.end) best = f; }
  return best;
}

module.exports = { Env, dotted, rootName, enclosing };
