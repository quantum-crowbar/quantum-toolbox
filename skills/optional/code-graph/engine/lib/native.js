'use strict';
// Engine shared by the Kotlin and Swift extractors; language specifics arrive as hooks (recoverParse, onDecl, onCall).
const fs = require('node:fs');
const { Parser, REPO_EXCLUDE_PREFIXES, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, classifyMemberReason, STDLIB_MEMBERS, parseSource, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags, firstChildOfType } = require('./common');
const { findField, resolveDep, findReturnType, findMembers, implementationsOf } = require('./typing');
const { dirOf } = require('./registry');
const links = require('./links');

// ─── Kotlin / Swift (native mobile) ─────────────────────────────────────────
// Both grammars share the same shape for our purposes: a container
// (class_declaration/object_declaration/protocol_declaration/...) holding a
// class_body of function_declaration nodes, plus top-level function_declaration
// nodes; calls are call_expression(simple_identifier | navigation_expression).
// No type-checker backing this (same simplicity tier as the existing Java
// pass) — same-file scope + repo-wide-unambiguous-name heuristic only.

// Native app request paths (Retrofit annotations, Swift session-manager calls) are only recorded for production code.
const NATIVE_TEST_PATH = /(^|\/)(test|tests|androidTest|testFixtures|[A-Za-z]*Tests?|Mocks?)(\/|$)/;

function collectDeclsCLike(fileRoot, repoName, fp, containerTypes) {
  const decls = [];
  const allNames = new Map();

  function emit(type, name, qn, declNode, className, containerNode, abstract, closure) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className, containerNode: containerNode || null, abstract: !!abstract, closure: !!closure });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function bodyOf(node) {
    return firstChildOfType(node, 'class_body') || firstChildOfType(node, 'enum_class_body') || firstChildOfType(node, 'protocol_body');
  }

  // Interface/protocol requirements and abstract members have no body: kept as nodes (call targets, API surface) but tagged 'abstract'.
  function hasBody(fn) {
    return !!firstChildOfType(fn, 'function_body') || (fn.type === 'init_declaration' && fn.text.includes('{'));
  }

  // The Kotlin/Swift grammars wrap members they cannot fully parse in ERROR nodes; look through them.
  function members(parent, out) {
    for (let i = 0; i < parent.namedChildCount; i++) {
      const c = parent.namedChild(i);
      if (c.type === 'ERROR') members(c, out); else out.push(c);
    }
    return out;
  }

  function containerName(node) {
    const nameNode = firstChildOfType(node, 'type_identifier') || firstChildOfType(node, 'user_type');
    if (nameNode) return nameNode.text;
    return node.type === 'companion_object' ? 'Companion' : `__anon_L${node.startPosition.row + 1}`;
  }

  function walkBody(body, className, containerNode) {
    for (const c of members(body, [])) {
      if (c.type === 'function_declaration' || c.type === 'init_declaration' || c.type === 'protocol_function_declaration') {
        const nameNode = c.type === 'init_declaration' ? null : firstChildOfType(c, 'simple_identifier');
        const mName = c.type === 'init_declaration' ? 'init' : (nameNode ? nameNode.text : '__anon');
        const qn = `${className}.${mName}`;
        emit('method', mName, qn, c, className, containerNode, c.type === 'protocol_function_declaration' || !hasBody(c));
        collectNested(c, qn);
      } else if (containerTypes.has(c.type)) {
        const nestedBody = bodyOf(c);
        if (nestedBody) walkBody(nestedBody, `${className}.${containerName(c)}`, c);
      } else if (c.type === 'property_declaration' && closureProperty(c, className, containerNode)) {
        // closures of a dependency client / closure-valued property are nodes (see closureProperty)
      } else {
        collectNested(c, className);
      }
    }
  }

  // Swift dependency clients keep their logic in closures: `static let live = .init(fetch: { ... })` or
  // `var handler: () -> Void = { ... }`. Each labelled closure becomes a node named after its label so that
  // `client.fetch()` can resolve to it. Test doubles (mock/preview/failing/...) are skipped; inline
  // closures passed to map/filter/etc. are not modelled.
  const CLOSURE_SKIP = /^(test|mock|stub|fake|preview|failing|unimplemented|noop)|(Mock|Stub|Fake|Preview|Failing|Unimplemented|Noop|TestValue|PreviewValue)$/;
  function closureProperty(prop, className, containerNode) {
    if (!containerTypes.has('protocol_declaration')) return false; // Swift only
    const pat = firstChildOfType(prop, 'pattern');
    const nameNode = pat && firstChildOfType(pat, 'simple_identifier');
    if (!nameNode || CLOSURE_SKIP.test(nameNode.text)) return false;
    const pName = nameNode.text;
    const mods = firstChildOfType(prop, 'modifiers');
    const isStatic = !!mods && /\bstatic\b/.test(mods.text);
    let any = false;
    for (let i = 0; i < prop.namedChildCount; i++) {
      const c = prop.namedChild(i);
      if (c.type === 'lambda_literal') {
        emit('closure', pName, `${className}.${pName}`, c, className, containerNode, false, true);
        collectNested(c, `${className}.${pName}`);
        any = true;
      } else if (c.type === 'call_expression' && isStatic) {
        const suffix = firstChildOfType(c, 'call_suffix');
        const args = suffix && firstChildOfType(suffix, 'value_arguments');
        const labelled = [];
        if (args) {
          for (let j = 0; j < args.namedChildCount; j++) {
            const a = args.namedChild(j);
            const lam = a.type === 'value_argument' ? firstChildOfType(a, 'lambda_literal') : null;
            if (!lam) continue;
            const lbl = firstChildOfType(a, 'value_argument_label');
            const lblName = lbl && firstChildOfType(lbl, 'simple_identifier');
            labelled.push([lblName ? lblName.text : `arg${j}`, lam]);
          }
        }
        const trailing = suffix && firstChildOfType(suffix, 'lambda_literal');
        if (trailing) labelled.push(['trailing', trailing]);
        for (const [label, lam] of labelled) {
          emit('closure', label, `${className}.${pName}.${label}`, lam, `${className}.${pName}`, containerNode, false, true);
          collectNested(lam, `${className}.${pName}.${label}`);
          any = true;
        }
      }
    }
    return any;
  }

  // Local functions, local classes and anonymous objects (also inside property initialisers) are nodes of their own.
  function collectNested(node, parentQn) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'function_declaration' || c.type === 'init_declaration') {
        const nameNode = c.type === 'init_declaration' ? null : firstChildOfType(c, 'simple_identifier');
        const nName = c.type === 'init_declaration' ? 'init' : (nameNode ? nameNode.text : '__anon');
        const qn = `${parentQn}.${nName}`;
        emit('function', nName, qn, c, parentQn, null, !hasBody(c));
        collectNested(c, qn);
      } else if (containerTypes.has(c.type) || c.type === 'object_literal') {
        const b = bodyOf(c);
        if (b) walkBody(b, `${parentQn}.${containerName(c)}`, c); else collectNested(c, parentQn);
      } else {
        collectNested(c, parentQn);
      }
    }
  }

  function walkNode(node) {
    if (!node) return;
    if (containerTypes.has(node.type)) {
      const className = containerName(node);
      const body = bodyOf(node);
      if (body) { walkBody(body, className, node); return; }
    }
    if (node.type === 'function_declaration') {
      const nameNode = firstChildOfType(node, 'simple_identifier');
      const fName = nameNode ? nameNode.text : `__anon_L${node.startPosition.row + 1}`;
      emit('function', fName, fName, node, null, null, !hasBody(node));
      collectNested(node, fName);
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) walkNode(node.namedChild(i));
  }

  walkNode(fileRoot);
  return { decls, allNames };
}

// ─── Receiver typing (Kotlin / Swift) ────────────────────────────────────────
// Declared types of properties, constructor parameters, function parameters and typed or constructed locals give
// `recv.method()` a receiver type, so it resolves to `Type.method` (through supertypes) instead of any node with that
// name. No type checker: chained calls, lambda parameters and inferred non-constructor values stay untyped.
const TYPE_WRAPPERS = new Set(['nullable_type', 'optional_type', 'parenthesized_type']);

function simpleTypeName(n) {
  if (!n) return null;
  if (n.type === 'user_type') {
    let last = null;
    for (let i = 0; i < n.namedChildCount; i++) if (n.namedChild(i).type === 'type_identifier') last = n.namedChild(i).text;
    return last;
  }
  if (TYPE_WRAPPERS.has(n.type)) {
    for (let i = 0; i < n.namedChildCount; i++) { const t = simpleTypeName(n.namedChild(i)); if (t) return t; }
  }
  return null;
}

function constructorType(call) {
  const f = call && call.namedChild(0);
  return f && f.type === 'simple_identifier' && /^[A-Z]/.test(f.text) ? f.text : null;
}

// Name and declared (or constructed) type of a Kotlin/Swift property or local declaration.
function propertyInfo(p) {
  let name = null, type = null, init = null;
  for (let i = 0; i < p.namedChildCount; i++) {
    const c = p.namedChild(i);
    if (c.type === 'variable_declaration') {
      const id = firstChildOfType(c, 'simple_identifier');
      if (id) name = id.text;
      for (let j = 0; j < c.namedChildCount && !type; j++) type = simpleTypeName(c.namedChild(j));
    } else if (c.type === 'pattern') {
      const id = firstChildOfType(c, 'simple_identifier');
      if (id) name = id.text;
    } else if (c.type === 'type_annotation') {
      type = simpleTypeName(c.namedChild(0));
    } else if (c.type === 'call_expression') {
      init = c;
    }
  }
  if (!type && init) type = constructorType(init);
  // Swift `@Dependency(\.x) var x`: the type comes from `extension DependencyValues { var x: T }`, resolved lazily.
  if (!type) { const dm = /^[^{]*@Dependency\(\\\.(\w+)\)/.exec(p.text.slice(0, 200)); if (dm) type = `@dep:${dm[1]}`; }
  return name ? { name, type } : null;
}

function containerSimpleName(node) {
  if (node.type === 'companion_object') return 'Companion';
  const id = firstChildOfType(node, 'type_identifier');
  if (id) return id.text;
  return simpleTypeName(firstChildOfType(node, 'user_type'));
}

// Supertypes and stored properties of every class/struct/protocol/extension in a file, merged into `types`.
function collectTypeInfo(root, containerTypes, types) {
  (function walk(n) {
    if (containerTypes.has(n.type)) {
      const name = containerSimpleName(n);
      if (name) {
        let t = types.get(name);
        if (!t) { t = { supers: new Set(), fields: new Map() }; types.set(name, t); }
        for (let i = 0; i < n.namedChildCount; i++) {
          const c = n.namedChild(i);
          if (c.type === 'delegation_specifier' || c.type === 'inheritance_specifier') {
            const ut = c.type === 'inheritance_specifier' ? firstChildOfType(c, 'user_type')
              : (firstChildOfType(c, 'user_type') || (firstChildOfType(c, 'constructor_invocation') && firstChildOfType(firstChildOfType(c, 'constructor_invocation'), 'user_type')));
            const s = simpleTypeName(ut);
            if (s && s !== name) t.supers.add(s);
          } else if (c.type === 'primary_constructor') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const cp = c.namedChild(j);
              if (cp.type !== 'class_parameter' || !firstChildOfType(cp, 'binding_pattern_kind')) continue;
              const id = firstChildOfType(cp, 'simple_identifier');
              let ty = null;
              for (let k = 0; k < cp.namedChildCount && !ty; k++) ty = simpleTypeName(cp.namedChild(k));
              if (id && ty) t.fields.set(id.text, ty);
            }
          } else if (c.type === 'class_body' || c.type === 'enum_class_body' || c.type === 'protocol_body') {
            for (let j = 0; j < c.namedChildCount; j++) {
              const m = c.namedChild(j);
              if (m.type !== 'property_declaration') continue;
              const info = propertyInfo(m);
              if (info && info.type) t.fields.set(info.name, info.type);
            }
          }
        }
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
}

// Kotlin `fun Receiver.name()`: the user_type that precedes the function name.
function extensionReceiverType(fn) {
  for (let i = 0; i < fn.namedChildCount; i++) {
    const c = fn.namedChild(i);
    if (c.type === 'simple_identifier') return null;
    if (c.type === 'user_type' || c.type === 'nullable_type') return simpleTypeName(c);
  }
  return null;
}

// Parameters and locals of one function body, name -> type name.
function buildLocalEnv(fnNode) {
  const env = new Map();
  (function walk(n) {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i);
      if (c.type === 'parameter') {
        let name = null, ty = null;
        for (let j = 0; j < c.namedChildCount; j++) {
          const p = c.namedChild(j);
          if (p.type === 'simple_identifier') name = p.text;
          else if (!ty) ty = simpleTypeName(p);
        }
        if (name && ty) env.set(name, ty);
      } else if (c.type === 'property_declaration') {
        const info = propertyInfo(c);
        if (info && info.type) env.set(info.name, info.type);
      }
      if (c.type !== 'function_declaration' && c.type !== 'class_declaration') walk(c);
    }
  })(fnNode);
  return env;
}

// Declared return type of a Kotlin/Swift function (a type child after the name; before it, a Kotlin extension receiver).
function returnTypeOf(fn) {
  let seenName = false, ret = null;
  for (let i = 0; i < fn.namedChildCount; i++) {
    const c = fn.namedChild(i);
    if (c.type === 'simple_identifier') seenName = true;
    else if (seenName && (c.type === 'user_type' || c.type === 'nullable_type' || c.type === 'optional_type')) ret = simpleTypeName(c);
  }
  return ret;
}

function typeOfExpr(n, cx) {
  if (!n) return null;
  const tc = cx.tc;
  switch (n.type) {
    case 'this_expression':
    case 'self_expression':
      return cx.owner ? { type: cx.owner } : null;
    case 'parenthesized_expression':
      return typeOfExpr(n.namedChild(0), cx);
    case 'simple_identifier': {
      const nm = n.text;
      if (cx.env.has(nm)) { const et = resolveDep(cx.env.get(nm), tc); return et ? { type: et } : null; }
      if (cx.owner) { const ft = findField(cx.owner, nm, tc); if (ft) return { type: ft }; }
      return /^[A-Z]/.test(nm) ? { type: nm, isStatic: true } : null;
    }
    case 'navigation_expression': {
      const suf = n.namedChild(n.namedChildCount - 1);
      const id = suf && suf.type === 'navigation_suffix' ? firstChildOfType(suf, 'simple_identifier') : null;
      const base = id ? typeOfExpr(n.namedChild(0), cx) : null;
      if (!base) return null;
      const ft = findField(base.type, id.text, tc);
      if (ft) return { type: ft };
      return base.isStatic && /^[A-Z]/.test(id.text) ? { type: id.text, isStatic: true } : null;
    }
    case 'call_expression': {
      const t = constructorType(n);
      if (t) return { type: t };
      const callee = n.namedChild(0);
      if (callee && callee.type === 'navigation_expression') {
        const suf = callee.namedChild(callee.namedChildCount - 1);
        const id = suf && suf.type === 'navigation_suffix' ? firstChildOfType(suf, 'simple_identifier') : null;
        const base = id ? typeOfExpr(callee.namedChild(0), cx) : null;
        const rt = base ? findReturnType(base.type, id.text, tc) : null;
        return rt ? { type: rt } : null;
      }
      if (callee && callee.type === 'simple_identifier' && cx.owner) {
        const rt = findReturnType(cx.owner, callee.text, tc);
        return rt ? { type: rt } : null;
      }
      return null;
    }
    default:
      return null;
  }
}

function processCLikeRepo(repoName, db, ins, opts) {
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return;
  }
  const prefixes = REPO_EXCLUDE_PREFIXES[repoName] || [];
  const files = collectFiles(repoDir, opts.exts, opts.excludeSuffixes)
    .filter(abs => !prefixes.some(p => rel(abs, repoDir).startsWith(p)));
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (${opts.langLabel})`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(opts.parserLang);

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
    if (opts.recoverParse && tree.rootNode.hasError) tree = opts.recoverParse(parser, src, tree);
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, allNames } = collectDeclsCLike(tree.rootNode, repoName, fp, opts.containerTypes);
    if (decls.length) cv.withNodes++;
    collectTypeInfo(tree.rootNode, opts.containerTypes, tc.types);

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      if (d.abstract) tags.push('abstract');
      if (d.closure) tags.push('closure');
      const sig = `${d.qualifiedName}()`;
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, sig, `${fp}:${d.line}`,
        repoName, fp, comp, (opts.isEntryPoint && opts.isEntryPoint(d)) ? 1 : 0,
        JSON.stringify(tags), null, null);
      nodeCount++;
      if (opts.onDecl) opts.onDecl(d, fp, repoName, ins, tc);
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
        const segs = d.className.split('.');
        addTypeMember(`${segs[segs.length - 1]}.${d.name}`, d.id);
        if (d.node.type === 'function_declaration' && d.type === 'method') {
          const rt = returnTypeOf(d.node);
          if (rt && !tc.retTypes.has(`${segs[segs.length - 1]}.${d.name}`)) tc.retTypes.set(`${segs[segs.length - 1]}.${d.name}`, rt);
        }
        if (segs[segs.length - 1] === 'Companion' && segs.length > 1) addTypeMember(`${segs[segs.length - 2]}.${d.name}`, d.id);
        // Closures of a dependency client's live implementation are the client's members (test doubles are not).
        if (d.closure && segs.length > 1 && /^(live|liveValue|shared|production|`default`|default)$/.test(segs[segs.length - 1])) addTypeMember(`${segs[segs.length - 2]}.${d.name}`, d.id);
      } else if (d.node.type === 'function_declaration') {
        const ext = extensionReceiverType(d.node);
        if (ext) addTypeMember(`${ext}.${d.name}`, d.id);
      }
      if (d.abstract) tc.abstractIds.add(d.id);
    }
    perFile.set(abs, { fp, root: tree.rootNode, decls, allNames });
  }
  for (const [name, info] of tc.types) {
    for (const s of info.supers) {
      if (!tc.subs.has(s)) tc.subs.set(s, new Set());
      tc.subs.get(s).add(name);
    }
  }
  process.stdout.write(` → ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;

  for (const [, data] of perFile) {
    const { fp, decls, allNames } = data;
    for (const d of decls) {
      let cx = null; // receiver-typing context, built on first use
      const typingContext = () => {
        if (cx) return cx;
        let owner = null;
        const segs = (d.className || '').split('.');
        for (let i = segs.length - 1; i >= 0 && !owner; i--) if (tc.types.has(segs[i])) owner = segs[i];
        cx = { tc, owner, env: buildLocalEnv(d.node) };
        return cx;
      };
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          const suffixNode = child.type === 'call_expression' ? child.namedChild(1) : null;
          const isSubscript = !!suffixNode && suffixNode.type === 'call_suffix' && suffixNode.text.startsWith('[');
          if (child.type === 'call_expression' && !isSubscript) {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const callee = child.namedChild(0);
            let name, calleeText, isSelfReceiver = false, receiverNode = null;
            if (!callee) {
              name = null; calleeText = child.text.slice(0, 80);
            } else if (callee.type === 'simple_identifier') {
              name = callee.text; calleeText = name;
            } else if (callee.type === 'navigation_expression') {
              const suffix = callee.namedChild(callee.namedChildCount - 1);
              const receiver = callee.namedChild(0);
              name = (suffix && suffix.type === 'navigation_suffix')
                ? suffix.text.replace(/^\./, '')
                : null;
              calleeText = callee.text.slice(0, 80);
              receiverNode = receiver;
              isSelfReceiver = !!(receiver && (receiver.text === 'this' || receiver.text === 'self'));
            } else {
              name = null; calleeText = child.text.slice(0, 80);
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else {
              // this.foo() / self.foo() — cheap same-class heuristic (2.1.1)
              // before the typed and repo-wide name fallbacks.
              let targets = [], cands = null, typedMiss = null;
              const isMember = !!(callee && callee.type === 'navigation_expression');
              if (opts.onCall && isMember) opts.onCall(child, name, fp, d, repoName, ins);
              if (isSelfReceiver && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) targets = [{ id: same[0], how: 'same-class' }];
              }
              if (!targets.length && isMember && receiverNode) {
                const c = typingContext();
                if (receiverNode.type === 'super_expression') {
                  let found = null;
                  for (const s of (c.owner && tc.types.get(c.owner) ? tc.types.get(c.owner).supers : [])) { found = findMembers(s, name, tc); if (found) break; }
                  if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'receiver-type' }));
                  else typedMiss = { known: false };
                } else {
                  const rt = typeOfExpr(receiverNode, c);
                  if (rt) {
                    const found = findMembers(rt.type, name, tc);
                    if (found) {
                      targets = found.slice(0, 4).map(id => ({ id, how: isSelfReceiver ? 'same-class' : 'receiver-type' }));
                      if (found.some(id => tc.abstractIds.has(id))) {
                        for (const id of implementationsOf(rt.type, name, tc)) targets.push({ id, how: 'implementation' });
                      }
                    } else typedMiss = { known: tc.types.has(rt.type) };
                  }
                }
              }
              if (!targets.length && !typedMiss && isMember && !isSelfReceiver && STDLIB_MEMBERS.has(name)) typedMiss = { known: false };
              if (!targets.length && !typedMiss && !isMember && d.className) {
                const c = typingContext();
                const found = c.owner ? findMembers(c.owner, name, tc) : null;
                if (found) targets = found.slice(0, 4).map(id => ({ id, how: 'same-class' }));
              }
              if (!targets.length && !typedMiss) {
                const sameFile = allNames.get(name);
                if (sameFile) targets = [{ id: sameFile, how: isMember ? 'same-file-name' : 'same-file' }];
              }
              if (!targets.length && !typedMiss) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) targets = [{ id: candidates[0], how: isMember ? 'unique-member-name' : 'unique-name' }];
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              // A member call on another object that lands on the enclosing function itself is a call on a different receiver.
              if (targets.length === 1 && targets[0].id === d.id && isMember && !isSelfReceiver && targets[0].how !== 'receiver-type') targets = [];
              if (targets.length) {
                const isDynamic = isMember ? 1 : 0;
                const isConditional = isInsideConditional(child, d.node) ? 1 : 0;
                for (const t of targets) {
                  ins.edge.run(d.id, t.id, site, repoName, repoName, 0, 0, isConditional, isDynamic, t.how);
                  edgeCount++;
                }
              } else {
                const reason = typedMiss ? (typedMiss.known ? REASON_TYPE_ALIAS : REASON_EXTERNAL) : classifyMemberReason(name, opts.langLabel);
                ins.unres.run(d.id, calleeText.slice(0, 80), site, reason, repoName, cands);
              }
            }
          }
          if (child.type !== 'function_declaration') walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  links.scan({ lang: opts.langLabel, repoName, db, ins, files: [...perFile.values()] });
  return { nodeCount, edgeCount };
}

module.exports = { processNative: processCLikeRepo, simpleTypeName, NATIVE_TEST_PATH };
