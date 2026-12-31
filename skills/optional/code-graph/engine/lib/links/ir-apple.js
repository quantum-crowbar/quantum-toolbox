'use strict';
// Swift and Objective-C in the common file shape of ir.js. `props` lists the properties of types with every value they can
// return, because request types are often written as `var path: String { switch self { case .list: return "/orders" } }`.
module.exports = ({ str, concat, child }) => {
  const last = n => n.namedChild(n.namedChildCount - 1);

  function swiftArgs(b, list) {
    const args = [], kw = Object.create(null);
    for (const a of list ? list.namedChildren : []) {
      if (a.type !== 'value_argument') continue;
      const v = b.expr(last(a)), label = child(a, 'value_argument_label');
      args.push(v);                       // labelled arguments keep their place, so URL(string: x) reads like URL(x)
      if (label && a.namedChildCount > 1) kw[label.text] = v;
    }
    return { args, kw };
  }
  // The values a block of statements can give back, with the `case` they belong to
  function results(statements, b, cases = null, out = []) {
    if (!statements) return out;
    const s = statements.namedChildren.filter(c => !/comment/.test(c.type));
    s.forEach((c, i) => {
      if (c.type === 'switch_statement') {
        for (const e of c.namedChildren) if (e.type === 'switch_entry') {
          const names = e.namedChildren.filter(p => p.type === 'switch_pattern').map(p => (/^\.?(?:\w+\.)*(\w+)/.exec(p.text.replace(/^(let|var)\s+/, '')) || [])[1]).filter(Boolean);
          results(child(e, 'statements'), b, names.length ? names : cases, out);
        }
      } else if (c.type === 'control_transfer_statement') { if (/^return\b/.test(c.text) && c.namedChildCount) out.push({ cases, value: b.expr(last(c)), node: c }); }
      else if (/^(if|guard)_statement$/.test(c.type)) for (const k of c.namedChildren) { if (k.type === 'statements') results(k, b, cases, out); }
      else if (i === s.length - 1 && !/declaration|assignment|statement/.test(c.type)) out.push({ cases, value: b.expr(c), node: c });
    });
    return out;
  }
  const bodyOf = n => { let x = child(n, 'function_body') || child(n, 'computed_property'); if (x) x = child(x, 'computed_getter') || x; return x && child(x, 'statements'); };

  const swift = {
    callTypes: new Set(['call_expression', 'constructor_expression']),
    expr(n, b) {
      switch (n.type) {
        case 'line_string_literal': case 'multi_line_string_literal': case 'raw_string_literal':
          return str(...n.namedChildren.map(c => (c.type === 'interpolated_expression' ? b.expr(last(c)) : c.text)));
        case 'simple_identifier': case 'type_identifier': case 'user_type': return { k: 'id', name: n.text };
        case 'self_expression': return { k: 'id', name: 'self' };
        case 'navigation_expression': { const s = child(n, 'navigation_suffix'); return { k: 'mem', obj: b.expr(n.namedChild(0)), name: s ? s.text.replace(/^[?!.]+/, '') : '' }; }
        case 'prefix_expression': return n.text.startsWith('.') ? { k: 'id', name: last(n).text } : null;   // `.post`
        case 'postfix_expression': case 'try_expression': case 'await_expression': case 'optional_chaining_expression': case 'value_argument': case 'as_expression': {
          const inner = n.namedChildren.find(c => !/operator$|^bang$|^value_argument_label$/.test(c.type));
          return inner ? b.expr(inner) : null;
        }
        case 'additive_expression': return n.children.some(c => c.type === '+') ? concat(b.expr(n.namedChild(0)), b.expr(n.namedChild(1))) : null;
        case 'nil_coalescing_expression': return { k: 'or', items: [b.expr(n.namedChild(0)), b.expr(n.namedChild(1))] };
        case 'ternary_expression': return { k: 'or', items: [b.expr(n.namedChild(1)), b.expr(n.namedChild(2))] };
        case 'tuple_expression': { const v = n.namedChildren.filter(c => c.type !== 'simple_identifier' || !/^\s*:/.test(n.text.slice(c.endIndex - n.startIndex))); return v.length > 1 ? { k: 'arr', items: v.map(c => b.expr(c)) } : (v[0] ? b.expr(v[0]) : null); }
        case 'array_literal': return { k: 'arr', items: n.namedChildren.map(c => b.expr(c)) };
        case 'lambda_literal': return { k: 'fn', node: n };
        case 'constructor_expression': { const s = child(n, 'constructor_suffix'); return b.call(n, { name: n.namedChild(0).text.replace(/<[\s\S]*$/, '').split('.').pop(), isNew: true, ...swiftArgs(b, s && child(s, 'value_arguments')) }); }
        case 'call_expression': {
          const suffix = child(n, 'call_suffix');
          if (!suffix || suffix.text.startsWith('[')) return null;
          const e = b.expr(n.namedChild(0)), a = swiftArgs(b, child(suffix, 'value_arguments')), lam = child(suffix, 'lambda_literal');
          if (lam) a.args.push(b.expr(lam));
          if (e.k === 'mem') return b.call(n, { name: e.name, recv: e.obj, ...a });
          return e.k === 'id' ? b.call(n, { name: e.name, isNew: /^[A-Z]/.test(e.name), ...a }) : null;
        }
        default: return null;
      }
    },
    returns: (f, b) => results(bodyOf(f.node), b).slice(0, 6).map(r => r.value),
    visit(n, b, ctx) {
      const cls = ctx.cls && ctx.cls.name;
      switch (n.type) {
        case 'import_declaration': b.out.imports.push({ spec: last(n).text, local: null, name: null }); return null;
        case 'class_declaration': case 'protocol_declaration': {
          const nm = child(n, 'type_identifier') || child(n, 'user_type');
          const c = { kind: 'class', name: nm ? nm.text.split('.').pop() : null, isInterface: n.type === 'protocol_declaration', node: n, supers: n.namedChildren.filter(x => x.type === 'inheritance_specifier').map(x => x.text.replace(/<[\s\S]*$/, '')) };
          b.out.classes.push(c);
          return { cls: c };
        }
        case 'function_declaration': case 'init_declaration': {
          const names = [], types = {};
          for (const p of n.namedChildren) if (p.type === 'parameter') { const ids = p.namedChildren.filter(x => x.type === 'simple_identifier'), nm = ids[ids.length - 1]; if (nm) { names.push(nm.text); types[nm.text] = p.text.split(':').slice(1).join(':').trim(); } }
          // `func path() -> String { switch self { ... } }` describes requests like the property would
          if (cls && !ctx.inFn && !names.length && n.type === 'function_declaration') b.out.props.push({ cls, name: child(n, 'simple_identifier').text, values: results(bodyOf(n), b), node: n });
          b.fn(n, n.type === 'init_declaration' ? 'init' : (child(n, 'simple_identifier') || { text: null }).text, names, { className: cls, types });
          return { cls: ctx.cls, inFn: true };
        }
        case 'property_declaration': {
          const p = child(n, 'pattern'), nm = p && child(p, 'simple_identifier');
          if (!nm) return null;
          const ty = child(n, 'type_annotation'), computed = child(n, 'computed_property'), v = last(n);
          const values = computed ? results(bodyOf(n), b) : (v && ![p.id, ty && ty.id].includes(v.id) ? [{ cases: null, value: b.expr(v), node: v }] : []);
          if (cls && !ctx.inFn) b.out.props.push({ cls, name: nm.text, values, node: n });
          if (values.length === 1 && !values[0].cases) b.assign(nm.text, values[0].value, n, ctx.inFn ? null : cls);
          else if (!values.length && ty) b.assign(nm.text, { k: 'typed', type: ty.text.replace(/^:\s*/, '').replace(/[?!]$/, '') }, n, ctx.inFn ? null : cls);
          return null;
        }
        case 'guard_statement': case 'if_statement': // guard let url = URL(string: x) else { ... }
          n.namedChildren.forEach((c, i) => { const nm = n.namedChild(i + 1), v = n.namedChild(i + 2); if (c.type === 'value_binding_pattern' && nm && v && nm.type === 'simple_identifier' && v.type !== 'statements') b.assign(nm.text, b.expr(v), c); });
          return null;
        case 'enum_entry': n.namedChildren.forEach((c, i) => { const v = n.namedChild(i + 1); if (c.type === 'simple_identifier' && v && /string_literal$/.test(v.type)) b.assign(c.text, b.expr(v), c, cls); }); return null;
        case 'assignment': b.assign(n.namedChild(0).text.replace(/^self\./, '').replace(/[?!]/g, ''), b.expr(last(n)), n); return null;
        case 'multi_line_string_literal': b.out.strings.push({ ...b.expr(n), at: n.startIndex }); return null;
        default: return null;
      }
    },
  };

  const objc = {
    callTypes: new Set(['message_expression']),
    expr(n, b) {
      switch (n.type) {
        case 'string_literal': return str(n.namedChildren.map(c => c.text).join(''));
        case 'identifier': return { k: 'id', name: n.text };
        case 'field_expression': return { k: 'mem', obj: b.expr(n.namedChild(0)), name: last(n).text };
        case 'parenthesized_expression': return b.expr(n.namedChild(0));
        case 'cast_expression': return b.expr(last(n));
        case 'conditional_expression': return { k: 'or', items: [b.expr(n.namedChild(n.namedChildCount - 2)), b.expr(last(n))] };
        case 'block_literal': return { k: 'fn', node: n };
        case 'message_expression': {
          // [client GET:url parameters:p]: named after the first part of the selector, the other parts being labels
          const parts = n.childrenForFieldName('method'), isPart = new Set(parts.map(p => p.id));
          const args = [], kw = Object.create(null); let label = null;
          n.namedChildren.slice(1).forEach(c => { if (isPart.has(c.id)) { label = c.text; return; } const v = b.expr(c); args.push(v); if (label) kw[label] = v; label = null; });
          return parts.length ? b.call(n, { name: parts[0].text, recv: b.expr(n.namedChild(0)), args, kw }) : null;
        }
        default: return null;
      }
    },
    visit(n, b, ctx) {
      switch (n.type) {
        case 'class_implementation': case 'category_implementation': { const c = { kind: 'class', name: (child(n, 'identifier') || { text: null }).text, supers: [], node: n }; b.out.classes.push(c); return { cls: c }; }
        case 'method_definition': b.fn(n, (child(n, 'identifier') || { text: null }).text, n.namedChildren.filter(c => c.type === 'method_parameter').map(p => last(p).text), { className: ctx.cls && ctx.cls.name }); return null;
        case 'init_declarator': { let d = n.namedChild(0); while (d && d.type !== 'identifier') d = d.namedChildCount ? last(d) : null; if (d) b.assign(d.text, b.expr(last(n)), n); return null; }
        case 'assignment_expression': b.assign(n.namedChild(0).text.replace(/^self\./, ''), b.expr(last(n)), n); return null;
        case 'preproc_def': { const m = /^#define\s+(\w+)\s+@"([^"]*)"\s*$/.exec(n.text.trim()); if (m) b.assign(m[1], str(m[2]), n); return null; }
        default: return null;
      }
    },
  };
  return { swift, objc };
};
