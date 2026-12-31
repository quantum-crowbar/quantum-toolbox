'use strict';
// Queues and topics: who sends to them and who listens. A `use` is a producer, an `offer` a consumer, and a `bind` says that a
// queue or subscription receives what is sent to an exchange or topic. Exchange routes are named `exchange#routing.key`.
const { dotted, rootName, enclosing } = require('./env');

const IMPORTS = {
  kafka: /kafka|sarama|karafka|racecar|faust|confluent/i,
  amqp: /amqp|rabbit|bunny|\bpika\b|kombu/i,
  sqs: /sqs|aws-sdk|awspring|boto|shoryuken/i,
  pubsub: /pubsub|pub-sub|google.*cloud/i,
  nest: /@nestjs\/microservices/,
};
const DOLLAR = /\{[^}]*\}/;

function run(cx) {
  const repoMech = new Set();
  for (const f of cx.files) { f.mech = new Set(); for (const i of f.imports) for (const [k, re] of Object.entries(IMPORTS)) if (re.test(i.spec)) { f.mech.add(k); repoMech.add(k); } }
  // NestJS message patterns name no transport; the repo's own dependencies do.
  const nestTransport = repoMech.has('kafka') || cx.hasDependency(/kafka/) ? 'kafka' : (repoMech.has('amqp') || cx.hasDependency(/amqp/) ? 'amqp' : 'kafka');

  for (const file of cx.files) {
    const rec = (role, mechanism, c, e, shape = x => x) => {
      for (const v of cx.env.evalAll(e, file, c.at)) {
        const name = shape(v.text), ok = name && !/^[*#]*$/.test(name) && !DOLLAR.test(name);
        cx[role](file, c, { kind: 'queue', mechanism, name: ok ? name : null, hints: v.hints });
      }
      c.used = true;
    };
    const has = (m, c) => file.mech.has(m) || new RegExp(m === 'amqp' ? 'rabbit|amqp' : m, 'i').test(`${c.recv ? dotted(c.recv) || rootName(c.recv) || '' : ''} ${typeOf(cx, c.recv, file, c.at)} ${c.name}`);
    const prop = (c, ...names) => { for (const src of [c.kw, ...c.args.filter(a => a.k === 'obj').map(a => a.props)]) for (const n of names) if (src[n]) return src[n]; return null; };
    // a queue bean or variable declared as `new Queue("q")` / `channel.queue("q")`
    const declared = (e, at, depth = 0) => {
      if (!e || depth > 4) return null;
      if (e.k === 'call') {
        if (/^(Queue|TopicExchange|DirectExchange|FanoutExchange|queue|topic|direct|fanout|Exchange|exchange|durable|nonDurable|topicExchange|directExchange|fanoutExchange)$/.test(e.name) && e.args[0]) return cx.env.eval(e.args[0], file, at).text;
        const f = file.fns.find(x => x.name === e.name && !x.lambda);
        if (f) for (const c of file.calls) if (c.at >= f.start && c.at < f.end && c !== e) { const r = declared(c, c.at, depth + 1); if (r) return r; }
        return e.recv ? declared(e.recv, at, depth + 1) : null;
      }
      const v = cx.env.valueOf((dotted(e) || '').replace(/^(this|self)\./, ''), file, at);
      return v && v.k === 'call' ? declared(v, at, depth + 1) : null;
    };

    for (const c of file.calls) {
      const a0 = c.args[0], ev = e => (e ? cx.env.eval(e, file, c.at).text : '');

      // ── Kafka ──
      if (has('kafka', c)) {
        const topic = prop(c, 'topic', 'topics', 'Topic', 'topicName');
        if (/^(send|sendBatch|produce|publish|send_and_wait|sendAndWait|deliver_message|produce_sync|produce_async|emit|sendMessage)$/.test(c.name)) {
          const batch = prop(c, 'topicMessages');
          if (batch) { for (const it of batch.k === 'arr' ? batch.items : []) if (it.k === 'obj' && it.props.topic) rec('use', 'kafka', c, it.props.topic); continue; }
          if (topic) { rec('use', 'kafka', c, topic); continue; }
          if (a0 && (a0.k === 'str' || a0.k === 'id' || a0.k === 'mem') && (c.args.length > 1 || Object.keys(c.kw).length) && !/^(record|message|msg|event|payload|request)$/i.test(dotted(a0) || '') && !recordOf(cx, a0, file, c.at)) { rec('use', 'kafka', c, a0); continue; }
        }
        if (/^(ProducerRecord|ProducerMessage)$/.test(c.name)) { const t = a0 || topic; if (t) { rec('use', 'kafka', c, t); continue; } }
        if (c.name === 'Writer' && topic) { rec('use', 'kafka', c, topic); continue; }
        if (c.name === 'Message' && topic && file.lang === 'go') { rec('use', 'kafka', c, topic); continue; }
        if (c.name === 'TopicPartition' && topic && file.lang === 'go') { rec('use', 'kafka', c, topic); continue; }
        if (c.name === 'setHeader' && /TOPIC$/.test(dotted(a0) || '')) { rec('use', 'kafka', c, c.args[1]); continue; }
        if (/^(subscribe|Subscribe|SubscribeTopics|subscribes_to|assign)$/.test(c.name)) { const t = topic || a0; if (t && t.k !== 'fn' && t.k !== 'obj') { rec('offer', 'kafka', c, t); continue; } }
        if (/^(KafkaConsumer|AIOKafkaConsumer)$/.test(c.name)) { for (const a of c.args) if (a.k !== 'obj') rec('offer', 'kafka', c, a); continue; }
        if (c.name === 'ReaderConfig') { const t = topic || c.kw.GroupTopics; if (t) { rec('offer', 'kafka', c, t); continue; } }
        if (c.name === 'ConsumePartition' && a0) { rec('offer', 'kafka', c, a0); continue; }
        if (c.name === 'Consume' && file.lang === 'go' && c.args.length === 3) { rec('offer', 'kafka', c, c.args[1]); continue; }
        if (c.name === 'topic' && file.lang === 'ruby' && a0 && c.args.length > 1) { rec('offer', 'kafka', c, a0); continue; }
        if (file.imports.some(i => /kafka\.streams/.test(i.spec)) && a0 && a0.k !== 'fn') {
          if (/^(stream|table|globalTable)$/.test(c.name)) { rec('offer', 'kafka', c, a0); continue; }
          if (c.name === 'to' || c.name === 'through') { rec('use', 'kafka', c, a0); continue; }
        }
      }
      if (file.mech.has('nest') && /^(emit|send)$/.test(c.name) && c.args.length > 1 && (a0.k === 'str' || a0.k === 'mem' || a0.k === 'id') && !c.used) { rec('use', nestTransport, c, a0); continue; }

      // ── RabbitMQ / AMQP ──
      if (has('amqp', c)) {
        const route = (ex, rk) => { const x = ex ? (declared(ex, c.at) || ev(ex)) : '', k = rk ? ev(rk) : ''; const name = x === '' ? k : `${x}#${k}`; cx.use(file, c, { kind: 'queue', mechanism: 'amqp', name: /^[*#]*$/.test(name) ? null : name, hints: [] }); c.used = true; };
        const bind = (q, ex, rk) => { const qn = declared(q, c.at) || ev(q), xn = declared(ex, c.at) || ev(ex); if (qn && xn) cx.bind(file, c, { kind: 'queue', mechanism: 'amqp', name: `${xn}#${rk ? ev(rk) : ''}`, to: qn }); c.used = true; };
        const ruby = file.lang === 'ruby', py = file.lang === 'python', go = file.lang === 'go';
        if (/^(convertAndSend|convertSendAndReceive)$/.test(c.name) && c.args.length > 1) { if (c.args.length > 2) route(c.args[0], c.args[1]); else route(null, c.args[0]); continue; }
        if (c.name === 'sendToQueue' && a0) { rec('use', 'amqp', c, a0); continue; }
        if (c.name === 'basicPublish') { route(c.args[0], c.args[1]); continue; }
        if (c.name === 'basic_publish') { route(c.kw.exchange || c.args[0], c.kw.routing_key || c.args[1]); continue; }
        if (go && /^Publish(WithContext|WithDeferredConfirm)?$/.test(c.name)) { const s = c.name === 'PublishWithContext' ? 1 : 0; route(c.args[s], c.args[s + 1]); continue; }
        if (ruby && c.name === 'publish') { const x = declared(c.recv, c.at), q = isQueue(cx, c.recv, file, c.at); if (q && x) cx.use(file, c, { kind: 'queue', mechanism: 'amqp', name: x }); else if (/default_exchange/.test(dotted(c.recv) || (c.recv && c.recv.name) || '') || !x) route(null, c.kw.routing_key); else cx.use(file, c, { kind: 'queue', mechanism: 'amqp', name: `${x}#${c.kw.routing_key ? ev(c.kw.routing_key) : ''}` }); c.used = true; continue; }
        if (file.lang === 'ts' && c.name === 'publish' && c.args.length > 2) { route(c.args[0], c.args[1]); continue; }
        if (/^(consume|basicConsume|Consume)$/.test(c.name) && a0 && a0.k !== 'fn' && a0.k !== 'obj') { rec('offer', 'amqp', c, a0); continue; }
        if (c.name === 'basic_consume') { rec('offer', 'amqp', c, c.kw.queue || a0); continue; }
        if (ruby && c.name === 'subscribe') { const q = declared(c.recv, c.at); if (q) { cx.offer(file, c, { kind: 'queue', mechanism: 'amqp', name: q }); c.used = true; continue; } }
        if (c.name === 'bindQueue') { bind(c.args[0], c.args[1], c.args[2]); continue; }
        if (c.name === 'queueBind') { bind(c.args[0], c.args[1], c.args[2]); continue; }
        if (c.name === 'QueueBind') { bind(c.args[0], c.args[2], c.args[1]); continue; }
        if (py && c.name === 'queue_bind') { bind(c.kw.queue || c.args[0], c.kw.exchange || c.args[1], c.kw.routing_key || c.args[2]); continue; }
        if (ruby && c.name === 'bind' && a0) { bind(c.recv, a0, c.kw.routing_key); continue; }
        if (c.name === 'with' && c.recv && c.recv.name === 'to' && c.recv.recv && c.recv.recv.name === 'bind') { bind(c.recv.recv.args[0], c.recv.args[0], a0); continue; }
        if (c.name === 'to' && c.recv && c.recv.name === 'bind' && !(c.outer && c.outer.name === 'with') && a0) { bind(c.recv.args[0], a0, null); continue; }
      }

      // ── SQS and SNS ──
      if (file.mech.has('sqs')) {
        const q = prop(c, 'QueueUrl', 'queueUrl', 'queue_url', 'QueueName', 'queue'), last = t => t.split('/').pop();
        if (q && /^(SendMessageCommand|SendMessageBatchCommand|sendMessage|sendMessageBatch|send_message|send_message_batch|SendMessageInput|SendMessageBatchInput)$/.test(c.name)) { rec('use', 'sqs', c, q, last); continue; }
        if (q && /^(ReceiveMessageCommand|receiveMessage|receive_message|ReceiveMessageInput|shoryuken_options)$/.test(c.name)) { rec('offer', 'sqs', c, q, last); continue; }
        if (q && c.name === 'create' && rootName(c.recv) === 'Consumer') { rec('offer', 'sqs', c, q, last); continue; }
        if (/^(queueUrl|queue)$/.test(c.name) && a0) { const b = chainRoot(c); if (/^SendMessage/.test(b)) { rec('use', 'sqs', c, a0, last); continue; } if (/^ReceiveMessage/.test(b)) { rec('offer', 'sqs', c, a0, last); continue; } }
        if (/sqs|QueueMessagingTemplate/i.test(`${dotted(c.recv) || ''} ${typeOf(cx, c.recv, file, c.at)}`) && /^(send|sendAsync|convertAndSend)$/.test(c.name) && a0 && a0.k !== 'fn' && c.args.length > 1) { rec('use', 'sqs', c, a0, last); continue; }
        // boto3 resource: queue = sqs.get_queue_by_name(QueueName='q'); queue.send_message(...)
        if (/^(send_message|send_messages|receive_messages)$/.test(c.name) && c.recv) { const v = cx.env.valueOf((dotted(c.recv) || '').replace(/^self\./, ''), file, c.at); const n = v && v.k === 'call' ? v.kw.QueueName || v.args[0] : null; if (n) { rec(c.name === 'receive_messages' ? 'offer' : 'use', 'sqs', c, n, last); continue; } }
        const t = prop(c, 'TopicArn', 'topicArn', 'topic_arn');
        if (t && /^(PublishCommand|publish|PublishInput)$/.test(c.name)) { rec('use', 'sns', c, t, x => x.split(':').pop()); continue; }
      }

      // ── Google Pub/Sub ──
      if (has('pubsub', c)) {
        const path = t => t.split('/').pop();
        if (/^(topic|Topic|topic_path|publisher)$/.test(c.name) && c.args.length) {
          const e = c.args[c.args.length - 1];
          if (c.outer && /^(subscription|createSubscription|CreateSubscription)$/.test(c.outer.name) && c.outer.args[0]) { cx.bind(file, c, { kind: 'queue', mechanism: 'pubsub', name: path(ev(e)), to: path(ev(c.outer.args[0])) }); continue; }
          if (e.k !== 'fn' && e.k !== 'obj' && !insideSubscription(c, file)) { rec('use', 'pubsub', c, e, path); continue; }
        }
        if (/^(subscription|Subscription|subscription_path|subscriber)$/.test(c.name) && c.args.length) { const e = c.args.filter(a => a.k !== 'obj' && a.k !== 'fn').pop(); if (e) { rec('offer', 'pubsub', c, e, path); continue; } }
        if (/template/i.test(dotted(c.recv) || typeOf(cx, c.recv, file, c.at)) && a0) { if (c.name === 'publish') { rec('use', 'pubsub', c, a0, path); continue; } if (/^subscribe/.test(c.name)) { rec('offer', 'pubsub', c, a0, path); continue; } }
        if (c.name === 'create_subscription') { const t = prop(c, 'topic'), n = prop(c, 'name') || a0; if (t && n) { cx.bind(file, c, { kind: 'queue', mechanism: 'pubsub', name: path(pathArg(cx, t, file, c.at)), to: path(pathArg(cx, n, file, c.at)) }); continue; } }
      }
    }

    // ── Listeners declared by annotation or decorator ──
    for (const a of file.annos) {
      const at = { at: a.target.node.startIndex, line: a.target.node.startPosition.row + 1, node: a.target.node };
      const offer = (mechanism, e, shape = x => x) => { for (const v of cx.env.evalAll(e, file, at.at)) { const n = shape(v.text); cx.offer(file, at, { kind: 'queue', mechanism, name: n && !/^[*#]*$/.test(n) ? n : null, hints: v.hints, owner: a.target }); } };
      const obj = a.args[0] && a.args[0].k === 'obj' ? a.args[0].props : {};
      switch (a.name) {
        case 'KafkaListener': case 'RetryableTopic': if (a.kw.topics || a.args[0]) offer('kafka', a.kw.topics || a.args[0]); break;
        case 'EventPattern': case 'MessagePattern': if (a.args[0]) offer(nestTransport, a.args[0].k === 'obj' ? a.args[0].props.cmd || a.args[0] : a.args[0]); break;
        case 'SqsListener': case 'SqsMessageHandler': { const e = a.kw.value || a.kw.queueNames || a.args[0]; if (e) offer('sqs', e, t => t.split('/').pop()); break; }
        case 'RabbitSubscribe': { const v = k => (obj[k] ? cx.env.eval(obj[k], file, at.at).text : ''); offer('amqp', { k: 'str', parts: [obj.exchange ? `${v('exchange')}#${v('routingKey')}` : v('queue')] }); break; }
        case 'RabbitListener': case 'RabbitHandler': {
          if (a.kw.queues || a.args[0]) offer('amqp', a.kw.queues || a.args[0]);
          const bs = a.kw.bindings ? (a.kw.bindings.k === 'arr' ? a.kw.bindings.items : [a.kw.bindings]) : [];
          for (const b of bs) {
            if (b.k !== 'call') continue;
            const inner = e => { if (!e) return ''; const x = e.k === 'call' ? e.kw.value || e.kw.name || e.args[0] : e; return x ? cx.env.eval(x, file, at.at).text : ''; };
            const q = inner(b.kw.value) || `anonymous@${file.fp}:${at.line}`, keys = b.kw.key ? cx.env.evalAll(b.kw.key, file, at.at).map(v => v.text) : [''];
            offer('amqp', { k: 'str', parts: [q] });
            for (const k of keys) cx.bind(file, at, { kind: 'queue', mechanism: 'amqp', name: `${inner(b.kw.exchange)}#${k}`, to: q });
          }
          break;
        }
        default: break;
      }
    }
  }

  // Spring Cloud Stream keeps the topic in configuration: spring.cloud.stream.bindings.<fn>-in-0.destination
  for (const [k, v] of cx.config.entries) {
    const m = /^spring\.cloud\.stream\.bindings\.([\w-]+)\.destination$/.exec(k);
    if (!m) continue;
    const role = /-in-\d+$|^input$/.test(m[1]) ? 'offer' : 'use';
    const fn = cx.files.flatMap(f => f.fns.filter(x => x.name === m[1].replace(/-(in|out)-\d+$/, '')).map(x => [f, x]))[0];
    cx[role](fn ? fn[0] : null, fn ? { at: fn[1].start, line: fn[1].node.startPosition.row + 1, node: fn[1].node } : null, { kind: 'queue', mechanism: cx.hasDependency(/rabbit/) ? 'amqp' : 'kafka', name: cx.config.expand(v), owner: fn ? fn[1] : null, source: 'config' });
  }
}

// Type of a receiver from its field, parameter or constructor
function typeOf(cx, e, file, at) {
  const n = (dotted(e) || '').replace(/^(this|self)\./, '');
  if (!n) return '';
  const v = cx.env.valueOf(n, file, at);
  if (v && v.k === 'typed') return v.type;
  if (v && v.k === 'call') return `${rootName(v) || ''} ${v.name}`;
  for (let f = enclosing(file, at); f; f = f.parent) if (f.types[n]) return f.types[n];
  return '';
}
// A variable holding a record that already names its topic (counted where the record is built)
function recordOf(cx, e, file, at) { const v = cx.env.valueOf(dotted(e) || '', file, at); return v && v.k === 'call' && /Record|Message/.test(v.name); }
function isQueue(cx, e, file, at) { const v = e && e.k === 'call' ? e : cx.env.valueOf(dotted(e) || '', file, at); return !!v && v.k === 'call' && v.name === 'queue'; }
function chainRoot(c) { let r = c.recv; while (r && r.k === 'call' && r.recv) r = r.recv; return (r && (r.name || dotted(r))) || ''; }
function insideSubscription(c, file) { return file.calls.some(o => o !== c && /subscription/i.test(o.name) && o.at <= c.at && c.node.endIndex <= o.node.endIndex); }
function pathArg(cx, e, file, at) {
  const v = e.k === 'id' ? cx.env.valueOf(e.name, file, at) : e;
  return v && v.k === 'call' && /_path$/.test(v.name) ? cx.env.eval(v.args[v.args.length - 1], file, at).text : cx.env.eval(e, file, at).text;
}

module.exports = { run };
