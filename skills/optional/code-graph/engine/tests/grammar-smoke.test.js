'use strict';
// Grammar smoke: every grammar must load and parse a fixture on the pinned tree-sitter core without errors.
const test = require('node:test');
const assert = require('node:assert/strict');
const Parser = require('tree-sitter');

const cases = {
  typescript: { grammar: () => require('tree-sitter-typescript').typescript, src: 'export function f(a: number): number { return a + 1; }\nclass C { m() { return f(1); } }\n', fn: ['function_declaration', 'method_definition'] },
  tsx: { grammar: () => require('tree-sitter-typescript').tsx, src: 'export const V = () => <div>{f(1)}</div>;\nfunction f(a: number) { return a; }\n', fn: ['function_declaration', 'arrow_function'] },
  java: { grammar: () => require('tree-sitter-java'), src: 'class A { int f(int a) { return g(a); } int g(int a) { return a; } }\n', fn: ['method_declaration'] },
  kotlin: { grammar: () => require('tree-sitter-kotlin'), src: 'class A {\n  fun f(a: Int): Int { return g(a) }\n  fun g(a: Int): Int { return a }\n}\n', fn: ['function_declaration'] },
  swift: { grammar: () => require('tree-sitter-swift'), src: 'class A {\n  func f(_ a: Int) -> Int { return g(a) }\n  func g(_ a: Int) -> Int { return a }\n}\n', fn: ['function_declaration'] },
  ruby: { grammar: () => require('tree-sitter-ruby'), src: 'class A\n  def f(x)\n    g(x)\n  end\n  def g(x); x; end\nend\n', fn: ['method'] },
  objc: { grammar: () => require('tree-sitter-objc'), src: '@implementation A\n- (int)f:(int)x { return [self g:x]; }\n- (int)g:(int)x { return x; }\n@end\n', fn: ['method_definition'] },
  go: { grammar: () => require('tree-sitter-go'), src: 'package main\nfunc f(a int) int { return g(a) }\nfunc g(a int) int { return a }\n', fn: ['function_declaration'] },
  python: { grammar: () => require('tree-sitter-python'), src: 'def f(a):\n    return g(a)\n\ndef g(a):\n    return a\n', fn: ['function_definition'] },
};

function count(node, types) {
  let n = types.includes(node.type) ? 1 : 0;
  for (const c of node.children) n += count(c, types);
  return n;
}

for (const [name, c] of Object.entries(cases)) {
  test(`grammar smoke: ${name}`, () => {
    const parser = new Parser();
    parser.setLanguage(c.grammar());
    const tree = parser.parse(c.src, undefined, { bufferSize: Math.max(32768, c.src.length + 1) });
    assert.equal(tree.rootNode.hasError, false, `${name} fixture parsed with errors`);
    assert.ok(count(tree.rootNode, c.fn) >= 1, `${name}: no function nodes found`);
  });
}
