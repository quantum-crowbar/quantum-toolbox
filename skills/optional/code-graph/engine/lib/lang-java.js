'use strict';
// Java extraction (tree-sitter-java): methods, constructors, Spring routes, receiver typing.
const Java = require('tree-sitter-java');
const fs = require('node:fs');
const { Parser, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, classifyMemberReason, parseSource, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags, firstChildOfType } = require('./common');
const { findField, findReturnType, findMembers, implementationsOf } = require('./typing');
const { dirOf } = require('./registry');
const links = require('./links');

const JAVA_EXCLUDE_SUFFIXES = ['Test.java', 'Tests.java', 'IT.java'];

// ─── Java extraction ─────────────────────────────────────────────────────
// Simplified vs. TS: no cross-file import resolution (Java classpath resolution
// without a build graph is out of scope for tree-sitter alone); relies on
// same-file + repo-wide unambiguous-name heuristic, same as TS member calls.

// Spring annotations that mark a method as an entry point (broader entry-point
// detection, checklist Phase 1 "Entry points marked") — HTTP route handlers
// (@*Mapping), message consumers (@KafkaListener, @MessageMapping), scheduled
// jobs (@Scheduled), and generic application event handlers (@EventListener).
const JAVA_ENTRY_ANNOTATIONS = new Set([
  'GetMapping', 'PostMapping', 'PutMapping', 'DeleteMapping', 'PatchMapping',
  'RequestMapping', 'KafkaListener', 'MessageMapping', 'Scheduled', 'EventListener',
]);
const JAVA_HTTP_METHOD_BY_ANNOTATION = {
  GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT',
  DeleteMapping: 'DELETE', PatchMapping: 'PATCH',
};

// Best-effort extraction of a Java method's annotations (from its `modifiers`
// child) — name + raw argument-list text (good enough to regex a path/method
// literal out of, no need for a full annotation-value AST walk).
function extractJavaAnnotations(methodNode) {
  const result = [];
  for (let i = 0; i < methodNode.childCount; i++) {
    const c = methodNode.child(i);
    if (c.type !== 'modifiers') continue;
    for (let j = 0; j < c.namedChildCount; j++) {
      const m = c.namedChild(j);
      if (m.type !== 'marker_annotation' && m.type !== 'annotation') continue;
      const nameNode = m.childForFieldName('name');
      if (!nameNode) continue;
      const argsNode = m.type === 'annotation' ? m.childForFieldName('arguments') : null;
      result.push({ name: nameNode.text, argsText: argsNode ? argsNode.text : null });
    }
  }
  return result;
}

function isJavaEntryPoint(annotations) {
  return annotations.some(a => JAVA_ENTRY_ANNOTATIONS.has(a.name));
}

// Determines {method, path} from a Spring route-mapping annotation. Returns
// null for non-HTTP entry points (e.g. @KafkaListener, @Scheduled).
function detectJavaRouteInfo(annotations) {
  for (const a of annotations) {
    const method = JAVA_HTTP_METHOD_BY_ANNOTATION[a.name];
    if (method) {
      const pathMatch = a.argsText && a.argsText.match(/"([^"]+)"/);
      return { method, path: pathMatch ? pathMatch[1] : null };
    }
    if (a.name === 'RequestMapping') {
      const pathMatch = a.argsText && a.argsText.match(/"([^"]+)"/);
      const methodMatch = a.argsText && a.argsText.match(/RequestMethod\.(\w+)/);
      return { method: methodMatch ? methodMatch[1] : null, path: pathMatch ? pathMatch[1] : null };
    }
  }
  return null;
}

function collectDeclsJava(fileRoot, repoName, fp) {
  const decls = [];
  const allNames = new Map();

  function emit(type, name, qn, declNode, className, entry, routeInfo, abstract) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({
      id, type, name, qualifiedName: qn, node: declNode, line, className,
      entry: entry ? 1 : 0, routeInfo: routeInfo || null, abstract: !!abstract,
    });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function walkClassBody(body, className) {
    for (let i = 0; i < body.namedChildCount; i++) {
      const c = body.namedChild(i);
      if (c.type === 'method_declaration') {
        const nameNode = c.childForFieldName('name');
        const mName = nameNode ? nameNode.text : '__anon';
        const annotations = extractJavaAnnotations(c);
        emit('method', mName, `${className}.${mName}`, c, className,
          isJavaEntryPoint(annotations), detectJavaRouteInfo(annotations), !c.childForFieldName('body'));
      } else if (c.type === 'constructor_declaration') {
        emit('constructor', 'constructor', `${className}.constructor`, c, className);
      } else if (c.type === 'class_declaration' || c.type === 'interface_declaration' || c.type === 'record_declaration' || c.type === 'enum_declaration') {
        const nested = c.childForFieldName('name');
        const nestedName = nested ? nested.text : '__anon';
        const nestedBody = c.childForFieldName('body');
        if (nestedBody) walkClassBody(nestedBody, `${className}.${nestedName}`);
      }
    }
  }

  function walkNode(node) {
    if (!node) return;
    if (node.type === 'class_declaration' || node.type === 'interface_declaration' || node.type === 'enum_declaration' || node.type === 'record_declaration') {
      const nameNode = node.childForFieldName('name');
      const className = nameNode ? nameNode.text : `__anon_L${node.startPosition.row + 1}`;
      const body = node.childForFieldName('body');
      if (body) walkClassBody(body, className);
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i));
  }

  walkNode(fileRoot);
  return { decls, allNames };
}

// ─── Receiver typing (Java) ──────────────────────────────────────────────────
// Same idea as the Kotlin/Swift pass: fields, parameters and locals with a declared (or constructed) type give
// `recv.m()` a receiver type; resolution then goes through `Type.m`, supertypes and interface implementations.
function javaTypeName(n) {
  if (!n) return null;
  if (n.type === 'type_identifier') return n.text === 'var' ? null : n.text;
  if (n.type === 'generic_type') { const f = firstChildOfType(n, 'type_identifier') || firstChildOfType(n, 'scoped_type_identifier'); return javaTypeName(f); }
  if (n.type === 'scoped_type_identifier') { let last = null; for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text; return last; }
  return null;
}

function collectJavaTypeInfo(root, types) {
  (function walk(n) {
    if (n.type === 'class_declaration' || n.type === 'interface_declaration' || n.type === 'enum_declaration' || n.type === 'record_declaration') {
      const nm = n.childForFieldName('name');
      if (nm) {
        let t = types.get(nm.text);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(nm.text, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'superclass') { const s = javaTypeName(c.namedChild(0)); if (s) t.supers.add(s); }
          else if (c.type === 'super_interfaces' || c.type === 'extends_interfaces') {
            const tl = firstChildOfType(c, 'type_list');
            if (tl) for (let j = 0; j < tl.namedChildCount; j++) { const s = javaTypeName(tl.namedChild(j)); if (s) t.supers.add(s); }
          } else if (c.type === 'formal_parameters') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const p = c.namedChild(j);
              const ty = javaTypeName(p.childForFieldName('type')), pn = p.childForFieldName('name');
              if (ty && pn) t.fields.set(pn.text, ty);
            }
          }
        }
        const body = n.childForFieldName('body');
        if (body) for (let i = 0; i < body.namedChildCount; i++) {
          const f = body.namedChild(i);
          if (f.type !== 'field_declaration') continue;
          const ty = javaTypeName(f.childForFieldName('type'));
          if (!ty) continue;
          for (let j = 0; j < f.namedChildCount; j++) {
            const v = f.namedChild(j);
            const vn = v.type === 'variable_declarator' ? v.childForFieldName('name') : null;
            if (vn) t.fields.set(vn.text, ty);
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

function javaLocalEnv(methodNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'formal_parameter' || c.type === 'spread_parameter') {
        const ty = javaTypeName(c.childForFieldName('type')) || javaTypeName(c.namedChild(0));
        const nm = c.childForFieldName('name') || firstChildOfType(c, 'variable_declarator');
        const id = nm && nm.type === 'variable_declarator' ? nm.childForFieldName('name') : nm;
        if (ty && id) env.set(id.text, ty);
      } else if (c.type === 'local_variable_declaration') {
        const declared = javaTypeName(c.childForFieldName('type'));
        for (let j = 0; j < c.namedChildCount; j++) {
          const v = c.namedChild(j);
          if (v.type !== 'variable_declarator') continue;
          const vn = v.childForFieldName('name'), val = v.childForFieldName('value');
          const ty = declared || (val && val.type === 'object_creation_expression' ? javaTypeName(val.childForFieldName('type')) : null);
          if (vn && ty) env.set(vn.text, ty);
        }
      } else if (c.type === 'enhanced_for_statement') {
        const ty = javaTypeName(c.childForFieldName('type')), nm = c.childForFieldName('name');
        if (ty && nm) env.set(nm.text, ty);
      }
      if (c.type !== 'method_declaration' && c.type !== 'class_declaration') walk(c);
    }
  })(methodNode);
  return env;
}

function typeOfJavaExpr(n, cx) {
  if (!n) return null;
  const tc = cx.tc;
  switch (n.type) {
    case 'this': return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression': return typeOfJavaExpr(n.namedChild(0), cx);
    case 'cast_expression': { const t = javaTypeName(n.childForFieldName('type')); return t ? { type: t } : null; }
    case 'object_creation_expression': { const t = javaTypeName(n.childForFieldName('type')); return t ? { type: t } : null; }
    case 'identifier': {
      if (cx.env.has(n.text)) return { type: cx.env.get(n.text) };
      if (cx.owner) { const ft = findField(cx.owner, n.text, tc); if (ft) return { type: ft }; }
      return /^[A-Z]/.test(n.text) ? { type: n.text, isStatic: true } : null;
    }
    case 'field_access': {
      const base = typeOfJavaExpr(n.childForFieldName('object'), cx), f = n.childForFieldName('field');
      if (!base || !f) return null;
      const ft = findField(base.type, f.text, tc);
      if (ft) return { type: ft };
      return base.isStatic && /^[A-Z]/.test(f.text) ? { type: f.text, isStatic: true } : null;
    }
    case 'method_invocation': {
      const obj = n.childForFieldName('object'), nm = n.childForFieldName('name');
      const base = obj ? typeOfJavaExpr(obj, cx) : (cx.owner ? { type: cx.owner } : null);
      const rt = base && nm ? findReturnType(base.type, nm.text, tc) : null;
      return rt ? { type: rt } : null;
    }
    default: return null;
  }
}

const JAVA_STDLIB_MEMBERS = new Set([
  'get', 'put', 'add', 'size', 'stream', 'collect', 'orElse', 'orElseThrow', 'isPresent', 'equals', 'hashCode',
  'getMessage', 'name', 'toString', 'getClass', 'values', 'valueOf', 'of', 'ofNullable', 'getPath', 'getBody',
  'getHeaders', 'getRequest', 'map', 'filter', 'forEach', 'toList', 'isEmpty', 'contains', 'append', 'format',
]);

function processJavaRepo(repoName, db, ins) {
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const files = collectFiles(repoDir, ['.java'], JAVA_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(4)} files (java)`);
  if (files.length === 0) return;

  const parser = new Parser();
  parser.setLanguage(Java);

  const perFile = new Map();
  const byNameAnywhere = new Map();
  const tc = { types: new Map(), byTypeMember: new Map(), abstractIds: new Set(), subs: new Map(), binds: new Map(), retTypes: new Map() };
  const addTypeMember = (key, id) => {
    if (!tc.byTypeMember.has(key)) tc.byTypeMember.set(key, []);
    tc.byTypeMember.get(key).push(id);
  };
  let nodeCount = 0;

  const cv = cov(repoName);
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames } = collectDeclsJava(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;
    collectJavaTypeInfo(tree.rootNode, tc.types);

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      if (d.abstract) tags.push('abstract');
      const sig = `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${d.line}`,
        repoName, fp, comp, d.entry || 0, JSON.stringify(tags),
        d.routeInfo ? d.routeInfo.method : null, d.routeInfo ? d.routeInfo.path : null);
      nodeCount++;
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      const memberKey = `${d.className}.${d.name}`;
      if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
      byNameAnywhere.get(memberKey).push(d.id);
      const lastSeg = d.className.split('.').pop();
      addTypeMember(`${lastSeg}.${d.name}`, d.id);
      if (d.abstract) tc.abstractIds.add(d.id);
      if (d.type === 'method') {
        const rt = javaTypeName(d.node.childForFieldName('type'));
        if (rt && !tc.retTypes.has(`${lastSeg}.${d.name}`)) tc.retTypes.set(`${lastSeg}.${d.name}`, rt);
      }
    }
    perFile.set(abs, { fp, root: tree.rootNode, decls, allNames });
  }
  for (const [name, info] of tc.types) {
    for (const s of info.supers) {
      if (!tc.subs.has(s)) tc.subs.set(s, new Set());
      tc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(5)} nodes`);

  let edgeCount = 0;
  const BOUNDARY_TYPES = new Set(['method_declaration', 'constructor_declaration']);

  for (const [abs, data] of perFile) {
    const { fp, decls, allNames } = data;
    for (const d of decls) {
      let cx = null;
      const typingContext = () => {
        if (cx) return cx;
        const owner = d.className.split('.').reverse().find(s => tc.types.has(s)) || null;
        cx = { tc, owner, env: javaLocalEnv(d.node) };
        return cx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child !== node && BOUNDARY_TYPES.has(child.type) && child !== d.node) {
            walkCalls(child);
            continue;
          }
          if (child.type === 'method_invocation' || child.type === 'object_creation_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            let name, calleeText, receiver;
            if (child.type === 'object_creation_expression') {
              const typeNode = child.childForFieldName('type');
              name = typeNode ? `${typeNode.text}.constructor` : null;
              calleeText = typeNode ? typeNode.text : child.text.slice(0, 80);
            } else {
              const nameNode = child.childForFieldName('name');
              name = nameNode ? nameNode.text : null;
              calleeText = nameNode ? nameNode.text : child.text.slice(0, 80);
              receiver = child.childForFieldName('object');
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else {
              // this.foo() — cheap same-class heuristic (2.1.1), then declared receiver types, then name-based fallbacks.
              let targets = [], cands = null, typedMiss = null;
              const isCreation = child.type === 'object_creation_expression';
              const isThis = !!(receiver && receiver.type === 'this');
              if (isThis && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) targets = [{ id: same[0], how: 'same-class' }];
              }
              if (!targets.length && !isCreation) {
                const c = typingContext();
                const typeNameOf = isThis ? { type: c.owner } : (receiver ? (receiver.type === 'super' ? null : typeOfJavaExpr(receiver, c)) : (c.owner ? { type: c.owner } : null));
                if (receiver && receiver.type === 'super') {
                  const sup = c.owner && tc.types.get(c.owner) ? tc.types.get(c.owner).supers : [];
                  let found = null;
                  for (const s of sup) { found = findMembers(s, name, tc); if (found) break; }
                  if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'receiver-type' }));
                  else typedMiss = { known: false };
                } else if (typeNameOf && typeNameOf.type) {
                  const found = findMembers(typeNameOf.type, name, tc);
                  if (found) {
                    const how = (!receiver || isThis) ? 'same-class' : 'receiver-type';
                    targets = found.slice(0, 4).map(id => ({ id, how }));
                    if (found.some(id => tc.abstractIds.has(id))) {
                      for (const id of implementationsOf(typeNameOf.type, name, tc)) targets.push({ id, how: 'implementation' });
                    }
                  } else if (receiver) typedMiss = { known: tc.types.has(typeNameOf.type) };
                }
                if (!targets.length && !typedMiss && receiver && !isThis && JAVA_STDLIB_MEMBERS.has(name)) typedMiss = { known: false };
              }
              if (!targets.length && !typedMiss) {
                const sameFile = allNames.get(name);
                if (sameFile) targets = [{ id: sameFile, how: receiver ? 'same-file-name' : 'same-file' }];
              }
              if (!targets.length && !typedMiss) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) targets = [{ id: candidates[0], how: receiver ? 'unique-member-name' : 'unique-name' }];
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              if (targets.length === 1 && targets[0].id === d.id && receiver && !isThis && targets[0].how !== 'receiver-type') targets = [];
              if (targets.length) {
                const isDynamic = isCreation ? 0 : (receiver ? 1 : 0);
                const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
                for (const t of targets) {
                  ins.edge.run(d.id, t.id, site, repoName, repoName, 0, 0, isConditional, isDynamic, t.how);
                  edgeCount++;
                }
              } else {
                const reason = isCreation
                  ? REASON_EXTERNAL
                  : (typedMiss ? (typedMiss.known ? REASON_TYPE_ALIAS : REASON_EXTERNAL) : classifyMemberReason(name, 'java'));
                ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, cands);
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  links.scan({ lang: 'java', repoName, db, ins, files: [...perFile.values()] });
  return { nodeCount, edgeCount };
}


module.exports = { id: 'java', EXTS: ['.java'], EXCLUDE_SUFFIXES: JAVA_EXCLUDE_SUFFIXES, process: processJavaRepo };
