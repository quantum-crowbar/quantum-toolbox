'use strict';
// gRPC and GraphQL. Both sides are tied to the interface definition: the `.proto` service, or the schema's root fields.
const { dotted, rootName } = require('./env');
const { parseGraphql } = require('./specs');

const GENERATED = /(\.pb\.go|_pb2(_grpc)?\.py|_pb\.js|_grpc_pb\.js|_pb\.d\.ts|_services_pb\.rb|Grpc\.java|GrpcKt\.kt)$/;

function grpc(cx) {
  const known = cx.protoServices;   // names of services defined in any .proto of this repo; others are matched later by name
  for (const file of cx.files) {
    if (GENERATED.test(file.fp)) continue;
    const mentions = file.imports.some(i => /grpc|_pb|proto|connectrpc|connect-go/i.test(i.spec)) || file.classes.some(c => c.supers.some(s => /Grpc|Servicer|ImplBase|::Service$/.test(s)));
    const offer = (service, at, owner) => cx.offer(file, at, { kind: 'grpc', mechanism: 'grpc', name: service, owner });
    const use = (service, at) => { cx.use(file, at, { kind: 'grpc', mechanism: 'grpc', name: service }); at.used = true; };
    const text = e => cx.env.eval(e, file, 0).text;

    for (const c of file.classes) {
      const at = { at: c.node.startIndex, line: c.node.startPosition.row + 1, node: c.node };
      for (const s of c.supers) {
        const m = /(\w+)Grpc(?:Kt)?\.\w*ImplBase$/.exec(s) || /(?:^|\.)(\w+)Servicer$/.exec(s) || /(?:^|\.)(\w+)CoroutineImplBase$/.exec(s) || (file.lang === 'ruby' ? /(\w+)::Service$/.exec(s) : null);
        if (m) offer(m[1], at);
      }
    }
    for (const a of file.annos) if (a.name === 'GrpcMethod' || a.name === 'GrpcStreamMethod') {
      const s = a.args[0] ? text(a.args[0]) : (a.target.className || '').replace(/Controller$/, '');
      offer(s, { at: a.target.start || 0, line: a.target.node.startPosition.row + 1, node: a.target.node }, a.target);
    }
    for (const c of file.calls) {
      let m;
      if (file.lang === 'go') {
        if ((m = /^Register(\w+)Server$/.exec(c.name)) && c.args.length === 2) { offer(m[1], c); continue; }
        if ((m = /^New(\w+)Client$/.exec(c.name)) && c.recv && c.args.length === 1 && (mentions || known.has(m[1]))) { use(m[1], c); continue; }
      }
      if (file.lang === 'python') {
        if ((m = /^add_(\w+)Servicer_to_server$/.exec(c.name))) { if (!file.classes.some(k => k.supers.some(s => s.endsWith(`${m[1]}Servicer`)))) offer(m[1], c); continue; }
        if ((m = /^(\w+)Stub$/.exec(c.name)) && c.args.length) { use(m[1], c); continue; }
      }
      if (file.lang === 'java' || file.lang === 'kotlin') {
        if (/^new(Blocking|Future|BlockingV2)?Stub$/.test(c.name) && (m = /(\w+)Grpc$/.exec(dotted(c.recv) || ''))) { use(m[1], c); continue; }
        if ((m = /^(\w+)CoroutineStub$/.exec(c.name))) { use(m[1], c); continue; }
      }
      // grpc-swift: Shop_Inventory_V1_InventoryAsyncClient(channel: c)
      if (file.lang === 'swift' && (c.kw.channel || c.kw.wrapping) && (m = /^(?:\w*_)?([A-Z]\w*?)(?:Async|NIO)?Client$/.exec(c.name))) { use(m[1], c); continue; }
      if (file.lang === 'ruby' && c.name === 'new' && c.recv && c.recv.k === 'mem' && c.recv.name === 'Stub') { use(c.recv.obj.name, c); continue; }
      if (file.lang === 'ts') {
        if (c.name === 'addService' && c.args[0]) { const d = (dotted(c.args[0]) || '').split('.').filter(x => x !== 'service'); const n = (d.pop() || '').replace(/Service$/, s => (known.has(d.join() + s) ? s : 'Service')); offer(known.has(n) ? n : (known.has(n.replace(/Service$/, '')) ? n.replace(/Service$/, '') : n), c); continue; }
        if (c.name === 'getService' && c.args[0] && file.imports.some(i => /nestjs\/microservices|grpc/.test(i.spec))) { const n = text(c.args[0]); if (n !== '*') { use(n, c); continue; } }
        // new proto.Orders(address, credentials.createInsecure()): the credentials give the client away
        if (c.isNew && c.args[1] && /^create(Insecure|Ssl|FromSecureContext)$/.test(c.args[1].name || '')) { use(c.name.replace(/Client$/, ''), c); continue; }
        if (c.isNew && mentions) { const n = c.name.replace(/Client$/, ''); if (known.has(n) || (/Client$/.test(c.name) && c.args.length >= 2 && !/^(Grpc|Http|Rest)$/.test(n))) { use(n, c); continue; } if (known.has(c.name)) { use(c.name, c); continue; } }
        if (/^create(Promise|Callback)?Client$/.test(c.name) && c.args[0] && file.imports.some(i => /connectrpc/.test(i.spec))) { use((dotted(c.args[0]) || '').split('.').pop(), c); continue; }
      }
    }
    // Spring gRPC client fields: @GrpcClient("orders") OrdersBlockingStub stub
    for (const a of file.assigns) { const m = a.value.k === 'typed' && /(?:^|\.)(\w+?)(Blocking|Future|Coroutine)?Stub$/.exec(a.value.type); if (m && (file.lang === 'java' || file.lang === 'kotlin') && /Grpc|Stub/.test(a.value.type) && mentions) use(m[1], { at: a.at, line: a.line || file.lineOf(a.at), node: file.root }); }
  }
}

const GQL_SERVER = /(apollo-server|@apollo\/(server|subgraph)|graphql-yoga|mercurius|@nestjs\/graphql|type-graphql|express-graphql|graphql-http|graphql-java|spring.*graphql|dgs|graphql-kotlin|strawberry|ariadne|graphene|gqlgen|graph-gophers|graphql-ruby|"graphql")/i;
const OP_ANNOTATION = { QueryMapping: 'query', MutationMapping: 'mutation', SubscriptionMapping: 'subscription', DgsQuery: 'query', DgsMutation: 'mutation', DgsSubscription: 'subscription', Query: 'query', Mutation: 'mutation', Subscription: 'subscription' };

function graphql(cx) {
  const server = cx.hasDependency(GQL_SERVER);
  // Operation documents and schemas written inside code: gql`...`, """...""", heredocs
  for (const file of cx.files) {
    for (const s of file.strings) {
      const src = s.parts.map(p => (typeof p === 'string' ? p : ' ')).join('');
      if (!/\b(query|mutation|subscription|type\s+(Query|Mutation|Subscription))\b[^`]*\{/.test(src)) continue;
      const at = { at: s.at };
      at.line = file.lineOf(at.at); at.node = file.root;
      let doc; try { doc = parseGraphql(src); } catch { continue; }
      for (const f of doc.fields) if (server) cx.offer(file, { ...at, line: at.line + f.line - 1 }, { kind: 'graphql', mechanism: 'graphql', method: f.op, name: f.field, weak: true });
      if (!doc.fields.length) for (const o of doc.operations) cx.use(file, at, { kind: 'graphql', mechanism: 'graphql', method: o.op, name: o.field });
    }
    const resolverFile = file.imports.some(i => /graphql|dgs|strawberry/i.test(i.spec));
    for (const a of file.annos) {
      const op = OP_ANNOTATION[a.name];
      if (!op || !resolverFile || a.target.kind === 'class') continue;
      const nameArg = a.kw.name || a.kw.field || (a.args[0] && a.args[0].k === 'str' ? a.args[0] : null) || (a.args.find(x => x.k === 'obj') || { props: {} }).props.name;
      cx.offer(file, { at: a.target.start, line: a.target.node.startPosition.row + 1, node: a.target.node }, { kind: 'graphql', mechanism: 'graphql', method: op, name: nameArg ? cx.env.eval(nameArg, file, 0).text : a.target.name, owner: a.target });
    }
    if (file.lang === 'python') {
      for (const f of file.fns) {
        const m = /^(Query|Mutation|Subscription)$/.exec(f.className || '');
        if (m && resolverFile && file.annos.some(a => a.target === f && /^(field|mutation|subscription)$/.test(a.name))) cx.offer(file, { at: f.start, line: f.node.startPosition.row + 1, node: f.node }, { kind: 'graphql', mechanism: 'graphql', method: m[1].toLowerCase(), name: camel(f.name), owner: f });
      }
    }
    if (file.lang === 'ruby') {
      for (const c of file.calls) {
        if (c.name !== 'field' || !c.args[0] || c.args[0].k !== 'str') continue;
        const cls = file.classes.filter(k => k.node.startIndex <= c.at && c.at < k.node.endIndex).pop();
        const m = cls && /(Query|Mutation|Subscription)Type$/.exec(cls.name);
        if (m) cx.offer(file, c, { kind: 'graphql', mechanism: 'graphql', method: m[1].toLowerCase(), name: camel(c.args[0].parts.join('')) });
      }
    }
  }
  for (const f of cx.specs.graphql) {
    const doc = parseGraphql(f.text);
    // A schema file in a repo that runs no GraphQL server is a client's copy, not something it offers.
    for (const x of doc.fields) cx.spec(f, x.line, { kind: 'graphql', mechanism: 'graphql', role: server ? 'offer' : 'copy', method: x.op, name: x.field });
    if (!doc.fields.length) for (const o of doc.operations) cx.spec(f, o.line, { kind: 'graphql', mechanism: 'graphql', role: 'use', method: o.op, name: o.field });
  }
}
const camel = s => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

module.exports = { grpc, graphql, GENERATED };
