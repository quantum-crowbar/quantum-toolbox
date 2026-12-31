'use strict';
// Mechanisms that the cloned repos show in their dependency manifests and interface files. The scorecard compares this with what
// the link rules found, so a mechanism the rules miss still appears as a gap. Source text, comments and documentation are not
// searched: a word in a string is not a use.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const MANIFESTS = ['*package.json', '*pom.xml', '*.gradle', '*.gradle.kts', '*libs.versions.toml', '*go.mod', '*Gemfile', '*.gemspec', '*requirements*.txt', '*pyproject.toml', '*Pipfile', '*setup.py', '*setup.cfg'];
const MECHANISMS = [
  { key: 'kafka', pattern: 'kafkajs|node-rdkafka|spring-kafka|kafka-clients|kafka-streams|confluent[-_]kafka|kafka-python|aiokafka|ruby-kafka|rdkafka|karafka|racecar|sarama|kafka-go' },
  { key: 'amqp', pattern: 'amqplib|amqp-connection-manager|spring-rabbit|spring-boot-starter-amqp|amqp-client|golevelup/nestjs-rabbitmq|amqp091-go|streadway/amqp|bunny|pika|aio-pika' },
  { key: 'pubsub', pattern: '@google-cloud/pubsub|google-cloud-pubsub|spring-cloud-gcp.*pubsub|cloud.google.com/go/pubsub' },
  { key: 'sqs', pattern: '@aws-sdk/client-sqs|sqs-consumer|spring-cloud-aws.*sqs|aws-java-sdk-sqs|aws-sdk-sqs|service/sqs|shoryuken' },
  { key: 'grpc', pattern: '^[[:space:]]*service[[:space:]]+[A-Za-z_][A-Za-z0-9_]*[[:space:]]*\\{', pathspec: ['*.proto', ':!*third_party/*', ':!*google/*'] },
  { key: 'graphql', pattern: '@apollo/(server|client|subgraph|gateway)|apollo-server|graphql-yoga|urql|graphql-request|@nestjs/graphql|graphql-java|graphql-dgs|spring-boot-starter-graphql|strawberry-graphql|ariadne|gqlgen|graphql-ruby' },
];

// Repos (by name) whose tracked files match `pattern`. execFileSync, no shell.
function reposMatching(dirOf, repoNames, pattern, pathspec) {
  const hits = [];
  for (const name of repoNames) {
    const dir = dirOf(name);
    if (!fs.existsSync(dir)) continue;
    try {
      const out = execFileSync('git', ['-C', dir, 'grep', '-l', '-I', '-E', '-e', pattern, '--', ...pathspec], {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (out.trim()) hits.push(name);
    } catch { /* git grep exits 1 when nothing matches */ }
  }
  return hits;
}

// -> [{ key, repos: [names with evidence] }] for mechanisms with evidence in at least one repo
function detectPresence(dirOf, repoNames) {
  return MECHANISMS
    .map(m => ({ key: m.key, repos: reposMatching(dirOf, repoNames, m.pattern, m.pathspec || MANIFESTS) }))
    .filter(m => m.repos.length > 0);
}

module.exports = { MECHANISMS, detectPresence };
