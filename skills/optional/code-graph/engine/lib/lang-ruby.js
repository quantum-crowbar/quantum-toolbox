'use strict';
// Ruby extraction (tree-sitter-ruby): classes, modules, methods, Rails and Sinatra routes, Sidekiq workers, Rake tasks.
const fs = require('node:fs');
const { dirOf } = require('./registry');
const links = require('./links');
const { Parser, collectFiles, cov, parseSource, rel, nid, calcTags, REASON_EXTERNAL, REASON_DYNAMIC, REASON_TYPE_ALIAS } = require('./common');

const EXTS = ['.rb', '.rake'];
const EXCLUDE_SUFFIXES = ['_spec.rb', '_test.rb'];
const TEST_PATH = /(^|\/)(spec|features|test|tests)\//;

const DECISION = new Set([
  'if', 'unless', 'elsif', 'while', 'until', 'for', 'when', 'rescue', 'conditional',
  'if_modifier', 'unless_modifier', 'while_modifier', 'until_modifier', 'rescue_modifier',
]);
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const DYNAMIC = new Set(['send', 'public_send', '__send__', 'instance_eval', 'class_eval', 'instance_exec', 'define_method', 'method_missing', 'constantize', 'safe_constantize', 'const_get']);

// Core, stdlib and Rails/ActiveRecord names: never an in-repo method even when a repo method shares the name.
const EXTERNAL = new Set([
  'puts', 'print', 'p', 'pp', 'raise', 'require', 'require_relative', 'load', 'include', 'extend', 'prepend', 'attr_accessor',
  'attr_reader', 'attr_writer', 'private', 'protected', 'public', 'module_function', 'lambda', 'proc', 'loop', 'sleep', 'rand',
  'format', 'sprintf', 'block_given?', 'catch', 'throw', 'freeze', 'dup', 'clone', 'tap', 'then', 'itself', 'is_a?', 'kind_of?',
  'respond_to?', 'nil?', 'present?', 'blank?', 'empty?', 'any?', 'none?', 'all?', 'each', 'each_with_index', 'each_with_object',
  'each_pair', 'map', 'flat_map', 'collect', 'select', 'filter', 'reject', 'find', 'find_all', 'detect', 'inject', 'reduce', 'sum',
  'count', 'min', 'max', 'min_by', 'max_by', 'sort', 'sort_by', 'group_by', 'partition', 'zip', 'take', 'drop', 'first', 'last',
  'push', 'pop', 'shift', 'unshift', 'concat', 'flatten', 'compact', 'uniq', 'reverse', 'keys', 'values', 'fetch', 'dig', 'merge',
  'merge!', 'update', 'delete', 'key?', 'include?', 'to_s', 'to_i', 'to_f', 'to_h', 'to_a', 'to_sym', 'to_json', 'as_json',
  'upcase', 'downcase', 'capitalize', 'strip', 'split', 'join', 'gsub', 'sub', 'match', 'match?', 'start_with?', 'end_with?',
  'strftime', 'where', 'find_by', 'find_by!', 'order', 'limit', 'offset', 'includes', 'joins', 'left_joins', 'group', 'pluck',
  'exists?', 'create', 'create!', 'save', 'save!', 'destroy', 'update!', 'update_all', 'delete_all', 'transaction', 'reload',
  'belongs_to', 'has_many', 'has_one', 'has_and_belongs_to_many', 'validates', 'validate', 'scope', 'before_action', 'after_action',
  'around_action', 'before_save', 'after_save', 'before_create', 'after_create', 'render', 'redirect_to', 'head', 'params',
  'respond_to', 'logger', 'info', 'warn', 'error', 'debug', 'now', 'parse', 'generate', 'new',
]);

function camelize(s) {
  return s.split(/[_/]/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join('');
}

const text = n => (n ? n.text : null);
const symName = n => (n ? n.text.replace(/^:/, '').replace(/^["']|["']$/g, '') : null);
const strValue = n => (n && n.type === 'string' ? n.text.replace(/^["']|["']$/g, '') : null);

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

// Declarations of one file: methods, Sinatra handlers, Rake tasks. Routes found in routes files are returned separately.
function collectDecls(root, repoName, fp, nid) {
  const decls = [];
  const routes = [];
  const isRoutesFile = /(^|\/)config\/routes(\/.*)?\.rb$/.test(fp) || /routes\.draw/.test(root.text.slice(0, 20000));

  function emit(type, name, qn, node, className, entry, extra = {}) {
    const line = node.startPosition.row + 1;
    decls.push({ id: nid(repoName, fp, qn, line), type, name, qualifiedName: qn, node, line, className, entry: entry ? 1 : 0, ...extra });
  }

  // `resources :users, only: [...]` and friends, with namespace/scope prefixes
  function routeCall(call, ctx) {
    const method = text(call.childForFieldName('method'));
    const args = call.childForFieldName('arguments');
    const block = call.childForFieldName('block');
    const first = args && args.namedChild(0);
    const opts = {};
    if (args) {
      for (const a of args.namedChildren) {
        if (a.type === 'pair') {
          const k = text(a.childForFieldName('key')) || '';
          opts[k.replace(/[:\s]/g, '')] = a.childForFieldName('value');
        }
      }
    }
    const list = key => (opts[key] && opts[key].type === 'array' ? opts[key].namedChildren.map(symName) : null);

    if (method === 'namespace' || method === 'scope') {
      const name = symName(first) || strValue(first);
      const next = { path: ctx.path, mod: ctx.mod };
      if (method === 'namespace' && name) { next.path += `/${name}`; next.mod += `${name}/`; }
      if (method === 'scope') {
        const p = strValue(opts.path) || (first && first.type === 'string' ? strValue(first) : null);
        const m = opts.module ? strValue(opts.module) || symName(opts.module) : null;
        if (p) next.path += `/${p.replace(/^\//, '')}`;
        if (m) next.mod += `${m}/`;
      }
      if (block) walkRoutes(block, next);
      return;
    }
    if ((method === 'resources' || method === 'resource') && first) {
      const name = symName(first);
      const plural = method === 'resources';
      let actions = plural ? ['index', 'new', 'create', 'show', 'edit', 'update', 'destroy'] : ['new', 'create', 'show', 'edit', 'update', 'destroy'];
      const only = list('only'); const except = list('except');
      if (only) actions = actions.filter(a => only.includes(a));
      if (except) actions = actions.filter(a => !except.includes(a));
      const base = `${ctx.path}/${name}`;
      const member = plural ? `${base}/:id` : base;
      const table = {
        index: ['GET', base], new: ['GET', `${base}/new`], create: ['POST', base], show: ['GET', member],
        edit: ['GET', `${member}/edit`], update: ['PATCH', member], destroy: ['DELETE', member],
      };
      const ctrl = strValue(opts.controller) || symName(opts.controller) || (plural ? name : name);
      for (const a of actions) routes.push({ verb: table[a][0], path: table[a][1], controller: `${ctx.mod}${ctrl}`, action: a });
      if (block) walkRoutes(block, { path: plural ? `${member}` : base, mod: ctx.mod });
      return;
    }
    if (VERBS.has(method) && first) {
      const p = strValue(first) || symName(first);
      const to = opts.to ? strValue(opts.to) : null;
      if (p && to && to.includes('#')) {
        const [c, a] = to.split('#');
        routes.push({ verb: method.toUpperCase(), path: `${ctx.path}/${p.replace(/^\//, '')}`, controller: `${ctx.mod}${c}`, action: a });
      }
      return;
    }
    if (block) walkRoutes(block, ctx);
  }

  function walkRoutes(node, ctx) {
    for (const c of node.namedChildren) {
      if (c.type === 'call') routeCall(c, ctx);
      else if (c.type !== 'method' && c.type !== 'class' && c.type !== 'module') walkRoutes(c, ctx);
    }
  }

  function walk(node, ns, workerClass) {
    for (const c of node.namedChildren) {
      if (c.type === 'module' || c.type === 'class') {
        const nameNode = c.childForFieldName('name');
        const full = [...ns, ...(nameNode ? nameNode.text.split('::') : ['__anon'])];
        const sup = text(c.childForFieldName('superclass')) || '';
        const body = c.childForFieldName('body') || c;
        let worker = /(Job|Worker)\b/.test(sup);
        for (const s of body.namedChildren) {
          if (s.type === 'call' && /^(include|extend)$/.test(text(s.childForFieldName('method')) || '') && /Sidekiq::(Worker|Job)/.test(s.text)) worker = true;
        }
        walk(body, full, worker);
      } else if (c.type === 'method' || c.type === 'singleton_method') {
        const name = text(c.childForFieldName('name')) || '__anon';
        const cls = ns.length ? ns.join('::') : null;
        const qn = cls ? `${cls}.${name}` : name;
        emit(c.type === 'singleton_method' ? 'method' : (cls ? 'method' : 'function'), name, qn, c, cls, workerClass && name === 'perform');
      } else if (c.type === 'call') {
        const m = text(c.childForFieldName('method'));
        const args = c.childForFieldName('arguments');
        const block = c.childForFieldName('block');
        const first = args && args.namedChild(0);
        if (block && VERBS.has(m) && first && strValue(first) != null) {
          const verb = m.toUpperCase();
          const p = strValue(first);
          emit('function', `${verb} ${p}`, `${verb} ${p}`, c, ns.length ? ns.join('::') : null, true, { routeMethod: verb, routePath: p });
        } else if (block && m === 'task') {
          const name = symName(first) || strValue(first) || (first && first.type === 'pair' ? symName(first.namedChild(0)) : null);
          if (name) emit('function', `rake ${name}`, `rake:${name}`, c, null, true);
        } else if (isRoutesFile && m === 'draw' && block) {
          walkRoutes(block, { path: '', mod: '' });
        } else if (block) {
          walk(block, ns, workerClass);
        }
      } else if (c.type !== 'identifier') {
        walk(c, ns, workerClass);
      }
    }
  }

  walk(root, [], false);
  return { decls, routes };
}

function processRubyRepo(repoName, db, ins) {
  let Ruby;
  try { Ruby = require('tree-sitter-ruby'); } catch { throw new Error('tree-sitter-ruby is not installed; add it to the metarepo dependencies (see engine/package.json)'); }

  const repoDir = dirOf(repoName);
  if (!fs.existsSync(repoDir)) {
    process.stdout.write(`\n  \u26a0 ${repoName}: not found, skipping\n`);
    return { nodeCount: 0, edgeCount: 0 };
  }
  const files = collectFiles(repoDir, EXTS, EXCLUDE_SUFFIXES).filter(f => !TEST_PATH.test(rel(f, repoDir)));
  process.stdout.write(`\n  \ud83d\udcc2 ${repoName.padEnd(34)} ${String(files.length).padStart(5)} files (ruby)`);
  if (files.length === 0) return { nodeCount: 0, edgeCount: 0 };

  const parser = new Parser();
  parser.setLanguage(Ruby);
  const cv = cov(repoName);
  const perFile = [];
  const routes = [];
  for (const abs of files) {
    cv.discovered++;
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { cv.readFailed++; continue; }
    let tree;
    try { tree = parseSource(parser, src); } catch { cv.parseFailed++; continue; }
    if (tree.rootNode.hasError) cv.withSyntaxErrors++;
    const fp = rel(abs, repoDir);
    const { decls, routes: r } = collectDecls(tree.rootNode, repoName, fp, nid);
    if (decls.length) cv.withNodes++;
    routes.push(...r);
    perFile.push({ fp, root: tree.rootNode, decls });
  }

  const allDecls = perFile.flatMap(f => f.decls);
  // Rails routes mark controller actions as entry points with their verb and path.
  for (const r of routes) {
    const cls = `${r.controller.split('/').map(camelize).join('::')}Controller`;
    for (const d of allDecls) {
      if (d.name === r.action && d.className && (d.className === cls || d.className.endsWith(`::${cls}`))) {
        d.entry = 1; d.routeMethod = r.verb; d.routePath = r.path || '/';
      }
    }
  }

  const byName = new Map();
  const byClassMember = new Map();
  const classesBySimple = new Map();
  let nodeCount = 0;
  for (const { fp, decls } of perFile) {
    for (const d of decls) {
      const tags = calcTags(d.node, fp);
      ins.node.run(d.id, d.type, d.name, d.qualifiedName, `${d.qualifiedName}()`, `${fp}:${d.line}`, repoName, fp,
        decisionCount(d.node), d.entry, JSON.stringify(tags), d.routeMethod || null, d.routePath || null);
      nodeCount++;
      if (!byName.has(d.name)) byName.set(d.name, []);
      byName.get(d.name).push(d.id);
      if (d.className) {
        if (!byClassMember.has(d.qualifiedName)) byClassMember.set(d.qualifiedName, []);
        byClassMember.get(d.qualifiedName).push(d.id);
        const simple = d.className.split('::').pop();
        if (!classesBySimple.has(simple)) classesBySimple.set(simple, new Set());
        classesBySimple.get(simple).add(d.className);
      }
    }
  }
  process.stdout.write(` \u2192 ${String(nodeCount).padStart(6)} nodes`);

  let edgeCount = 0;
  for (const { fp, decls } of perFile) {
    const sameFileByName = new Map();
    for (const d of decls) { if (!sameFileByName.has(d.name)) sameFileByName.set(d.name, []); sameFileByName.get(d.name).push(d.id); }

    for (const d of decls) {
      const locals = new Set();
      (function collectLocals(n) {
        if (n.type === 'assignment') { const l = n.childForFieldName('left'); if (l && l.type === 'identifier') locals.add(l.text); }
        if (n.type === 'identifier' && n.parent && /parameters|parameter/.test(n.parent.type)) locals.add(n.text);
        for (const k of n.namedChildren) collectLocals(k);
      })(d.node);

      const resolveMember = (cls, name) => {
        const hit = byClassMember.get(`${cls}.${name}`);
        return hit && hit.length === 1 ? hit[0] : null;
      };

      (function walkCalls(n) {
        for (const c of n.namedChildren) {
          if (c !== d.node && (c.type === 'method' || c.type === 'singleton_method' || c.type === 'class' || c.type === 'module')) continue;
          const isCall = c.type === 'call';
          const bareIdent = c.type === 'identifier' && c.parent
            && ['body_statement', 'argument_list', 'binary', 'return', 'array', 'pair', 'parenthesized_statements', 'then', 'else'].includes(c.parent.type)
            && !locals.has(c.text) && d.className && byClassMember.has(`${d.className}.${c.text}`);
          if (isCall || bareIdent) {
            const site = `${fp}:${c.startPosition.row + 1}`;
            const nameNode = isCall ? c.childForFieldName('method') : c;
            const recv = isCall ? c.childForFieldName('receiver') : null;
            const name = nameNode ? nameNode.text : null;
            const calleeText = (recv ? `${recv.text.slice(0, 40)}.` : '') + (name || c.text.slice(0, 40));
            let toId = null, how = null, cands = null, reason = null;

            if (!name) reason = REASON_DYNAMIC;
            else if (DYNAMIC.has(name)) reason = REASON_DYNAMIC;
            else if (!recv || recv.type === 'self') {
              const own = d.className ? resolveMember(d.className, name) : null;
              if (own) { toId = own; how = 'same-class'; }
              else if (!recv && EXTERNAL.has(name)) reason = REASON_EXTERNAL;
              else {
                const sf = sameFileByName.get(name);
                if (sf && sf.length === 1) { toId = sf[0]; how = 'same-file'; }
                else {
                  const all = byName.get(name);
                  if (all && all.length === 1) { toId = all[0]; how = 'unique-name'; }
                  else if (all && all.length > 1) cands = all;
                }
              }
            } else if (recv.type === 'constant' || recv.type === 'scope_resolution') {
              const simple = recv.text.split('::').pop();
              const fullSet = classesBySimple.get(simple);
              if (fullSet && fullSet.size === 1) {
                const full = [...fullSet][0];
                const target = name === 'new' ? resolveMember(full, 'initialize') : resolveMember(full, name);
                if (target) { toId = target; how = 'receiver-type'; }
                else reason = REASON_EXTERNAL; // inherited from a framework base class
              } else if (fullSet && fullSet.size > 1) cands = [...fullSet].flatMap(f => byClassMember.get(`${f}.${name}`) || []);
              else reason = REASON_EXTERNAL;
            } else if (EXTERNAL.has(name)) reason = REASON_EXTERNAL;
            else {
              const all = byName.get(name);
              if (all && all.length === 1) { toId = all[0]; how = 'unique-member-name'; }
              else if (all && all.length > 1) cands = all;
            }

            if (toId) {
              ins.edge.run(d.id, toId, site, repoName, repoName, 0, 0, insideConditional(c, d.node) ? 1 : 0, recv ? 1 : 0, how);
              edgeCount++;
            } else {
              ins.unres.run(d.id, calleeText.slice(0, 80), site, reason || REASON_TYPE_ALIAS, repoName, cands);
            }
          }
          walkCalls(c);
        }
      })(d.node);
    }
  }
  process.stdout.write(` \u2192 ${String(edgeCount).padStart(6)} edges\n`);
  links.scan({ lang: 'ruby', repoName, db, ins, files: perFile });
  return { nodeCount, edgeCount };
}

module.exports = { id: 'ruby', EXTS, EXCLUDE_SUFFIXES, process: processRubyRepo };
