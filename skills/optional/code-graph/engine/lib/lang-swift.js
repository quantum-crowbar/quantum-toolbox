'use strict';
// Swift extraction (tree-sitter-swift) on the shared native engine: UIKit/SwiftUI entry points.
const Swift = require('tree-sitter-swift');
const { firstChildOfType } = require('./common');
const { processNative } = require('./native');

const SWIFT_EXCLUDE_SUFFIXES = ['Test.swift', 'Tests.swift'];

const SWIFT_DELEGATE_PROTOCOLS = /\b(UIApplicationDelegate|UISceneDelegate|UIWindowSceneDelegate|UNUserNotificationCenterDelegate|MessagingDelegate)\b/;

const SWIFT_DELEGATE_FUNCS = new Set([
  'application', 'scene', 'sceneDidBecomeActive', 'sceneWillResignActive',
  'sceneWillEnterForeground', 'sceneDidEnterBackground', 'sceneDidDisconnect',
  'userNotificationCenter', 'messaging',
]);

const SWIFT_VC_SUPERTYPE = /\b(UIViewController|UIHostingController|\w+ViewController)\b/;

const SWIFT_VC_FUNCS = new Set([
  'viewDidLoad', 'viewWillAppear', 'viewDidAppear', 'viewWillDisappear', 'viewDidDisappear', 'loadView',
]);

function isSwiftEntryPoint(d) {
  if (!d.containerNode) return d.type === 'function' && d.name === 'main';
  let conforms = '';
  for (let i = 0; i < d.containerNode.namedChildCount; i++) {
    const c = d.containerNode.namedChild(i);
    if (c.type === 'inheritance_specifier') conforms += ` ${c.text}`;
  }
  if (SWIFT_DELEGATE_FUNCS.has(d.name) && SWIFT_DELEGATE_PROTOCOLS.test(conforms)) return true;
  if (SWIFT_VC_FUNCS.has(d.name) && SWIFT_VC_SUPERTYPE.test(conforms)) return true;
  const mods = firstChildOfType(d.containerNode, 'modifiers');
  return d.name === 'main' && !!mods && /@main\b/.test(mods.text);
}

function processSwiftRepo(repoName, db, ins) {
  return processNative(repoName, db, ins, {
    exts: ['.swift'],
    excludeSuffixes: SWIFT_EXCLUDE_SUFFIXES,
    langLabel: 'swift',
    parserLang: Swift,
    containerTypes: new Set(['class_declaration', 'protocol_declaration', 'extension_declaration', 'enum_declaration']),
    isEntryPoint: isSwiftEntryPoint,
  });
}

module.exports = { id: 'swift', EXTS: ['.swift'], EXCLUDE_SUFFIXES: SWIFT_EXCLUDE_SUFFIXES, process: processSwiftRepo };
