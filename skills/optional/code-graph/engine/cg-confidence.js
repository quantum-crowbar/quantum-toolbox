'use strict';
// Confidence tier for each edge `resolution` label written by cg-extract.js / cg-cross-repo.js.
// high   = the callee is named by structure (same class, same file plain call, import, exact route) or by the declared receiver type
// medium = an unambiguous repo-wide name, or an implementation of an interface/protocol member, no other type information
// low    = a member call (`obj.foo()`) matched by name only, receiver type unknown
const CONFIDENCE_TIER = {
  'same-class': 'high',
  'same-file': 'high',
  'receiver-type': 'high',
  'implementation': 'medium',
  'import': 'high',
  'http-exact': 'high',
  'unique-name': 'medium',
  'http-base-url-suffix': 'medium',
  'http-ambiguous': 'low',
  // the path has a word where the route has a parameter; only one literal segment agrees; the host is a public one
  'http-param': 'medium',
  'http-short-suffix': 'low',
  'http-public-host': 'low',
  'http-config-name': 'low',
  // service links that are stored in mechanism_edges (lib/links/match.js)
  'openapi': 'medium',
  'queue-name': 'high',
  'queue-pattern': 'medium',
  'config-name': 'low',
  'grpc-proto': 'high',
  'grpc-name': 'medium',
  'grpc-ambiguous': 'low',
  'graphql-field': 'medium',
  'graphql-ambiguous': 'low',
  'same-file-name': 'low',
  'unique-member-name': 'low',
};

function tierOf(resolution) {
  return CONFIDENCE_TIER[resolution] || 'unknown';
}

module.exports = { CONFIDENCE_TIER, tierOf };
