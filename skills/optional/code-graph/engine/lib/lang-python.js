'use strict';
// Python extraction (tree-sitter-python): functions, methods and top-level code; calls resolved through imports, scopes,
// `self`, annotated or constructed receiver types and inheritance.
const fs = require('node:fs');
const path = require('node:path');
const { dirOf } = require('./registry');
const { Parser, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, STDLIB_MEMBERS, parseSource, cov, rel, nid, collectFiles, calcTags } = require('./common');
const { findField, findReturnType, findMembers, overridesMember, implementationsOf } = require('./typing');
const links = require('./links');

const EXTS = ['.py'];
const EXCLUDE_SUFFIXES = ['_test.py', 'conftest.py', '_pb2.py', '_pb2_grpc.py'];
const TEST_PATH = /(^|\/)(test_[^/]*\.py$|tests?\/)/;
const DECISION = new Set(['if_statement', 'elif_clause', 'for_statement', 'while_statement', 'except_clause', 'case_clause', 'conditional_expression',
  'list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);
// Decorators that hand a function to a framework, a scheduler or a command line.
const ENTRY_DECORATOR = /(^|\.)(route|get|post|put|delete|patch|head|options|websocket|api_route|task|shared_task|command|group|callback|on_event|receiver|event_handler|listener|agent|cron|flow|lambda_handler|exception_handler|errorhandler|middleware|before_request|after_request|field|mutation|subscription)$/;
// Methods a base class calls: they have no caller in the repo.
const FRAMEWORK_METHOD = /^(__\w+__|get|post|put|patch|delete|head|options|handle|dispatch|perform_\w+|get_queryset|get_serializer_class|setUp|tearDown|run|save|clean|forward)$/;
const COLLECTION = new Set(['get', 'set', 'add', 'update', 'pop', 'items', 'keys', 'values', 'append', 'extend', 'remove', 'clear', 'copy', 'read', 'write', 'close', 'format', 'encode', 'decode', 'strip', 'split', 'join', 'replace', 'count', 'index', 'insert', 'sort']);

function complexity(node) {
  let c = 1;
  (function walk(n) { if (DECISION.has(n.type)) c++; for (const k of n.namedChildren) walk(k); })(node);
  return c;
}
function insideConditional(call, boundary) {
  for (let p = call.parent; p && p.id !== boundary.id; p = p.parent) if (DECISION.has(p.type) || p.type === 'else_clause') return true;
  return false;
}
// Optional[Foo], "Foo", pkg.Foo and Foo | None all name Foo
function typeName(n) {
  if (!n) return null;
  let t = n.text.replace(/["'\s]/g, '').replace(/\|None|None\|/g, '');
  const w = /^(?:typing\.)?(?:Optional|Annotated|Type|Awaitable)\[([^,\]]+)/.exec(t);
  if (w) t = w[1];
  t = t.replace(/\[.*$/, '').split('.').pop();
  return /^[A-Z_]\w*$/.test(t) ? t : null;
}

function collect(root, repoName, fp) {
  const decls = [], bindings = new Map(), declByNode = new Map(), classes = new Map(), stars = [], all = [];
  const bind = (name, scope, b) => { if (!bindings.has(name)) bindings.set(name, []); bindings.get(name).push({ start: scope.startIndex, end: scope.endIndex, isClass: !!scope.pyClass, ...b }); };
  function emit(type, name, qn, node, className) {
    const line = node.startPosition.row + 1;
    const d = { id: nid(repoName, fp, qn, line), type, name, qualifiedName: qn, node, line, className, fp };
    decls.push(d); declByNode.set(node.id, d);
    return d;
  }
  function targets(n, scope, value) {
    if (n.type === 'identifier') bind(n.text, scope, { value });
    else if (/pattern|list|tuple/.test(n.type)) for (const c of n.namedChildren) targets(c, scope, null);
  }
  function walk(n, scope, cls) {
    switch (n.type) {
      case 'import_statement': case 'import_from_statement': {
        const mod = n.childForFieldName('module_name');
        if (n.namedChildren.some(c => c.type === 'wildcard_import')) stars.push(mod.text);
        for (const c of n.namedChildren) {
          if (mod && c.id === mod.id) continue;
          const alias = c.type === 'aliased_import' ? c.childForFieldName('alias') : null, nm = c.type === 'aliased_import' ? c.childForFieldName('name') : c;
          if (nm.type !== 'dotted_name') continue;
          if (mod) bind((alias || nm).text, scope, { imp: { module: mod.text, name: nm.text } });
          else if (alias) bind(alias.text, scope, { imp: { module: nm.text, name: null } });
          else bind(nm.text.split('.')[0], scope, { imp: { module: nm.text.split('.')[0], name: null } });
        }
        return;
      }
      case 'function_definition': {
        // @overload only declares a signature; the function that runs follows it
        if (n.parent && n.parent.type === 'decorated_definition' && /@(typing\.|t\.|te\.|typing_extensions\.)?overload\b/.test(n.parent.namedChild(0).text)) return;
        const name = n.childForFieldName('name').text;
        const inClass = cls && n.parent && (n.parent.id === cls.body.id || (n.parent.type === 'decorated_definition' && n.parent.parent.id === cls.body.id));
        const d = emit(inClass ? (name === '__init__' ? 'constructor' : 'method') : 'function', name, inClass ? `${cls.name}.${name}` : name, n, inClass ? cls.name : null);
        if (!inClass) bind(name, scope, { decl: d });
        d.decorators = n.parent && n.parent.type === 'decorated_definition' ? n.parent.namedChildren.filter(c => c.type === 'decorator').map(c => c.text.slice(1).replace(/\(.*$/s, '').trim()) : [];
        d.isStatic = d.decorators.some(x => x === 'staticmethod');
        const ps = n.childForFieldName('parameters');
        d.params = [];
        for (const p of ps ? ps.namedChildren : []) {
          const pn = p.childForFieldName('name') || (p.type === 'identifier' ? p : p.namedChildren.find(c => c.type === 'identifier'));
          if (!pn) continue;
          const type = typeName(p.childForFieldName('type'));
          d.params.push({ name: pn.text, type });
          bind(pn.text, n, { type, param: true, self: inClass && !d.isStatic && d.params.length === 1 ? cls.name : null });
        }
        d.returns = typeName(n.childForFieldName('return_type'));
        for (const c of n.namedChildren) if (c.type !== 'identifier') walk(c, n, inClass ? { name: cls.name, body: cls.body, outer: true } : null);
        return;
      }
      case 'class_definition': {
        const name = n.childForFieldName('name').text, sup = n.childForFieldName('superclasses'), body = n.childForFieldName('body');
        const c = { name, node: n, supers: sup ? sup.namedChildren.filter(x => x.type === 'identifier' || x.type === 'attribute').map(x => x.text.split('.').pop()) : [] };
        classes.set(name, c); all.push(c);
        bind(name, scope, { cls: name });
        for (const x of sup ? sup.namedChildren : []) walk(x, scope, cls);
        for (const x of body.namedChildren) walk(x, n, { name, body });
        return;
      }
      case 'assignment': {
        const l = n.childForFieldName('left'), r = n.childForFieldName('right'), t = typeName(n.childForFieldName('type'));
        if (l.type === 'identifier') bind(l.text, scope, { value: r, type: t }); else targets(l, scope, null);
        break;
      }
      case 'for_statement': case 'for_in_clause': targets(n.childForFieldName('left'), scope, null); break;
      case 'as_pattern': { const t = n.childForFieldName('alias'); if (t) targets(t.namedChild(0) || t, scope, n.namedChild(0)); break; }
      case 'named_expression': targets(n.childForFieldName('name'), scope, n.childForFieldName('value')); break;
      case 'lambda': { const ps = n.childForFieldName('parameters'); for (const p of ps ? ps.namedChildren : []) bind((p.childForFieldName('name') || p).text, n, { param: true }); break; }
      default: break;
    }
    for (const c of n.namedChildren) walk(c, scope, cls);
  }
  for (const c of root.namedChildren) walk(c, root, null);
  return { decls, bindings, declByNode, classes: all, stars };
}

function processPythonRepo(repoName, db, ins) {
  let Python;
  try { Python = require('tree-sitter-python'); } catch { throw new Error('tree-sitter-python is not installed; add it to the metarepo dependencies (see engine/package.json)'); }
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) { process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`); return { nodeCount: 0, edgeCount: 0 }; }
  const files = collectFiles(repoDir, EXTS, EXCLUDE_SUFFIXES).filter(f => !TEST_PATH.test(rel(f, repoDir)));
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (python)`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(Python);
  const cv = cov(repoName);
  const perFile = new Map(), declById = new Map(), byName = new Map();
  const tc = { types: new Map(), byTypeMember: byName, abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  const add = (k, id) => { if (!byName.has(k)) byName.set(k, []); byName.get(k).push(id); };
  let nodeCount = 0, edgeCount = 0;

  for (const abs of files) {
    cv.discovered++;
    let src, tree;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const data = { fp, src, root: tree.rootNode, ...collect(tree.rootNode, repoName, fp) };
    perFile.set(fp, data);
    if (data.decls.length) cv.withNodes++;
    for (const c of data.classes) {
      if (!tc.types.has(c.name)) tc.types.set(c.name, { supers: new Set(), fields: new Map() });
      for (const s of c.supers) tc.types.get(c.name).supers.add(s);
    }
    for (const d of data.decls) {
      declById.set(d.id, d);
      const cls = d.className && data.classes.find(c => c.name === d.className);
      const framework = cls && cls.supers.some(s => !/^(object|ABC|Generic|Protocol|Enum|BaseModel)$/.test(s)) && FRAMEWORK_METHOD.test(d.name);
      const entry = d.decorators.some(x => ENTRY_DECORATOR.test(x)) || /^(lambda_handler|handler)$/.test(d.name) && !d.className ? 1 : 0;
      const tags = calcTags(d.node, fp);
      if (d.decorators.some(x => /abstractmethod$/.test(x))) { tags.push('abstract'); tc.abstractIds.add(d.id); }
      // properties, dunder methods and overridden framework methods are reached without a visible call
      if (framework || /^__\w+__$/.test(d.name) || d.decorators.some(x => /property$|\.setter$/.test(x))) tags.push('implicit');
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, `${d.qualifiedName}()`, `${fp}:${d.line}`, repoName, fp, complexity(d.node), entry, JSON.stringify(tags), null, null);
      nodeCount++;
      add(d.name, d.id);
      if (d.className) {
        add(`${d.className}.${d.name}`, d.id);
        if (d.returns) { tc.retTypes.set(`${d.className}.${d.name}`, d.returns); if (d.decorators.includes('property')) tc.types.get(d.className).fields.set(d.name, d.returns); }
      }
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(6)} nodes`);
  for (const [name, t] of tc.types) for (const s of t.supers) { if (!tc.subs.has(s)) tc.subs.set(s, new Set()); tc.subs.get(s).add(name); }

  // ─── Modules ───────────────────────────────────────────────────────────────
  // Dotted module name -> file. A package may sit below a source root (src/, app/), so the end of the path is enough when unique.
  const bySuffix = new Map();
  for (const fp of perFile.keys()) {
    const parts = fp.replace(/(\/__init__)?\.py$/, '').split('/');
    for (let i = 0; i < parts.length; i++) { const k = parts.slice(i).join('.'); if (!bySuffix.has(k)) bySuffix.set(k, []); bySuffix.get(k).push({ fp, depth: i }); }
  }
  function moduleFile(from, mod) {
    const dots = /^\.*/.exec(mod)[0].length, restName = mod.slice(dots);
    if (dots) {
      let dir = path.posix.dirname(from);
      for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
      const base = path.posix.join(dir, ...restName.split('.').filter(Boolean));
      return [`${base}.py`, `${base}/__init__.py`].find(f => perFile.has(f)) || (restName ? null : (perFile.has(`${dir}/__init__.py`) ? `${dir}/__init__.py` : { dir }));
    }
    const hits = bySuffix.get(mod) || [];
    if (!hits.length) return null;
    const best = Math.min(...hits.map(h => h.depth)), top = hits.filter(h => h.depth === best);
    if (top.length === 1) return top[0].fp;
    // the same module name in several services of one repo: the one sharing the longest path with the importer
    const shared = f => { const a = f.split('/'), b = from.split('/'); let i = 0; while (a[i] === b[i] && i < a.length) i++; return i; };
    const ranked = top.map(h => [shared(h.fp), h.fp]).sort((a, b) => b[0] - a[0]);
    return ranked[0][0] > ranked[1][0] ? ranked[0][1] : null;
  }
  const packages = new Set();
  for (const k of bySuffix.keys()) for (let i = k.indexOf('.'); i > 0; i = k.indexOf('.', i + 1)) packages.add(k.slice(0, i));
  const isPackageDir = mod => packages.has(mod);

  // An expression as { id } | { cls } | { instance } | { ns } | { pkg } | { external } | { local } | null
  function lookup(data, name, at) {
    let best = null;
    for (const b of data.bindings.get(name) || []) {
      if (b.start > at || at >= b.end) continue;
      if (!best || b.end - b.start < best.end - best.start || (b.end - b.start === best.end - best.start && (b.decl || b.cls || (b.type && !best.type)))) best = b;
    }
    return best;
  }
  function exported(fp, name, depth) {
    const data = perFile.get(fp);
    if (!data || depth > 8) return null;
    const b = lookup(data, name, data.root.startIndex);
    if (b) return fromBinding(b, data, depth + 1);
    const sub = moduleFile(fp, `.${name}`);
    if (fp.endsWith('__init__.py') && typeof sub === 'string' && sub !== fp) return { ns: sub };
    for (const s of data.stars) { const f = moduleFile(fp, s); const r = typeof f === 'string' && f !== fp ? exported(f, name, depth + 1) : null; if (r) return r; }
    return null;
  }
  function fromBinding(b, data, depth = 0) {
    if (!b || depth > 8) return null;
    if (b.decl) return { id: b.decl.id, fp: data.fp };
    if (b.cls) return { cls: b.cls, fp: data.fp };
    if (b.self) return { instance: b.self, fp: data.fp };
    if (b.imp) {
      const f = moduleFile(data.fp, b.imp.module);
      if (!b.imp.name) return typeof f === 'string' ? { ns: f } : (isPackageDir(b.imp.module) ? { pkg: b.imp.module } : { external: true });
      if (typeof f === 'string') { const r = exported(f, b.imp.name, depth + 1); if (r) return r; }
      const sub = moduleFile(data.fp, `${b.imp.module}${/\.$/.test(b.imp.module) ? '' : '.'}${b.imp.name}`);
      if (typeof sub === 'string') return { ns: sub };
      return f || isPackageDir(b.imp.module) ? { local: true } : { external: true };
    }
    if (b.type) return tc.types.has(b.type) ? { instance: b.type, fp: data.fp } : { external: true };
    if (b.value) return value(b.value, data, depth + 1) || { local: true };
    return { local: true };
  }
  function member(v, name, depth = 0) {
    if (!v || v.external) return v;
    if (v.ns) return exported(v.ns, name, depth + 1);
    if (v.pkg) { const f = moduleFile('', `${v.pkg}.${name}`); return typeof f === 'string' ? { ns: f } : (isPackageDir(`${v.pkg}.${name}`) ? { pkg: `${v.pkg}.${name}` } : null); }
    const type = v.cls || v.instance;
    if (!type) return null;
    let ids = findMembers(type, name, tc);
    if (ids && ids.length > 1 && v.fp) { const own = ids.filter(id => declById.get(id).fp === v.fp); if (own.length) ids = own; }
    if (ids && ids.length) return { id: ids[0], ids, fp: declById.get(ids[0]).fp };
    const ft = findField(type, name, tc);
    return ft ? (tc.types.has(ft) ? { instance: ft } : { external: true }) : null;
  }
  function value(n, data, depth = 0) {
    if (!n || depth > 8) return null;
    switch (n.type) {
      case 'identifier': { const b = lookup(data, n.text, n.startIndex); return b ? fromBinding(b, data, depth + 1) : null; }
      case 'attribute': return member(value(n.childForFieldName('object'), data, depth + 1), n.childForFieldName('attribute').text, depth + 1);
      case 'parenthesized_expression': case 'await': return value(n.namedChild(0), data, depth + 1);
      case 'call': {
        const f = n.childForFieldName('function');
        if (f.type === 'identifier' && f.text === 'super') { const c = classAround(n, data); return c ? { parentOf: c } : null; }
        const v = value(f, data, depth + 1);
        if (!v || v.external) return v;
        if (v.cls) return { instance: v.cls, fp: v.fp };
        const d = v.id && declById.get(v.id), rt = d ? d.returns || (d.className ? findReturnType(d.className, d.name, tc) : null) : null;
        return rt ? (tc.types.has(rt) ? { instance: rt } : { external: true }) : null;
      }
      case 'string': case 'list': case 'dictionary': case 'tuple': case 'set': case 'integer': case 'concatenated_string': case 'list_comprehension': case 'dictionary_comprehension': return { external: true };
      default: return null;
    }
  }
  function classAround(n, data) { for (let p = n.parent; p; p = p.parent) if (p.type === 'class_definition') return data.classes.find(c => c.node.id === p.id) || null; return null; }

  // self.x = Foo(), self.x = param with an annotation, self.x: Foo
  for (const data of perFile.values()) for (const c of data.classes) {
    const fields = tc.types.get(c.name).fields;
    (function walk(n) {
      if (n.type === 'assignment') {
        const l = n.childForFieldName('left');
        const name = l.type === 'attribute' && l.childForFieldName('object').text === 'self' ? l.childForFieldName('attribute').text : (l.type === 'identifier' && n.childForFieldName('type') && n.parent.parent.id === c.node.childForFieldName('body').id ? l.text : null);
        if (name && !fields.has(name)) {
          const t = typeName(n.childForFieldName('type'));
          const v = t ? null : value(n.childForFieldName('right'), data);
          if (t) fields.set(name, t); else if (v && v.instance) fields.set(name, v.instance);
        }
      }
      for (const k of n.namedChildren) walk(k);
    })(c.node);
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────
  const referenced = new Set();
  for (const data of perFile.values()) {
    const { fp } = data;
    let moduleDecl = null;
    data.moduleNode = () => {
      if (!moduleDecl) {
        moduleDecl = { id: nid(repoName, fp, '(module)', 1), node: data.root };
        const entry = /^#!|^if\s+__name__\s*==/m.test(data.src) || /(^|\/)(manage|wsgi|asgi|__main__)\.py$/.test(fp) ? 1 : 0;
        ins.node.run(moduleDecl.id, 'module', path.posix.basename(fp), fp, fp, `${fp}:1`, repoName, fp, 1, entry, '[]', null, null);
      }
      return moduleDecl;
    };
    function target(f) {
      const label = r => (r.fp === fp ? 'same-file' : 'import');
      if (f.type === 'identifier') {
        const v = value(f, data);
        if (!v) return { reason: data.stars.length && byName.has(f.text) ? REASON_TYPE_ALIAS : REASON_EXTERNAL };
        if (v.id) return { ids: [v.id], how: label(v) };
        if (v.cls) {
          const ids = findMembers(v.cls, '__init__', tc);
          if (!ids) return { skip: true };              // a class without __init__: nothing of the repo runs
          const own = ids.filter(id => declById.get(id).fp === v.fp);
          return { ids: [(own.length ? own : ids)[0]], how: label(v) };
        }
        return { reason: v.external ? REASON_EXTERNAL : REASON_DYNAMIC };
      }
      if (f.type !== 'attribute') return { reason: REASON_DYNAMIC };
      const name = f.childForFieldName('attribute').text, v = value(f.childForFieldName('object'), data);
      if (v && v.parentOf) {
        for (const s of v.parentOf.supers) { const ids = findMembers(s, name, tc); if (ids) return { ids: ids.slice(0, 1), how: 'receiver-type' }; }
        return { reason: REASON_EXTERNAL };
      }
      if (v && !v.local) {
        const r = member(v, name);
        if (r && r.id) {
          const typed = v.cls || v.instance;
          const ids = [r.id];
          if (typed && tc.abstractIds.has(r.id)) return { ids: [...ids, ...implementationsOf(typed, name, tc)], how: 'implementation' };
          return { ids, how: typed ? 'receiver-type' : label(r) };
        }
        if (r && r.cls) { const ids = findMembers(r.cls, '__init__', tc); return ids ? { ids: ids.slice(0, 1), how: label(r) } : { skip: true }; }
        if (v.external || (r && r.external)) return { reason: REASON_EXTERNAL };
        if (v.instance || v.cls) return { reason: [...(tc.types.get(v.instance || v.cls) || { supers: [] }).supers].some(s => !tc.types.has(s)) ? REASON_EXTERNAL : REASON_TYPE_ALIAS };
      }
      if (COLLECTION.has(name) || STDLIB_MEMBERS.has(name)) return { reason: byName.has(name) ? REASON_TYPE_ALIAS : REASON_EXTERNAL };
      const c = (byName.get(name) || []).filter(id => declById.get(id).className);
      return c.length === 1 ? { ids: c, how: 'unique-member-name' } : { reason: REASON_TYPE_ALIAS, cands: c.length > 1 ? c : null };
    }
    (function walk(n, cur) {
      const own = data.declByNode.get(n.id);
      if (own) cur = own;
      if (n.type === 'import_statement' || n.type === 'import_from_statement') return;
      if (n.type === 'call') {
        const f = n.childForFieldName('function'), r = target(f);
        if (!r.skip) {
          const from = cur || data.moduleNode(), site = `${fp}:${n.startPosition.row + 1}`;
          if (r.ids) for (const id of new Set(r.ids)) {
            ins.edge.run(from.id, id, site, repoName, repoName, 0, n.parent.type === 'await' ? 1 : 0, insideConditional(n, from.node) ? 1 : 0, r.how === 'unique-member-name' ? 1 : 0, r.how);
            edgeCount++;
          } else ins.unres.run(from.id, f.text.length > 78 ? `…${f.text.slice(-77)}` : f.text, site, r.reason, repoName, r.cands);
        }
      } else if ((n.type === 'identifier' || n.type === 'attribute') && n.parent && !(n.parent.type === 'call' && n.parent.childForFieldName('function').id === n.id) && !/^(function_definition|class_definition|parameters|attribute|keyword_argument|type)$/.test(n.parent.type)) {
        const v = value(n, data);
        if (v && v.id) referenced.add(v.id);
      } else if (n.type === 'keyword_argument') {
        const v = value(n.childForFieldName('value'), data);
        if (v && v.id) referenced.add(v.id);
      }
      for (const c of n.namedChildren) walk(c, cur);
    })(data.root, null);
  }
  for (const d of declById.values()) if (d.className && overridesMember(d.className, d.name, tc)) referenced.add(d.id);
  const get = db.prepare('SELECT tags FROM nodes WHERE id = ?'), set = db.prepare('UPDATE nodes SET tags = ? WHERE id = ?');
  for (const id of referenced) { const r = get.get(id); if (r) set.run(JSON.stringify([...JSON.parse(r.tags), 'referenced']), id); }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  links.scan({ lang: 'python', repoName, db, ins, files: [...perFile.values()],
    resolveModule: (fp, spec, name) => {
      const sub = name && name !== '*' ? moduleFile(fp, `${spec}${/\.$/.test(spec) ? '' : '.'}${name}`) : null;
      if (typeof sub === 'string') return { fp: sub, whole: true };
      const f = moduleFile(fp, spec);
      return typeof f === 'string' ? { fp: f } : null;
    } });
  return { nodeCount, edgeCount };
}

module.exports = { id: 'python', EXTS, EXCLUDE_SUFFIXES, process: processPythonRepo };
