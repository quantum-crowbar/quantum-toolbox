# Code-Graph Engine Spec

A shared, runnable extraction engine for the `code-graph` skill, shipped inside quantum-toolbox so that every consuming metarepo runs the same code against the same schema.

> **Status:** draft for the `2026-final` release train. Companion to [code-graph-skill-spec.md](code-graph-skill-spec.md), which defines what the skill produces; this spec defines how the engine produces it.

---

## Problem

The `code-graph` skill ships workflows, a checklist and templates, but no code. Each consuming metarepo therefore hand-writes its own extractor from the workflow prose. The results drift:

- Different schemas (one DB, two DBs, ad-hoc tables), so reports and queries do not port between metarepos.
- Different feature levels. Edge resolution labels, confidence tiers, precision sampling, parse coverage, cross-repo mechanisms and unit tests exist in some implementations and not others.
- Different backends and native-module pins, each a separate maintenance burden.
- Doc-only fixes (such as the 3.3.1 companion-doc drift) cannot reach a metarepo whose script was written against an older reading of the workflow.

## Goals

1. One engine in `skills/optional/code-graph/engine/`, reached by every metarepo through the existing q-t submodule. A submodule bump delivers engine changes.
2. One canonical schema (**schema v1**), one database file per metarepo.
3. Per-metarepo behaviour lives only in a config file. No local forks of the engine.
4. Quality is measured, not asserted: confidence tiers, a precision sample, parse coverage, a coverage scorecard, and an automated test suite.

## Non-goals

- **Type-aware backends** (compiler or type-checker APIs). Tree-sitter is the single extraction method, for uniform coverage across languages. Resolution quality comes from receiver typing and resolution labels.
- **Separate databases** per repo role (for example libraries versus applications). Role is a repo tag.
- **A separate mobile pass.** Mobile languages go through the same pass as everything else.
- **Per-language isolated parser packages.** One `package.json`, guarded by grammar smoke tests (see Languages).
- **A TypeScript port.** The engine is plain JavaScript (CommonJS) for this release train.

---

## Layout

```
skills/optional/code-graph/engine/
├── package.json              # pinned tree-sitter core + grammars (single install)
├── cg-extract.js             # pass 1: per-repo scoped node/edge extraction
├── cg-cross-repo.js          # pass 2: links between services, package and Maven dependencies, coverage scorecard
├── cg-reports.js             # markdown views and reports from the DB
├── cg-refresh.js             # incremental driver (stale repos only)
├── cg-precision-sample.js    # draw / score precision samples
├── cg-compare.js             # compare an older graph with the current one
├── cg-confidence.js          # resolution label -> confidence tier
├── cg-doc-check.js           # facts from documents checked against the code (see Document check)
├── lib/
│   ├── common.js             # shared infrastructure: parser, file discovery, node ids, parse coverage, reason enum
│   ├── typing.js             # receiver-type table queries shared by ts, java, kotlin, swift, python
│   ├── ts-modules.js         # what a JS/TS import points at: relative, tsconfig paths, workspaces
│   ├── lang-<id>.js          # one module per language: ts, java, kotlin, swift, go, ruby, objc, python
│   ├── links/                # what a repo offers to and uses from other services (see Service links)
│   ├── doc-checks.js         # one check per kind of document fact
│   ├── native.js             # engine shared by kotlin and swift (language specifics arrive as hooks)
│   └── registry.js, config.js, engine-hash.js, git.js, mechanisms.js, toolkit-version.js,
│       validate-config.js, structure-warning.js
├── schema/                   # JSON Schemas and the structure notice text (the DDL is in cg-extract.js and cg-cross-repo.js)
└── tests/                    # fixtures, unit tests, smoke tests
```

A consuming metarepo keeps only:

- `code-graph.config.json` (see Config).
- `package.json` scripts that call into `.quantum-toolbox/skills/optional/code-graph/engine/`.
- `code_graph/` output (database, stats, summaries).

## Config (`code-graph.config.json`)

| Field | Purpose |
|-------|---------|
| `paths` | `{ registry, code, graph, docs, docCheck, manifest }` locations relative to the metarepo root when they differ from the defaults. The registry is found in `specs/repos.json`, else `repos.json`. |
| (registry) | The repo list is the metarepo registry: `{repositories:[...]}`, `{repos:[...]}` or a bare list. Each entry supplies `name` (or `service_name`) and where it lives under `code/` (`path`, else `localPath`, else the name, so nested layouts work). Optional: `language`, `tags[]`, `domains[]`, `graphExcludePrefixes[]`. |
| `exclude` | Directory names (no globs) added to the engine defaults. |
| `frameworkAllowlist` | `{ "<lang>": ["name"] }` extra framework/SDK call names classified `external-package`, appended to the engine defaults. |
| `entryDecorators` | `["Name"]` extra TypeScript decorators that mark an entry point. |
| `packageScopeMap` | `{ "@scope/name": "repo" }` explicit package-to-repo links for the import correlation. |
| `localPasses` | `[{ name, command, args, reason }]` declared project-specific tools run by `cg-refresh` after the cross-repo pass (no shell, user privileges: review changes like `package.json` scripts). Listed as declared exceptions in the structure notice. |
| `docCheck` | `{ documents: ["path"] }` files and directories whose facts `cg-doc-check.js` checks, besides the mirrored pages in the manifest. |
| `extraLanguages` | `{ "<repo>": ["objc"] }` — languages to extract in addition to the repo's primary one (mixed-language repos). |
| `ignoreLanguages` / `languageGapThreshold` | Languages left out of the language-coverage gaps; minimum file count (default 25) for a language to count as present. |

Not implemented in 3.4 (the engine hardcodes them today; each needs a measured case before it gets a slot): per-language route-framework switches, HTTP base-URL mapping for service-name correlation, and a language allow-list. Test coverage is not collected by the engine; a project that wants it runs its own tool as a declared `localPass` and fills `nodes.is_tested` / `test_coverage_pct`.

The config file is the only place consumer-specific knowledge may live, and it is validated against `engine/schema/code-graph.config.schema.json`. The engine prints an advisory **structure notice** (never blocking) when it finds a local `scripts/cg-*.js` fork, no config, an invalid config, or a legacy database layout; the notice states the preferred structure and why: shared structure keeps knowledge reusable across metarepos. Silence it with `--quiet` or `CG_QUIET=1`. The engine must not contain organisation-specific names, URLs or hosts.

---

## Schema v2

Version 2 (3.5.0) replaced the table `http_calls` with `offers_uses`; a view keeps the old name readable. A graph with an older version is rebuilt in full by `cg-refresh.js`.

One SQLite file: `code_graph/code_graph.sqlite`, created with `node:sqlite`. Every run ends with `VACUUM`.

| Table | Key columns |
|-------|-------------|
| `repos` | `name`, `description`, `project`, `domains`, `tags` (JSON array), `is_external`, `local_path`, `browse_url`, `clone_url`, `language`, `commit_sha`, `engine_hash`, `extracted_at` |
| `nodes` | `id`, `type`, `name`, `qualified_name`, `signature`, `location`, `repo`, `file_path`, `fan_in`, `fan_out`, `cyclomatic_complexity`, `is_entry_point`, `is_dead_code`, `extraction_method`, `tags`, `route_method`, `route_path` |
| `edges` | `id`, `from_node`, `to_node`, `type`, `call_site`, `from_repo`, `to_repo`, `is_cross_repo`, `is_async`, `is_conditional`, `is_dynamic`, `resolution` |
| `edges_suppressed` | all `edges` columns plus `suppressed_by`, `reason` (reserved for a future suppression pass; empty today) |
| `edge_candidates` | ambiguous-call candidates (callee text plus candidate node ids) |
| `unresolved_calls` | `from_node`, `callee_text`, `call_site`, `reason`, `repo`, `candidate_count` |
| `offers_uses` | `node_id`, `repo`, `role` (`offer`, `use`, `bind`, `define`), `kind` (`http`, `queue`, `grpc`, `graphql`), `mechanism`, `method`, `name`, `host`, `hints`, `raw_text`, `location`, `source`, `status` |
| `cross_repo_dependencies` | `from_repo`, `to_repo`, `via_package`, `file_count`, `sample_file`, `kind` |
| `mechanism_edges` | `from_repo`, `to_repo`, `type`, `mechanism`, `evidence`, `location`, `from_node`, `to_node`, `resolution`, `confidence` |
| `parse_coverage` | `repo`, `discovered`, `read_failed`, `parse_failed`, `with_syntax_errors`, `with_nodes` |
| `meta` | `schemaVersion`, `engineHash`, `lastRunMode`, `lastRunAt`, `lastRunRepos` |

Views: `vw_hot_nodes`, `vw_hot_nodes_fanout`, `vw_dead_code`, `vw_dead_code_strict`, `vw_complexity`, `vw_entry_points`, `vw_cross_repo`, `vw_entry_traces`, `vw_cycles`.

**Repo role and domain are tags**, not separate databases. Examples: `role:library`, `role:app`, `domain:checkout`, `external`. Tags come from the registry or the config and are stored as a JSON array.

### Unresolved-call reason enum (closed)

`external-package` | `missing-repo` | `dynamic` | `type-alias`

### Edge resolution labels and tiers

| Label | Tier | Meaning |
|-------|------|---------|
| `same-class` | high | named by structure (this/self) |
| `same-file` | high | plain call resolved in the same file |
| `receiver-type` | high | declared receiver type names the callee |
| `import` | high | resolved through an import |
| `http-exact` | high | exact route match |
| `implementation` | medium | implementation of an interface or protocol member |
| `unique-name` | medium | unambiguous repo-wide name, no type information |
| `openapi` | medium | the route is only in an OpenAPI file |
| `queue-name` | high | same topic or queue name, AMQP bindings followed |
| `grpc-proto` | high | service defined in a `.proto` file |
| `http-base-url-suffix` | medium | the start of the address is only known at runtime, two or more path words agree |
| `http-param` | medium | a word in the call stands where the route has a parameter |
| `queue-pattern` | medium | part of the name is only known at runtime |
| `grpc-name` | medium | same service name, no `.proto` file seen |
| `graphql-field` | medium | same root field |
| `http-short-suffix` | low | as above with one path word |
| `http-config-name` | low | the whole address is a setting whose name points at one service |
| `http-public-host` | low | the host looks public, but the path fits one repo |
| `config-name` | low | both sides read the queue name from the same setting |
| `http-ambiguous`, `grpc-ambiguous`, `graphql-ambiguous` | low | several repos offer it |
| `same-file-name` | low | name match in the same file |
| `unique-member-name` | low | member call matched by name only, receiver unknown |

Every edge carries a `resolution`. Unknown labels are a test failure.

---

## Languages and grammars

| Language | Grammar | Core peer |
|----------|---------|-----------|
| TypeScript, TSX, JavaScript | `tree-sitter-typescript` | `tree-sitter` core |
| Java | `tree-sitter-java` | `^0.21.1` |
| Kotlin | `tree-sitter-kotlin` | `^0.21.0` |
| Swift | `tree-sitter-swift` | version chosen by the smoke test |
| Objective-C | `tree-sitter-objc` | declares `^0.22.1` (optional peer) |
| Go | `tree-sitter-go` | core |
| Ruby | `tree-sitter-ruby` | `^0.21.1` (verified) |
| Python | `tree-sitter-python` | exactly `0.23.4`; later releases need core 0.22 |

Pinned core: `tree-sitter@0.21.x`. `tree-sitter-cli` is a dev dependency only because some grammars need it for their native build.

**Single install, guarded by smoke tests.** Swift and Objective-C grammar releases declare a core peer of `^0.22.1` (optional) while Java and Kotlin declare `^0.21.x`. A single install is accepted only if a fixture per language parses on the pinned core with the expected node counts. If a grammar fails, pin an older release of that grammar. Do not split into separate packages.

**Swift grammar version** is selected by the smoke test: the newest release that passes on the pinned core and does not reduce parse coverage on the reference fixtures.

## Passes

1. **Extract** (`cg-extract.js`): per repo, scoped delete and insert, so re-extracting one repo never touches another repo's rows. Records `commit_sha`, parse coverage and skipped files. Large files must never be skipped silently; skips are counted and reported.
2. **Cross-repo** (`cg-cross-repo.js`): joins offers with uses (see Service links), package imports, Maven dependencies. Idempotent: clears only its own rows before re-inserting.
3. **Mechanisms** (`lib/mechanisms.js`, run by `cg-cross-repo.js`): detects which cross-repo mechanisms are present from dependency manifests and `.proto` files, so that a mechanism the link rules miss still shows as a gap. Unresolved calls get their reason during extraction.
4. **Reports** (`cg-reports.js`): the views and reports defined by the skill, generated only from the DB.

## Service links

Each language pass reads what its repo offers to other services and what it uses from them into one table, `offers_uses`. The cross-repo pass joins the two sides and gives every use a status: `linked`, `ambiguous`, `same-repo`, `external`, `no-offer` or `unreadable`.

```mermaid
flowchart LR
  A[Source files] --> B[Common shape per file<br/>links/ir.js]
  C[.env, Spring config,<br/>compose and Kubernetes env] --> D[Text of an address or name<br/>links/env.js]
  B --> D
  D --> E[http.js, messaging.js, rpc.js]
  F[.proto, GraphQL, OpenAPI files] --> E
  E --> G[(offers_uses)]
  G --> H[links/match.js]
  H --> I[(edges of type http,<br/>mechanism_edges)]
```

| Kind | Offers | Uses |
|------|--------|------|
| HTTP | Express, Fastify, Koa, Hono, NestJS, Next.js, Spring, JAX-RS, Micronaut, Ktor, net/http, chi, gin, echo, fiber, gorilla, Rails, Sinatra, FastAPI, Flask, Django, OpenAPI files; prefixes and mounted routers followed across files | fetch, axios and similar clients, RestTemplate, WebClient, Feign, Retrofit, JAX-RS client, net/http, resty, requests, httpx, Faraday, Net::HTTP, HTTParty |
| Queues | Kafka, AMQP, SQS, Pub/Sub consumers, listener annotations, Spring Cloud Stream | producers of the same, SNS topics |
| gRPC | registered services and `.proto` definitions | generated stubs and clients |
| GraphQL | root fields of a served schema and resolvers | operations in `gql` texts and `.graphql` files |

Rules:

- The text of an address is read through constants, imports, configuration files and small helper functions. What is only known at runtime becomes `*`, and the names met on the way are kept in `hints`.
- A host points at a repo by the repo's name, its package name, `spring.application.name`, or `serviceHosts` in the config. A call whose host names a repo is never linked to another one.
- A path made only of general words (`/health`, `/status`) is not linked without a known host.
- When several repos fit, the link is stored as ambiguous. Nothing is dropped without a status.
- Not read: databases shared between services, infrastructure files (so not who subscribes to an SNS topic), service discovery and gateway routes, values that only exist in a secret store or at deploy time.

## Incremental refresh

`cg-refresh.js` re-runs pass 1 only for repos whose `HEAD` differs from the stored `commit_sha`, then runs the cross-repo pass and the declared `localPasses` globally; reports are regenerated only with `--reports`.

- Refuse to extract from a repo with tracked local changes (the SHA would not describe the code).
- Validate the SHA format and that the path is a repository root.
- Store the engine hash per repo: sha256 over the shared extractor files, the source files of the languages the repo is extracted with, the extraction-affecting config and the repo's own registry fields. A refresh re-extracts a repo whose hash changed, so editing one language module re-extracts only repos that use it.
- Every language module exports `{ id, EXTS, EXCLUDE_SUFFIXES, process(repoName, db, ins) }`; adding a language is one module plus one entry in the engine's language list and the hash table.
- A full run is the same code with all repos treated as stale.

## False-edge suppression (not shipped)

A return-type disambiguation pass, as used in one consumer, deletes cross-repo call edges whose callee name is ambiguous across repos. It does not apply to this engine: call resolution is per repo, so the graph contains no cross-repo call edges (only `http` edges). The false edges that do exist are low-tier, in-repo name matches.

Measured on the reference corpus (150-edge stratified sample): `unique-member-name` edges are correct 42% of the time (21 of 36 judged are wrong), the `low` tier 46%, `high` 100%, `medium` 96%. Suppressing the `unique-member-name` label would therefore remove more correct edges (42%) than wrong ones (58%) and fails the gate below. No suppression pass ships in 3.4.0; consumers use the confidence tier (`edges.resolution`, `vw_dead_code_strict`) instead.

Any future suppression rule must pass both gates on a reference corpus before it can be enabled, and must move edges to `edges_suppressed` (never delete):

| Gate | Method | Threshold |
|------|--------|-----------|
| False-suppression rate | **Oracle test.** Take edges resolved at tier `high`, run the rule, count how many it would suppress. | ≤ 2% |
| Suppression precision | Stratified, seeded sample of suppressed edges; a reviewer records whether each was truly wrong. | ≥ 95% |

Candidate direction: improve extraction so fewer calls fall through to name-only matching (more receiver typing), rather than filtering afterwards.

## Document check

`cg-doc-check.js` compares facts a model took from documents with each repository at `HEAD`. The model writes `doc_check/facts/*.json` (`schema/doc-facts.schema.json`, which has no field for a verdict); only the script assigns one.

- **Absence is a contradiction only when the search is complete.** Otherwise the verdict is `not-found`. A missing link between services is never a contradiction.
- **The quote must be in the document**, else the fact is rejected. Facts of a changed document are ignored until they are extracted again.
- **Answers from reviewers live in `doc_check/reviews.json`**, outside `code_graph.sqlite`, because a full extraction deletes that file. Each records whether a person or an AI gave it; only a person can dismiss a flag.
- **Limits today:** route paths exist for TypeScript decorators and Ruby only, so endpoint facts about other languages are `not-found`.

Procedure and verdicts: `skills/optional/doc-check/`.

## Test coverage (optional)

Populating `is_tested` and `test_coverage_pct` requires installing dependencies and running each repo's test suite. The workflow asks before doing so and never runs it silently; the engine itself collects nothing here (see the `localPasses` slot).

---

## Quality gates

A run is complete only when the scorecard is written and these checks hold:

| Gate | Requirement |
|------|-------------|
| Reason enum | Every unresolved call has a reason from the closed enum |
| Resolution | Every edge has a known `resolution` label |
| Parse coverage | Files parsed / files found is recorded per repo; every skip is named |
| Precision sample | Seeded stratified sample drawn and scored; results in `stats.json` and the manifest |
| Mechanism coverage | A mechanism counts only when at least one link was made; otherwise a named reason |
| Scorecard | `repoCoverage`, `languageCoverage`, `crossRepoMechanismCoverage`, `serviceLinkCoverage`, `edgeResolutionCoverage` written to the analysis manifest |

## Tests

| Suite | Content |
|-------|---------|
| Fixtures | A small source tree per language with known nodes, edges and entry points |
| Grammar smoke | Parse one fixture per language on the pinned core; assert node counts |
| Schema contract | DDL matches `schema/`; all edge labels and reasons are in the enums |
| Refresh | Dirty-tree refusal, SHA validation, stale-only re-extraction, engine-hash invalidation |
| Cross-repo | Idempotent re-run; package and Maven dependencies on fixtures |
| Service links | Sixteen services with a known list of links for every kind, and calls that must stay unlinked |
| JS/TS lookups | Scopes, imports, re-exports, `tsconfig` paths, workspaces, top-level code |
| Reference parity | A consumer supplies a baseline metrics file; the engine run must match it within a documented delta |

## Runtime

- Backend: `node:sqlite` (no native SQLite addon to pin).
- Node floor: the lowest version where `node:sqlite` needs no flag. The exact floor is verified before release and recorded in the engine `package.json` `engines` field.

---

## Ruby module (next after the core engine)

Added to this same engine, not a consumer fork.

- Grammar: `tree-sitter-ruby` (peer `^0.21.1`, compatible with the pinned core).
- Nodes: modules, classes, methods, singleton methods, blocks assigned to constants.
- Receiver typing: `self`, class-level calls, constant receivers; instance-variable types inferred from `initialize` assignments where trivial.
- Entry points: Rails `config/routes.rb` (resources, verbs), controller actions, Sinatra route DSL (`get`/`post`/...), Rake tasks, background-job workers (Sidekiq-style `perform`), consumers of message queues.
- Mechanisms: AMQP/RabbitMQ publish and subscribe, Pub/Sub topics, Sidekiq enqueue calls, outbound HTTP clients.
- Registry-driven `routeFrameworks` entries: `rails`, `sinatra`.
- Requires grammar smoke test and fixtures like every other language.

## Delivery

- The engine reaches a metarepo through the q-t submodule version.
- The meta-metarepo boilerplate supplies the config template, `package.json` fragment, script wrappers, migration from legacy layouts to the current schema, and a drift audit (detects a local `cg-*` script that shadows the engine). That work is specified in the meta-metarepo spec, not here.
- Releases follow the repository versioning policy: new engine = minor.

## Migration from legacy layouts

| Legacy | Engine schema |
|--------|-----------|
| Separate libs and consumers databases | One DB; `role:*` tags on `repos` |
| Per-repo shard databases plus merge step | One DB; scoped per-repo re-extract |
| Edges without `resolution` | Re-extract (not migratable) |
| Domain metadata kept outside the DB | `repos.tags` |

Legacy databases are not edited in place. The engine produces a new DB and the old one is kept until the consumer accepts a parity report.

## Open items

- Exact Node floor (verify `node:sqlite` flag status per release line).
- Swift grammar version (decided by smoke test).
- Whether Objective-C 3.x parses correctly on core 0.21 (decided by smoke test).
- Whether a narrower suppression rule can pass the gates (see False-edge suppression).
