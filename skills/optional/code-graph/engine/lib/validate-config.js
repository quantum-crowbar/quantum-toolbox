'use strict';
// Minimal JSON Schema checker (draft-07 subset: type, enum, properties, additionalProperties, items, required, minimum).
// Enough to validate code-graph.config.json against its schema without adding a dependency.
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(v, t) {
  const actual = typeOf(v);
  return actual === t || (t === 'number' && actual === 'integer');
}

function validate(value, schema, path = '') {
  const problems = [];
  const here = path || '(root)';
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => matchesType(value, t))) {
      problems.push({ path: here, message: `expected ${types.join(' or ')}, got ${typeOf(value)}` });
      return problems;
    }
  }
  if ('const' in schema && value !== schema.const) {
    problems.push({ path: here, message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push({ path: here, message: `"${value}" is not one of ${schema.enum.join(', ')}` });
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) {
    problems.push({ path: here, message: `must be >= ${schema.minimum}` });
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) problems.push({ path: here, message: `missing required "${key}"` });
    }
    const props = schema.properties || {};
    for (const [key, v] of Object.entries(value)) {
      const sub = path ? `${path}.${key}` : key;
      if (props[key]) problems.push(...validate(v, props[key], sub));
      else if (schema.additionalProperties === false) problems.push({ path: sub, message: 'unknown key (no slot in the schema)' });
      else if (typeof schema.additionalProperties === 'object') problems.push(...validate(v, schema.additionalProperties, sub));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => problems.push(...validate(v, schema.items, `${path}[${i}]`)));
  }
  if (schema.if) {
    const branch = validate(value, schema.if, path).length === 0 ? schema.then : schema.else;
    if (branch) problems.push(...validate(value, branch, path));
  }
  return problems;
}

module.exports = { validate };
