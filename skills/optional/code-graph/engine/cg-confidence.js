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
  'same-file-name': 'low',
  'unique-member-name': 'low',
};

function tierOf(resolution) {
  return CONFIDENCE_TIER[resolution] || 'unknown';
}

module.exports = { CONFIDENCE_TIER, tierOf };
