'use strict';
// Reads a Rails routes file the way Rails does: nesting, namespaces, scopes, concerns, shared options and split files
// (`draw(:api)` loads config/routes/api.rb). Each route is { verb, path, controller, action, node, fp }.
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const literal = n => {
  if (!n) return null;
  if (n.type === 'simple_symbol') return n.text.slice(1);
  if (n.type === 'hash_key_symbol' || n.type === 'bare_symbol' || n.type === 'bare_string') return n.text;
  if (n.type === 'string' || n.type === 'delimited_symbol') return n.text.replace(/^:?["']|["']$/g, '');
  return null;
};
const items = n => (!n ? [] : (/array$/.test(n.type) ? n.namedChildren.map(literal).filter(Boolean) : [literal(n)].filter(Boolean)));
const singular = s => (/(status|alias)es$/.test(s) ? s.slice(0, -2) : s.replace(/ies$/, 'y').replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1'));
const join = (...parts) => `/${parts.filter(Boolean).map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;

// files: [{ fp, root }] of the repo's Ruby files
function railsRoutes(files) {
  const byPath = new Map(files.map(f => [f.fp, f]));
  const routes = [];
  let current = null;
  const stack = new Set();

  function read(call) {
    const args = call.childForFieldName('arguments'), names = [], opts = {};
    const pair = p => {
      const k = p.childForFieldName('key'), v = p.childForFieldName('value');
      if (k && k.type === 'string') { names.push(k); opts.to = opts.to || v; } else if (k && v) opts[(literal(k) || k.text).replace(/[:\s]/g, '')] = v; // 'x' => 'c#a'
    };
    for (const a of args ? args.namedChildren : []) {
      if (a.type === 'pair') pair(a); else if (a.type === 'hash') a.namedChildren.filter(x => x.type === 'pair').forEach(pair); else names.push(a);
    }
    return { method: (call.childForFieldName('method') || {}).text, names, opts, block: call.childForFieldName('block') };
  }
  const push = (call, verb, path, controller, action) => routes.push({ verb, path, controller, action, node: call, fp: current.fp });

  function concernsOf(opts, cx) {
    for (const c of items(opts.concerns)) { const b = cx.concerns.get(c); if (b && !stack.has(b)) { stack.add(b); const was = current; current = b.file; walk(b.block, { ...cx, shared: {} }); current = was; stack.delete(b); } }
  }

  function resource(call, plural, name, own, block, cx) {
    const opts = { ...cx.shared, ...own };
    const seg = opts.path ? literal(opts.path) || '' : name;
    const base = join(cx.path, seg), param = literal(opts.param) || 'id';
    const member = plural ? join(base, `:${param}`) : base;
    const mod = opts.module ? `${cx.mod}${literal(opts.module)}/` : cx.mod;
    const own_ = literal(opts.controller);
    const controller = own_ ? (own_.startsWith('/') ? own_.slice(1) : mod + own_) : `${mod}${name}`;
    let actions = ['index', 'create', 'new', 'edit', 'show', 'update', 'destroy'].filter(a => plural || a !== 'index');
    if (opts.only) actions = actions.filter(a => items(opts.only).includes(a));
    if (opts.except) actions = actions.filter(a => !items(opts.except).includes(a));
    const table = { index: [['GET', base]], create: [['POST', base]], new: [['GET', join(base, 'new')]], edit: [['GET', join(member, 'edit')]], show: [['GET', member]], update: [['PATCH', member], ['PUT', member]], destroy: [['DELETE', member]] };
    for (const a of actions) for (const [verb, path] of table[a]) push(call, verb, path, controller, a);
    const nested = { ...cx, mod, shared: {}, controller, path: plural ? join(base, `:${singular(name)}_${param}`) : base, res: { base, member } };
    if (block) walk(block, nested);
    concernsOf(opts, nested);
  }

  function one(call, cx) {
    const { method, names, opts: own, block } = read(call);
    const first = names[0], opts = { ...cx.shared, ...own };
    if (method === 'namespace' && literal(first)) {
      const n = literal(first);
      const next = { ...cx, path: join(cx.path, own.path ? literal(own.path) || '' : n), mod: own.module && !literal(own.module) ? cx.mod : `${cx.mod}${own.module ? literal(own.module) : n}/`, controller: null, res: null };
      if (block) walk(block, next);
      return;
    }
    if (method === 'scope') {
      const at = own.path ? literal(own.path) : names.map(literal).filter(Boolean).map(s => s).join('/');
      if (block) walk(block, { ...cx, path: at ? join(cx.path, at) : cx.path, mod: own.module ? `${cx.mod}${literal(own.module) || ''}/` : cx.mod, controller: own.controller ? cx.mod + literal(own.controller) : cx.controller });
      return;
    }
    if (method === 'resources' || method === 'resource') { for (const n of names) if (literal(n)) resource(call, method === 'resources', literal(n), own, block, cx); return; }
    if (method === 'concern' && literal(first) && block) { cx.concerns.set(literal(first), { block, file: current }); return; }
    if (method === 'concerns') { concernsOf({ concerns: { type: 'array', namedChildren: names.flatMap(n => (/array$/.test(n.type) ? n.namedChildren : [n])) } }, cx); return; }
    if (method === 'with_options' && block) { walk(block, { ...cx, shared: { ...cx.shared, ...own } }); return; }
    if ((method === 'member' || method === 'collection') && block && cx.res) { walk(block, { ...cx, path: method === 'member' ? cx.res.member : cx.res.base }); return; }
    if (method === 'draw' && !block && literal(first)) {
      const f = byPath.get(`config/routes/${literal(first)}.rb`) || [...byPath.values()].find(x => x.fp.endsWith(`config/routes/${literal(first)}.rb`));
      if (f && !stack.has(f)) { stack.add(f); const was = current; current = f; walk(f.root, cx); current = was; stack.delete(f); }
      return;
    }
    if (method === 'root') { const to = literal(own.to || first); if (to && to.includes('#')) push(call, 'GET', cx.path || '/', cx.mod + to.split('#')[0], to.split('#')[1]); return; }
    const verbs = VERBS.has(method) ? [method] : (method === 'match' ? items(opts.via) : null);
    if (verbs) {
      const to = literal(opts.to), base = cx.res && literal(own.on) ? (literal(own.on) === 'collection' ? cx.res.base : cx.res.member) : cx.path;
      if (opts.to && !to) return;                                  // redirect(...) or a Rack app
      for (const n of names) {
        const p = literal(n);
        if (p === null || /^\/?\*/.test(p)) continue;             // a catch-all says nothing
        const plain = p.replace(/^\/+/, '').replace(/\(.*?\)/g, '');
        let controller = cx.controller, action = literal(opts.action) || plain.split('/').pop().replace(/-/g, '_');
        if (opts.controller) controller = cx.mod + literal(opts.controller);
        if (to) { if (to.includes('#')) { controller = cx.mod + to.split('#')[0]; action = to.split('#')[1]; } else action = to; }
        else if (!controller && /^[\w-]+\/[\w-]+$/.test(plain)) controller = cx.mod + plain.split('/')[0]; // get 'photos/latest'
        if (controller) for (const v of verbs) push(call, v === 'all' ? 'ALL' : v.toUpperCase(), join(base, plain), controller, action);
      }
      return;
    }
    if (block) walk(block, cx); // constraints, devise_scope, authenticate, defaults, ...
  }
  function walk(node, cx) {
    for (const c of node.namedChildren) {
      if (c.type === 'call') one(c, cx);
      else if (c.type === 'identifier' || c.type === 'method' || c.type === 'class' || c.type === 'module') continue;
      else walk(c, cx);
    }
  }

  for (const f of files) {
    if (!/routes/.test(f.fp) && !/routes\.draw/.test(f.root.text.slice(0, 20000))) continue;
    current = f;
    for (const c of f.root.descendantsOfType('call')) {
      const m = c.childForFieldName('method'), r = c.childForFieldName('receiver'), b = c.childForFieldName('block');
      if (m && m.text === 'draw' && b && r && /routes$/.test(r.text)) walk(b, { path: '', mod: '', shared: {}, concerns: new Map(), controller: null, res: null });
    }
  }
  return routes;
}

module.exports = { railsRoutes };
