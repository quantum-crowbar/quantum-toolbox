'use strict';
// Detects which cross-repo mechanisms are present in the cloned repos, so the coverage scorecard
// compares what exists against what the engine extracts instead of assuming it.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// extracted: the engine has a correlation pass that turns this mechanism into repo-to-repo edges.
const MECHANISMS = [
  { key: 'queue (kafka)', extracted: true,
    pattern: 'kafkajs|KafkaListener|KafkaTemplate|org\\.apache\\.kafka|confluent-kafka|ruby-kafka|rdkafka|sarama' },
  { key: 'queue (amqp)', extracted: false,
    pattern: 'amqplib|spring-rabbit|RabbitListener|RabbitTemplate|Bunny\\.new|require .bunny.' },
  { key: 'queue (pubsub)', extracted: false,
    pattern: '@google-cloud/pubsub|google-cloud-pubsub|PubSubTemplate|Google::Cloud::PubSub' },
  { key: 'queue (sqs)', extracted: false,
    pattern: '@aws-sdk/client-sqs|SqsClient|Aws::SQS|aws-sdk-sqs' },
  { key: 'grpc', extracted: false, pattern: '^[[:space:]]*service[[:space:]]+[A-Za-z_]+[[:space:]]*\\{', pathspec: ['*.proto'] },
  { key: 'graphql', extracted: false,
    pattern: '@apollo/federation|@apollo/subgraph|ApolloServer|graphql-java|GraphQLSchema|type Query[[:space:]]*\\{' },
  { key: 'openapi', extracted: false, pattern: '^[[:space:]]*(openapi|swagger):[[:space:]]*["\']?[23]', pathspec: ['*.yaml', '*.yml'] },
];

// Repos (by name) whose tracked files match `pattern`. execFileSync, no shell.
function reposMatching(codeDir, repoNames, pattern, pathspec) {
  const hits = [];
  for (const name of repoNames) {
    const dir = path.join(codeDir, name);
    if (!fs.existsSync(dir)) continue;
    try {
      const out = execFileSync('git', ['-C', dir, 'grep', '-l', '-I', '-E', '-e', pattern, ...(pathspec ? ['--', ...pathspec] : [])], {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (out.trim()) hits.push(name);
    } catch { /* git grep exits 1 when nothing matches */ }
  }
  return hits;
}

// -> [{ key, extracted, repos: [names with evidence] }] for mechanisms with evidence in at least one repo
function detectPresence(codeDir, repoNames) {
  return MECHANISMS
    .map(m => ({ key: m.key, extracted: m.extracted, repos: reposMatching(codeDir, repoNames, m.pattern, m.pathspec) }))
    .filter(m => m.repos.length > 0);
}

module.exports = { MECHANISMS, detectPresence };
