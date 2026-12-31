'use strict';
// Go extraction (tree-sitter-go): functions, methods, package-qualified calls.
const Go = require('tree-sitter-go');
const fs = require('node:fs');
const { Parser, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS, parseSource, cov, rel, nid, collectFiles, countDecisionNodes, isInsideConditional, calcTags } = require('./common');
const { dirOf } = require('./registry');
const links = require('./links');

const GO_EXCLUDE_SUFFIXES = ['_test.go'];

// ─── Go ──────────────────────────────────────────────────────────────────────
// Same simplicity tier as the Java/Kotlin/Swift passes: same-file + repo-wide
// unambiguous-name resolution, receiver-variable lookup for `r.method()`, and
// package-qualified calls (`fmt.Println`) classified by import alias.
const GO_BUILTINS = new Set([
  'len', 'cap', 'append', 'make', 'new', 'panic', 'recover', 'print', 'println',
  'copy', 'delete', 'close', 'complex', 'real', 'imag', 'min', 'max', 'clear',
]);
const GO_HTTP_HANDLER_PARAMS = /http\.ResponseWriter|\*gin\.Context|echo\.Context|\*fiber\.Ctx/;

function collectDeclsGo(fileRoot, repoName, fp) {
  const decls = [];
  const allNames = new Map();
  const importAliases = new Set();
  let pkgName = null;

  function emit(type, name, qn, declNode, className, entry, recvName) {
    const line = declNode.startPosition.row + 1;
    const id = nid(repoName, fp, qn, line);
    decls.push({ id, type, name, qualifiedName: qn, node: declNode, line, className, entry: entry ? 1 : 0, recvName: recvName || null });
    if (!allNames.has(name)) allNames.set(name, id);
    return id;
  }

  function goEntry(name, declNode) {
    if (name === 'main' && pkgName === 'main') return true;
    const params = declNode.childForFieldName('parameters');
    return !!params && GO_HTTP_HANDLER_PARAMS.test(params.text);
  }

  for (let i = 0; i < fileRoot.namedChildCount; i++) {
    const c = fileRoot.namedChild(i);
    if (c.type === 'package_clause') {
      pkgName = c.text.replace(/^package\s+/, '').trim();
    } else if (c.type === 'import_declaration') {
      (function walkImports(n) {
        if (n.type === 'import_spec') {
          const alias = n.childForFieldName('name');
          const pathNode = n.childForFieldName('path');
          const lit = pathNode ? pathNode.text.replace(/"/g, '') : '';
          const segs = lit.split('/').filter(Boolean);
          const last = /^v\d+$/.test(segs[segs.length - 1] || '') ? segs[segs.length - 2] : segs[segs.length - 1];
          if (alias && alias.text !== '_' && alias.text !== '.') importAliases.add(alias.text);
          else if (last) importAliases.add(last.replace(/^go-/, '').replace(/-go$/, '').replace(/-/g, '_'));
          if (last) importAliases.add(last);
          return;
        }
        for (let j = 0; j < n.namedChildCount; j++) walkImports(n.namedChild(j));
      })(c);
    } else if (c.type === 'function_declaration') {
      const nameNode = c.childForFieldName('name');
      const fName = nameNode ? nameNode.text : `__anon_L${c.startPosition.row + 1}`;
      emit('function', fName, fName, c, null, goEntry(fName, c), null);
    } else if (c.type === 'method_declaration') {
      const nameNode = c.childForFieldName('name');
      const mName = nameNode ? nameNode.text : '__anon';
      let className = '__anon', recvName = null;
      const recv = c.childForFieldName('receiver');
      const recvDecl = recv && recv.namedChild(0);
      if (recvDecl) {
        const rn = recvDecl.childForFieldName('name');
        const rt = recvDecl.childForFieldName('type');
        recvName = rn ? rn.text : null;
        if (rt) className = rt.text.replace(/^\*/, '').replace(/\[.*\]$/, '');
      }
      emit('method', mName, `${className}.${mName}`, c, className, goEntry(mName, c), recvName);
    }
  }
  return { decls, allNames, importAliases };
}

function processGoRepo(repoName, db, ins) {
  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  ⚠ ${repoName}: not found, skipping\n`);
    return { nodeCount: 0, edgeCount: 0 };
  }
  const files = collectFiles(repoDir, ['.go'], GO_EXCLUDE_SUFFIXES);
  process.stdout.write(`\n  📂 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (go)`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(Go);

  const perFile = new Map();
  const byNameAnywhere = new Map();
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
    const { decls, allNames, importAliases } = collectDeclsGo(tree.rootNode, repoName, fp);
    if (decls.length) cv.withNodes++;

    for (const d of decls) {
      const comp = countDecisionNodes(d.node);
      const tags = calcTags(d.node, fp);
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, `${d.qualifiedName}()`, `${fp}:${d.line}`,
        repoName, fp, comp, d.entry || 0, JSON.stringify(tags), null, null);
      nodeCount++;
      if (!byNameAnywhere.has(d.name)) byNameAnywhere.set(d.name, []);
      byNameAnywhere.get(d.name).push(d.id);
      if (d.className) {
        const memberKey = `${d.className}.${d.name}`;
        if (!byNameAnywhere.has(memberKey)) byNameAnywhere.set(memberKey, []);
        byNameAnywhere.get(memberKey).push(d.id);
      }
    }
    perFile.set(abs, { fp, root: tree.rootNode, decls, allNames, importAliases });
  }
  process.stdout.write(` → ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;

  for (const [, data] of perFile) {
    const { fp, decls, allNames, importAliases } = data;
    for (const d of decls) {
      (function walkCalls(node) {
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child.type === 'call_expression') {
            const site = `${fp}:${child.startPosition.row + 1}`;
            const callee = child.childForFieldName('function');
            let name = null, calleeText = child.text.slice(0, 80), operand = null;
            if (callee && callee.type === 'identifier') {
              name = callee.text; calleeText = name;
            } else if (callee && callee.type === 'selector_expression') {
              const field = callee.childForFieldName('field');
              operand = callee.childForFieldName('operand');
              name = field ? field.text : null;
              calleeText = callee.text.slice(0, 80);
            }
            if (!name) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_DYNAMIC, repoName);
            } else if (!operand && GO_BUILTINS.has(name)) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName);
            } else if (operand && operand.type === 'identifier' && importAliases.has(operand.text)) {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_EXTERNAL, repoName);
            } else {
              let toId = null, how = null, cands = null;
              if (operand && d.recvName && operand.text === d.recvName && d.className) {
                const same = byNameAnywhere.get(`${d.className}.${name}`);
                if (same && same.length === 1) { toId = same[0]; how = 'same-class'; }
              }
              if (!toId && !operand) { toId = allNames.get(name) || null; if (toId) how = 'same-file'; }
              if (!toId) {
                const candidates = byNameAnywhere.get(name);
                if (candidates && candidates.length === 1) { toId = candidates[0]; how = operand ? 'unique-member-name' : 'unique-name'; }
                else if (candidates && candidates.length > 1) cands = candidates;
              }
              if (toId) {
                ins.edge.run(d.id, toId, site, repoName, repoName, 0, 0,
                  isInsideConditional(child, d.node) ? 1 : 0, operand ? 1 : 0, how);
                edgeCount++;
              } else {
                ins.unres.run(d.id, calleeText.slice(0, 80), site, REASON_TYPE_ALIAS, repoName, cands);
              }
            }
          }
          walkCalls(child);
        }
      })(d.node);
    }
  }

  process.stdout.write(` → ${String(edgeCount).padStart(6)} edges\n`);
  links.scan({ lang: 'go', repoName, db, ins, files: [...perFile.values()] });
  return { nodeCount, edgeCount };
}


module.exports = { id: 'go', EXTS: ['.go'], EXCLUDE_SUFFIXES: GO_EXCLUDE_SUFFIXES, process: processGoRepo };
