'use strict';
// TypeScript / JavaScript extraction (tree-sitter-typescript): functions, methods, arrow functions, NestJS and typera routes.
const TS = require('tree-sitter-typescript').typescript;
const TSX = require('tree-sitter-typescript').tsx;
const path = require('node:path');
const fs = require('node:fs');
const { Parser, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, classifyMemberReason, STDLIB_MEMBERS, parseSource, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags, firstChildOfType } = require('./common');
const { findField, findReturnType, findMembers, implementationsOf } = require('./typing');
const { dirOf } = require('./registry');
const cgConfig = require('./config');

const TS_EXCLUDE_SUFFIXES = [
  '.d.ts', '.test.ts', '.spec.ts', '.stories.ts',
  '.test.tsx', '.spec.tsx', '.stories.tsx', '.test.js', '.spec.js',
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

function resolveModulePath(fromFileAbs, spec) {
  if (!spec.startsWith('.')) return null; // bare specifier = external package
  const base = path.resolve(path.dirname(fromFileAbs), spec);
  const candidates = [
    base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
    path.join(base, 'index.ts'), path.join(base, 'index.tsx'),
    path.join(base, 'index.js'), path.join(base, 'index.jsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function parseImportsTs(root, absPath) {
  // localName -> { resolvedFile: absPath|null, exportedName: string }
  const imports = new Map();
  for (let i = 0; i < root.namedChildCount; i++) {
    const n = root.namedChild(i);
    if (n.type !== 'import_statement') continue;
    const srcNode = n.childForFieldName('source');
    if (!srcNode) continue;
    const spec = srcNode.text.replace(/^['"`]|['"`]$/g, '');
    const resolvedFile = resolveModulePath(absPath, spec);
    const clause = n.namedChild(0);
    if (!clause || clause.type !== 'import_clause') continue;
    for (let k = 0; k < clause.namedChildCount; k++) {
      const inner = clause.namedChild(k);
      if (inner.type === 'named_imports') {
        for (let j = 0; j < inner.namedChildCount; j++) {
          const spec2 = inner.namedChild(j);
          const nameNode = spec2.childForFieldName('name');
          const aliasNode = spec2.childForFieldName('alias');
          if (!nameNode) continue;
          const local = aliasNode ? aliasNode.text : nameNode.text;
          imports.set(local, { resolvedFile, exportedName: nameNode.text });
        }
      } else if (inner.type === 'namespace_import') {
        const local = inner.namedChild(0)?.text;
        if (local) imports.set(local, { resolvedFile, exportedName: '*' });
      } else if (inner.type === 'identifier') {
        imports.set(inner.text, { resolvedFile, exportedName: 'default' });
      }
    }
  }
  return imports;
}

function isExported(declNode) {
  let p = declNode.parent;
  for (let hop = 0; p && hop < 3; hop++, p = p.parent) {
    if (p.type === 'export_statement') return true;
  }
  return false;
}

/**
 * Walks a TS/JS file recursively, collecting function/method/constructor/arrow
 * declarations. Returns { decls, allNames, exportsMap }.
 */
function collectDeclsTs(fileRoot, repoName, fp) {
  const decls = [];       // [{id,type,name,qualifiedName,node,line,className}]
  const allNames = new Map();   // name -> id  (any declared binding in this file)
  const exportsMap = new Map(); // exportedName -> id

  function emit(type, name, qn, declNode, className) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className });
    if (!allNames.has(name)) allNames.set(name, id);
    if (!allNames.has(qn)) allNames.set(qn, id);
    if (isExported(declNode)) {
      exportsMap.set(name, id);
      exportsMap.set(qn, id);
    }
    return id;
  }

  function walkClass(classNode) {
    const nameNode = classNode.childForFieldName('name');
    const className = nameNode ? nameNode.text : `__anon_L${classNode.startPosition.row + 1}`;
    const body = classNode.childForFieldName('body');
    if (!body) return;
    let controllerRaw = null;
    // Decorators written before `export class` hang off the export_statement, not the class.
    const decoOwners = classNode.parent && classNode.parent.type === 'export_statement' ? [classNode.parent, classNode] : [classNode];
    for (const owner of decoOwners) for (let i = 0; i < owner.namedChildCount; i++) {
      const cd = owner.namedChild(i);
      if (cd.type !== 'decorator') continue;
      const ce = cd.namedChild(0);
      const fn = ce && ce.type === 'call_expression' ? ce.childForFieldName('function') : null;
      if (fn && fn.text === 'Controller') controllerRaw = pathArgRaw(ce) || '';
    }
    let pendingDecorators = [];
    for (let i = 0; i < body.childCount; i++) {
      const c = body.child(i);
      if (c.type === 'decorator') {
        const callee = c.namedChild(0);
        let decName = null;
        let decPath = null;
        let decRaw = null;
        if (callee) {
          if (callee.type === 'call_expression') {
            const fnNode = callee.childForFieldName('function');
            decName = fnNode ? fnNode.text : null;
            decPath = extractPathArg(callee);
            decRaw = pathArgRaw(callee);
          } else if (callee.type === 'identifier') {
            decName = callee.text;
          }
        }
        if (decName) pendingDecorators.push({ name: decName, path: decPath, raw: decRaw });
        continue;
      }
      if (c.type === 'method_definition') {
        const mNameNode = c.childForFieldName('name');
        const mName = mNameNode ? mNameNode.text : '__anon';
        const type = mName === 'constructor' ? 'constructor' : 'method';
        const qn = `${className}.${mName}`;
        const id = emit(type, mName, qn, c, className);
        const decos = pendingDecorators;
        pendingDecorators = [];
        walkBody(c, id, className, decos);
        if (declMeta.has(id)) declMeta.get(id).controllerRaw = controllerRaw;
      } else {
        pendingDecorators = [];
      }
    }
  }

  function walkBody(node, enclosingId, className, decorators) {
    // recurse into function/method bodies to find nested decls (callbacks etc.)
    for (let i = 0; i < node.namedChildCount; i++) {
      walkNode(node.namedChild(i), className);
    }
    if (enclosingId) declMeta.set(enclosingId, { decorators: decorators || [] });
  }

  const declMeta = new Map(); // id -> { decorators }

  function walkNode(node, className) {
    if (!node) return;
    switch (node.type) {
      case 'function_declaration': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const id = emit('function', nameNode.text, nameNode.text, node);
          walkBody(node, id, className, []);
          return;
        }
        break;
      }
      case 'class_declaration':
      case 'class': {
        walkClass(node);
        return;
      }
      case 'variable_declarator': {
        const valueNode = node.childForFieldName('value');
        const nameNode = node.childForFieldName('name');
        const typera = nameNode && nameNode.type === 'identifier' ? detectTyperaRoute(valueNode) : null;
        if (typera) {
          const id = emit('arrow', nameNode.text, nameNode.text, node);
          walkBody(valueNode, id, className, []);
          declMeta.get(id).route = typera;
          return;
        }
        if (valueNode && nameNode && nameNode.type === 'identifier' &&
            (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression')) {
          const id = emit('arrow', nameNode.text, nameNode.text, node);
          walkBody(valueNode, id, className, []);
          return;
        }
        break;
      }
      case 'method_definition': {
        // object literal shorthand methods — treated like functions, not class methods
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const id = emit('method', nameNode.text, nameNode.text, node);
          walkBody(node, id, className, []);
          return;
        }
        break;
      }
      default:
        break;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i), className);
  }

  for (let i = 0; i < fileRoot.namedChildCount; i++) walkNode(fileRoot.namedChild(i), null);

  return { decls, allNames, exportsMap, declMeta };
}

function findEnclosingCallable(node, boundaryTypes) {
  let p = node.parent;
  while (p) {
    if (boundaryTypes.has(p.type)) return p;
    p = p.parent;
  }
  return null;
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

function checkIsEntryPointTs(declNode, fp, decoratorNames, isArrow) {
  if (decoratorNames && decoratorNames.some(d => ENTRY_DECORATORS.has(d.name))) return true;
  // arrow/function-expression registered directly as a route handler argument:
  // router.get('/x', (req,res) => {...})
  if (isArrow) {
    const p1 = declNode.parent;       // variable_declarator OR arguments
    const grandparent = p1 && p1.parent;
    if (grandparent && grandparent.type === 'call_expression') {
      const txt = grandparent.text.slice(0, 120);
      if (/\.(get|post|put|delete|patch|all|route)\s*\(/i.test(txt)) return true;
    }
  }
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
  const strip = t => t.replace(/^['"`]|['"`]$/g, '');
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

/**
 * Determines {method, path} for a server-side route/handler declaration —
 * either a NestJS-style decorator (`@Get('/x')`) or a direct registration
 * (`router.post('/x', handler)`). Returns null if not route-like or if the
 * path argument isn't a static literal.
 */
function detectRouteInfo(declNode, decoratorsList, isArrow) {
  if (decoratorsList && decoratorsList.length) {
    for (const dec of decoratorsList) {
      const method = HTTP_METHOD_BY_DECORATOR[dec.name];
      if (method) return { method, path: dec.path || null };
    }
  }
  if (isArrow) {
    const p1 = declNode.parent;
    const grandparent = p1 && p1.parent;
    if (grandparent && grandparent.type === 'call_expression') {
      const fnNode = grandparent.childForFieldName('function');
      if (fnNode && fnNode.type === 'member_expression') {
        const propNode = fnNode.childForFieldName('property');
        const verb = propNode ? propNode.text.toUpperCase() : null;
        if (verb && ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL'].includes(verb)) {
          return { method: verb, path: extractPathArg(grandparent) };
        }
      }
    }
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

function collectTsTypeInfo(root, types) {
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
            const fn = m.childForFieldName('name'), ft = tsTypeName(m.childForFieldName('type'));
            if (fn && ft) t.fields.set(fn.text, ft);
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
  if (exprNode.type === 'identifier') return { kind: 'plain', name: exprNode.text, object: null };
  if (exprNode.type === 'member_expression') {
    const propNode = exprNode.childForFieldName('property');
    const objNode = exprNode.childForFieldName('object');
    if (!propNode) return null;
    return { kind: 'member', name: propNode.text, object: objNode };
  }
  return null;
}

function processTsRepo(repoName, db, ins) {
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const files = collectFiles(repoDir, ['.ts', '.tsx', '.js', '.jsx'], TS_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(4)} files`);
  if (files.length === 0) return;

  const parser = new Parser();

  // Pass 1: parse every file, collect decls + imports
  const perFile = new Map(); // absPath -> { tree, fp, decls, allNames, exportsMap, importsMap, declMeta }
  const byNameAnywhere = new Map(); // name -> [id,...]  (repo-wide heuristic fallback)
  const tsConsts = new Map();      // flattened string constants of the repo (route paths)
  const rawRoutes = [];            // [{id, method, controller, raw}]
  const tsTc = { types: new Map(), byTypeMember: byNameAnywhere, abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  let globalPrefixExpr = null;
  let nodeCount = 0;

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
    const { decls, allNames, exportsMap, declMeta } = collectDeclsTs(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;
    const importsMap = parseImportsTs(tree.rootNode, abs);
    collectTsConstants(tree.rootNode, tsConsts);
    collectTsTypeInfo(tree.rootNode, tsTc.types);
    if (!globalPrefixExpr) { const gp = /setGlobalPrefix\(\s*([^,)]+)/.exec(src); if (gp) globalPrefixExpr = gp[1].trim(); }

    for (const d of decls) {
      const line = d.line;
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      const decorators = (declMeta.get(d.id) || {}).decorators || [];
      const typera = (declMeta.get(d.id) || {}).route || null;
      const isHandlerCallback = d.type === 'arrow' || d.type === 'function';
      const entry = typera || checkIsEntryPointTs(d.node, fp, decorators, isHandlerCallback) ? 1 : 0;
      const routeInfo = typera ? { method: typera.method, path: typera.raw } : detectRouteInfo(d.node, decorators, isHandlerCallback);
      const sig = d.type === 'function' || d.type === 'arrow' ? `${d.name}()` : `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${line}`,
        repoName, fp, comp, entry, JSON.stringify(tags),
        routeInfo ? routeInfo.method : null, routeInfo ? routeInfo.path : null);
      nodeCount++;
      if (routeInfo) {
        const rd = decorators.find(x => HTTP_METHOD_BY_DECORATOR[x.name]);
        if (rd && rd.raw != null) rawRoutes.push({ id: d.id, method: routeInfo.method, controller: (declMeta.get(d.id) || {}).controllerRaw || '', raw: rd.raw });
        else if (typera) rawRoutes.push({ id: d.id, method: typera.method, controller: '', raw: typera.raw });
      }
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
        if (d.node.type === 'method_definition') {
          const rt = tsTypeName(d.node.childForFieldName('return_type'));
          if (rt && !tsTc.retTypes.has(memberKey)) tsTc.retTypes.set(memberKey, rt);
        }
      }
    }

    perFile.set(abs, { tree, fp, decls, allNames, exportsMap, importsMap, declMeta });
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
    if (globalPrefixExpr) prefix = /^['"`]/.test(globalPrefixExpr) ? globalPrefixExpr.replace(/^['"`]|['"`]$/g, '') : resolveTemplate(`\${${globalPrefixExpr}}`, tsConsts);
    if (prefix === '*') prefix = '';
    const upd = db.prepare('UPDATE nodes SET route_method = ?, route_path = ? WHERE id = ?');
    for (const r of rawRoutes) {
      upd.run(r.method, joinRoutePath(prefix, resolveTemplate(r.controller, tsConsts), resolveTemplate(r.raw, tsConsts)), r.id);
    }
  }

  // exports index across the repo: absFile -> exportsMap
  const exportsByFile = new Map();
  for (const [abs, data] of perFile) exportsByFile.set(abs, data.exportsMap);

  // Pass 2: walk call/new expressions inside each decl's body
  let edgeCount = 0;
  const BOUNDARY_TYPES = new Set(['function_declaration', 'method_definition', 'arrow_function', 'function_expression']);

  function resolveCallee(info, fromAbs, fromData, enclosingClassName) {
    // Returns { id, how } on a match, or { id: null, cands } (cands = competing node ids when ambiguous).
    if (info.kind === 'plain') {
      // 1. local file declaration
      if (fromData.allNames.has(info.name)) return { id: fromData.allNames.get(info.name), how: 'same-file' };
      // 2. imported binding
      const imp = fromData.importsMap.get(info.name);
      if (imp && imp.resolvedFile) {
        const targetExports = exportsByFile.get(imp.resolvedFile);
        if (targetExports) {
          const key = imp.exportedName === 'default' ? info.name : imp.exportedName;
          if (targetExports.has(key)) return { id: targetExports.get(key), how: 'import' };
          if (targetExports.has(info.name)) return { id: targetExports.get(info.name), how: 'import' };
        }
      }
      // 3. repo-wide heuristic (unambiguous only)
      const candidates = byNameAnywhere.get(info.name);
      if (candidates && candidates.length === 1) return { id: candidates[0], how: 'unique-name' };
      return { id: null, cands: candidates && candidates.length > 1 ? candidates : null };
    }
    if (info.kind === 'member') {
      // this.foo() — cheap, high-confidence heuristic (2.1.1): resolve directly
      // against the enclosing class's own members before falling back to a
      // repo-wide name search, which can't distinguish same-class dispatch
      // from an unrelated same-named method elsewhere in the repo.
      if (enclosingClassName && info.object && info.object.text === 'this') {
        const same = byNameAnywhere.get(`${enclosingClassName}.${info.name}`);
        if (same && same.length === 1) return { id: same[0], how: 'same-class' };
      }
      // service.foo() / SomeClass.staticFoo() — no type info available.
      // heuristic: unambiguous repo-wide name match on the bare method name.
      if (info.object && info.object.type === 'identifier' && /^[A-Z]/.test(info.object.text)) {
        const stat = byNameAnywhere.get(`${info.object.text}.${info.name}`);
        if (stat && stat.length === 1) return { id: stat[0], how: 'receiver-type' };
        if (JS_GLOBAL_TYPES.has(info.object.text)) return { id: null, cands: null };
      }
      if (STDLIB_MEMBERS.has(info.name)) return { id: null, cands: null };
      const candidates = byNameAnywhere.get(info.name);
      if (candidates && candidates.length === 1) return { id: candidates[0], how: 'unique-member-name' };
      return { id: null, cands: candidates && candidates.length > 1 ? candidates : null };
    }
    return { id: null, cands: null };
  }

  for (const [abs, data] of perFile) {
    const { fp, decls } = data;
    for (const d of decls) {
      const isExternalDecl = calcTags(d.node, fp).includes('external');
      // The route chain's own `.get('/x')`, `.use(..)`, `.handler(..)` calls are wiring, not outbound calls.
      const routeChainIds = ((data.declMeta.get(d.id) || {}).route || {}).chainIds || null;
      let tcx = null;
      const tsContext = () => {
        if (!tcx) tcx = { tc: tsTc, owner: d.className && tsTc.types.has(d.className) ? d.className : null, env: tsLocalEnv(d.node) };
        return tcx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          // stop descending into a nested callable — it's handled as its own decl
          if (child !== node && BOUNDARY_TYPES.has(child.type) && child !== d.node) {
            walkCalls(child);
            continue;
          }
          if ((child.type === 'call_expression' && !(routeChainIds && routeChainIds.has(child.id))) || child.type === 'new_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const isAsync = child.parent && child.parent.type === 'await_expression' ? 1 : 0;
            const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
            let info, calleeText;
            if (child.type === 'new_expression') {
              const ctor = child.childForFieldName('constructor');
              calleeText = ctor ? ctor.text : child.text.slice(0, 80);
              info = ctor && ctor.type === 'identifier'
                ? { kind: 'plain', name: `${ctor.text}.constructor`, object: null }
                : null;
              if (info) {
                // constructor lookup falls back to className if no ".constructor" node found
                const direct = resolveCallee(info, abs, data, d.className);
                if (direct.id) {
                  db_insertEdge(d.id, direct.id, site, repoName, isAsync, isConditional, 0, direct.how);
                  edgeCount++;
                } else {
                  const alt = resolveCallee({ kind: 'plain', name: ctor.text, object: null }, abs, data, d.className);
                  if (alt.id) { db_insertEdge(d.id, alt.id, site, repoName, isAsync, isConditional, 0, alt.how); edgeCount++; }
                  else ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName, alt.cands || direct.cands);
                }
              } else {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
              }
            } else {
              const fnNode = child.childForFieldName('function');
              calleeText = fnNode ? fnNode.text : child.text.slice(0, 80);
              info = calleeName(fnNode);
              if (info && info.kind === 'member' && isExternalDecl && HTTP_CALL_METHODS.has(info.name.toLowerCase())) {
                const pathArg = extractPathArg(child);
                if (pathArg && pathArg.includes('/')) {
                  ins.httpCall.run(d.id, repoName, info.name.toUpperCase(), pathArg, child.text.slice(0, 160));
                }
              } else if (info && info.kind === 'plain' && info.name === 'fetch' && isExternalDecl) {
                // fetch(url, { method: 'POST', ... }) — url is usually a local
                // const built from a template literal a few lines above.
                const argsNode = child.childForFieldName('arguments');
                const firstArg = argsNode && argsNode.namedChildCount > 0 ? argsNode.namedChild(0) : null;
                let pathArg = null;
                if (firstArg && (firstArg.type === 'string' || firstArg.type === 'template_string')) {
                  pathArg = extractPathArg(child);
                } else if (firstArg && firstArg.type === 'identifier') {
                  pathArg = resolveLocalStringVar(child, firstArg.text);
                }
                if (pathArg && pathArg.includes('/')) {
                  ins.httpCall.run(d.id, repoName, extractFetchMethod(child), pathArg, child.text.slice(0, 160));
                }
              }
              if (!info) {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
              } else if (info.kind === 'member' && info.object && (() => {
                // receiver type known (this.service.m(), typed local, chained call): resolve through the type
                const rt = typeOfTsExpr(info.object, tsContext());
                if (!rt) return false;
                let ids = findMembers(rt.type, info.name, tsTc), how = 'receiver-type';
                if (!ids) { ids = implementationsOf(rt.type, info.name, tsTc); how = 'implementation'; }
                if (ids && ids.length) {
                  for (const id of ids.slice(0, 6)) { db_insertEdge(d.id, id, site, repoName, isAsync, isConditional, 1, how); edgeCount++; }
                } else {
                  ins.unres.run(d.id, calleeText.slice(0, 80), site, tsTc.types.has(rt.type) ? REASON_TYPE_ALIAS : REASON_EXTERNAL, repoName);
                }
                return true;
              })()) {
                // handled by the typed path
              } else {
                const resolved = resolveCallee(info, abs, data, d.className);
                if (resolved.id) {
                  // is_dynamic: a 'member' callee (obj.method()) is resolved purely
                  // by an unambiguous-name heuristic with no type checker backing
                  // it -- a different repo-wide method of the same name would
                  // dispatch differently, unlike a 'plain' direct function
                  // reference, which is statically certain.
                  const isDynamic = info.kind === 'member' ? 1 : 0;
                  db_insertEdge(d.id, resolved.id, site, repoName, isAsync, isConditional, isDynamic, resolved.how);
                  edgeCount++;
                } else {
                  const reason = info.kind === 'member' ? classifyMemberReason(info.name, 'ts') : REASON_EXTERNAL;
                  ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, resolved.cands);
                }
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  function db_insertEdge(fromId, toId, site, fromRepo, isAsync, isConditional, isDynamic, how) {
    const toRepo = toId.split(':')[0];
    ins.edge.run(fromId, toId, site, fromRepo, toRepo, toRepo !== fromRepo ? 1 : 0, isAsync, isConditional || 0, isDynamic || 0, how);
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}


module.exports = { id: 'ts', EXTS: ['.ts', '.tsx', '.js', '.jsx'], EXCLUDE_SUFFIXES: TS_EXCLUDE_SUFFIXES, process: processTsRepo };
