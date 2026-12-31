# Architectural Analysis Workflows

Step-by-step procedures for analyzing unknown codebases.

---

## Main Analysis Workflow

### Phase 0: Setup

**Goal**: Establish output location and create documentation structure

#### 0.1 Ask for Documentation Directory

Before starting analysis, ask the user:

```
Where should I create the architecture documentation?

Please provide a path to your documentation directory (e.g., ./docs, ./documentation).
I will create an `architecture-docs` folder inside it with all analysis results.
```

**Default locations to suggest**:
- `./docs` - Common convention
- `./documentation` - Explicit naming
- Project root - If no docs directory exists

#### 0.2 Create Output Structure

Once the documentation directory is confirmed, create:

```
{docs-directory}/
└── architecture-docs/
    ├── index.md                              # Main entry point
    └── analysis/
        ├── 01-technology-manifest.md         # Phase 2 output
        ├── 02-interface-specification.md     # Phase 3 output
        ├── 03-architecture-diagrams.md       # Phase 4 output
        ├── 04-documentation-audit.md         # Phase 5 output
        ├── 05-dependency-health.md           # Phase 6 output
        ├── 06-data-flow-map.md               # Phase 7 output
        └── 07-error-handling.md              # Phase 8 output
```

#### 0.3 Initialize Index

Create `index.md` with placeholder links (see templates.md for full template):

```markdown
# Architecture Documentation

**Project**: {Project Name}
**Analysis Date**: {Date}
**Status**: In Progress

## Analysis Results

| Document | Status | Description |
|----------|--------|-------------|
| [Technology Manifest](analysis/01-technology-manifest.md) | Pending | Languages, frameworks, dependencies |
| [Interface Specification](analysis/02-interface-specification.md) | Pending | APIs, contracts, boundaries |
| [Architecture Diagrams](analysis/03-architecture-diagrams.md) | Pending | Visual system overview |
| [Documentation Audit](analysis/04-documentation-audit.md) | Pending | Existing docs assessment |
| [Dependency Health](analysis/05-dependency-health.md) | Pending | Security and maintenance status |
| [Data Flow Map](analysis/06-data-flow-map.md) | Pending | Data lifecycle and movement |
| [Error Handling](analysis/07-error-handling.md) | Pending | Error patterns and recovery |
```

#### 0.4 Diagram Format Preference

Ask the user for their preferred diagram format:

```
What diagram format do you prefer?

1. **Mermaid** (Recommended) - Renders in GitHub, GitLab, and most markdown viewers
2. **ASCII** - Works everywhere, no rendering required
3. **PlantUML** - More features, requires PlantUML viewer/extension
4. **Excalidraw** - Hand-drawn style, VS Code extension, collaborative editing
```

| Format | Pros | Cons |
|--------|------|------|
| **Mermaid** | Native GitHub/GitLab support, clean syntax | Limited customization |
| **ASCII** | Universal compatibility, no dependencies | Harder to maintain, limited complexity |
| **PlantUML** | Feature-rich, great for complex diagrams | Requires external renderer |
| **Excalidraw** | Visual editing, hand-drawn aesthetic, collaboration | Requires VS Code extension or export |

**Default**: Mermaid (most widely supported in modern tools)

Store the preference for use in Phase 4 (Architecture Synthesis) and Phase 7 (Data Flow).

> **Note**: Excalidraw outputs `.excalidraw` JSON files. These can be edited visually in VS Code with the Excalidraw extension, or exported to PNG/SVG for embedding in markdown.

**Output**: Documentation structure ready for analysis

---

### Phase 0.5: Code-Graph Pre-Check

**Goal**: Determine upfront whether code-graph extraction will run. This must happen before Phase 1 so that if extraction is confirmed, it completes before any view generation begins. Views 09 and the reports/ directory depend on the SQLite file — they cannot be backfilled from YAML with the same fidelity.

```
Is the `code-graph` skill enabled in AGENTS.md?
  No  → Skip this step entirely. View 09 will not be generated.
  Yes → Present the following:

─────────────────────────────────────────────────────────────
  Code Graph Extraction

  Running code-graph extraction before analysis has three benefits:

  PRECISION
    Static extraction builds a complete, deterministic call graph
    from source ASTs — not from AI inference. Every function, edge,
    and fan-in count is exact. Dead code, blast radius, and entry
    point traces are computed from verified data, not estimated.
    AI-only analysis of the same questions produces indicative
    results that can miss edges, miscount callers, or hallucinate
    non-existent call paths.

  SPEED
    Once the SQLite file exists, all code queries run locally in
    milliseconds. Hotspot lookups, dead code lists, blast radius
    traversal — all instant, no source file reading required.
    Subsequent /update runs re-use the same file; only changed
    files are re-extracted.

  TOKEN USAGE
    In-context code analysis reads full node and edge arrays into
    the context window to traverse or filter them. On a medium
    codebase (~800 nodes, ~3,000 edges) that costs ~240,000 tokens
    for a single Phase 3 traversal. With SQLite the same information
    comes back as compact SQL result rows — typically ~4,000 tokens
    for all five views. That is a 90–98% reduction in token usage
    for code analysis phases on medium and large codebases.
    (Small codebases < 200 nodes see a smaller but still meaningful
    reduction of ~60–70%.)

  View 09 (Code Graph) and the reports/ directory (entry-point-map,
  dead-code, sre-hot-paths, sqlite-cookbook) require extraction to
  run before architecture views are generated.

  If you skip extraction now, these outputs will either be omitted
  or generated from in-context AI reading only (lower fidelity,
  no SQLite query capability, full token cost).

  Run code-graph extraction now, before analysis begins?

  Y   Run extraction now (recommended)
       → Invokes code-graph skill Phase 0.0 scope dialogue
       → Extraction completes, SQLite written
       → Then continue arch-analysis Phase 1 onwards

  S   Skip for now — generate View 09 as AI-only (no SQLite)
       → View 09 marked as "AI-only, no code-graph extraction"
       → reports/ directory not generated

  D   Defer — run arch-analysis now, run code-graph separately later
       → View 09 omitted from this run
       → Can be added incrementally via /update after extraction
─────────────────────────────────────────────────────────────

If Y:
  → Pause arch-analysis here.
  → Invoke code-graph skill starting at Phase 0.0.
  → After code-graph completes (Phase 4B + 4B.5 + 4D committed):
    Resume arch-analysis at Phase 1.
  → The SQLite file path is now available for all view generation.
  → Set: meta.code_graph_available = true, meta.code_graph_backend = sqlite | yaml

If S:
  → Set meta.code_graph_available = false, meta.code_graph_mode = "ai-only"
  → Note in index.md: "View 09 generated without extraction — AI reading only"
  → Continue to Phase 1.

If D:
  → Set meta.code_graph_available = false, meta.code_graph_mode = "deferred"
  → Omit View 09 from this run
  → Continue to Phase 1.

Already extracted? (code_graph.sqlite exists and is current per manifest):
  → Skip the dialogue.
  → Set meta.code_graph_available = true immediately.
  → Note: "Using existing code graph (generated {generatedDate})"
  → Continue to Phase 1.

Was AI-only last time but SQLite is now available?
  Check: artifacts.code-graph.code_graph_mode == "ai-only"
         AND code_graph.sqlite exists at the path in artifacts.code-graph.files[0]
  If true:
    Present:
    ─────────────────────────────────────────────────────────────
      Code Graph Upgrade Available

      The previous analysis used AI-only mode (no static extraction).
      A code_graph.sqlite file now exists — you can upgrade this
      analysis to SQLite-first fidelity.

      Upgrading will:
        → Re-generate View 09 from SQL queries (exact, deterministic)
        → Re-generate reports/ directory (entry-point-map, dead-code,
           sre-hot-paths, sqlite-cookbook)
        → Patch index.md to remove the "AI-only" note

      Upgrade View 09 and reports/ to use the existing SQLite now?

      Y   Upgrade now — regenerate View 09 + reports/ from SQLite
      N   Keep existing AI-only outputs — continue without change
    ─────────────────────────────────────────────────────────────
    If Y:
      → Set meta.code_graph_available = true, meta.code_graph_backend = sqlite
      → Regenerate 09-code-graph.md using Phase 4B.6 SQL queries
      → Regenerate all selected reports/ files
      → Remove "AI-only" note from index.md
      → Update artifacts.code-graph.code_graph_mode = "sqlite"
      → Continue to Phase 1.
    If N:
      → Set meta.code_graph_available = false (keep existing AI-only outputs)
      → Continue to Phase 1.
```

---

### Phase 1: Initial Reconnaissance

**Goal**: Get high-level understanding and identify documentation

#### 1.1 Locate Existing Documentation

- [ ] Find README files (root and nested)
- [ ] Locate `/docs`, `/documentation`, `/wiki` directories
- [ ] Identify architecture decision records (ADRs)
- [ ] Find API documentation (OpenAPI, Swagger, etc.)
- [ ] Check for inline documentation comments

**Exclude AI/Agent configuration files** - These are not project documentation:

```
# Directories to exclude (AI toolkit submodule may have different name)
.ai-toolkit/
.aider/
.cursor/
.github/copilot/
.continue/

# Files to exclude
AGENTS.md
CLAUDE.md
.cursorrules
.aider*
.copilot*
```

These files contain AI agent instructions, not project architecture documentation.

**Track findings**:
```markdown
## Documentation Inventory
| Location | Type | Coverage | Last Updated |
|----------|------|----------|--------------|
| README.md | Overview | High-level only | {date} |
| docs/architecture.md | Architecture | Partial | {date} |
```

#### 1.2 Identify Project Structure

- [ ] Map top-level directory structure
- [ ] Identify entry points (main files, index files)
- [ ] Locate configuration files
- [ ] Find build/deployment scripts
- [ ] Note monorepo vs single-project structure

#### 1.3 Quick Technology Scan

- [ ] Check package manifests (`package.json`, `requirements.txt`, `go.mod`, etc.)
- [ ] Review build configuration files
- [ ] Note obvious framework indicators (file patterns, conventions)

**Output**: Initial project map with documentation references

---

### Phase 2: Technology Deep Dive

**Goal**: Complete technology inventory with verification

#### 2.1 Languages and Runtimes

For each language found:
1. Identify version requirements
2. Check language-specific config files
3. Note any transpilation/compilation steps

**Document with evidence**:
```markdown
## Languages
| Language | Version | Evidence | Doc Mentioned |
|----------|---------|----------|---------------|
| TypeScript | 5.x | tsconfig.json:1 | Yes - README |
| Python | 3.11+ | pyproject.toml:5 | No - Missing |
```

#### 2.2 Frameworks and Libraries

For each dependency:
1. Categorize (web framework, ORM, utility, etc.)
2. Note version constraints
3. Identify why it's used (if not obvious)

**Cross-reference with docs**:
- Does documentation mention this dependency?
- Is the documented usage accurate?

#### 2.3 Infrastructure Dependencies

Identify:
- [ ] Databases (relational, document, graph, etc.)
- [ ] Caches (Redis, Memcached, etc.)
- [ ] Message queues (RabbitMQ, Kafka, SQS, etc.)
- [ ] Cloud services (AWS, GCP, Azure specifics)
- [ ] External APIs consumed

**Output**: Complete technology manifest

---

### Phase 3: Interface Discovery

**Goal**: Map all system boundaries and contracts

#### 3.1 External API Analysis

For each external endpoint:

1. **Identify endpoints**
   - Search for route definitions
   - Check controller/handler files
   - Review API gateway configs

2. **Document contracts**
   - Request format (params, body, headers)
   - Response format (success, error)
   - Authentication requirements
   - Rate limiting

3. **Verify against docs**
   - Does OpenAPI/Swagger exist?
   - Are documented endpoints accurate?
   - Are there undocumented endpoints?

#### 3.2 Internal Service Interfaces

For service-to-service communication:

1. Identify service boundaries
2. Document communication patterns
3. Map dependencies between services

#### 3.3 Event/Message Interfaces

For async communication:

1. Identify publishers and consumers
2. Document message schemas
3. Map event flows

#### 3.4 Data Interfaces

Document:
- Database schemas
- File import/export formats
- Data transformation points

**Output**: Complete interface specification

---

### Phase 4: Architecture Synthesis

**Goal**: Create visual representations of the system

#### 4.0 Pre-Diagram: Per-Service Dependency Verification (mandatory)

> **Why this matters**: Drawing diagram edges from domain knowledge or naming conventions instead of config
> evidence produces inaccurate diagrams. Every edge must be backed by a concrete config citation.
> This step prevents false edges and forces explicit labelling of genuinely uncertain connections.

> **SQLite-first path**: If `meta.code_graph_backend = sqlite` (i.e. a current `code_graph.sqlite` exists),
> **skip Steps A and B entirely**. The evidence table in Step C is populated from SQL instead:
> ```sql
> -- Confirmed edges (cross-repo calls recorded in the graph)
> SELECT from_repo AS "From", to_repo AS "To",
>        'code_graph.sqlite → view_cross_repo_edges' AS "Evidence source",
>        'edge recorded during extraction' AS "Config key"
> FROM   view_cross_repo_edges;
>
> -- DB / external call flags per node (use as additional evidence rows)
> SELECT repo_path AS "From", name AS "To (type)",
>        'code_graph.sqlite → nodes' AS "Evidence source",
>        CASE WHEN has_db_call      THEN 'has_db_call = 1'
>             WHEN has_external_call THEN 'has_external_call = 1' END AS "Config key"
> FROM   nodes
> WHERE  has_db_call = 1 OR has_external_call = 1;
> ```
> Run these queries, fill the evidence table in Step C, then proceed to Step D. Steps A and B are not required.

For **every** service discovered in Phase 1, complete the following before drawing a single edge:

**Step A — Read outbound connection config** *(skip if SQLite path — see above)*

For each service, read its primary config file (`application.yml`, `application.properties`, etc.) and extract:

| Config pattern | Dependency type | Example |
|----------------|-----------------|---------|
| `ldap.host`, `*.ldap.host` | LDAP server | `ldap.host: ${LDAP_HOST}` |
| `oauth.token-uri`, `security.oauth2.client.access-token-uri` | OAuth2 / OIDC IDP | `oauth.token-uri: ${IDP_BASE_URL}/token` |
| `kafka.bootstrap-servers`, `spring.kafka.bootstrap-servers` | Kafka (producer or consumer) | `kafka.bootstrap-servers: ${KAFKA_BROKERS}` |
| `redis.host`, `spring.data.redis.host` | Redis | `redis.host: ${REDIS_HOST}` |
| `dynamodb.*`, `spring.cloud.aws.dynamodb.*` | DynamoDB | `dynamodb.region: ${AWS_REGION}` |
| `spring.datasource.url`, `spring.r2dbc.url` | RDBMS | `spring.datasource.url: jdbc:postgresql://...` |
| `*.baseUrl: http://service-name:port` | Internal HTTP service | `baseUrl: http://user-service:8080` |
| `uri.service-name: http://...` (Spring Cloud Gateway) | Gateway upstream | `uri.order-service: http://order-service:8080` |
| `sqs.queue-url`, `sqs-configuration*.url` | AWS SQS | `sqs.queue-url: ${SQS_QUEUE_URL}` |
| `sns.topic-arn` | AWS SNS | `sns.topic-arn: arn:aws:sns:...` |

**Step B — Read build manifest for client libraries** *(optional for deep analysis; skip if SQLite path)*

Scan `pom.xml` or `build.gradle` for HTTP client or messaging client library declarations:
- `spring-cloud-openfeign`, `spring-cloud-starter-openfeign` → service-to-service HTTP calls
- `kafka-clients`, `spring-kafka` → Kafka producer or consumer
- `aws-sdk-java`, `software.amazon.awssdk:*` → AWS services (DynamoDB, SQS, SNS, S3…)
- `lettuce-core`, `spring-data-redis` → Redis

**Step C — Record evidence before drawing**

Before adding any edge to the diagram, record it in an evidence table:

```markdown
| From | To | Evidence source | Config key |
|------|----|-----------------|------------|
| auth-service | ldap-server | auth-service/src/main/resources/application.yml | ldap.host: ${LDAP_HOST} |
| api-gateway | identity-provider | api-gateway/src/main/resources/application.yml | oauth.token-uri: ${IDP_BASE_URL}/token |
| order-service | Kafka | order-service/src/main/resources/application.yml | kafka.bootstrap-servers: ${KAFKA_BROKERS} |
```

**Step D — Classify each edge**

- **Confirmed** (`-->`): Found in config file. Cite source + key.
- **Inferred** (`-.->` dashed): Not found in config, but strongly implied by code patterns, README, or naming. Mark explicitly in the evidence table with reason.
- **Do not draw**: Never add an edge based on cluster membership, naming conventions, or assumed patterns in the absence of at least one of the above.

> **Example of a false edge to avoid**: "auth-service is in the auth cluster, so it probably calls the identity provider" — edges inferred from naming or co-location have produced wrong diagrams. Always verify with config before drawing.

#### 4.1 Component Diagram

Create Mermaid diagram showing:
- Major components/services
- Dependencies between components (confirmed in Step 4.0 above)
- External system integrations
- Data stores

Use dashed arrows (`-.->`) for inferred-only edges. Add a note to the diagram stating evidence policy.

```markdown
## Architecture Diagram

```mermaid
graph TB
    subgraph "Frontend"
        UI[Web UI]
    end

    subgraph "Backend Services"
        API[API Gateway]
        Auth[Auth Service]
        Core[Core Service]
    end

    subgraph "Data Layer"
        DB[(Database)]
        Cache[(Cache)]
    end

    UI --> API
    API --> Auth
    API --> Core
    Core --> DB
    Core --> Cache
```
```

#### 4.2 Sequence Diagrams

Create sequence diagrams for:
- Key user flows
- Integration patterns
- Complex orchestrations

**Template**:
```markdown
## {Flow Name} Sequence

```mermaid
sequenceDiagram
    participant U as User
    participant A as API
    participant S as Service
    participant D as Database

    U->>A: Request
    A->>S: Process
    S->>D: Query
    D-->>S: Result
    S-->>A: Response
    A-->>U: Result
```
```

#### 4.3 Data Flow Diagram

If applicable, show:
- How data enters the system
- Transformations applied
- Where data is stored
- How data exits the system

**Output**: Visual architecture documentation

---

### Phase 5: Documentation Audit

**Goal**: Assess existing documentation accuracy

**With the `doc-check` skill enabled**: run it first and fill 5.1 and 5.2 from `doc_check/results.json`. Do not judge by hand a fact the script has already decided.

#### 5.1 Coverage Assessment

| Area | Documented | Accurate | Notes |
|------|------------|----------|-------|
| Technologies | Yes/No | Yes/No | {details} |
| Architecture | Yes/No | Yes/No | {details} |
| APIs | Yes/No | Yes/No | {details} |
| Setup/Install | Yes/No | Yes/No | {details} |

#### 5.2 Discrepancy Report

For each discrepancy found:

```markdown
### Discrepancy: {Title}

**Location**: {doc file and section}
**Type**: Missing | Outdated | Incorrect
**Documentation says**: {what docs claim}
**Reality**: {what code shows}
**Evidence**: {file:line reference}
**Impact**: Low | Medium | High
**Recommendation**: {suggested fix}
```

#### 5.3 Missing Documentation

List what should be documented but isn't:
- [ ] {Missing item 1}
- [ ] {Missing item 2}

**Output**: Documentation quality report

---

## Quick Analysis Workflow

For time-constrained analysis, focus on:

1. **5 min**: Project structure + README review
2. **10 min**: Package manifest analysis (dependencies)
3. **15 min**: Entry point trace (main → key paths)
4. **10 min**: Interface scan (routes, handlers)
5. **10 min**: Create basic architecture diagram

**Output**: High-level overview with key findings

---

## Continuous Verification Pattern

Throughout analysis, maintain this cycle:

```
┌─────────────────────────────────────────┐
│                                         │
│   DISCOVER → DOCUMENT → VERIFY → FLAG   │
│       ↑                           │     │
│       └───────────────────────────┘     │
│                                         │
└─────────────────────────────────────────┘
```

1. **Discover**: Find something in the code
2. **Document**: Record the finding with evidence
3. **Verify**: Check if existing docs mention it
4. **Flag**: Mark accuracy status (Accurate/Outdated/Missing)

---

## Phase 6: Dependency Health Check

**Goal**: Assess health, security, and maintenance status of dependencies

### 6.1 Package Inventory

For each package manifest found:
1. List all direct dependencies
2. Identify transitive dependencies (dependency tree)
3. Categorize by purpose (runtime, dev, peer)

**Template**:
```markdown
## Package Inventory
| Package | Version | Type | Purpose | Direct/Transitive |
|---------|---------|------|---------|-------------------|
| express | ^4.18.0 | runtime | Web framework | Direct |
| lodash | ^4.17.0 | runtime | Utilities | Transitive (via X) |
```

### 6.2 Version Currency

For each dependency:
1. Check current installed version
2. Compare against latest available
3. Identify major version gaps
4. Note breaking changes in changelogs

**Template**:
```markdown
## Version Currency
| Package | Current | Latest | Gap | Breaking Changes |
|---------|---------|--------|-----|------------------|
| react | 17.0.2 | 18.2.0 | Major | Concurrent rendering, new hooks |
| axios | 0.27.0 | 1.6.0 | Major | ESM-only, response structure |
```

### 6.3 Vulnerability Scan

Check for known vulnerabilities:
1. CVE database references
2. Security advisories
3. Severity ratings (Critical/High/Medium/Low)

**Template**:
```markdown
## Vulnerability Report
| Package | Version | CVE ID | Severity | Fixed In | Exploitable |
|---------|---------|--------|----------|----------|-------------|
| lodash | 4.17.15 | CVE-2021-23337 | High | 4.17.21 | Yes - prototype pollution |
```

### 6.4 Maintenance Status

Assess package health:
1. Last publish date
2. Open issues count
3. Maintainer activity
4. Deprecation notices
5. Fork/alternative availability

**Template**:
```markdown
## Maintenance Status
| Package | Last Publish | Open Issues | Maintainers | Status |
|---------|--------------|-------------|-------------|--------|
| express | 2024-01 | 150 | Active team | Active |
| request | 2020-02 | 200+ | None | Deprecated |

Status Legend: Active | Maintained | Slow | Unmaintained | Deprecated | Abandoned
```

### 6.5 License Compliance

Check license compatibility:
1. Identify all licenses in dependency tree
2. Flag restrictive licenses (GPL, AGPL)
3. Note commercial restrictions
4. Check license conflicts

**Template**:
```markdown
## License Inventory
| Package | License | Type | Restrictions | Compatible |
|---------|---------|------|--------------|------------|
| express | MIT | Permissive | None | Yes |
| some-pkg | GPL-3.0 | Copyleft | Derivative work | Review needed |
```

### 6.6 Dependency Risk Summary

Aggregate findings into actionable summary:

```markdown
## Dependency Health Summary

### Critical Issues
- **Vulnerabilities**: {count} packages with known CVEs
- **Outdated**: {count} packages with major version gaps
- **Unmaintained**: {count} packages with no recent activity
- **License Concerns**: {count} packages requiring review

### Risk Matrix
| Risk Level | Count | Action |
|------------|-------|--------|
| Critical | {n} | Immediate update required |
| High | {n} | Update within sprint |
| Medium | {n} | Plan for next cycle |
| Low | {n} | Monitor |

### Recommended Actions
1. {Priority action 1}
2. {Priority action 2}
3. {Priority action 3}
```

**Output**: Dependency Health Report

---

## Phase 7: Data Flow Mapping

**Goal**: Trace how data moves through the system from input to storage and output

### 7.1 Input Source Identification

Identify all data entry points:

1. **API Endpoints** - REST, GraphQL, gRPC inputs
2. **File Imports** - CSV, JSON, XML uploads
3. **Event Consumers** - Message queue subscriptions
4. **User Interfaces** - Forms, file uploads
5. **Scheduled Jobs** - Cron jobs, batch imports
6. **External Integrations** - Webhooks, third-party APIs

**Template**:
```markdown
## Data Input Sources
| Source | Type | Data Format | Validation | Evidence |
|--------|------|-------------|------------|----------|
| POST /api/users | API | JSON | Schema validated | routes/users.ts:45 |
| uploads/import | File | CSV | Header validation | services/import.ts:12 |
| order.created | Event | JSON | Avro schema | consumers/orders.ts:8 |
```

### 7.2 Data Transformation Tracing

For each data path, identify:

1. **Parsing/Deserialization** - How raw input becomes structured data
2. **Validation** - Schema validation, business rules
3. **Normalization** - Data cleaning, format standardization
4. **Enrichment** - Data augmentation from other sources
5. **Aggregation** - Combining, summarizing data
6. **Mapping** - Converting between models/formats

**Template**:
```markdown
## Data Transformations
| Stage | Input | Output | Logic Location | Purpose |
|-------|-------|--------|----------------|---------|
| Parse | HTTP body | UserDTO | middleware/parse.ts:20 | JSON to object |
| Validate | UserDTO | ValidatedUser | validators/user.ts:15 | Schema + business rules |
| Enrich | ValidatedUser | EnrichedUser | services/user.ts:45 | Add computed fields |
| Map | EnrichedUser | UserEntity | mappers/user.ts:30 | DTO to entity |
```

### 7.3 Storage Mapping

Document where data lands:

1. **Primary Databases** - Relational, document stores
2. **Caches** - Redis, Memcached, in-memory
3. **Search Indexes** - Elasticsearch, Algolia
4. **File Storage** - S3, local filesystem
5. **External Systems** - Third-party APIs, data warehouses

**Template**:
```markdown
## Data Storage
| Data Type | Primary Store | Secondary | Retention | Evidence |
|-----------|---------------|-----------|-----------|----------|
| Users | PostgreSQL:users | Redis cache | Indefinite | models/user.ts:1 |
| Orders | PostgreSQL:orders | Elasticsearch | 7 years | models/order.ts:1 |
| Uploads | S3:uploads | None | 30 days | services/upload.ts:50 |
| Sessions | Redis:sessions | None | 24 hours | config/session.ts:10 |
```

### 7.4 Data Lifecycle

Document the full lifecycle:

1. **Creation** - How data is initially stored
2. **Reading** - Query patterns and access paths
3. **Updating** - Modification patterns, versioning
4. **Archival** - Long-term storage, cold storage
5. **Deletion** - Soft delete, hard delete, cascades
6. **Anonymization** - PII handling, GDPR compliance

**Template**:
```markdown
## Data Lifecycle: {Entity Name}

### Creation
- Trigger: {what creates this data}
- Location: {file:line}
- Validations: {checks performed}

### Access Patterns
| Pattern | Query | Frequency | Index | Evidence |
|---------|-------|-----------|-------|----------|
| By ID | SELECT * WHERE id = ? | High | PK | repo/user.ts:25 |
| By email | SELECT * WHERE email = ? | Medium | idx_email | repo/user.ts:30 |

### Deletion/Retention
- Soft delete: {Yes/No} - {field name if yes}
- Hard delete trigger: {what causes permanent deletion}
- Retention period: {time period}
- Anonymization: {fields anonymized, when}
- Evidence: {file:line}
```

### 7.5 Data Flow Diagram

Create visual representation:

```markdown
## Data Flow Diagram

```mermaid
flowchart LR
    subgraph "Input"
        API[REST API]
        UI[Web UI]
        MQ[Message Queue]
    end

    subgraph "Processing"
        VAL[Validation]
        TRANS[Transform]
        BL[Business Logic]
    end

    subgraph "Storage"
        DB[(Database)]
        CACHE[(Cache)]
        SEARCH[(Search)]
        FILES[(File Store)]
    end

    subgraph "Output"
        RESP[API Response]
        EVENT[Events]
        REPORT[Reports]
    end

    API --> VAL
    UI --> VAL
    MQ --> VAL
    VAL --> TRANS
    TRANS --> BL
    BL --> DB
    BL --> CACHE
    BL --> SEARCH
    BL --> FILES
    DB --> RESP
    CACHE --> RESP
    BL --> EVENT
    DB --> REPORT
```
```

### 7.6 Cross-Reference Matrix

Map data entities to their touchpoints:

**Template**:
```markdown
## Data Entity Matrix
| Entity | Input Sources | Transformations | Storage | Outputs |
|--------|---------------|-----------------|---------|---------|
| User | API, Admin UI | Validate, Hash password | PostgreSQL, Redis | API, Events |
| Order | API, Webhook | Validate, Calculate totals | PostgreSQL, ES | API, Email, Events |
| Product | Admin API, Import | Validate, Index | PostgreSQL, ES, S3 | API, Feed |
```

**Output**: Data Flow Map

---

## Phase 8: Error Handling Analysis

**Goal**: Map how errors are handled, propagated, and recovered from

### 8.1 Error Entry Points

Identify where errors can originate:

1. **Input Validation Errors** - Bad data from clients
2. **Business Logic Errors** - Rule violations
3. **Infrastructure Errors** - Database, network, external services
4. **Runtime Errors** - Unexpected exceptions
5. **Timeout Errors** - Slow dependencies

**Template**:
```markdown
## Error Sources
| Source | Type | Example | Handler | Evidence |
|--------|------|---------|---------|----------|
| API Input | Validation | Missing required field | ValidationMiddleware | middleware/validate.ts:20 |
| Database | Infrastructure | Connection timeout | DatabaseErrorHandler | db/errors.ts:15 |
| Payment API | External | Card declined | PaymentService | services/payment.ts:80 |
```

### 8.2 Error Propagation Patterns

Document how errors flow through the system:

1. **Exception Bubbling** - Uncaught exceptions propagating up
2. **Error Wrapping** - Contextual error enhancement
3. **Error Translation** - Internal to external error mapping
4. **Error Aggregation** - Collecting multiple errors

**Template**:
```markdown
## Error Propagation
| Layer | Pattern | Catches | Transforms To | Passes To |
|-------|---------|---------|---------------|-----------|
| Repository | Wrap | DBError | DataAccessError | Service |
| Service | Wrap | DataAccessError | BusinessError | Controller |
| Controller | Translate | BusinessError | HTTPError | Client |
```

### 8.3 Error Response Formats

Document client-facing error responses:

**Template**:
```markdown
## Error Response Formats

### API Errors
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "User-friendly message",
    "details": [
      { "field": "email", "issue": "Invalid format" }
    ],
    "requestId": "uuid"
  }
}
```

### Error Code Registry
| Code | HTTP Status | Description | When Used |
|------|-------------|-------------|-----------|
| VALIDATION_ERROR | 400 | Input validation failed | Bad request data |
| NOT_FOUND | 404 | Resource not found | Invalid ID |
| INTERNAL_ERROR | 500 | Server error | Unexpected failures |
```

### 8.4 Logging and Monitoring

Document observability:

1. **Log Levels** - When each level is used
2. **Log Format** - Structured vs unstructured
3. **Error Tracking** - Sentry, Bugsnag, etc.
4. **Alerting** - What triggers alerts
5. **Metrics** - Error rate tracking

**Template**:
```markdown
## Error Observability
| Aspect | Implementation | Evidence |
|--------|----------------|----------|
| Logging | Winston, structured JSON | config/logger.ts:1 |
| Error tracking | Sentry | config/sentry.ts:1 |
| Alerting | PagerDuty on 5xx spike | infra/alerts.yaml:20 |
| Metrics | Prometheus error_count | metrics/errors.ts:5 |

## Log Levels
| Level | Usage | Example |
|-------|-------|---------|
| ERROR | Unexpected failures | Database connection lost |
| WARN | Recoverable issues | Retry attempt, degraded mode |
| INFO | Significant events | Request completed |
| DEBUG | Troubleshooting | Query parameters |
```

### 8.5 Recovery Mechanisms

Document resilience patterns:

1. **Retry Logic** - What's retried, how many times
2. **Circuit Breakers** - Which services have them
3. **Fallbacks** - Degraded functionality
4. **Dead Letter Queues** - Failed message handling
5. **Compensating Transactions** - Rollback mechanisms

**Template**:
```markdown
## Recovery Mechanisms
| Mechanism | Where Used | Configuration | Evidence |
|-----------|------------|---------------|----------|
| Retry | External API calls | 3 retries, exponential backoff | services/http.ts:25 |
| Circuit Breaker | Payment service | 5 failures, 30s open | services/payment.ts:10 |
| Fallback | Recommendations | Return popular items | services/recs.ts:40 |
| DLQ | Order processing | orders-dlq, 7 day retention | queues/orders.ts:15 |
```

### 8.6 Unhandled Error Scenarios

Identify gaps in error handling:

**Template**:
```markdown
## Error Handling Gaps
| Scenario | Current Behavior | Risk | Recommendation |
|----------|------------------|------|----------------|
| DB timeout during checkout | 500 error, no retry | High | Add retry with idempotency |
| S3 upload failure | Silent failure | Medium | Add error event, retry |
| Null pointer in mapper | Stack trace leaked | Medium | Add null checks, generic error |
```

**Output**: Error Handling Analysis Report → `analysis/07-error-handling.md`

---

## Phase 4B.6: SQL Dispatch (SQLite backend only)

**Applies when:** `meta.code_graph_available = true` AND `meta.code_graph_backend = sqlite`

> **SQLite-first rule**: When a SQLite file is present and current, the agent MUST route
> code-graph questions through SQL. Reading source files or traversing YAML for any operation
> listed in the table below is not permitted.

When the user asks a question during analysis that can be answered from the DB, route to SQL first:

| User asks about… | SQL to run |
|---|---|
| "most called functions" | `SELECT id, repo, fan_in, fan_out, location FROM view_hot_nodes LIMIT 20` |
| "dead code" | `SELECT id, repo, location FROM view_dead_code` |
| "complex functions" | `SELECT id, repo, cyclomatic_complexity, location FROM view_complexity_hotspots LIMIT 10` |
| "blast radius of X" | Recursive CTE forward from X (see `sqlite-cookbook.md`) |
| "what calls X" | `SELECT * FROM edges WHERE to_node LIKE '%X%'` |
| "what does X call" | `SELECT * FROM edges WHERE from_node LIKE '%X%'` |
| "cross-repo calls" | `SELECT * FROM view_cross_repo_edges LIMIT 20` |
| "async calls" | `SELECT from_node, to_node, call_site FROM edges WHERE is_async = 1` |
| "unresolved calls" | `SELECT from_node, target, reason FROM unresolved_calls` |
| "refactor candidates" | `SELECT id, repo, fan_in, cyclomatic_complexity, refactor_score FROM view_refactor_priority LIMIT 10` |
| "entry points that hit DB" | `SELECT entry_node, entry_type, db_nodes FROM view_db_entry_paths` |
| "dead code by repo" | `SELECT repo, COUNT(*) AS dead FROM view_dead_code GROUP BY repo ORDER BY dead DESC` |
| "cycles" | `SELECT nodes FROM view_cycles` |

**Fallback:** If the SQLite file is absent or the query returns no rows, fall back to YAML or source reading and note: `"SQLite not available — falling back to in-context analysis"`.

### View 09 generation (SQLite path)

When generating `09-code-graph.md` and SQLite is active, source each section from SQL rather than YAML:

| View 09 section | SQL replacement |
|---|---|
| Extraction summary | `SELECT COUNT(*) FROM nodes` / `SELECT COUNT(*) FROM edges` + manifest meta |
| Hot nodes table | `SELECT id, repo, fan_in, fan_out, location FROM view_hot_nodes LIMIT 20` |
| Dead code table | `SELECT id, repo, location FROM view_dead_code` |
| Complexity hotspots | `SELECT id, repo, cyclomatic_complexity, location FROM view_complexity_hotspots LIMIT 10` |
| Entry point traces | `SELECT entry_node, entry_type, path FROM view_entry_traces` |
| Cycle list | `SELECT nodes FROM view_cycles` |
| Cross-repo calls | `SELECT from_repo, to_repo, COUNT(*) AS calls FROM view_cross_repo_edges GROUP BY from_repo, to_repo ORDER BY calls DESC LIMIT 20` |
| Refactor priority | `SELECT id, repo, fan_in, cyclomatic_complexity, refactor_score FROM view_refactor_priority LIMIT 10` |

---

## Output Compilation

### Final Directory Structure

After analysis is complete:

```
{docs-directory}/
├── architecture-docs/
│   ├── index.md                              # Main entry, links to all reports
│   └── analysis/
│       ├── 01-technology-manifest.md         # Complete
│       ├── 02-interface-specification.md     # Complete
│       ├── 03-architecture-diagrams.md       # Complete
│       ├── 04-documentation-audit.md         # Complete
│       ├── 05-dependency-health.md           # Complete
│       ├── 06-data-flow-map.md               # Complete
│       └── 07-error-handling.md              # Complete
└── update-logs/
    └── YYYY-MM-DD-<topic-slug>.md        # Created last (see below)
```

### Deliverable Checklist

| # | Deliverable | Output File | Phase |
|---|-------------|-------------|-------|
| 1 | Technology Manifest | `analysis/01-technology-manifest.md` | Phase 2 |
| 2 | Interface Specification | `analysis/02-interface-specification.md` | Phase 3 |
| 3 | Architecture Diagrams | `analysis/03-architecture-diagrams.md` | Phase 4 |
| 4 | Documentation Audit | `analysis/04-documentation-audit.md` | Phase 5 |
| 5 | Dependency Health Report | `analysis/05-dependency-health.md` | Phase 6 |
| 6 | Data Flow Map | `analysis/06-data-flow-map.md` | Phase 7 |
| 7 | Error Handling Analysis | `analysis/07-error-handling.md` | Phase 8 |

### Finalize Index

Update `index.md` status for each completed section:

```markdown
| Document | Status | Description |
|----------|--------|-------------|
| [Technology Manifest](analysis/01-technology-manifest.md) | ✅ Complete | Languages, frameworks, dependencies |
```

### Completion Checklist

- [ ] All analysis files created in `analysis/` directory
- [ ] Each file follows its template from templates.md
- [ ] Index.md updated with correct status for each document
- [ ] Executive summary added to index.md
- [ ] All internal links verified working
- [ ] **Update log created in `{docs-directory}/update-logs/`** (see below)
- [ ] **`specs/analysis-manifest.json` updated** with current commit SHAs and new history entry

---

## Phase 9: Update Log

**Goal**: Record what was analysed, why, and what changed. Runs on every analysis — both initial and incremental.

### 9.1 Create the Update Log File

Create `{docs-directory}/update-logs/YYYY-MM-DD-<topic-slug>.md` using this template:

```markdown
# Update: <short human-readable title>

**Date**: YYYY-MM-DD
**Changed by**: <name or agent>
**Topic**: <tech stack / initiative slug, e.g. `drm-dream-events-gw` + ML 5.1>
**Trigger**: <why this update ran — new repos cloned, stale analysis detected, new URLs, etc.>
**Method**: quantum-toolbox `arch-analysis` skill

---

## Files Changed

| File | Change |
|------|--------|
| `docs/architecture-docs/index.md` | ... |
| `docs/architecture-docs/analysis/01-technology-manifest.md` | ... |

---

## Key Findings

- ...

---

## Repos Examined at HEAD

| Repo | Key files read |
|------|---------------|
| `repo-name` | `file1`, `file2` |
```

**Naming rules**:
- `YYYY-MM-DD` = analysis date
- `<topic-slug>` = kebab-case key repos or initiative: `payments-service`, `search-index-migration`, `initial-full-scan`
- One file per session; incremental passes get their own file

### 9.2 Update Analysis Manifest

After creating the update log, update `specs/analysis-manifest.json`:

1. Update `lastAnalysis.date` and per-repo `commit` SHAs
2. Add entry to `updateHistory`:

```json
{
  "date": "YYYY-MM-DD",
  "action": "Incremental update — <topic>",
  "artifacts": ["architecture-docs"],
  "repos": ["repo-a", "repo-b"],
  "updateLog": "docs/update-logs/YYYY-MM-DD-<topic-slug>.md",
  "note": "<one-line summary of what changed>"
}
```

The `updateLog` field links the manifest history entry directly to the human-readable log.

### 9.3 Staleness Check Connection

After committing, the staleness check script (`scripts/check-analysis-status.sh`) uses `lastAnalysis.date` and per-repo commit SHAs from the manifest. **The update log is the human-readable companion to that machine-readable state** — it answers *why* the manifest changed, not just *what* changed.

If staleness is detected in future runs, reference the most recent update log to understand the current analysis state before deciding which files need regeneration.

---

## Final Step: Sync context files

**This step is non-skippable — the skill workflow is not complete until it is done.**
Does not apply if the skill produced no committed artefacts.

→ Run the Post-Work Hook defined in the repo's AGENTS.md.

Specifically update:

1. **CONTEXT.md**
   - Key paths: add any new view files or docs directories committed
   - Update log: append or overwrite today's row — `| <date> | arch-analysis complete — <N> views, repos: <list> |`
   - Current state → Implemented: add any newly delivered architectural views or capabilities

2. **AGENTS.md**
   - Step 2 view list: update to reflect the exact set of view files now present
   - Staleness line: update analysis date(s) at the bottom of the file

3. **README.md** — only if:
   - A new `docs/architecture-docs/` file was committed that is missing from the README
   - A "Available Without Cloning" checklist item has stale stats

4. **Commit:**
   ```bash
   git add CONTEXT.md AGENTS.md README.md
   git commit -m "docs: sync context files after arch-analysis run"
   ```
