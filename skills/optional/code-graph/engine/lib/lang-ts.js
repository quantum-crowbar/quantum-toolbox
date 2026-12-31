'use strict';
// TypeScript / JavaScript extraction (tree-sitter-typescript): functions, methods, arrow functions, NestJS and typera routes.
const TS = require('tree-sitter-typescript').typescript;
const TSX = require('tree-sitter-typescript').tsx;
const path = require('node:path');
const fs = require('node:fs');
const { Parser, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, classifyMemberReason, STDLIB_MEMBERS, parseSource, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags, firstChildOfType } = require('./common');
const { findField, findReturnType, findMembers, implementationsOf } = require('./typing');
const { SOURCE_EXTS, createResolver } = require('./ts-modules');
const { dirOf } = require('./registry');
const cgConfig = require('./config');

const TS_EXCLUDE_SUFFIXES = [
  '.d.ts', '.test.ts', '.spec.ts', '.stories.ts',
  '.test.tsx', '.spec.tsx', '.stories.tsx', '.test.js', '.spec.js', '.stories.js', '.test.jsx', '.spec.jsx', '.stories.jsx',
  '.d.mts', '.d.cts', '.test.mjs', '.spec.mjs', '.test.cjs', '.spec.cjs', '.test.mts', '.spec.mts',
];

// NestJS method decorators that indicate HTTP/event entry points
const ENTRY_DECORATORS = new Set([
  'Get', 'Post', 'Put', 'Delete', 'Patch', 'Head', 'Options', 'All',
  'MessagePattern', 'EventPattern', 'GrpcMethod',
  'Cron', 'Interval', 'Timeout',
]);
for (const d of cgConfig.config.entryDecorators || []) ENTRY_DECORATORS.add(d);

// Decorator name -> HTTP method, for route_path/route_method extraction
const HTTP_METHOD_BY_DECORATOR = {
  Get: 'GET', Post: 'POST', Put: 'PUT', Delete: 'DELETE',
  Patch: 'PATCH', Head: 'HEAD', Options: 'OPTIONS', All: 'ALL',
};

// Client-side member-call names considered candidate outbound HTTP calls
// (only recorded when the enclosing node is already tagged 'external')
const HTTP_CALL_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

const JS_GLOBAL_TYPES = new Set(['Array', 'Object', 'Promise', 'JSON', 'Math', 'Date', 'Number', 'String', 'Map', 'Set', 'Buffer', 'Error', 'Symbol', 'Reflect', 'Intl']);

// ─── TypeScript/JavaScript extraction ────────────────────────────────────────

function isExported(declNode) {
  let p = declNode.parent;
  for (let hop = 0; p && hop < 3; hop++, p = p.parent) {
    if (p.type === 'export_statement') return true;
  }
  return false;
}

const FUNCTION_NODES = new Set(['arrow_function', 'function_expression', 'generator_function']);
const FUNCTION_DECLS = new Set(['function_declaration', 'generator_function_declaration']);
const CLASS_NODES = new Set(['class_declaration', 'abstract_class_declaration', 'class']);
// Calls that return the function they are given, so `const f = useCallback(() => {...})` still declares `f`.
const WRAPPERS = /^(React\.)?(memo|forwardRef|useCallback|observer|asyncHandler|debounce|throttle)$/;
const ROUTER_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all']);
const strip = t => t.replace(/^['"`]|['"`]$/g, '');

function functionValue(v) {
  while (v && (v.type === 'as_expression' || v.type === 'satisfies_expression' || v.type === 'parenthesized_expression')) v = v.namedChild(0);
  if (!v) return null;
  if (FUNCTION_NODES.has(v.type)) return v;
  if (v.type !== 'call_expression') return null;
  const fn = v.childForFieldName('function'), args = v.childForFieldName('arguments');
  return fn && WRAPPERS.test(fn.text) && args ? functionValue(args.namedChild(0)) : null;
}

function requireSpec(v) {
  if (!v || v.type !== 'call_expression') return null;
  const fn = v.childForFieldName('function'), args = v.childForFieldName('arguments');
  const a = fn && fn.type === 'identifier' && fn.text === 'require' && args && args.namedChild(0);
  return a && a.type === 'string' ? strip(a.text) : null;
}

/**
 * One pass over a file: the functions it declares, every name bound in it with the range the name is visible in, and what
 * it exports. Names are looked up by position, so a local variable hides a function of the same name.
 */
function collectDeclsTs(fileRoot, repoName, fp) {
  const decls = [];             // [{id,type,name,qualifiedName,node,line,className,member,tags,lazy}]
  const declMeta = new Map();   // id -> { decorators, controllerRaw, route }
  const declByNode = new Map(); // tree node id -> declaration
  const bindings = new Map();   // name -> [{start,end,decl|cls|imp|value|path}]
  const exportsMap = new Map(); // exported name -> { local } | { from, name } | { value }
  const stars = [];             // modules re-exported with `export *`
  let isModule = false;

  function emit(type, name, qn, node, extra = {}) {
    const line = node.startPosition.row + 1;
    const d = { id: nid(repoName, fp, qn, line), type, name, qualifiedName: qn, node, line, className: null, tags: [], ...extra };
    decls.push(d);
    declByNode.set(node.id, d);
    declMeta.set(d.id, { decorators: [] });
    return d;
  }
  function bind(name, scope, b) {
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push({ start: scope.startIndex, end: scope.endIndex, ...b });
  }
  // Every name a pattern binds; `path` is the property a destructured name comes from.
  function bindPattern(p, scope, value, key) {
    if (!p) return;
    switch (p.type) {
      case 'identifier': case 'shorthand_property_identifier_pattern':
        bind(p.text, scope, { value: value || null, path: p.type === 'identifier' ? key || null : p.text }); break;
      case 'pair_pattern': bindPattern(p.childForFieldName('value'), scope, value, strip((p.childForFieldName('key') || p).text)); break;
      case 'object_assignment_pattern': case 'assignment_pattern': bindPattern(p.childForFieldName('left'), scope, value, key); break;
      case 'object_pattern': for (const c of p.namedChildren) bindPattern(c, scope, value, null); break;
      case 'array_pattern': case 'rest_pattern': for (const c of p.namedChildren) bindPattern(c, scope, null, null); break;
      default: break;
    }
  }
  function bindParams(fn, scope) {
    const one = fn.childForFieldName('parameter');
    if (one) bindPattern(one, scope, null, null);
    const ps = fn.childForFieldName('parameters');
    if (ps) for (const p of ps.namedChildren) bindPattern(p.type.endsWith('_parameter') ? p.childForFieldName('pattern') : p, scope, null, null);
  }

  function importStatement(n) {
    isModule = true;
    const src = n.childForFieldName('source');
    const req = firstChildOfType(n, 'import_require_clause');
    if (req) {
      const s = req.childForFieldName('source'), id = firstChildOfType(req, 'identifier');
      if (s && id) bind(id.text, fileRoot, { imp: { spec: strip(s.text), name: '*' } });
      return;
    }
    const clause = firstChildOfType(n, 'import_clause');
    if (!src || !clause) return;
    const spec = strip(src.text);
    for (const inner of clause.namedChildren) {
      if (inner.type === 'named_imports') {
        for (const sp of inner.namedChildren) {
          const nm = sp.childForFieldName('name'), al = sp.childForFieldName('alias');
          if (nm) bind((al || nm).text, fileRoot, { imp: { spec, name: strip(nm.text) } });
        }
      } else if (inner.type === 'namespace_import') { if (inner.namedChild(0)) bind(inner.namedChild(0).text, fileRoot, { imp: { spec, name: '*' } }); }
      else if (inner.type === 'identifier') bind(inner.text, fileRoot, { imp: { spec, name: 'default' } });
    }
  }

  function exportStatement(n) {
    isModule = true;
    const src = n.childForFieldName('source');
    const clause = firstChildOfType(n, 'export_clause');
    if (clause) {
      for (const sp of clause.namedChildren) {
        const nm = sp.childForFieldName('name'), al = sp.childForFieldName('alias');
        if (nm) exportsMap.set(strip((al || nm).text), src ? { from: strip(src.text), name: strip(nm.text) } : { local: nm.text });
      }
    } else if (src) {
      const ns = firstChildOfType(n, 'namespace_export');
      if (ns && ns.namedChild(0)) exportsMap.set(ns.namedChild(0).text, { from: strip(src.text), name: '*' });
      else stars.push(strip(src.text));
    }
    const dec = n.childForFieldName('declaration');
    const isDefault = n.children.some(c => c.type === 'default');
    if (dec) {
      const nm = dec.childForFieldName('name');
      if (nm) { exportsMap.set(nm.text, { local: nm.text }); if (isDefault) exportsMap.set('default', { local: nm.text }); }
      for (const v of dec.namedChildren) if (v.type === 'variable_declarator') { const vn = v.childForFieldName('name'); if (vn && vn.type === 'identifier') exportsMap.set(vn.text, { local: vn.text }); }
    }
    const val = n.childForFieldName('value');
    if (val && isDefault) exportsMap.set('default', { value: val });
  }

  // module.exports = {...} | value; module.exports.x = ...; exports.x = ...
  function commonJsExport(n) {
    const left = n.childForFieldName('left'), right = n.childForFieldName('right');
    if (!left || !right || left.type !== 'member_expression') return;
    const t = left.text;
    if (t === 'module.exports') { isModule = true; exportsMap.set('*', { value: right }); return; }
    const m = /^(?:module\.)?exports\.([\w$]+)$/.exec(t);
    if (m) { isModule = true; exportsMap.set(m[1], { value: right }); }
  }

  function walkClass(node, scope) {
    const nameNode = node.childForFieldName('name');
    const parentName = node.parent && node.parent.type === 'variable_declarator' ? node.parent.childForFieldName('name') : null;
    const className = nameNode ? nameNode.text : (parentName && parentName.type === 'identifier' ? parentName.text : `__anon_L${node.startPosition.row + 1}`);
    const body = node.childForFieldName('body');
    if (nameNode) bind(nameNode.text, node.type === 'class' ? node : scope, { cls: className });
    if (!body) return;
    let controllerRaw = null;
    // Decorators written before `export class` hang off the export_statement, not the class.
    const decoOwners = node.parent && node.parent.type === 'export_statement' ? [node.parent, node] : [node];
    for (const owner of decoOwners) for (const cd of owner.namedChildren) {
      if (cd.type !== 'decorator') continue;
      const ce = cd.namedChild(0);
      const fn = ce && ce.type === 'call_expression' ? ce.childForFieldName('function') : null;
      if (fn && fn.text === 'Controller') controllerRaw = pathArgRaw(ce) || '';
    }
    let pending = [], hasConstructor = false;
    for (const c of body.children) {
      if (c.type === 'decorator') {
        const callee = c.namedChild(0);
        if (callee && callee.type === 'call_expression') {
          const fnNode = callee.childForFieldName('function');
          if (fnNode) pending.push({ name: fnNode.text, path: extractPathArg(callee), raw: pathArgRaw(callee) });
        } else if (callee && callee.type === 'identifier') pending.push({ name: callee.text, path: null, raw: null });
        walk(c, scope, className);
        continue;
      }
      const field = c.type === 'public_field_definition' ? functionValue(c.childForFieldName('value')) : null;
      if (c.type === 'method_definition' || field) {
        const nm = c.childForFieldName('name');
        const name = nm ? strip(nm.text) : '__anon';
        if (name === 'constructor') hasConstructor = true;
        const d = emit(name === 'constructor' ? 'constructor' : 'method', name, `${className}.${name}`, c, { className, member: true });
        declMeta.set(d.id, { decorators: pending, controllerRaw });
        const f = field || c;
        bindParams(f, f);
        for (const k of f.namedChildren) walk(k, f, className);
      } else if (c.isNamed) walk(c, scope, className);
      if (c.isNamed) pending = [];
    }
    if (!hasConstructor) {
      // `new X()` needs a target when the class declares no constructor; stored only when something constructs it.
      const line = node.startPosition.row + 1;
      const d = { id: nid(repoName, fp, `${className}.constructor`, line), type: 'constructor', name: 'constructor', qualifiedName: `${className}.constructor`,
        node, line, className, member: true, tags: ['implicit'], lazy: true };
      decls.push(d);
      declMeta.set(d.id, { decorators: [] });
    }
  }

  function fnBody(f, className) {
    if (f.type === 'function_expression' && f.childForFieldName('name') && declByNode.get(f.id)) bind(f.childForFieldName('name').text, f, { decl: declByNode.get(f.id) });
    bindParams(f, f);
    for (const k of f.namedChildren) if (k.type !== 'formal_parameters') walk(k, f, className); else walk(k, f, className);
  }

  function walk(node, scope, className) {
    if (!node) return;
    switch (node.type) {
      case 'import_statement': importStatement(node); return;
      case 'export_statement': exportStatement(node); break;
      case 'function_declaration': case 'generator_function_declaration': {
        const nm = node.childForFieldName('name');
        if (nm) { const d = emit('function', nm.text, nm.text, node); bind(nm.text, scope, { decl: d }); }
        fnBody(node, className);
        return;
      }
      case 'class_declaration': case 'abstract_class_declaration': case 'class': walkClass(node, scope); return;
      case 'variable_declarator': {
        const value = node.childForFieldName('value'), nm = node.childForFieldName('name');
        const isId = nm && nm.type === 'identifier';
        const typera = isId ? detectTyperaRoute(value) : null;
        const f = typera ? value : functionValue(value);
        if (isId && f) {
          const d = emit('arrow', nm.text, nm.text, node);
          bind(nm.text, scope, { decl: d });
          if (typera) { declMeta.get(d.id).route = typera; for (const k of value.namedChildren) walk(k, scope, className); } else fnBody(f, className);
          return;
        }
        const spec = requireSpec(value);
        if (nm && spec) {
          if (isId) bind(nm.text, scope, { imp: { spec, name: '*' } });
          else if (nm.type === 'object_pattern') for (const p of nm.namedChildren) {
            const key = p.type === 'pair_pattern' ? strip((p.childForFieldName('key') || p).text) : p.text;
            const loc = p.type === 'pair_pattern' ? p.childForFieldName('value') : p;
            if (loc) bind(loc.text, scope, { imp: { spec, name: key } });
          }
          return;
        }
        if (nm) bindPattern(nm, scope, value, null);
        break;
      }
      case 'pair': {
        // functions held in an object literal: `{ load: () => ... }`
        const f = functionValue(node.childForFieldName('value')), key = node.childForFieldName('key');
        if (f && key && key.type !== 'computed_property_name') { emit('arrow', strip(key.text), objectMemberName(node, strip(key.text)), node, { member: true, tags: ['closure'] }); fnBody(f, className); return; }
        break;
      }
      case 'method_definition': {
        const nm = node.childForFieldName('name');
        if (nm) { emit('method', strip(nm.text), objectMemberName(node, strip(nm.text)), node, { member: true, tags: ['closure'] }); fnBody(node, className); return; }
        break;
      }
      case 'assignment_expression': {
        commonJsExport(node);
        const left = node.childForFieldName('left'), f = functionValue(node.childForFieldName('right'));
        const prop = left && left.type === 'member_expression' ? left.childForFieldName('property') : null;
        if (f && prop) { emit('arrow', prop.text, prop.text, node, { member: true, tags: ['closure'] }); fnBody(f, className); return; }
        break;
      }
      case 'function_expression': {
        const nm = node.childForFieldName('name');
        // A named function expression can only be called by itself or where it stands; a handler is called by its framework.
        if (nm) emit('function', nm.text, nm.text, node, { tags: ['closure'] });
        fnBody(node, className);
        return;
      }
      case 'arrow_function': case 'generator_function': fnBody(node, className); return;
      case 'catch_clause': bindPattern(node.childForFieldName('parameter'), node, null, null); break;
      case 'for_in_statement': if (node.childForFieldName('kind')) bindPattern(node.childForFieldName('left'), node, null, null); break;
      case 'call_expression': {
        // app.get('/items/:id', (req, res) => {...}): the inline handler is the route
        const fn = node.childForFieldName('function'), args = node.childForFieldName('arguments');
        const prop = fn && fn.type === 'member_expression' ? fn.childForFieldName('property') : null;
        const last = args && args.namedChildCount > 1 ? args.namedChild(args.namedChildCount - 1) : null;
        if (prop && last && ROUTER_VERBS.has(prop.text) && FUNCTION_NODES.has(last.type)) {
          const raw = pathArgRaw(node);
          if (raw && /^[/*]/.test(raw)) {
            const verb = prop.text.toUpperCase();
            const d = emit('function', `${verb} ${raw}`, `${verb} ${raw}`, last, { tags: ['route'] });
            declMeta.get(d.id).inlineRoute = { method: verb, path: raw };
          }
        }
        break;
      }
      default: break;
    }
    for (const c of node.namedChildren) walk(c, scope, className);
  }
  for (const c of fileRoot.namedChildren) walk(c, fileRoot, null);

  return { decls, declMeta, declByNode, bindings, exportsMap, stars, isModule };
}

// `api.load` for `const api = { load() {} }`, else the member name alone
function objectMemberName(member, name) {
  let p = member.parent && member.parent.parent;
  while (p && (p.type === 'as_expression' || p.type === 'satisfies_expression' || p.type === 'parenthesized_expression')) p = p.parent;
  const nm = p && p.type === 'variable_declarator' ? p.childForFieldName('name') : null;
  return nm && nm.type === 'identifier' ? `${nm.text}.${name}` : name;
}

/**
 * Walks up from a call site looking for the nearest enclosing
 * `const <identName> = '...'` / `const <identName> = \`...\`` in the same or
 * an outer block — the common `const url = \`${base}/x/${id}\`; fetch(url, ...)`
 * idiom. Best-effort/heuristic: no real data-flow analysis, just lexical
 * scan of sibling statements.
 */
function resolveLocalStringVar(fromNode, identName) {
  let scope = fromNode.parent;
  while (scope) {
    if (scope.type === 'statement_block' || scope.type === 'program') {
      for (let i = 0; i < scope.namedChildCount; i++) {
        const stmt = scope.namedChild(i);
        if (stmt.type !== 'lexical_declaration' && stmt.type !== 'variable_declaration') continue;
        for (let j = 0; j < stmt.namedChildCount; j++) {
          const decl = stmt.namedChild(j);
          if (decl.type !== 'variable_declarator') continue;
          const nameNode = decl.childForFieldName('name');
          const valueNode = decl.childForFieldName('value');
          if (nameNode && nameNode.text === identName && valueNode) {
            if (valueNode.type === 'string') return valueNode.text.replace(/^['"`]|['"`]$/g, '');
            if (valueNode.type === 'template_string') {
              return valueNode.text.replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '*');
            }
          }
        }
      }
    }
    scope = scope.parent;
  }
  return null;
}

/**
 * Best-effort extraction of the HTTP method from a `fetch(url, { method: 'X' })`
 * call's options object. Defaults to 'GET' (fetch's own default) when no
 * options object or no literal `method` field is present.
 */
function extractFetchMethod(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount < 2) return 'GET';
  const opts = argsNode.namedChild(1);
  if (opts.type !== 'object') return 'GET';
  for (let i = 0; i < opts.namedChildCount; i++) {
    const prop = opts.namedChild(i);
    if (prop.type !== 'pair') continue;
    const keyNode = prop.childForFieldName('key');
    const valNode = prop.childForFieldName('value');
    const keyText = keyNode ? keyNode.text.replace(/^['"]|['"]$/g, '') : null;
    if (keyText === 'method' && valNode && valNode.type === 'string') {
      return valNode.text.replace(/^['"`]|['"`]$/g, '').toUpperCase();
    }
  }
  return 'GET';
}

function checkIsEntryPointTs(declNode, fp, decoratorNames) {
  if (decoratorNames && decoratorNames.some(d => ENTRY_DECORATORS.has(d.name))) return true;
  if (isExported(declNode) && /(server|routes?|handler|bootstrap|main|app)\.(ts|js)$/i.test(fp)) {
    return true;
  }
  return false;
}

/**
 * Raw first argument of a call: string content, or a template with its `${...}` kept so that constants can be
 * substituted later. A bare identifier or member expression becomes `${expr}`. No argument gives ''.
 */
function pathArgRaw(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount === 0) return '';
  const arg = argsNode.namedChild(0);
  if (arg.type === 'string') return arg.text.replace(/^['"`]|['"`]$/g, '');
  if (arg.type === 'template_string') return arg.text.replace(/^`|`$/g, '');
  if (arg.type === 'identifier' || arg.type === 'member_expression') return `\${${arg.text}}`;
  return null;
}

// String constants of one file as flattened names: `export const X = { A: { B: 'b' } }` gives X.A.B; enums and static class fields too.
function collectTsConstants(root, consts) {
  function put(name, node) {
    if (!node) return;
    if (node.type === 'as_expression' || node.type === 'satisfies_expression') node = node.namedChild(0);
    if (!node) return;
    if (node.type === 'string' || node.type === 'template_string') consts.set(name, strip(node.text));
    else if (node.type === 'object') {
      for (let i = 0; i < node.namedChildCount; i++) {
        const pr = node.namedChild(i);
        if (pr.type !== 'pair') continue;
        const k = pr.childForFieldName('key');
        if (k) put(`${name}.${strip(k.text)}`, pr.childForFieldName('value'));
      }
    }
  }
  (function walk(n, depth) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'export_statement') { walk(c, depth); continue; }
      if (c.type === 'lexical_declaration' || c.type === 'variable_declaration') {
        for (let j = 0; j < c.namedChildCount; j++) {
          const v = c.namedChild(j);
          const nm = v.type === 'variable_declarator' ? v.childForFieldName('name') : null;
          if (nm && nm.type === 'identifier') put(nm.text, v.childForFieldName('value'));
        }
      } else if (c.type === 'enum_declaration') {
        const nm = c.childForFieldName('name');
        const body = c.childForFieldName('body');
        if (nm && body) {
          for (let j = 0; j < body.namedChildCount; j++) {
            const m = body.namedChild(j);
            if (m.type !== 'enum_assignment') continue;
            const mk = m.childForFieldName('name');
            if (mk) put(`${nm.text}.${strip(mk.text)}`, m.childForFieldName('value'));
          }
        }
      } else if (c.type === 'class_declaration' || c.type === 'class') {
        const nm = c.childForFieldName('name');
        const body = c.childForFieldName('body');
        if (nm && body) {
          for (let j = 0; j < body.namedChildCount; j++) {
            const f = body.namedChild(j);
            if (f.type !== 'public_field_definition' || !/^\s*(public\s+|readonly\s+)*static\b/.test(f.text)) continue;
            const fk = f.childForFieldName('name');
            if (fk) put(`${nm.text}.${fk.text}`, f.childForFieldName('value'));
          }
        }
      }
    }
  })(root, 0);
}

function resolveTemplate(raw, consts, depth = 0) {
  return raw.replace(/\$\{([^}]*)\}/g, (_, expr) => {
    const v = consts.get(expr.trim());
    return v == null ? '*' : (depth < 4 ? resolveTemplate(v, consts, depth + 1) : '*');
  });
}

function joinRoutePath(...parts) {
  const segs = parts.filter(p => p != null && p !== '').map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return '/' + segs.join('/');
}

/**
 * Extracts the first string/template-literal argument of a call expression,
 * e.g. `Get('/bag/:id')` -> '/bag/:id', a templated URL -> path with '*' in
 * place of each interpolated segment. Returns null if the first argument
 * isn't a literal (dynamic path — can't statically correlate).
 */
function extractPathArg(callExprNode) {
  const argsNode = callExprNode.childForFieldName('arguments');
  if (!argsNode || argsNode.namedChildCount === 0) return null;
  const arg = argsNode.namedChild(0);
  if (arg.type === 'string') {
    return arg.text.replace(/^['"`]|['"`]$/g, '');
  }
  if (arg.type === 'template_string') {
    return arg.text.replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '*');
  }
  return null;
}

// typera-express: `<base>.get('/x').use(mw).handler(fn)`, with `<base>` either `route` or a helper call such as
// `essentialRoutes('GET_x')`. The declaration is the exported route constant; the handler is an anonymous arrow.
const TYPERA_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
function detectTyperaRoute(valueNode) {
  if (!valueNode || valueNode.type !== 'call_expression') return null;
  const chainIds = new Set();
  let hasHandler = false, method = null, raw = null;
  let n = valueNode;
  while (n && n.type === 'call_expression') {
    const fn = n.childForFieldName('function');
    if (!fn || fn.type !== 'member_expression') break;
    const prop = fn.childForFieldName('property');
    const name = prop ? prop.text : '';
    chainIds.add(n.id);
    if (name === 'handler') hasHandler = true;
    else if (TYPERA_VERBS.has(name)) { method = name.toUpperCase(); raw = pathArgRaw(n); }
    n = fn.childForFieldName('object');
  }
  if (!hasHandler || !method || raw == null || !n) return null;
  const baseOk = n.type === 'identifier' || (n.type === 'call_expression' && n.childForFieldName('function') && n.childForFieldName('function').type === 'identifier');
  return baseOk ? { method, raw, chainIds } : null;
}

// { method, path } of a NestJS-style decorator (`@Get('/x')`); path is null when it is not a literal.
function detectRouteInfo(decorators) {
  for (const dec of decorators) {
    const method = HTTP_METHOD_BY_DECORATOR[dec.name];
    if (method) return { method, path: dec.path || null };
  }
  return null;
}

// ─── Receiver typing (TypeScript) ────────────────────────────────────────────
// Class fields and constructor parameter properties, typed parameters and locals give `recv.m()` a receiver type
// (`Promise<T>` and `Observable<T>` are unwrapped to T). Interfaces resolve to the classes that implement them.
function tsTypeName(n) {
  if (!n) return null;
  if (n.type === 'type_annotation') return tsTypeName(n.namedChild(0));
  if (n.type === 'type_identifier') return n.text;
  if (n.type === 'generic_type') {
    const nm = n.childForFieldName('name'), args = n.childForFieldName('type_arguments');
    if (nm && (nm.text === 'Promise' || nm.text === 'Observable') && args && args.namedChildCount) return tsTypeName(args.namedChild(0));
    return nm ? nm.text : null;
  }
  if (n.type === 'nested_type_identifier') { let last = null; for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text; return last; }
  return null;
}

function collectTsTypeInfo(root, tc) {
  const types = tc.types;
  (function walk(n) {
    if (n.type === 'class_declaration' || n.type === 'abstract_class_declaration' || n.type === 'interface_declaration') {
      const nm = n.childForFieldName('name');
      if (nm) {
        let t = types.get(nm.text);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(nm.text, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'class_heritage') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const cl = c.namedChild(j);
              for (let k = 0; k < cl.namedChildCount; k++) {
                const s = cl.namedChild(k);
                const sn = s.type === 'identifier' ? s.text : tsTypeName(s);
                if (sn) t.supers.add(sn);
              }
            }
          } else if (c.type === 'extends_type_clause') {
            for (let k = 0; k < c.namedChildCount; k++) { const sn = tsTypeName(c.namedChild(k)); if (sn) t.supers.add(sn); }
          }
        }
        const body = n.childForFieldName('body');
        if (body) for (let i = 0; i < body.namedChildCount; i++) {
          const m = body.namedChild(i);
          if (m.type === 'public_field_definition') {
            const fn = m.childForFieldName('name'), val = m.childForFieldName('value');
            const made = val && val.type === 'new_expression' ? val.childForFieldName('constructor') : null;
            const ft = tsTypeName(m.childForFieldName('type')) || (made && made.type === 'identifier' ? made.text : null);
            if (fn && ft) t.fields.set(fn.text, ft);
          } else if (m.type === 'property_signature') {
            const fn = m.childForFieldName('name'), ft = tsTypeName(m.childForFieldName('type'));
            if (fn && ft) t.fields.set(fn.text, ft);
          } else if (m.type === 'method_signature' || m.type === 'abstract_method_signature') {
            const fn = m.childForFieldName('name'), rt = tsTypeName(m.childForFieldName('return_type'));
            if (fn && rt && !tc.retTypes.has(`${nm.text}.${fn.text}`)) tc.retTypes.set(`${nm.text}.${fn.text}`, rt);
          } else if (m.type === 'method_definition' && m.children.some(c => c.type === 'get')) {
            const fn = m.childForFieldName('name'), rt = tsTypeName(m.childForFieldName('return_type'));
            if (fn && rt) t.fields.set(fn.text, rt);
          } else if (m.type === 'method_definition' && m.childForFieldName('name') && m.childForFieldName('name').text === 'constructor') {
            const ps = m.childForFieldName('parameters');
            if (ps) for (let j = 0; j < ps.namedChildCount; j++) {
              const p = ps.namedChild(j);
              if (!firstChildOfType(p, 'accessibility_modifier') && !/^\s*readonly\b/.test(p.text)) continue;
              const pn = p.childForFieldName('pattern'), pt = tsTypeName(p.childForFieldName('type'));
              if (pn && pt) t.fields.set(pn.text, pt);
            }
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

function tsLocalEnv(fnNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'required_parameter' || c.type === 'optional_parameter') {
        const pn = c.childForFieldName('pattern'), pt = tsTypeName(c.childForFieldName('type'));
        if (pn && pn.type === 'identifier' && pt) env.set(pn.text, pt);
      } else if (c.type === 'variable_declarator') {
        const vn = c.childForFieldName('name'), val = c.childForFieldName('value');
        let ty = tsTypeName(c.childForFieldName('type'));
        if (!ty && val && val.type === 'new_expression') { const ct = val.childForFieldName('constructor'); if (ct && ct.type === 'identifier') ty = ct.text; }
        if (vn && vn.type === 'identifier' && ty) env.set(vn.text, ty);
      }
      walk(c);
    }
  })(fnNode);
  return env;
}

function typeOfTsExpr(n, cx) {
  if (!n) return null;
  switch (n.type) {
    case 'this': return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression':
    case 'await_expression':
    case 'non_null_expression':
      return typeOfTsExpr(n.namedChild(0), cx);
    case 'as_expression': { const t = tsTypeName(n.namedChild(n.namedChildCount - 1)); return t ? { type: t } : null; }
    case 'new_expression': { const ct = n.childForFieldName('constructor'); return ct && ct.type === 'identifier' ? { type: ct.text } : null; }
    case 'identifier': {
      if (cx.env.has(n.text)) return { type: cx.env.get(n.text) };
      if (cx.owner) { const ft = findField(cx.owner, n.text, cx.tc); if (ft) return { type: ft }; }
      return null;
    }
    case 'member_expression': {
      const base = typeOfTsExpr(n.childForFieldName('object'), cx), pr = n.childForFieldName('property');
      const ft = base && pr ? findField(base.type, pr.text, cx.tc) : null;
      return ft ? { type: ft } : null;
    }
    case 'call_expression': {
      const fn = n.childForFieldName('function');
      if (!fn || fn.type !== 'member_expression') return null;
      const base = typeOfTsExpr(fn.childForFieldName('object'), cx), pr = fn.childForFieldName('property');
      const rt = base && pr ? findReturnType(base.type, pr.text, cx.tc) : null;
      return rt ? { type: rt } : null;
    }
    default: return null;
  }
}

function calleeName(exprNode) {
  if (!exprNode) return null;
  if (exprNode.type === 'identifier') return { kind: 'plain', name: exprNode.text };
  const prop = exprNode.type === 'member_expression' ? exprNode.childForFieldName('property') : null;
  return prop ? { kind: 'member', name: prop.text } : null;
}

// Members of Map and Set: on a receiver of unknown type these are not guessed to be the one repo method with that name.
const COLLECTION_MEMBERS = new Set(['get', 'set', 'has', 'add', 'delete', 'clear']);

// Names every JavaScript runtime provides; a call to one of them never reaches the repo.
const JS_GLOBAL_OBJECTS = new Set([...JS_GLOBAL_TYPES, 'console', 'process', 'window', 'document', 'globalThis', 'global', 'navigator',
  'localStorage', 'sessionStorage', 'crypto', 'performance', 'Atomics', 'Proxy', 'BigInt', 'Boolean', 'RegExp', 'URL', 'Function']);

function processTsRepo(repoName, db, ins) {
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const files = collectFiles(repoDir, SOURCE_EXTS, TS_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(4)} files`);
  if (files.length === 0) return;

  const parser = new Parser();
  const modules = createResolver(repoDir);

  // Pass 1: parse every file, collect declarations, bindings and exports
  const perFile = new Map();       // absPath -> file record
  const byNameAnywhere = new Map(); // name and Class.name -> [id,...]
  const declById = new Map();
  const tsConsts = new Map();      // flattened string constants of the repo (route paths)
  const rawRoutes = [];            // [{id, method, controller, raw}]
  const tsTc = { types: new Map(), byTypeMember: byNameAnywhere, abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  const returnTypeOf = new Map();  // function id -> declared return type
  let globalPrefixExpr = null;
  let nodeCount = 0;

  function storeNode(d, fp) {
    const { decorators = [], route: typera = null, inlineRoute = null } = perFile.get(d.abs).declMeta.get(d.id) || {};
    const tags = [...calcTags(d.node, fp), ...d.tags];
    const entry = typera || inlineRoute || checkIsEntryPointTs(d.node, fp, decorators) ? 1 : 0;
    const routeInfo = inlineRoute || (typera ? { method: typera.method, path: typera.raw } : detectRouteInfo(decorators));
    const sig = d.type === 'function' || d.type === 'arrow' ? `${d.name}()` : `${d.qualifiedName}()`;
    ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${d.line}`,
      repoName, fp, d.lazy ? 1 : countDecisionNodes(d.node), entry, JSON.stringify(tags),
      routeInfo ? routeInfo.method : null, routeInfo ? routeInfo.path : null);
    nodeCount++;
    if (routeInfo) {
      const rd = decorators.find(x => HTTP_METHOD_BY_DECORATOR[x.name]);
      if (rd && rd.raw != null) rawRoutes.push({ id: d.id, method: routeInfo.method, controller: perFile.get(d.abs).declMeta.get(d.id).controllerRaw || '', raw: rd.raw });
      else if (typera) rawRoutes.push({ id: d.id, method: typera.method, controller: '', raw: typera.raw });
    }
  }
  const addName = (k, id) => { if (!byNameAnywhere.has(k)) byNameAnywhere.set(k, []); byNameAnywhere.get(k).push(id); };

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    parser.setLanguage(abs.endsWith('.tsx') || abs.endsWith('.jsx') ? TSX : TS);
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const data = { abs, fp, tree, root: tree.rootNode, src, ...collectDeclsTs(tree.rootNode, repoName, fp) };
    perFile.set(abs, data);
    if (data.decls.some(d => !d.lazy)) cv.withNodes++;
    collectTsConstants(tree.rootNode, tsConsts);
    collectTsTypeInfo(tree.rootNode, tsTc);
    if (!globalPrefixExpr) { const gp = /setGlobalPrefix\(\s*([^,)]+)/.exec(src); if (gp) globalPrefixExpr = gp[1].trim(); }

    for (const d of data.decls) {
      d.abs = abs;
      declById.set(d.id, d);
      if (!d.lazy) storeNode(d, fp);
      if (d.name !== 'constructor') addName(d.name, d.id);
      if (d.className) addName(`${d.className}.${d.name}`, d.id);
      const f = d.node.type === 'variable_declarator' ? functionValue(d.node.childForFieldName('value')) : d.node;
      const rt = f && !d.lazy ? tsTypeName(f.childForFieldName('return_type')) : null;
      if (rt) {
        returnTypeOf.set(d.id, rt);
        if (d.className && !tsTc.retTypes.has(`${d.className}.${d.name}`)) tsTc.retTypes.set(`${d.className}.${d.name}`, rt);
      }
    }
  }
  for (const [name, info] of tsTc.types) {
    for (const s of info.supers) {
      if (!tsTc.subs.has(s)) tsTc.subs.set(s, new Set());
      tsTc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(5)} nodes`);

  // Route paths: global prefix + @Controller prefix + method path, with named constants substituted.
  if (rawRoutes.length) {
    let prefix = '';
    if (globalPrefixExpr) prefix = /^['"`]/.test(globalPrefixExpr) ? strip(globalPrefixExpr) : resolveTemplate(`\${${globalPrefixExpr}}`, tsConsts);
    if (prefix === '*') prefix = '';
    const upd = db.prepare('UPDATE nodes SET route_method = ?, route_path = ? WHERE id = ?');
    for (const r of rawRoutes) {
      upd.run(r.method, joinRoutePath(prefix, resolveTemplate(r.controller, tsConsts), resolveTemplate(r.raw, tsConsts)), r.id);
    }
  }

  // ─── Name resolution ───────────────────────────────────────────────────────
  // What an expression stands for: { id } a function, { cls, abs } a class, { ns } a module, { obj, abs } an object literal,
  // { instance } a value of a class, { external } something from a package or the runtime, { local } a value only known at
  // runtime, or null when nothing is known.
  function lookup(data, name, at) {
    let best = null;
    for (const b of data.bindings.get(name) || []) {
      if (b.start <= at && at < b.end && (!best || b.end - b.start < best.end - best.start || (b.decl && b.end - b.start === best.end - best.start))) best = b;
    }
    return best;
  }
  function fromBinding(b, data, depth) {
    if (!b) return null;
    if (b.decl) return { id: b.decl.id, abs: data.abs };
    if (b.cls) return { cls: b.cls, abs: data.abs };
    if (b.imp) {
      const r = modules.resolve(data.abs, b.imp.spec);
      if (r.external) return { external: true };
      if (!r.file || !perFile.has(r.file)) return { unknownImport: true };
      return b.imp.name === '*' ? { ns: r.file } : (resolveExport(r.file, b.imp.name, depth + 1) || { unknownImport: true });
    }
    if (!b.value) return { local: true };
    const v = resolveValue(b.value, data, depth + 1);
    const out = b.path ? memberOf(v, b.path, depth + 1) : v;
    return out || { local: true };
  }
  function resolveExport(file, name, depth = 0) {
    const data = perFile.get(file);
    if (!data || depth > 8) return null;
    const e = data.exportsMap.get(name);
    if (e) {
      if (e.local) return fromBinding(lookup(data, e.local, data.root.startIndex), data, depth + 1);
      if (e.value) return resolveValue(e.value, data, depth + 1);
      const r = modules.resolve(file, e.from);
      if (r.external) return { external: true };
      if (r.file) return e.name === '*' ? { ns: r.file } : resolveExport(r.file, e.name, depth + 1);
      return null;
    }
    const whole = data.exportsMap.get('*');   // module.exports = ...
    if (whole) {
      const v = resolveValue(whole.value, data, depth + 1);
      return name === 'default' || name === '*' ? v : memberOf(v, name, depth + 1);
    }
    for (const s of data.stars) {
      const r = modules.resolve(file, s);
      const hit = r.file && r.file !== file ? resolveExport(r.file, name, depth + 1) : null;
      if (hit) return hit;
    }
    return null;
  }
  function memberOf(v, name, depth = 0) {
    if (!v || depth > 8) return null;
    if (v.external) return v;
    if (v.ns) {
      return resolveExport(v.ns, name, depth + 1);
    }
    if (v.obj) {
      const data = perFile.get(v.abs);
      for (const c of v.obj.namedChildren) {
        if (c.type === 'shorthand_property_identifier' && c.text === name) return fromBinding(lookup(data, name, c.startIndex), data, depth + 1);
        const key = c.childForFieldName('key') || c.childForFieldName('name');
        if (!key || strip(key.text) !== name) continue;
        const d = data.declByNode.get(c.id);
        if (d) return { id: d.id, abs: v.abs };
        return c.type === 'pair' ? resolveValue(c.childForFieldName('value'), data, depth + 1) : null;
      }
      for (const c of v.obj.namedChildren) {
        if (c.type !== 'spread_element') continue;
        const hit = memberOf(resolveValue(c.namedChild(0), data, depth + 1), name, depth + 1);
        if (hit && !hit.external) return hit;
      }
      return null;
    }
    const type = v.cls || v.instance;
    if (type) {
      const ids = narrow(findMembers(type, name, tsTc), type, v.abs);
      return ids && ids.length ? { id: ids[0], abs: declById.get(ids[0]).abs, ids } : null;
    }
    return null;
  }
  // Several classes may share a name: keep the members declared in the file the class was found in.
  function narrow(ids, type, abs) {
    if (!ids || ids.length < 2 || !abs) return ids;
    const own = ids.filter(id => declById.get(id).abs === abs);
    return own.length ? own : ids;
  }
  function classFile(type, data, at) {
    const r = fromBinding(lookup(data, type, at), data, 0);
    return r && r.cls ? r.abs : null;
  }
  function resolveValue(n, data, depth = 0) {
    if (!n || depth > 8) return null;
    const own = data.declByNode.get(n.id);
    if (own && !CLASS_NODES.has(n.type)) return { id: own.id, abs: data.abs };
    switch (n.type) {
      case 'identifier': case 'shorthand_property_identifier': {
        const b = lookup(data, n.text, n.startIndex);
        return b ? fromBinding(b, data, depth) : (JS_GLOBAL_OBJECTS.has(n.text) ? { external: true } : null);
      }
      case 'parenthesized_expression': case 'as_expression': case 'satisfies_expression': case 'non_null_expression': case 'await_expression':
        return resolveValue(n.namedChild(0), data, depth + 1);
      case 'member_expression': {
        const p = n.childForFieldName('property');
        return p ? memberOf(resolveValue(n.childForFieldName('object'), data, depth + 1), p.text, depth + 1) : null;
      }
      case 'object': return { obj: n, abs: data.abs };
      case 'class': { const nm = n.childForFieldName('name'); return nm ? { cls: nm.text, abs: data.abs } : null; }
      case 'new_expression': {
        const c = resolveValue(n.childForFieldName('constructor'), data, depth + 1);
        return c && c.cls ? { instance: c.cls, abs: c.abs } : (c && c.external ? c : null);
      }
      case 'call_expression': {
        const spec = requireSpec(n);
        if (spec) { const r = modules.resolve(data.abs, spec); return r.file ? { ns: r.file } : (r.external ? { external: true } : null); }
        const f = resolveValue(n.childForFieldName('function'), data, depth + 1);
        if (f && f.external) return f;
        const rt = f && f.id ? returnTypeOf.get(f.id) : null;
        return rt && tsTc.types.has(rt) ? { instance: rt, abs: classFile(rt, perFile.get(f.abs), 0) } : null;
      }
      case 'string': case 'template_string': case 'array': case 'regex': case 'number': return { external: true };
      default: return null;
    }
  }

  const constructorOf = c => {
    // the nearest class in the chain that declares a constructor; a class without one gets its implicit constructor
    const ids = narrow(byNameAnywhere.get(`${c.cls}.constructor`), c.cls, c.abs);
    return ids && ids.length ? ids[0] : null;
  };

  // ─── Pass 2: calls ─────────────────────────────────────────────────────────
  // One walk per file with the enclosing declaration on a stack, so a call inside a nested function is counted once. Calls
  // outside any function belong to a `module` node that is created for the file when the first one is met.
  let edgeCount = 0;
  const stored = new Set();
  const referenced = new Set();
  function ensureStored(id) {
    const d = declById.get(id);
    if (d && d.lazy && !stored.has(id)) { stored.add(id); storeNode(d, perFile.get(d.abs).fp); }
  }
  function addEdge(cur, toId, call, data, isAsync, isDynamic, how) {
    ensureStored(toId);
    ins.edge.run(cur.id, toId, `${data.fp}:${call.startPosition.row + 1}`, repoName, repoName, 0, isAsync, isInsideConditional(call, cur.node) ? 1 : 0, isDynamic, how);
    edgeCount++;
  }

  const scripts = packageScripts(repoDir);
  for (const data of perFile.values()) {
    const { fp, src } = data;
    let moduleDecl = null;
    const moduleNode = () => {
      if (!moduleDecl) {
        moduleDecl = { id: nid(repoName, fp, '(module)', 1), node: data.root, className: null, abs: data.abs, line: 1 };
        const entry = src.startsWith('#!') || scripts.has(fp) ? 1 : 0;
        ins.node.run(moduleDecl.id, 'module', path.basename(fp), fp, fp, `${fp}:1`, repoName, fp, 1, entry, '[]', null, null);
      }
      return moduleDecl;
    };
    data.moduleNode = moduleNode;
    const contexts = new Map();
    const context = cur => {
      if (!contexts.has(cur)) {
        const outer = cur.outer ? context(cur.outer) : null;
        contexts.set(cur, { tc: tsTc, owner: cur.className && tsTc.types.has(cur.className) ? cur.className : (outer ? outer.owner : null),
          env: new Map([...(outer ? outer.env : []), ...(cur.node === data.root ? [] : tsLocalEnv(cur.node))]) });
      }
      return contexts.get(cur);
    };

    // -> { ids, how, dynamic } | { reason, cands }
    function target(fnNode, cur) {
      if (!fnNode) return { reason: REASON_DYNAMIC };
      while (fnNode.type === 'parenthesized_expression' || fnNode.type === 'non_null_expression') fnNode = fnNode.namedChild(0);
      const label = r => (r.abs === data.abs ? 'same-file' : 'import');
      if (fnNode.type === 'super') {
        const t = tsTc.types.get(context(cur).owner);
        for (const s of t ? t.supers : []) { const id = constructorOf({ cls: s, abs: classFile(s, data, fnNode.startIndex) }); if (id) return { ids: [id], how: 'receiver-type' }; }
        return { reason: REASON_EXTERNAL };
      }
      if (fnNode.type === 'import') return { reason: REASON_EXTERNAL };
      if (fnNode.type === 'identifier') {
        if (fnNode.text === 'require') return { reason: REASON_EXTERNAL };
        const b = lookup(data, fnNode.text, fnNode.startIndex);
        const r = b ? fromBinding(b, data, 0) : null;
        if (r && r.id) return { ids: [r.id], how: label(r) };
        if (r && r.external) return { reason: REASON_EXTERNAL };
        if (r && !r.unknownImport) return { reason: REASON_DYNAMIC };   // a callback parameter or a value built at runtime
        // A module can only call what it binds or what the runtime provides; a plain script shares names across files.
        if (!r && data.isModule) return { reason: REASON_EXTERNAL };
        const c = (byNameAnywhere.get(fnNode.text) || []).filter(id => !declById.get(id).member);
        return c.length === 1 ? { ids: c, how: 'unique-name' } : { reason: r ? REASON_TYPE_ALIAS : REASON_EXTERNAL, cands: c.length > 1 ? c : null };
      }
      if (FUNCTION_NODES.has(fnNode.type)) {
        const d = data.declByNode.get(fnNode.id);
        return d ? { ids: [d.id], how: 'same-file' } : { skip: true };   // an anonymous function run on the spot is part of its caller
      }
      if (fnNode.type !== 'member_expression') return { reason: REASON_DYNAMIC };
      const object = fnNode.childForFieldName('object'), prop = fnNode.childForFieldName('property');
      if (!prop || !object) return { reason: REASON_DYNAMIC };
      const name = prop.text;
      if (object.type === 'super') {
        const t = tsTc.types.get(context(cur).owner);
        for (const s of t ? t.supers : []) { const ids = findMembers(s, name, tsTc); if (ids) return { ids: ids.slice(0, 1), how: 'receiver-type' }; }
        return { reason: REASON_EXTERNAL };
      }
      const v = resolveValue(object, data);
      if (v && !v.local && !v.unknownImport) {
        const r = memberOf(v, name);
        if (r && r.id) return { ids: r.ids || [r.id], how: v.cls || v.instance ? 'receiver-type' : label(r), dynamic: v.instance ? 1 : 0 };
        if (v.external || (r && r.external)) return { reason: REASON_EXTERNAL };
        if (v.id && /^(call|apply|bind)$/.test(name)) return { ids: [v.id], how: label(v) };
      }
      const rt = typeOfTsExpr(object, context(cur));
      if (rt) {
        const file = classFile(rt.type, data, fnNode.startIndex) || (rt.type === context(cur).owner ? data.abs : null);
        let ids = narrow(findMembers(rt.type, name, tsTc), rt.type, file);
        if (ids && ids.length) return { ids: ids.slice(0, 6), how: object.type === 'this' && declById.get(ids[0]).className === cur.className ? 'same-class' : 'receiver-type', dynamic: 1 };
        ids = implementationsOf(rt.type, name, tsTc);
        if (ids.length) return { ids: ids.slice(0, 6), how: 'implementation', dynamic: 1 };
        return { reason: tsTc.types.has(rt.type) ? REASON_TYPE_ALIAS : REASON_EXTERNAL };
      }
      if (COLLECTION_MEMBERS.has(name)) return { reason: REASON_TYPE_ALIAS };
      if (STDLIB_MEMBERS.has(name) || classifyMemberReason(name, 'ts') === REASON_EXTERNAL) return { reason: REASON_EXTERNAL };
      // Receiver of unknown type: only something that can be a member qualifies, never a free function with that name.
      const c = (byNameAnywhere.get(name) || []).filter(id => declById.get(id).member);
      return c.length === 1 ? { ids: c, how: 'unique-member-name', dynamic: 1 } : { reason: REASON_TYPE_ALIAS, cands: c.length > 1 ? c : null };
    }

    function call(node, cur) {
      if (node.type === 'call_expression' && cur.chainIds && cur.chainIds.has(node.id)) return; // a route chain's own wiring
      const isNew = node.type === 'new_expression';
      const fnNode = node.childForFieldName(isNew ? 'constructor' : 'function');
      const full = fnNode ? fnNode.text : node.text;
      const text = full.length > 78 ? `…${full.slice(-77)}` : full; // the end of the text holds the called name
      let r;
      if (isNew) {
        const c = resolveValue(fnNode, data);
        let id = c && c.cls ? constructorOf(c) : null, how = c && c.abs === data.abs ? 'same-file' : 'import';
        if (!id && (!c || c.unknownImport) && fnNode && fnNode.type === 'identifier') {
          const all = byNameAnywhere.get(`${fnNode.text}.constructor`) || [];
          if (all.length === 1 && (c || !data.isModule)) { id = all[0]; how = 'unique-name'; }
        }
        r = id ? { ids: [id], how } : { reason: fnNode && fnNode.type !== 'identifier' && fnNode.type !== 'member_expression' ? REASON_DYNAMIC : (c && c.local ? REASON_DYNAMIC : REASON_EXTERNAL) };
      } else r = target(fnNode, cur);
      if (r.skip) return;
      const from = cur.isModule ? moduleNode() : cur;
      if (r.ids) {
        const isAsync = node.parent && node.parent.type === 'await_expression' ? 1 : 0;
        for (const id of new Set(r.ids)) addEdge(from, id, node, data, isAsync, r.dynamic || 0, r.how);
      } else ins.unres.run(from.id, text, `${fp}:${node.startPosition.row + 1}`, r.reason, repoName, r.cands);
    }

    // A function handed over as a value (a callback, a handler, a JSX tag) is used even though nothing here calls it.
    function reference(node, cur) {
      const p = node.parent;
      if (!p) return;
      if (p.type === 'call_expression' || p.type === 'new_expression') return;
      if (/^(variable_declarator|import_|export_specifier|formal_parameters|required_parameter|optional_parameter|function_declaration|class)/.test(p.type) && p.childForFieldName('value') !== node) return;
      if (node.type === 'member_expression') {
        const prop = node.childForFieldName('property'), obj = node.childForFieldName('object');
        if (!prop || !byNameAnywhere.has(prop.text)) return;
        if (obj && obj.type === 'this' && context(cur).owner) { for (const id of findMembers(context(cur).owner, prop.text, tsTc) || []) referenced.add(id); return; }
      } else if (!data.bindings.has(node.text)) return;
      const r = resolveValue(node, data);
      if (r && r.id) referenced.add(r.id);
    }

    (function walk(node, cur) {
      const own = data.declByNode.get(node.id);
      if (own) { own.outer = cur.isModule ? null : cur; own.chainIds = ((data.declMeta.get(own.id) || {}).route || {}).chainIds || null; cur = own; }
      switch (node.type) {
        case 'call_expression': case 'new_expression': call(node, cur); httpCalls(node, cur, data); break;
        case 'import_statement': return;
        case 'assignment_expression': { const l = node.childForFieldName('left'); if (l && /^(module\.)?exports\b/.test(l.text)) { if (node.childForFieldName('right').type === 'identifier') return; } break; }
        case 'identifier': case 'member_expression': reference(node, cur); break;
        case 'shorthand_property_identifier': if (!inExports(node)) reference(node, cur); break;
        default: break;
      }
      for (const c of node.namedChildren) walk(c, cur);
    })(data.root, { isModule: true, node: data.root, className: null });
  }

  const tagUpdate = db.prepare('UPDATE nodes SET tags = ? WHERE id = ?');
  const tagsOf = db.prepare('SELECT tags FROM nodes WHERE id = ?');
  for (const id of referenced) { const r = tagsOf.get(id); if (r) tagUpdate.run(JSON.stringify([...new Set([...JSON.parse(r.tags), 'referenced'])]), id); }

  function httpCalls(child, cur, data) {
    if (child.type !== 'call_expression' || cur.isModule) return;
    if (cur.isExternal === undefined) cur.isExternal = calcTags(cur.node, data.fp).includes('external');
    if (!cur.isExternal) return;
    const info = calleeName(child.childForFieldName('function'));
    if (info && info.kind === 'member' && HTTP_CALL_METHODS.has(info.name.toLowerCase())) {
      const pathArg = extractPathArg(child);
      if (pathArg && pathArg.includes('/')) ins.httpCall.run(cur.id, repoName, info.name.toUpperCase(), pathArg, child.text.slice(0, 160));
    } else if (info && info.kind === 'plain' && info.name === 'fetch') {
      const argsNode = child.childForFieldName('arguments');
      const firstArg = argsNode && argsNode.namedChildCount > 0 ? argsNode.namedChild(0) : null;
      let pathArg = null;
      if (firstArg && (firstArg.type === 'string' || firstArg.type === 'template_string')) pathArg = extractPathArg(child);
      else if (firstArg && firstArg.type === 'identifier') pathArg = resolveLocalStringVar(child, firstArg.text);
      if (pathArg && pathArg.includes('/')) ins.httpCall.run(cur.id, repoName, extractFetchMethod(child), pathArg, child.text.slice(0, 160));
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

function inExports(node) {
  const a = node.parent && node.parent.parent;
  return !!a && a.type === 'assignment_expression' && /^(module\.)?exports\b/.test(a.childForFieldName('left').text);
}

// Files named by package.json `bin`, `main` or `scripts`: something outside the code starts them.
function packageScripts(repoDir) {
  const out = new Set();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
    const texts = [...Object.values(pkg.scripts || {}), ...(typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin || {})), pkg.main || ''];
    for (const t of texts) for (const m of String(t).matchAll(/[\w./-]+\.[mc]?[jt]sx?\b/g)) out.add(m[0].replace(/^\.\//, ''));
  } catch { /* no package.json at the root */ }
  return out;
}

module.exports = { id: 'ts', EXTS: SOURCE_EXTS, EXCLUDE_SUFFIXES: TS_EXCLUDE_SUFFIXES, process: processTsRepo };
