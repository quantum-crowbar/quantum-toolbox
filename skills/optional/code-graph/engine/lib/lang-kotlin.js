'use strict';
// Kotlin extraction (tree-sitter-kotlin) on the shared native engine: Android lifecycle entry points, Retrofit routes, Dagger @Binds.
const Kotlin = require('tree-sitter-kotlin');
const { parseSource, countParseErrors, firstChildOfType } = require('./common');
const { processNative, simpleTypeName, NATIVE_TEST_PATH } = require('./native');

const KOTLIN_EXCLUDE_SUFFIXES = ['Test.kt', 'Tests.kt'];

// Annotations (the first with arguments) followed by a visibility modifier make the Kotlin grammar fail; the modifier goes first.
const KOTLIN_ANNOTATED_MODIFIER = /((?:@\w+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?[ \t]*\r?\n?[ \t]*)+)(private|internal|protected|public)[ \t]+(fun|val|var|class|object|interface)\b/g;

// ─── Mobile entry points (Kotlin / Swift) ───────────────────────────────────
// A mobile app has no HTTP routes — its entry points are framework callbacks
// the OS invokes (lifecycle, push, deep links), so nothing in the repo calls
// them and they'd otherwise all be reported as dead code. Detection is
// name + supertype/conformance based (no type checker), same tier as the rest
// of this pass. SwiftUI `@main struct X: App` has no function node, so it is
// not covered.
const KOTLIN_LIFECYCLE_FUNCS = new Set([
  'onCreate', 'onNewIntent', 'onStart', 'onResume', 'onReceive', 'onMessageReceived',
  'onNewToken', 'onStartCommand', 'onBind', 'onHandleIntent', 'doWork', 'onCreateView',
  'onViewCreated', 'onActivityResult', 'onRequestPermissionsResult',
]);

const KOTLIN_FRAMEWORK_SUPERTYPE = /\b(\w*Activity|\w*Fragment|\w*Service|\w*Receiver|\w*Application|ContentProvider|\w*Worker)\b/;

function isKotlinEntryPoint(d) {
  if (d.type === 'function' && d.name === 'main') return true;
  if (!d.containerNode || !KOTLIN_LIFECYCLE_FUNCS.has(d.name)) return false;
  const mods = firstChildOfType(d.node, 'modifiers');
  if (!mods || !/\boverride\b/.test(mods.text)) return false;
  const text = d.containerNode.text;
  const brace = text.indexOf('{');
  const header = brace === -1 ? text : text.slice(0, brace);
  return KOTLIN_FRAMEWORK_SUPERTYPE.test(header);
}

function recoverParse(parser, src, tree) {
  const patched = src.replace(KOTLIN_ANNOTATED_MODIFIER, (m, anns, vis, kw) => `${vis} ${anns}${kw}`);
  if (patched === src) return tree;
  try {
    const t2 = parseSource(parser, patched);
    if (countParseErrors(t2.rootNode) < countParseErrors(tree.rootNode)) return t2;
  } catch { /* keep the original tree */ }
  return tree;
}

function onDecl(d, fp, repoName, ins, tc) {
  if (d.node.type !== 'function_declaration' || NATIVE_TEST_PATH.test(fp)) return;
  const ftext = d.node.text;
  const head = ftext.slice(0, Math.max(0, ftext.indexOf('fun ')));
  const rm = /@(GET|POST|PUT|DELETE|PATCH|HEAD)\(\s*"([^"$]+)"/.exec(head);
  if (rm) ins.httpCall.run(d.id, repoName, rm[1], rm[2], head.trim().slice(0, 160));
  if (d.abstract && /@Binds\b/.test(head) && !/@Into/.test(head)) {
    const params = firstChildOfType(d.node, 'function_value_parameters');
    const prm = params && firstChildOfType(params, 'parameter');
    let impl = null, iface = null;
    if (prm) for (let k = 0; k < prm.namedChildCount && !impl; k++) impl = simpleTypeName(prm.namedChild(k));
    for (let k = 0; k < d.node.namedChildCount; k++) { const ck = d.node.namedChild(k); if (ck.type === 'user_type' || ck.type === 'nullable_type') iface = simpleTypeName(ck); }
    if (impl && iface && impl !== iface) {
      if (!tc.binds.has(iface)) tc.binds.set(iface, new Set());
      tc.binds.get(iface).add(impl);
    }
  }
}

function processKotlinRepo(repoName, db, ins) {
  return processNative(repoName, db, ins, {
    exts: ['.kt'],
    excludeSuffixes: KOTLIN_EXCLUDE_SUFFIXES,
    langLabel: 'kotlin',
    parserLang: Kotlin,
    containerTypes: new Set(['class_declaration', 'object_declaration', 'interface_declaration', 'companion_object']),
    isEntryPoint: isKotlinEntryPoint,
    recoverParse,
    onDecl,
  });
}

module.exports = { id: 'kotlin', EXTS: ['.kt'], EXCLUDE_SUFFIXES: KOTLIN_EXCLUDE_SUFFIXES, process: processKotlinRepo };
