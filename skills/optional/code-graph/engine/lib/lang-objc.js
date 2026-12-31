'use strict';
// Objective-C extraction (tree-sitter-objc): methods per @implementation, C functions, message sends.
const fs = require('node:fs');
const { dirOf } = require('./registry');
const links = require('./links');
const { Parser, collectFiles, cov, parseSource, rel, nid, calcTags, REASON_EXTERNAL, REASON_TYPE_ALIAS } = require('./common');

const EXTS = ['.m', '.mm'];
const EXCLUDE_SUFFIXES = ['Tests.m', 'Test.m', 'Tests.mm', 'Test.mm'];
const TEST_PATH = /(^|\/)(Tests?|[A-Za-z]*Tests?|Mocks?)\//;
const DECISION = new Set(['if_statement', 'for_statement', 'while_statement', 'do_statement', 'switch_statement', 'case_statement',
  'conditional_expression', 'catch_clause', 'for_in_statement', 'try_statement']);

// Foundation/UIKit selectors that never resolve to an in-repo method even if a repo method shares the name.
const EXTERNAL = new Set([
  'alloc', 'init', 'new', 'retain', 'release', 'autorelease', 'copy', 'mutableCopy', 'description', 'count', 'length',
  'objectAtIndex:', 'objectForKey:', 'setObject:forKey:', 'addObject:', 'removeObject:', 'stringWithFormat:', 'isEqual:',
  'isEqualToString:', 'respondsToSelector:', 'performSelector:', 'class', 'superclass', 'dispatch_async', 'addObserver:selector:name:object:',
  'removeObserver:', 'addSubview:', 'setDelegate:', 'delegate', 'dictionaryWithObjectsAndKeys:', 'arrayWithObjects:',
]);

function decisionCount(node) {
  let c = 1;
  (function walk(n) {
    if (DECISION.has(n.type)) c++;
    for (const k of n.namedChildren) walk(k);
  })(node);
  return c;
}

function insideConditional(call, boundary) {
  for (let p = call.parent; p && p !== boundary; p = p.parent) if (DECISION.has(p.type)) return true;
  return false;
}

// Declared selector: `fetch`, or `normalise:withFlag:` when the method takes arguments.
function declaredSelector(method) {
  const ids = method.namedChildren.filter(c => c.type === 'identifier').map(c => c.text);
  const params = method.namedChildren.filter(c => c.type === 'method_parameter').length;
  return params === 0 ? (ids[0] || '__anon') : `${ids.slice(0, params).join(':')}:`;
}

// Selector of a message send, using the same convention.
function sentSelector(msg) {
  const parts = msg.childrenForFieldName('method').map(c => c.text);
  const args = msg.namedChildCount - 1 - parts.length;
  return args <= 0 ? parts.join(':') : `${parts.join(':')}:`;
}

function collectDecls(root, repoName, fp, nid) {
  const decls = [];
  function emit(type, name, qn, node, className, entry) {
    const line = node.startPosition.row + 1;
    decls.push({ id: nid(repoName, fp, qn, line), type, name, qualifiedName: qn, node, line, className, entry: entry ? 1 : 0 });
  }
  (function walk(node, className) {
    for (const c of node.namedChildren) {
      if (c.type === 'class_implementation' || c.type === 'category_implementation') {
        const id = c.namedChildren.find(k => k.type === 'identifier');
        walk(c, id ? id.text : '__anon');
      } else if (c.type === 'method_definition') {
        const sel = declaredSelector(c);
        const cls = className || '__anon';
        const entry = /AppDelegate$/.test(cls) && /^application:/.test(sel);
        emit('method', sel, `${cls}.${sel}`, c, cls, entry);
      } else if (c.type === 'function_definition') {
        const decl = c.namedChildren.find(k => k.type === 'function_declarator' || k.type === 'pointer_declarator');
        const idNode = decl && (function find(n) { return n.type === 'identifier' ? n : n.namedChildren.map(find).find(Boolean); })(decl);
        const name = idNode ? idNode.text : `__anon_L${c.startPosition.row + 1}`;
        emit('function', name, name, c, null, name === 'main');
      } else if (c.type !== 'class_interface' && c.type !== 'protocol_declaration') {
        walk(c, className);
      }
    }
  })(root, null);
  return decls;
}

function processObjcRepo(repoName, db, ins) {
  let ObjC;
  try { ObjC = require('tree-sitter-objc'); } catch { throw new Error('tree-sitter-objc is not installed; add it to the metarepo dependencies (see engine/package.json)'); }

  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  \u26a0 ${repoName}: not found, skipping\n`);
    return { nodeCount: 0, edgeCount: 0 };
  }
  const files = collectFiles(repoDir, EXTS, EXCLUDE_SUFFIXES).filter(f => !TEST_PATH.test(rel(f, repoDir)));
  process.stdout.write(`\n  \ud83d\udcc2 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (objc)`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(ObjC);
  const cv = cov(repoName);
  const perFile = [];
  const byName = new Map();
  const byClassMember = new Map();
  let nodeCount = 0;

  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const decls = collectDecls(tree.rootNode, repoName, fp, nid);
    if (decls.length) cv.withNodes++;
    for (const d of decls) {
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, `${d.qualifiedName}()`, `${fp}:${d.line}`, repoName, fp,
        decisionCount(d.node), d.entry, JSON.stringify(calcTags(d.node, fp)), null, null);
      nodeCount++;
      if (!byName.has(d.name)) byName.set(d.name, []);
      byName.get(d.name).push(d.id);
      if (d.className) {
        if (!byClassMember.has(d.qualifiedName)) byClassMember.set(d.qualifiedName, []);
        byClassMember.get(d.qualifiedName).push(d.id);
      }
    }
    perFile.push({ fp, root: tree.rootNode, decls });
  }
  process.stdout.write(` \u2192 ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;
  for (const { fp, decls } of perFile) {
    const sameFile = new Map();
    for (const d of decls) { if (!sameFile.has(d.name)) sameFile.set(d.name, []); sameFile.get(d.name).push(d.id); }
    for (const d of decls) {
      (function walkCalls(n) {
        for (const c of n.namedChildren) {
          if (c.type === 'message_expression' || c.type === 'call_expression') {
            const site = `${fp}:${c.startPosition.row + 1}`;
            let sel, recv = null;
            if (c.type === 'message_expression') { sel = sentSelector(c); recv = c.childForFieldName('receiver'); }
            else { const f = c.childForFieldName('function'); sel = f && f.type === 'identifier' ? f.text : null; }
            let toId = null, how = null, cands = null, reason = null;
            if (!sel) reason = REASON_TYPE_ALIAS;
            else if (EXTERNAL.has(sel)) reason = REASON_EXTERNAL;
            else if (recv && (recv.text === 'self' || recv.text === 'super')) {
              if (recv.text === 'self' && d.className) {
                const hit = byClassMember.get(`${d.className}.${sel}`);
                if (hit && hit.length === 1) { toId = hit[0]; how = 'same-class'; }
              }
              if (!toId && recv.text === 'super') reason = REASON_EXTERNAL;
            } else if (recv && recv.type === 'identifier' && /^[A-Z]/.test(recv.text)) {
              const hit = byClassMember.get(`${recv.text}.${sel}`);
              if (hit && hit.length === 1) { toId = hit[0]; how = 'receiver-type'; }
              else reason = REASON_EXTERNAL; // class not defined in this repo (framework class)
            }
            if (!toId && !reason) {
              const sf = sameFile.get(sel);
              if (!recv && sf && sf.length === 1) { toId = sf[0]; how = 'same-file'; }
              else {
                const all = byName.get(sel);
                if (all && all.length === 1) { toId = all[0]; how = recv ? 'unique-member-name' : 'unique-name'; }
                else if (all && all.length > 1) cands = all;
              }
            }
            if (toId) {
              ins.edge.run(d.id, toId, site, repoName, repoName, 0, 0, insideConditional(c, d.node) ? 1 : 0, recv ? 1 : 0, how);
              edgeCount++;
            } else {
              ins.unres.run(d.id, `${recv ? `${recv.text.slice(0, 30)} ` : ''}${sel || c.text.slice(0, 40)}`.slice(0, 80), site,
                reason || REASON_TYPE_ALIAS, repoName, cands);
            }
          }
          walkCalls(c);
        }
      })(d.node);
    }
  }
  links.scan({ lang: 'objc', repoName, db, ins, files: perFile });
  process.stdout.write(` \u2192 ${String(edgeCount).padStart(6)} edges\n`);
  return { nodeCount, edgeCount };
}

module.exports = { id: 'objc', EXTS, EXCLUDE_SUFFIXES, process: processObjcRepo };
