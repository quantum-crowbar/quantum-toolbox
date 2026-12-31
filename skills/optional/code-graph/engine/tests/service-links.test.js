'use strict';
// Links between services with a known answer: every way of offering and using in links-fixtures.js, and what must not be linked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeMetarepo, run, openGraph } = require('./helpers');
const services = require('./links-fixtures');

let m, links, uses, offers, sc;
test.before(() => {
  m = makeMetarepo(services);
  for (const s of ['cg-extract.js', 'cg-cross-repo.js']) { const r = run(m.root, s); assert.equal(r.status, 0, r.stderr + r.stdout); }
  const db = openGraph(m.root);
  links = [
    ...db.prepare("SELECT e.from_repo f, e.to_repo t, 'http' m, b.route_method || ' ' || b.route_path w, e.resolution how, a.name fn, b.name tn FROM edges e JOIN nodes a ON a.id = e.from_node JOIN nodes b ON b.id = e.to_node WHERE e.type = 'http' AND e.is_cross_repo = 1").all(),
    ...db.prepare('SELECT x.from_repo f, x.to_repo t, x.mechanism m, x.evidence w, x.resolution how, a.name fn, b.name tn FROM mechanism_edges x LEFT JOIN nodes a ON a.id = x.from_node LEFT JOIN nodes b ON b.id = x.to_node').all(),
  ];
  uses = db.prepare("SELECT * FROM offers_uses WHERE role = 'use'").all();
  offers = db.prepare("SELECT repo, kind, method || ' ' || name w FROM offers_uses WHERE role = 'offer'").all();
  db.close();
  sc = JSON.parse(fs.readFileSync(path.join(m.root, 'code_graph', 'stats.json'), 'utf8')).coverageScorecard;
});
test.after(() => m && m.cleanup());

const routes = repo => offers.filter(o => o.repo === repo && o.kind === 'http').map(o => o.w).sort();
const of = (f, t, mech) => links.filter(l => l.f === f && l.t === t && l.m === mech);

test('routes: NestJS, Express, Spring, chi, FastAPI, Rails and Next.js, with their prefixes', () => {
  assert.deepEqual(routes('orders-service'), ['GET /api/orders/:id', 'POST /api/orders']);
  assert.deepEqual(routes('catalog'), ['GET /health', 'GET /v1/products', 'GET /v1/products/:sku', 'POST /v1/products', 'PUT /v1/stock/:sku/level']);
  assert.deepEqual(routes('billing'), ['GET /billing/invoices/{id}', 'POST /billing/invoices/find', 'POST /billing/invoices/search']);
  assert.deepEqual(routes('shipping'), ['GET /labels/{id}', 'GET /v2/shipments/{id}']);
  assert.deepEqual(routes('notifier'), ['GET /health', 'GET /notify/templates/{name}']);
  assert.deepEqual(routes('portal'), ['ALL /api/cart/:cartId', 'GET /api/quotes', 'POST /api/quotes']);
  assert.deepEqual(routes('storefront'), ['GET /shop/carts/:id']);
});

const HTTP = [
  // from, to, route, how, calling function, handler
  ['billing', 'orders-service', 'GET /api/orders/:id', 'http-exact', 'find', 'findOne'],
  ['billing', 'catalog', 'PUT /v1/stock/:sku/level', 'http-exact', 'level', null],
  ['shipping', 'billing', 'GET /billing/invoices/{id}', 'http-base-url-suffix', 'invoice', 'get'],
  ['shipping', 'orders-service', 'POST /api/orders', 'http-exact', 'order', 'create'],
  ['notifier', 'shipping', 'GET /v2/shipments/{id}', 'http-base-url-suffix', 'shipment', 'getShipment'],
  ['web', 'catalog', 'GET /v1/products/:sku', 'http-base-url-suffix', 'loadProduct', 'getProduct'],
  ['web', 'notifier', 'GET /notify/templates/{name}', 'http-exact', 'loadTemplate', 'get_template'],
  ['web', 'orders-service', 'POST /api/orders', 'http-exact', 'placeOrder', 'create'],
  ['storefront', 'catalog', 'GET /v1/products/:sku', 'http-exact', 'product', 'getProduct'],
  ['kiosk', 'portal', 'ALL /api/cart/:cartId', 'http-exact', 'cart', 'handler'],
  // only the setting's name says where it goes
  ['portal', 'catalog', 'POST /v1/products', 'http-config-name', 'addToCatalog', 'addProduct'],
];
for (const [f, t, w, how, fn, tn] of HTTP) {
  test(`HTTP: ${f} calls ${w} of ${t}`, () => {
    const l = of(f, t, 'http');
    assert.equal(l.length, 1, JSON.stringify(links.filter(x => x.f === f)) + JSON.stringify(uses.filter(x => x.repo === f)));
    assert.deepEqual([l[0].w, l[0].how, l[0].fn], [w, how, fn]);
    if (tn) assert.equal(l[0].tn, tn);
  });
}

const OTHER = [
  ['orders-service', 'billing', 'kafka', /orders\.created/, 'queue-name', 'publishCreated', 'onOrder'],
  ['orders-service', 'shipping', 'kafka', /orders\.created/, 'queue-name', 'publishCreated', 'Read'],
  ['shipping', 'notifier', 'kafka', /shipments\.sent/, 'queue-name', 'Sent', 'consume'],
  ['storefront', 'mailer', 'amqp', /welcome-mail/, 'queue-name', 'send_mail', 'welcome'],
  ['checkout', 'inventory', 'grpc', /Inventory/, 'grpc-proto', 'connect', 'main'],
  ['payments', 'inventory', 'grpc', /Inventory/, 'grpc-proto', 'reserve', 'main'],
  ['mobile', 'legacy', 'openapi', /members/, 'openapi', 'points', null],
];
for (const [f, t, mech, w, how, fn, tn] of OTHER) {
  test(`${mech}: ${f} reaches ${t}`, () => {
    const l = of(f, t, mech);
    assert.equal(l.length, 1, JSON.stringify(links.filter(x => x.f === f)) + JSON.stringify(uses.filter(x => x.repo === f)));
    assert.match(l[0].w, w);
    assert.deepEqual([l[0].how, l[0].fn, l[0].tn], [how, fn, tn]);
  });
}

test('sqs: a readable queue is sure, a queue known only by its setting is a low-confidence link', () => {
  assert.deepEqual(of('checkout', 'payments', 'sqs').map(l => [l.fn, l.tn, l.how]).sort(), [['pay', 'poll', 'queue-name'], ['refund', 'poll_refunds', 'config-name']]);
});

test('graphql: operations reach the resolver by root field; aliases and nested fields are not taken for fields', () => {
  assert.deepEqual(of('checkout', 'reviews', 'graphql').map(l => [l.w.split('`')[1], l.tn]).sort(), [['mutation addReview', 'add'], ['query reviewsFor', 'reviewsFor']]);
  assert.equal(uses.filter(u => u.kind === 'graphql').length, 2);
});

const MOBILE = ['ios', 'ios-legacy', 'android', 'android-kt'];

test('what is not a link is not linked, and says why', () => {
  assert.equal(links.filter(l => !MOBILE.includes(l.f)).length, HTTP.length + OTHER.length + 4, links.map(l => `${l.f}>${l.t} ${l.w} ${l.how}`).join('\n'));
  const status = (repo, re) => uses.filter(u => u.repo === repo && re.test(u.raw_text)).map(u => u.status);
  assert.deepEqual(status('billing', /stripe/), ['external']);
  assert.deepEqual(status('web', /health/), ['no-offer']);       // every service has a /health
  assert.deepEqual(status('web', /fetch\(url\)/), ['unreadable']);
  assert.ok(!uses.some(u => /ghost/.test(u.name || '')));         // comments and strings
  assert.ok(!uses.some(u => u.repo === 'orders-service' && u.kind === 'http')); // test files
  assert.ok(!uses.some(u => u.repo === 'notifier' && /cache/.test(u.raw_text)));
  assert.ok(!uses.some(u => /sdk\.|tracking_number|RequestMatcher|fetch\(key/.test(u.raw_text)), 'calls that only look like requests');
  assert.ok(!offers.some(o => o.repo === 'checkout'));            // the client's copy of the schema
});

test('Rails: nesting, scopes, concerns, shared options and split files', () => {
  const P = '/api/v2/posts';
  assert.deepEqual(routes('community'), [
    'GET /admin/posts', 'GET /api/v2/badge-list', 'GET /api/v2/sync', `GET ${P}`, `GET ${P}/:id`, `GET ${P}/:post_id/replies`, `GET ${P}/recent`,
    'PATCH /api/v2/posts/:id', `POST /api/v2/sync`, `POST ${P}/:id/flag`, `POST ${P}/:post_id/pin`, 'PUT /api/v2/posts/:id', `DELETE ${P}/:post_id/pin`,
  ].sort());
});

const reached = f => links.filter(l => l.f === f).map(l => l.w.replace(/^.*?`|`.*$/g, '')).sort();
test('iOS: URLSession, Alamofire, own clients and Moya targets reach the routes', () => {
  assert.deepEqual(reached('ios'), ['GET /api/v2/badge-list', 'GET /api/v2/posts', 'GET /api/v2/posts/:id', 'PATCH /api/v2/posts/:id',
    'POST /api/v2/posts/:id/flag', 'POST /api/v2/posts/:post_id/pin'], JSON.stringify(uses.filter(u => u.repo === 'ios')));
});

test('Objective-C: message sends and built strings', () => {
  assert.deepEqual(reached('ios-legacy'), ['GET /api/v2/posts/:post_id/replies', 'POST /api/v2/sync']);
});

test('a request class per call, with its path prefix or the one the other calls of the app use', () => {
  assert.deepEqual(reached('android'), ['GET /api/v2/posts']);
  assert.deepEqual(reached('android-kt'), ['GET /api/v2/posts', 'GET /api/v2/posts/recent', 'POST /api/v2/posts/:id/flag']);
});

test('the scorecard counts links, not passes', () => {
  assert.equal(sc.crossRepoMechanismCoverage, '6/6 (100%)', sc.gaps.join('\n'));
  const [linked, linkable] = sc.serviceLinkCoverage.split(' ')[0].split('/').map(Number);
  assert.equal(linkable - linked, 5, sc.serviceLinkCoverage);     // /health, /oauth/recent, fetch(url), URLRequest(url: url) and WAREHOUSE_URL
  assert.ok(sc.gaps.some(g => /^http: 3 use\(s\) with an address/.test(g)));
});

test('a mechanism with code on one side only scores nothing', () => {
  const one = makeMetarepo({
    a: { language: 'ts', files: { 'x.ts': "import axios from 'axios';\nexport const f = () => axios.get('/nobody/offers/this');\n" } },
    b: { language: 'ts', files: { 'y.ts': "import express from 'express';\nconst app = express();\napp.get('/unrelated/route', (q, s) => s.end());\n" } },
  });
  try {
    for (const s of ['cg-extract.js', 'cg-cross-repo.js']) assert.equal(run(one.root, s).status, 0);
    const card = JSON.parse(fs.readFileSync(path.join(one.root, 'code_graph', 'stats.json'), 'utf8')).coverageScorecard;
    assert.equal(card.crossRepoMechanismCoverage, '0/1 (0%)');
    assert.equal(card.serviceLinkCoverage, '0/1 (0%)');
  } finally { one.cleanup(); }
});

test('links can be sampled for review and are scored apart from calls', () => {
  assert.equal(run(m.root, 'cg-precision-sample.js', ['draw', '--per-stratum', '30']).status, 0);
  const p = path.join(m.root, 'code_graph', 'precision-sample.json'), sample = JSON.parse(fs.readFileSync(p, 'utf8'));
  const drawn = sample.items.filter(i => i.kind === 'link');
  assert.equal(drawn.length, links.length);
  assert.ok(drawn.every(i => i.callText), 'the calling line is shown');
  assert.ok(drawn.filter(i => i.language !== 'openapi').every(i => i.calleeText), 'the line that answers is shown');
  sample.items.forEach(i => { i.verdict = 'correct'; });
  drawn[0].verdict = 'incorrect';
  fs.writeFileSync(p, JSON.stringify(sample));
  const r = run(m.root, 'cg-precision-sample.js', ['score']);
  assert.equal(r.status, 0, r.stderr);
  const scored = JSON.parse(fs.readFileSync(path.join(m.root, 'code_graph', 'stats.json'), 'utf8')).edgePrecisionSample;
  assert.equal(scored.overall.precision, '100%');
  assert.equal(scored.serviceLinks.overall.incorrect, 1);
});

test('reports show the service links and the scorecard', () => {
  const r = run(m.root, 'cg-reports.js');
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(m.root, { recursive: true }).filter(f => String(f).endsWith('.md')).map(f => fs.readFileSync(path.join(m.root, String(f)), 'utf8'));
  assert.ok(files.some(t => /\| kafka \| 3 \| 2 \| 2 \| 2 \|/.test(t)), 'the service link table is missing');
});

test('a host whose name does not resemble the repo is linked through serviceHosts; near misses are shown', () => {
  const repos = {
    a: { language: 'ts', files: { 'x.ts': "import axios from 'axios';\nexport const f = () => axios.get('http://core7:80/orders/open');\nexport const g = () => axios.get('/gw/orders/shut');\n" } },
    b: { language: 'ts', files: { 'y.ts': "import express from 'express';\nconst app = express();\napp.get('/orders/open', list);\napp.get('/orders/closed', list);\nfunction list() {}\n" } },
  };
  const x = makeMetarepo(repos, { serviceHosts: { core7: 'b' } });
  try {
    assert.equal(run(x.root, 'cg-extract.js').status, 0);
    const r = run(x.root, 'cg-cross-repo.js');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /a\/x\.ts:3 GET \/gw\/orders\/shut {2}~ {2}b GET \/orders\/(open|closed)/);
    const db = openGraph(x.root);
    try { assert.deepEqual(db.prepare("SELECT resolution r FROM edges WHERE type = 'http'").all().map(e => e.r), ['http-exact']); } finally { db.close(); }
  } finally { x.cleanup(); }
});
