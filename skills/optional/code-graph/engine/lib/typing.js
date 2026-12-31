'use strict';
// Receiver typing shared by the TypeScript, Java, Kotlin and Swift extractors: a type table `tc` ({types, byTypeMember,
// abstractIds, subs, binds, retTypes}) is filled per repo, then queried to resolve `receiver.member()` calls.

const TEST_DOUBLE_TYPE = /^(Test|Mock|Stub|Fake|Dummy|Failing|Unimplemented|Noop|Preview|Spy)|(Test|Mock|Stub|Fake|Dummy|Failing|Unimplemented|Noop|Preview|Spy|Spying|Spies|Doubles?)$/;

function typeChain(start, tc) {
  const out = [], seen = new Set(), queue = [start];
  while (queue.length && out.length < 16) {
    const t = queue.shift();
    if (seen.has(t)) continue;
    seen.add(t); out.push(t);
    const info = tc.types.get(t);
    if (info) for (const s of info.supers) queue.push(s);
  }
  return out;
}

function findField(type, field, tc) {
  for (const t of typeChain(type, tc)) {
    const info = tc.types.get(t);
    const ft = info && info.fields.get(field);
    if (ft) return resolveDep(ft, tc);
  }
  return null;
}

function resolveDep(t, tc) {
  if (!t || !t.startsWith('@dep:')) return t;
  const dv = tc.types.get('DependencyValues');
  const r = dv && dv.fields.get(t.slice(5));
  return r && !r.startsWith('@dep:') ? r : null;
}

function findReturnType(type, name, tc) {
  for (const t of typeChain(type, tc)) {
    const r = tc.retTypes.get(`${t}.${name}`);
    if (r) return r;
  }
  return null;
}

function findMembers(type, name, tc) {
  for (const t of typeChain(type, tc)) {
    const ids = tc.byTypeMember.get(`${t}.${name}`);
    if (ids && ids.length) return ids;
  }
  return null;
}

// Whether a type above `type` has this member too. A call through the base may run the override, and shows no edge to it.
function overridesMember(type, name, tc) {
  return typeChain(type, tc).slice(1).some(t => (tc.byTypeMember.get(`${t}.${name}`) || []).length > 0);
}

// Concrete members that override an abstract (interface/protocol) member, found through the subtypes of its owner.
function implementationsOf(type, name, tc) {
  const bound = tc.binds.get(type);
  if (bound) {
    const picked = [];
    for (const impl of bound) for (const id of (tc.byTypeMember.get(`${impl}.${name}`) || [])) if (!tc.abstractIds.has(id)) picked.push(id);
    return picked.slice(0, 8);
  }
  const out = [], seen = new Set([type]), queue = [type];
  while (queue.length && seen.size < 40) {
    const t = queue.shift();
    for (const s of (tc.subs.get(t) || [])) {
      if (seen.has(s)) continue;
      seen.add(s); queue.push(s);
      if (TEST_DOUBLE_TYPE.test(s)) continue;
      for (const id of (tc.byTypeMember.get(`${s}.${name}`) || [])) {
        if (!tc.abstractIds.has(id)) out.push(id);
      }
    }
  }
  return out.slice(0, 8);
}

module.exports = { overridesMember, typeChain, findField, resolveDep, findReturnType, findMembers, implementationsOf };
