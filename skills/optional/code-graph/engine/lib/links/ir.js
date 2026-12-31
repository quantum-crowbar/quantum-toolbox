'use strict';
// A small common shape for source files, so the rules that find service links are written once instead of once per language.
// toFile(lang, root) gives { calls, assigns, fns, classes, annos, imports }. Expressions are:
//   { k: 'str', parts }  a string, its parts being text or expressions      { k: 'id', name }    { k: 'mem', obj, name }
//   { k: 'call', name, recv, args, kw, isNew, at, line, node, outer }       { k: 'obj', props, type }   { k: 'arr', items }
//   { k: 'or', items }  first usable value wins                             { k: 'fn', node }     { k: 'other', node }
const unquote = t => t.replace(/^(?:[rbuf]*)(['"`]{3}|['"`])([\s\S]*)\1$/i, '$2');
const child = (n, type) => n.namedChildren.find(c => c.type === type) || null;
const other = node => ({ k: 'other', node });
const str = (...parts) => ({ k: 'str', parts });

// Left and right of a string concatenation, flattened into one string expression.
function concat(l, r) {
  const parts = [];
  for (const e of [l, r]) { if (e.k === 'str') parts.push(...e.parts); else parts.push(e); }
  return { k: 'str', parts };
}

class Builder {
  constructor(lang, root) {
    this.lang = LANGS[lang];
    this.root = root;
    this.cache = new Map();
    this.out = { calls: [], assigns: [], fns: [], classes: [], annos: [], imports: [], strings: [], props: [] };
  }
  expr(n) {
    if (!n) return other(null);
    if (this.cache.has(n.id)) return this.cache.get(n.id);
    const e = this.lang.expr(n, this) || other(n);
    this.cache.set(n.id, e);
    return e;
  }
  call(node, { name, recv = null, args = [], kw = Object.create(null), isNew = false }) {
    const c = { k: 'call', name, recv, args, kw, isNew, node, at: node.startIndex, line: node.startPosition.row + 1, outer: null };
    if (recv && recv.k === 'call') recv.outer = c;
    return c;
  }
  // Splits an argument list into positional and named arguments.
  args(list, named) {
    const args = [], kw = Object.create(null);
    for (const a of list ? list.namedChildren : []) {
      if (/comment/.test(a.type)) continue;
      const pair = named(a);
      if (pair) kw[pair[0]] = this.expr(pair[1]); else args.push(this.expr(a));
    }
    return { args, kw };
  }
  fn(node, name, params, extra = {}) {
    const f = { name, params, node, start: node.startIndex, end: node.endIndex, className: extra.className || null, types: extra.types || {} };
    this.out.fns.push(f);
    return f;
  }
  anno(name, argsKw, target) { this.out.annos.push({ name, args: argsKw.args, kw: argsKw.kw, target }); }
  assign(name, value, node, cls = null) { this.out.assigns.push({ name, value, at: node.startIndex, end: node.endIndex, cls }); }
  // What a function gives back, for small helpers such as `func topic() string { return os.Getenv("TOPIC") }`
  returnsOf(f) {
    if (this.lang.returns) return this.lang.returns(f, this);
    const body = f.node.childForFieldName('body') || f.node.namedChildren.find(c => c.type === 'function_body') || f.node;
    if (/^(arrow_function|function_body)$/.test(f.node.type === 'arrow_function' ? f.node.type : body.type) && body.type !== 'statement_block') {
      const direct = body.type === 'function_body' ? body.namedChildren[0] : body;
      if (direct && direct.type !== 'statements') return [this.expr(direct)];
    }
    return f.node.descendantsOfType(['return_statement', 'return', 'jump_expression']).slice(0, 4).map(r => {
      let v = r.namedChildren[0];
      while (v && /^(expression_list|argument_list)$/.test(v.type)) v = v.namedChildren[0];
      return v ? this.expr(v) : other(null);
    });
  }
  run() {
    const walk = (n, ctx) => {
      const e = this.lang.visit(n, this, ctx) || ctx;
      const x = this.lang.callTypes.has(n.type) ? this.expr(n) : null;
      if (x && x.k === 'call' && !x.skip) this.out.calls.push(x);
      for (const c of n.namedChildren) walk(c, e);
    };
    walk(this.root, { cls: null });
    this.out.returnsOf = f => this.returnsOf(f);
    return this.out;
  }
}

const LANGS = {
  // ─── TypeScript / JavaScript ───────────────────────────────────────────────
  ts: {
    callTypes: new Set(['call_expression', 'new_expression']),
    expr(n, b) {
      switch (n.type) {
        case 'string': return str(unquote(n.text));
        case 'template_string': {
          const parts = []; let at = n.startIndex + 1;
          for (const c of n.namedChildren) if (c.type === 'template_substitution') { parts.push(n.text.slice(at - n.startIndex, c.startIndex - n.startIndex), b.expr(c.namedChild(0))); at = c.endIndex; }
          parts.push(n.text.slice(at - n.startIndex, -1));
          return str(...parts.filter(p => p !== ''));
        }
        case 'identifier': case 'shorthand_property_identifier': return { k: 'id', name: n.text };
        case 'this': return { k: 'id', name: 'this' };
        case 'member_expression': return { k: 'mem', obj: b.expr(n.childForFieldName('object')), name: (n.childForFieldName('property') || n).text };
        case 'subscript_expression': { const i = n.childForFieldName('index'); return i && i.type === 'string' ? { k: 'mem', obj: b.expr(n.childForFieldName('object')), name: unquote(i.text) } : null; }
        case 'parenthesized_expression': case 'as_expression': case 'satisfies_expression': case 'non_null_expression': case 'await_expression': return b.expr(n.namedChild(0));
        case 'binary_expression': {
          const op = n.childForFieldName('operator'), l = b.expr(n.childForFieldName('left')), r = b.expr(n.childForFieldName('right'));
          if (op && op.type === '+') return concat(l, r);
          return op && (op.type === '||' || op.type === '??') ? { k: 'or', items: [l, r] } : null;
        }
        case 'ternary_expression': return { k: 'or', items: [b.expr(n.childForFieldName('consequence')), b.expr(n.childForFieldName('alternative'))] };
        case 'object': {
          const props = Object.create(null);
          for (const c of n.namedChildren) {
            if (c.type === 'pair') props[unquote(c.childForFieldName('key').text)] = b.expr(c.childForFieldName('value'));
            else if (c.type === 'shorthand_property_identifier') props[c.text] = { k: 'id', name: c.text };
          }
          return { k: 'obj', props };
        }
        case 'array': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'arrow_function': case 'function_expression': return { k: 'fn', node: n };
        case 'new_expression': case 'call_expression': {
          const isNew = n.type === 'new_expression', f = n.childForFieldName(isNew ? 'constructor' : 'function'), al = n.childForFieldName('arguments');
          if (!f) return null;
          if (al && al.type === 'template_string') return b.call(n, { name: f.text, args: [b.expr(al)] }); // gql`...`
          const m = f.type === 'member_expression';
          return b.call(n, { name: m ? f.childForFieldName('property').text : f.text, recv: m ? b.expr(f.childForFieldName('object')) : null, isNew, ...b.args(al, () => null) });
        }
        default: return null;
      }
    },
    visit(n, b, ctx) {
      const params = f => {
        const one = f.childForFieldName('parameter'), ps = f.childForFieldName('parameters'), types = {};
        const names = one ? [one.text] : (ps ? ps.namedChildren.map(p => {
          const q = p.childForFieldName('pattern') || p, ty = p.childForFieldName('type');
          if (ty) types[q.text] = ty.text.replace(/^:\s*/, '');
          return q.text;
        }) : []);
        return [names, types];
      };
      const deco = (owner, target) => { for (const d of owner.namedChildren) if (d.type === 'decorator') decorate(d, target); };
      const decorate = (d, target) => { const e = b.expr(d.namedChild(0)); if (e.k === 'call') { e.skip = true; b.anno(e.name, e, target); } else if (e.k === 'id') b.anno(e.name, { args: [], kw: {} }, target); };
      switch (n.type) {
        case 'import_statement': {
          const s = n.childForFieldName('source'), cl = child(n, 'import_clause');
          if (!s) return null;
          const spec = unquote(s.text);
          if (!cl) b.out.imports.push({ spec, local: null, name: null });
          for (const c of cl ? cl.namedChildren : []) {
            if (c.type === 'named_imports') for (const x of c.namedChildren) { const nm = x.childForFieldName('name'), al = x.childForFieldName('alias'); if (nm) b.out.imports.push({ spec, name: nm.text, local: (al || nm).text }); }
            else b.out.imports.push({ spec, name: c.type === 'identifier' ? 'default' : '*', local: (c.type === 'identifier' ? c : c.namedChild(0) || c).text });
          }
          return null;
        }
        case 'variable_declarator': {
          const nm = n.childForFieldName('name'), v = n.childForFieldName('value');
          if (!nm || !v) return null;
          const e = b.expr(v);
          const req = e.k === 'call' && e.name === 'require' && !e.recv ? e : (e.k === 'mem' && e.obj.k === 'call' && e.obj.name === 'require' ? e.obj : null);
          if (req && req.args[0] && req.args[0].k === 'str') {
            const spec = req.args[0].parts.join('');
            if (nm.type === 'object_pattern') for (const p of nm.namedChildren) b.out.imports.push({ spec, name: (p.childForFieldName('key') || p).text, local: (p.childForFieldName('value') || p).text });
            else b.out.imports.push({ spec, name: e.k === 'mem' ? e.name : '*', local: nm.text });
          } else if (nm.type === 'identifier') {
            b.assign(nm.text, e, n);
            if (e.k === 'fn') { const [ps, types] = params(v); b.fn(v, nm.text, ps, { className: ctx.cls && ctx.cls.name, types }); }
          }
          return null;
        }
        case 'assignment_expression': { const l = n.childForFieldName('left'); if (l && (l.type === 'identifier' || l.type === 'member_expression')) b.assign(l.text.replace(/^this\./, ''), b.expr(n.childForFieldName('right')), n, ctx.cls && ctx.cls.name); return null; }
        case 'enum_declaration': {
          const nm = n.childForFieldName('name'), body = n.childForFieldName('body');
          for (const m of body ? body.namedChildren : []) if (m.type === 'enum_assignment') b.assign(`${nm.text}.${unquote(m.childForFieldName('name').text)}`, b.expr(m.childForFieldName('value')), m);
          return null;
        }
        case 'class_declaration': case 'abstract_class_declaration': case 'class': {
          const nm = n.childForFieldName('name'), h = child(n, 'class_heritage');
          const c = { kind: 'class', name: nm ? nm.text : null, supers: h ? h.text.replace(/\b(extends|implements)\b/g, ',').split(',').map(s => s.trim()).filter(Boolean) : [], node: n };
          b.out.classes.push(c);
          if (n.parent && n.parent.type === 'export_statement') deco(n.parent, c);
          deco(n, c);
          return { cls: c };
        }
        case 'class_body': {
          let pending = [];
          for (const c of n.namedChildren) {
            if (c.type === 'decorator') { pending.push(c); continue; }
            if (c.type === 'method_definition') {
              const nm = c.childForFieldName('name'), [ps, types] = params(c);
              const f = b.fn(c, nm ? nm.text : null, ps, { className: ctx.cls && ctx.cls.name, types });
              for (const d of pending) decorate(d, f);
            } else if (c.type === 'public_field_definition') {
              const nm = c.childForFieldName('name'), v = c.childForFieldName('value');
              if (nm && v) b.assign(nm.text, b.expr(v), c, ctx.cls && ctx.cls.name);
            }
            if (c.type !== 'comment') pending = [];
          }
          return null;
        }
        case 'function_declaration': case 'arrow_function': case 'function_expression': {
          if (n.type !== 'function_declaration' && n.parent && n.parent.type === 'variable_declarator') return null;
          const nm = n.childForFieldName('name'), [ps, types] = params(n);
          const f = b.fn(n, nm ? nm.text : null, ps, { className: ctx.cls && ctx.cls.name, types });
          f.lambda = n.type !== 'function_declaration';
          return null;
        }
        case 'export_statement': { const v = n.childForFieldName('value'); if (v && n.children.some(c => c.type === 'default')) b.assign('module.exports', b.expr(v), n); return null; }
        case 'template_string': b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  },

  // ─── Java ──────────────────────────────────────────────────────────────────
  java: {
    callTypes: new Set(['method_invocation', 'object_creation_expression', 'explicit_constructor_invocation']),
    expr(n, b) {
      switch (n.type) {
        case 'string_literal': return str(n.text.startsWith('"""') ? n.text.slice(3, -3) : n.text.slice(1, -1));
        case 'identifier': case 'type_identifier': return { k: 'id', name: n.text };
        case 'this': return { k: 'id', name: 'this' };
        case 'field_access': return { k: 'mem', obj: b.expr(n.childForFieldName('object')), name: n.childForFieldName('field').text };
        case 'class_literal': return { k: 'id', name: n.text.replace(/\.class$/, '') };
        case 'parenthesized_expression': return b.expr(n.namedChild(0));
        case 'cast_expression': return b.expr(n.childForFieldName('value'));
        case 'binary_expression': return n.children.some(c => c.type === '+') ? concat(b.expr(n.childForFieldName('left')), b.expr(n.childForFieldName('right'))) : null;
        case 'ternary_expression': return { k: 'or', items: [b.expr(n.childForFieldName('consequence')), b.expr(n.childForFieldName('alternative'))] };
        case 'element_value_array_initializer': case 'array_initializer': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'array_creation_expression': return b.expr(n.childForFieldName('value'));
        case 'lambda_expression': case 'method_reference': return { k: 'fn', node: n };
        case 'annotation': case 'marker_annotation': return b.call(n, { name: n.childForFieldName('name').text.split('.').pop(), ...javaAnnoArgs(n, b) });
        case 'method_invocation': return b.call(n, { name: n.childForFieldName('name').text, recv: n.childForFieldName('object') ? b.expr(n.childForFieldName('object')) : null, ...b.args(n.childForFieldName('arguments'), () => null) });
        case 'explicit_constructor_invocation': return b.call(n, { name: n.namedChild(0).text, isNew: true, ...b.args(child(n, 'argument_list'), () => null) });
        case 'object_creation_expression': return b.call(n, { name: n.childForFieldName('type').text.replace(/<.*$/s, ''), isNew: true, ...b.args(n.childForFieldName('arguments'), () => null) });
        default: return null;
      }
    },
    visit(n, b, ctx) {
      const annos = target => { const m = child(n, 'modifiers'); if (m) for (const a of m.namedChildren) if (/annotation$/.test(a.type)) b.anno(a.childForFieldName('name').text.split('.').pop(), javaAnnoArgs(a, b), target); };
      switch (n.type) {
        case 'import_declaration': b.out.imports.push({ spec: n.text.replace(/^import\s+(static\s+)?|;$/g, ''), local: n.text.replace(/;$/, '').split('.').pop(), name: null }); return null;
        case 'class_declaration': case 'interface_declaration': case 'record_declaration': case 'enum_declaration': {
          const c = { kind: 'class', name: n.childForFieldName('name').text, isInterface: n.type === 'interface_declaration', node: n,
            supers: n.namedChildren.filter(x => /superclass|interfaces/.test(x.type)).flatMap(x => x.text.replace(/^(extends|implements)\s+/, '').replace(/<[^<>]*>/g, '').split(',').map(s => s.trim())) };
          b.out.classes.push(c); annos(c);
          return { cls: c };
        }
        case 'method_declaration': case 'constructor_declaration': {
          const ps = n.childForFieldName('parameters'), types = {}, names = [];
          for (const p of ps ? ps.namedChildren : []) { const nm = p.childForFieldName('name'), ty = p.childForFieldName('type'); if (nm) { names.push(nm.text); if (ty) types[nm.text] = ty.text; } }
          annos(b.fn(n, n.childForFieldName('name').text, names, { className: ctx.cls && ctx.cls.name, types }));
          return null;
        }
        case 'field_declaration': case 'local_variable_declaration': {
          const ty = n.childForFieldName('type');
          const m = child(n, 'modifiers'), va = m && m.namedChildren.find(a => a.type === 'annotation' && a.childForFieldName('name').text === 'Value');
          for (const d of n.namedChildren) {
            if (d.type !== 'variable_declarator') continue;
            const v = d.childForFieldName('value');
            const value = v ? b.expr(v) : (va ? javaAnnoArgs(va, b).args[0] : null);
            if (value) b.assign(d.childForFieldName('name').text, value, n, ctx.cls && ctx.cls.name);
            else if (ty) b.assign(d.childForFieldName('name').text, { k: 'typed', type: ty.text.replace(/<.*$/s, '') }, n, ctx.cls && ctx.cls.name);
          }
          return null;
        }
        case 'assignment_expression': b.assign(n.childForFieldName('left').text.replace(/^this\./, ''), b.expr(n.childForFieldName('right')), n, ctx.cls && ctx.cls.name); return null;
        case 'string_literal': if (n.text.startsWith('"""')) b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  },

  // ─── Kotlin ────────────────────────────────────────────────────────────────
  kotlin: {
    callTypes: new Set(['call_expression', 'constructor_invocation']),
    expr(n, b) {
      switch (n.type) {
        case 'constructor_invocation': return n.parent && n.parent.type === 'delegation_specifier' ? b.call(n, { name: 'super', isNew: true, ...b.args(child(n, 'value_arguments'), kotlinNamed) }) : null;
        case 'string_literal': case 'multi_line_string_literal': {
          const parts = n.namedChildren.map(c => (c.type === 'interpolated_expression' ? b.expr(c.namedChild(0)) : c.type === 'interpolated_identifier' ? { k: 'id', name: c.text } : c.text.replace(/\\\$/g, '$')));
          return str(...parts);
        }
        case 'simple_identifier': case 'type_identifier': return { k: 'id', name: n.text };
        case 'this_expression': return { k: 'id', name: 'this' };
        case 'navigation_expression': { const s = child(n, 'navigation_suffix'); return { k: 'mem', obj: b.expr(n.namedChild(0)), name: s ? s.text.replace(/^[?!.]+/, '') : '' }; }
        case 'parenthesized_expression': case 'as_expression': return b.expr(n.namedChild(0));
        case 'additive_expression': return n.children.some(c => c.type === '+') ? concat(b.expr(n.namedChild(0)), b.expr(n.namedChild(1))) : null;
        case 'elvis_expression': return { k: 'or', items: [b.expr(n.namedChild(0)), b.expr(n.namedChild(1))] };
        case 'collection_literal': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'value_argument': return b.expr(n.namedChild(n.namedChildCount - 1));
        case 'lambda_literal': case 'annotated_lambda': return { k: 'fn', node: n };
        case 'call_expression': {
          const f = n.namedChild(0), suffix = child(n, 'call_suffix'), list = suffix && child(suffix, 'value_arguments'), lam = suffix && child(suffix, 'annotated_lambda');
          let base = { args: [], kw: {} };
          if (list) base = b.args(list, kotlinNamed);
          if (lam) base.args.push(b.expr(lam));
          if (f.type === 'call_expression' && !list) { const c = b.expr(f); if (c.k === 'call') { c.skip = true; return b.call(n, { name: c.name, recv: c.recv, args: [...c.args, ...base.args], kw: c.kw }); } }
          const e = b.expr(f);
          return e.k === 'mem' ? b.call(n, { name: e.name, recv: e.obj, ...base }) : (e.k === 'id' ? b.call(n, { name: e.name, isNew: /^[A-Z]/.test(e.name), ...base }) : null);
        }
        default: return null;
      }
    },
    visit(n, b, ctx) {
      const annosIn = (m, target) => { for (const a of m ? m.namedChildren : []) if (a.type === 'annotation') kotlinAnno(a, b, target); };
      switch (n.type) {
        case 'import_header': b.out.imports.push({ spec: n.text.replace(/^import\s+/, '').trim(), local: n.text.split('.').pop().trim(), name: null }); return null;
        case 'class_declaration': case 'object_declaration': {
          const c = { kind: 'class', name: (child(n, 'type_identifier') || child(n, 'simple_identifier') || { text: null }).text, isInterface: n.children.some(x => x.type === 'interface'), node: n,
            supers: n.namedChildren.filter(x => x.type === 'delegation_specifier').map(x => x.text.replace(/[(<][\s\S]*$/, '')) };
          b.out.classes.push(c);
          annosIn(child(n, 'modifiers'), c);
          // `@RestController @RequestMapping("/x") class C` at file start parses as a prefix expression before the class
          let p = n.previousNamedSibling;
          while (p && p.type === 'prefix_expression') { kotlinPrefixAnnos(p, b, c); p = p.previousNamedSibling; }
          return { cls: c };
        }
        case 'function_declaration': {
          const types = {}, names = [], ps = child(n, 'function_value_parameters');
          for (const p of ps ? ps.namedChildren : []) if (p.type === 'parameter') { const nm = child(p, 'simple_identifier'); if (nm) { names.push(nm.text); types[nm.text] = p.text.split(':').slice(1).join(':').trim(); } }
          const f = b.fn(n, (child(n, 'simple_identifier') || { text: null }).text, names, { className: ctx.cls && ctx.cls.name, types });
          annosIn(child(n, 'modifiers'), f);
          return null;
        }
        case 'class_parameter': {
          const nm = child(n, 'simple_identifier'), ty = child(n, 'user_type'), m = child(n, 'modifiers');
          const va = m && m.namedChildren.find(a => a.type === 'annotation' && /@Value\b/.test(a.text));
          if (nm && va) kotlinAnno(va, { ...b, expr: x => b.expr(x), args: (...a) => b.args(...a), anno: (_, e) => b.assign(nm.text, e.args[0] || other(n), n, ctx.cls && ctx.cls.name) }, null);
          else if (nm && ty) b.assign(nm.text, { k: 'typed', type: ty.text.replace(/<.*$/s, '') }, n, ctx.cls && ctx.cls.name);
          return null;
        }
        case 'property_declaration': {
          const v = child(n, 'variable_declaration'), nm = v && child(v, 'simple_identifier');
          const last = n.namedChild(n.namedChildCount - 1);
          if (nm && last && last.id !== v.id) b.assign(nm.text, b.expr(last), n, ctx.cls && ctx.cls.name);
          return null;
        }
        default: return null;
      }
    },
  },

  // ─── Go ────────────────────────────────────────────────────────────────────
  go: {
    callTypes: new Set(['call_expression', 'composite_literal']),
    expr(n, b) {
      switch (n.type) {
        case 'interpreted_string_literal': case 'raw_string_literal': return str(n.text.slice(1, -1));
        case 'identifier': case 'field_identifier': case 'type_identifier': return { k: 'id', name: n.text };
        case 'selector_expression': return { k: 'mem', obj: b.expr(n.childForFieldName('operand')), name: n.childForFieldName('field').text };
        case 'parenthesized_expression': case 'literal_element': case 'expression_list': return b.expr(n.namedChild(0));
        case 'unary_expression': return b.expr(n.childForFieldName('operand'));
        case 'binary_expression': return n.children.some(c => c.type === '+') ? concat(b.expr(n.childForFieldName('left')), b.expr(n.childForFieldName('right'))) : null;
        case 'func_literal': return { k: 'fn', node: n };
        case 'composite_literal': {
          const ty = n.childForFieldName('type'), body = n.childForFieldName('body');
          const keyed = {}, items = [];
          for (const c of body ? body.namedChildren : []) {
            if (c.type === 'keyed_element') { const k = c.childForFieldName('key') || c.namedChild(0), v = c.childForFieldName('value') || c.namedChild(1); if (k && v) keyed[k.text.replace(/^"|"$/g, '')] = b.expr(v); }
            else if (c.type !== 'comment') items.push(b.expr(c));
          }
          if (Object.keys(keyed).length || !items.length) return b.call(n, { name: ty ? ty.text.split('.').pop() : '', recv: ty && ty.text.includes('.') ? { k: 'id', name: ty.text.split('.')[0] } : null, kw: keyed, isNew: true });
          return { k: 'arr', items };
        }
        case 'call_expression': {
          const f = b.expr(n.childForFieldName('function')), a = b.args(n.childForFieldName('arguments'), () => null);
          return f.k === 'mem' ? b.call(n, { name: f.name, recv: f.obj, ...a }) : (f.k === 'id' ? b.call(n, { name: f.name, ...a }) : null);
        }
        default: return null;
      }
    },
    visit(n, b) {
      switch (n.type) {
        case 'import_spec': {
          const p = n.childForFieldName('path').text.replace(/"/g, ''), nm = n.childForFieldName('name');
          b.out.imports.push({ spec: p, local: nm ? nm.text : p.split('/').filter(s => !/^v\d+$/.test(s)).pop(), name: '*' });
          return null;
        }
        case 'const_spec': case 'var_spec': case 'short_var_declaration': case 'assignment_statement': {
          const l = n.childForFieldName('name') || n.childForFieldName('left'), r = n.childForFieldName('value') || n.childForFieldName('right');
          if (!l || !r) return null;
          const ls = l.type === 'expression_list' ? l.namedChildren : [l], rs = r.type === 'expression_list' ? r.namedChildren : [r];
          ls.forEach((x, i) => { if (rs[i] || (i === 0 && rs[0])) b.assign(x.text, b.expr(rs[i] || rs[0]), n); });
          return null;
        }
        case 'function_declaration': case 'method_declaration': case 'func_literal': {
          const names = [], types = {}, ps = n.childForFieldName('parameters');
          for (const p of ps ? ps.namedChildren : []) { const ty = p.childForFieldName('type'); for (const c of p.namedChildren) if (c.type === 'identifier') { names.push(c.text); if (ty) types[c.text] = ty.text; } }
          const nm = n.childForFieldName('name'), recv = n.childForFieldName('receiver');
          const f = b.fn(n, nm ? nm.text : null, names, { types, className: recv ? recv.text.replace(/^\(\s*\w*\s*\*?|\)$/g, '').trim() : null });
          f.lambda = n.type === 'func_literal';
          return null;
        }
        case 'raw_string_literal': b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  },

  // ─── Ruby ──────────────────────────────────────────────────────────────────
  ruby: {
    callTypes: new Set(['call']),
    expr(n, b) {
      switch (n.type) {
        case 'string': case 'heredoc_body': return str(...n.namedChildren.map(c => (c.type === 'interpolation' ? b.expr(c.namedChild(0)) : c.text)));
        case 'simple_symbol': return str(n.text.slice(1));
        case 'identifier': case 'constant': case 'instance_variable': return { k: 'id', name: n.text };
        case 'self': return { k: 'id', name: 'self' };
        case 'scope_resolution': { const s = n.childForFieldName('scope'), nm = n.childForFieldName('name').text; return s ? { k: 'mem', obj: b.expr(s), name: nm } : { k: 'id', name: nm }; }
        case 'element_reference': { const i = n.namedChild(1); return i && (i.type === 'string' || i.type === 'simple_symbol') ? { k: 'mem', obj: b.expr(n.childForFieldName('object')), name: i.type === 'string' ? unquote(i.text) : i.text.slice(1) } : null; }
        case 'parenthesized_statements': return b.expr(n.namedChild(0));
        case 'binary': {
          const op = n.childForFieldName('operator'), l = b.expr(n.childForFieldName('left')), r = b.expr(n.childForFieldName('right'));
          return op && op.type === '+' ? concat(l, r) : (op && op.type === '||' ? { k: 'or', items: [l, r] } : null);
        }
        case 'array': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'hash': { const props = Object.create(null); for (const c of n.namedChildren) if (c.type === 'pair') props[c.childForFieldName('key').text.replace(/^[:"']+|["':]+$/g, '')] = b.expr(c.childForFieldName('value')); return { k: 'obj', props }; }
        case 'block': case 'do_block': case 'lambda': return { k: 'fn', node: n };
        case 'call': {
          const r = n.childForFieldName('receiver'), m = n.childForFieldName('method'), blk = n.childForFieldName('block');
          const a = b.args(n.childForFieldName('arguments'), x => (x.type === 'pair' ? [x.childForFieldName('key').text.replace(/^[:"']+|["':]+$/g, ''), x.childForFieldName('value')] : null));
          if (blk) a.args.push({ k: 'fn', node: blk });
          return b.call(n, { name: m ? m.text : 'call', recv: r ? b.expr(r) : null, isNew: !!m && m.text === 'new', ...a });
        }
        default: return null;
      }
    },
    visit(n, b, ctx) {
      switch (n.type) {
        case 'assignment': b.assign(n.childForFieldName('left').text, b.expr(n.childForFieldName('right')), n, ctx.cls && ctx.cls.name); return null;
        case 'class': case 'module': {
          const s = n.childForFieldName('superclass'), nm = n.childForFieldName('name').text;
          const c = { kind: 'class', name: nm, supers: s ? [s.text.replace(/^<\s*/, '')] : [], node: n };
          if (n.type === 'class') b.out.classes.push(c);
          return { cls: c };
        }
        case 'method': case 'singleton_method': b.fn(n, n.childForFieldName('name').text, (n.childForFieldName('parameters') || { namedChildren: [] }).namedChildren.map(p => (p.childForFieldName('name') || p).text), { className: ctx.cls && ctx.cls.name }); return null;
        case 'call': {
          const m = n.childForFieldName('method');
          if (m && /^(require|require_relative)$/.test(m.text)) { const e = b.expr(n); if (e.args[0] && e.args[0].k === 'str') b.out.imports.push({ spec: e.args[0].parts.join(''), local: null, name: null }); }
          return null;
        }
        case 'heredoc_body': b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  },

  // ─── Python ────────────────────────────────────────────────────────────────
  python: {
    callTypes: new Set(['call']),
    expr(n, b) {
      switch (n.type) {
        case 'string': return str(...n.namedChildren.filter(c => !/^string_(start|end)$/.test(c.type)).map(c => (c.type === 'interpolation' ? b.expr(c.childForFieldName('expression')) : c.text)));
        case 'concatenated_string': return n.namedChildren.map(c => b.expr(c)).reduce(concat);
        case 'identifier': return { k: 'id', name: n.text };
        case 'attribute': return { k: 'mem', obj: b.expr(n.childForFieldName('object')), name: n.childForFieldName('attribute').text };
        case 'subscript': { const i = n.childForFieldName('subscript'); return i && i.type === 'string' ? { k: 'mem', obj: b.expr(n.childForFieldName('value')), name: unquote(i.text) } : null; }
        case 'parenthesized_expression': case 'await': case 'type': return b.expr(n.namedChild(0));
        case 'binary_operator': {
          const l = b.expr(n.childForFieldName('left')), rn = n.childForFieldName('right');
          if (n.children.some(c => c.type === '+')) return concat(l, b.expr(rn));
          if (n.children.some(c => c.type === '%') && l.k === 'str') return b.call(n, { name: 'format', recv: l, args: rn.type === 'tuple' ? rn.namedChildren.map(c => b.expr(c)) : [b.expr(rn)] });
          return null;
        }
        case 'boolean_operator': return n.children.some(c => c.type === 'or') ? { k: 'or', items: [b.expr(n.childForFieldName('left')), b.expr(n.childForFieldName('right'))] } : null;
        case 'conditional_expression': return { k: 'or', items: [b.expr(n.namedChild(0)), b.expr(n.namedChild(2))] };
        case 'list': case 'tuple': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'dictionary': { const props = Object.create(null); for (const c of n.namedChildren) if (c.type === 'pair') props[unquote(c.childForFieldName('key').text)] = b.expr(c.childForFieldName('value')); return { k: 'obj', props }; }
        case 'lambda': return { k: 'fn', node: n };
        case 'call': {
          const f = b.expr(n.childForFieldName('function')), a = b.args(n.childForFieldName('arguments'), x => (x.type === 'keyword_argument' ? [x.childForFieldName('name').text, x.childForFieldName('value')] : null));
          return f.k === 'mem' ? b.call(n, { name: f.name, recv: f.obj, ...a }) : (f.k === 'id' ? b.call(n, { name: f.name, isNew: /^[A-Z]/.test(f.name), ...a }) : null);
        }
        default: return null;
      }
    },
    visit(n, b, ctx) {
      switch (n.type) {
        case 'import_statement': case 'import_from_statement': {
          const mod = n.childForFieldName('module_name');
          n.namedChildren.forEach(c => {
            if (mod && c.id === mod.id) return;
            const al = c.type === 'aliased_import' ? c.childForFieldName('alias') : null, nm = c.type === 'aliased_import' ? c.childForFieldName('name') : c;
            if (nm.type !== 'dotted_name') return;
            b.out.imports.push(mod ? { spec: mod.text, name: nm.text, local: (al || nm).text } : { spec: nm.text, name: '*', local: al ? al.text : nm.text });
          });
          return null;
        }
        case 'assignment': { const l = n.childForFieldName('left'), r = n.childForFieldName('right'); if (l && r && /^(identifier|attribute)$/.test(l.type)) b.assign(l.text.replace(/^self\./, ''), b.expr(r), n, ctx.cls && ctx.cls.name); return null; }
        case 'with_item': case 'as_pattern': { const v = n.namedChild(0), t = n.childForFieldName('alias') || (n.type === 'as_pattern' ? n.namedChild(1) : null); if (v && t && n.type === 'as_pattern') b.assign(t.text, b.expr(v), n); return null; }
        case 'class_definition': {
          const s = n.childForFieldName('superclasses');
          const c = { kind: 'class', name: n.childForFieldName('name').text, supers: s ? s.namedChildren.filter(x => x.type !== 'keyword_argument').map(x => x.text) : [], node: n };
          b.out.classes.push(c); pyDecorators(n, b, c);
          return { cls: c };
        }
        case 'function_definition': {
          const ps = n.childForFieldName('parameters'), types = {}, names = [];
          for (const p of ps ? ps.namedChildren : []) { const nm = p.childForFieldName('name') || (p.type === 'identifier' ? p : p.namedChild(0)), ty = p.childForFieldName('type'); if (nm) { names.push(nm.text); if (ty) types[nm.text] = ty.text; } }
          pyDecorators(n, b, b.fn(n, n.childForFieldName('name').text, names, { className: ctx.cls && ctx.cls.name, types }));
          return null;
        }
        case 'string': if (n.text.length > 12 && /^\w*("""|''')/.test(n.text)) b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  },
};

Object.assign(LANGS, require('./ir-apple')({ str, concat, child }));

function javaAnnoArgs(a, b) {
  return b.args(a.childForFieldName('arguments'), x => (x.type === 'element_value_pair' ? [x.childForFieldName('key').text, x.childForFieldName('value')] : null));
}
const kotlinNamed = a => (a.type === 'value_argument' && a.namedChildCount > 1 && a.namedChild(0).type === 'simple_identifier' && a.children.some(c => c.type === '=') ? [a.namedChild(0).text, a.namedChild(a.namedChildCount - 1)] : null);
function kotlinAnno(a, b, target) {
  const ci = child(a, 'constructor_invocation');
  const name = ((ci || a).namedChildren.find(c => c.type === 'user_type') || a).text.split('.').pop();
  b.anno(name, ci ? b.args(child(ci, 'value_arguments'), kotlinNamed) : { args: [], kw: {} }, target);
}
function kotlinPrefixAnnos(p, b, target) {
  const a = p.namedChild(0), rest = p.namedChild(1);
  if (!a || a.type !== 'annotation') return;
  const name = a.text.replace(/^@/, '').replace(/\(.*$/s, '').split('.').pop();
  b.anno(name, { args: rest && rest.type === 'parenthesized_expression' ? [b.expr(rest.namedChild(0))] : [], kw: {} }, target);
  if (rest && rest.type === 'prefix_expression') kotlinPrefixAnnos(rest, b, target);
}
function pyDecorators(n, b, target) {
  if (!n.parent || n.parent.type !== 'decorated_definition') return;
  for (const d of n.parent.namedChildren) {
    if (d.type !== 'decorator') continue;
    const e = b.expr(d.namedChild(0));
    if (e.k === 'call') { e.skip = true; b.anno(e.name, e, target); b.out.annos[b.out.annos.length - 1].recv = e.recv; b.out.annos[b.out.annos.length - 1].call = e; }
    else if (e.k === 'mem') { b.anno(e.name, { args: [], kw: {} }, target); b.out.annos[b.out.annos.length - 1].recv = e.obj; }
    else if (e.k === 'id') b.anno(e.name, { args: [], kw: {} }, target);
  }
}

const SUPPORTED = Object.keys(LANGS);
const toFile = (lang, root) => new Builder(lang, root).run();
module.exports = { SUPPORTED, toFile };
