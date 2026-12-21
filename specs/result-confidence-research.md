# Result Confidence — Audit and Proposals

> **Audience:** Maintainers and contributors (research, branch `research/result-confidence`)
> **Status:** Draft, 2026-12-21. Nothing here is implemented.

## Question

How much can someone trust the knowledge a metarepo built with quantum-toolbox contains? What would raise that trust, and what can be learned from formal-verification work such as Rattle and Lean?

## Verdict

- **Extracted facts are measured well.** The code graph labels every edge with how it was resolved and gives it a confidence tier. It names its coverage gaps, and precision can be measured with a stratified sample.
- **AI-written claims are not measured at all.** These are the architecture docs, security findings, coding profiles, synthesis and the diagram text. Skills tell the agent to cite files and lines, but nothing checks that a citation exists, that it supports the claim, or that it is still current.
- **The gap between the two layers is the main confidence problem.** Making the edges more precise will not close it.

Formal verification (Rattle/AnTT, Lean) does not apply to most of this knowledge. Those tools prove programs correct against specifications, and a claim like "service X owns billing" has no specification to prove against. The idea worth borrowing is how Rattle is built: an untrusted producer, a small trusted checker, and a written list of what is trusted and what is assumed. That pattern does apply here.

---

## 1. Layers of knowledge in a metarepo

| Layer | What it is | Produced by | Example |
|---|---|---|---|
| L0 Sources | Cloned repos, mirrored docs | git, doc fetch | `code/{repo}`, Confluence mirror |
| L1 Extracted facts | Nodes, edges, routes, topics | Deterministic engine (tree-sitter) or AI fallback | `code_graph.sqlite` |
| L2 Claims | Statements about the system | LLM reading L0 and L1 | arch-analysis views, security findings, coding profile |
| L3 Derived outputs | Built from L1 and L2 | LLM or engine | diagrams, reports, roadmaps, TOGAF artifacts |
| Freshness (cross-cutting) | Whether each layer still matches L0 | manifest + `/update` | `lastAnalyzedCommit`, `generatedDate` |

Confidence has to be answered per layer. A highly precise L1 does not make L2 correct.

---

## 2. Inventory: what exists today

### L1: code graph (strong)

| Mechanism | Where | What it gives |
|---|---|---|
| Per-edge `resolution` label | `cg-extract.js`, `cg-cross-repo.js` | How each edge was resolved (`same-class`, `import`, `unique-member-name`, `http-exact`, ...) |
| Confidence tier per label | `cg-confidence.js` | high / medium / low / unknown, fixed in advance |
| Unresolved calls with a closed reason enum | `unresolved_calls` table | Records what was not resolved and why (`external-package`, `missing-repo`, `dynamic`, `type-alias`) |
| Coverage scorecard | `stats.edgeResolutionCoverage`, `languageCoverage`, `crossRepoMechanismCoverage`, `repoCoverage`, `gaps[]` | Coverage, blended and per language, with each shortfall named |
| Mechanisms detected but not extracted | `cg-cross-repo.js` (`mechanismGaps`) | Names what the engine saw but cannot follow |
| Stratified precision sample | `cg-precision-sample.js` | Seeded sample over language × tier. Reviewer verdicts give precision per language, tier and label, plus a figure weighted by stratum size |
| Low-confidence-aware views | `vw_dead_code_strict`, `deadOnlyLowConfidence` | The dead-code report accounts for name-only callers |
| `extraction_method` per node | `nodes.extraction_method` (`static` / `ai`) | Separates AI-fallback nodes; AI-fallback languages count against `languageCoverage` |
| Reproducibility | `regenerate` command, engine hash, `commit_sha` per repo | The same input reproduces the same graph |
| Tests | `engine/tests/` (70 tests at 3.4.1) | Regression protection for the extractor |

### L2: AI-written claims (instructions only)

| Mechanism | Where | Enforced? |
|---|---|---|
| "Cite specific files and line numbers", "Assume nothing" | `arch-analysis/README.md` §Evidence-Based Documentation | Not enforced. Prose instruction only |
| Evidence tables in views (`Evidence: {file:line}`) | `arch-analysis/workflows.md` | Not enforced. No check that cited files and lines exist or support the claim |
| Phase 4.0 evidence-based edges: Confirmed `-->` / Inferred `-.->`, no edges based only on naming | `arch-analysis/workflows.md` Phase 4.0 | Partly. On the SQLite path the evidence comes from SQL. On the non-SQLite path, the agent's own compliance is all that enforces it |
| Free-text High/Medium/Low "Parse Confidence", "Assumptions Made" | `architecture-synthesis/workflows.md` | Not enforced. Self-assessed with no definition |
| A pattern needs ≥3 confirming files to become a standard | `coding-profile/workflows.md` Step 3.4 | Not enforced. The counts are not recorded in a checkable way |
| `confidence: high/medium` fields | `nonfunctional-analysis/workflows.md` | Not enforced. No definition |

### Freshness

| Mechanism | Granularity |
|---|---|
| `lastAnalysis.repositories[].commit`, `artifacts.*.lastAnalyzedCommit` | Per repo and per artifact |
| Code-graph staleness (`generatedDate` against repo HEAD) | Per repo |
| Doc `version` / `status: access-gap` / `gapRecordedDate` | Per doc page |
| `generatedWithSkillVersion`, `toolboxVersion` | Per artifact |
| Incremental graph refresh (commit SHA + engine hash) | Per repo |

### Toolkit CI

`.github/workflows/validate.yml` checks the toolkit itself: that the manifest parses, that each skill has its required files, and internal links. It checks nothing in a metarepo's outputs.

---

## 3. Gaps, ranked by impact

**G1. L2 claims are never checked mechanically.** This is the largest gap. Citations are requested but never validated. A citation to a file that doesn't exist, a line that has moved, or a line that doesn't support the claim looks the same as a valid one. Nothing measures the precision of AI-written claims the way edge precision is measured.

**G2. Claims have no provenance.** A claim records neither which source spans it depends on nor the commit or content hash of that evidence. Two things follow:
- Staleness can only be detected per repo. When one file changes, either everything for that repo is re-run, or every claim that file supported goes stale without anyone noticing.
- A reader cannot get from a sentence in a view to the evidence behind it.

**G3. Each skill uses its own confidence vocabulary.** The same word means different things in different skills.

| Skill | Scale | Meaning |
|---|---|---|
| code-graph | high / medium / low | How an edge was resolved |
| arch-analysis | Confirmed / Inferred | Whether a config citation exists |
| architecture-synthesis | High / Medium / Low | The agent's own impression |
| nonfunctional-analysis | high / medium | Undefined |

A reader sees "high" in two documents and cannot know they mean different things.

**G4. Tiers are set by rule, then never calibrated.** `CONFIDENCE_TIER` is fixed in advance. The precision sample measures per-tier precision, but the result never feeds back:
- A label is not re-tiered when its measured precision is low.
- No tier has a stated precision target, such as "high means ≥95% measured".

**G5. Nothing measures recall.** `resolveRate` and `edgeResolutionCoverage` are coverage figures, not recall. No measure covers edges that exist in the code but are missing from the graph, cross-repo links that were never detected, or architecture facts no view mentions. A graph that misses a real dependency can look complete.

**G6. The precision sample does not record who reviewed it.** Items carry only `verdict` and `note`. If an agent fills in the verdicts, an AI is grading AI output and the headline precision looks identical to a human-reviewed one. Minor bug: when every judged item is `unclear`, `weightedPrecision` divides 0 by 0 and reports `NaN%` (`cg-precision-sample.js`, `score()`).

**G7. Docs and code are not compared systematically.** Mirrored docs (Confluence and similar) and the code graph describe the same system. Architecture-synthesis asks the user when it notices a conflict. Nothing lists where docs and code agree, what appears only in docs, and what appears only in code. Yet that comparison is one of the most valuable outputs a metarepo could give.

**G8. Derived outputs lose the confidence of their inputs.** Diagrams keep the Confirmed/Inferred distinction, and the dead-code report accounts for low-confidence callers. I did not check every report and L3 skill. From the skill texts I read, roadmaps, TOGAF artifacts and the prose reports do not carry the weakest confidence class of their inputs.

**G9. The metarepo does not state its trust base.** The gaps are recorded, but spread across `stats.gaps[]`, `mechanismGaps`, access-gap docs, AI-fallback languages and precision figures. No single document tells a reader what is verified, by what, what is assumed, and where the known holes are.

---

## 4. Outside approaches and what applies

I read Rattle's README and threat model in this session (`anthropics/rattle`, research preview created 2026-12-17). Everything else in this table is general knowledge I did not re-check for recent changes.

| Approach | What it is | Fits | Takeaway for q-t |
|---|---|---|---|
| **Rattle / AnTT** | Rust-like language with dependent types. Contracts are proven down to x86. It publishes a threat model listing the trusted base, assumptions and known holes | L1 only, and only in principle | Borrow the **structure**: untrusted producer, small trusted checker, published trust base. Not usable as a dependency. Rattle itself is unmaintained and has known holes |
| **Lean / Mathlib** | Proof assistant | Facts with a formal definition (reachability, acyclicity, layering rules) | These facts can already be checked with SQL over the graph. A proof assistant would add a large trusted base and prove nothing that a query can't check here |
| **Atomic-claim verification** (FActScore style) | Break generated text into atomic claims and check each one against sources | L2 | Basis for P1 and P5 |
| **Attribution / citation evaluation** (ALCE style) | Citation precision (does the cited source support the claim?) and recall (is every claim cited?) | L2 | Gives P2 and P5 their metrics |
| **LLM-as-judge with calibration** | Model grades claims; agreement is measured against a human-labelled subset | L2, at scale | Makes P5 affordable, if every AI verdict is labelled as one and agreement with humans is reported |
| **W3C PROV** | Data model: entity, activity, agent, `wasDerivedFrom` | All layers | Vocabulary for the claim ledger (P1). Using its terms avoids inventing new ones |
| **in-toto / SLSA attestations** | Signed statements of what produced an artifact from which inputs | Artifacts, freshness | Model for artifact-level provenance. Signing is optional; the input/output records are what matter |
| **CodeQL / Datalog / graph queries** | Architecture rules as queries | L1 invariants | Already possible: SQLite plus the `fitness-functions` skill. Make the rules first-class checks (P8) |
| **SCIP / LSIF / Kythe indexes** | Precise cross-reference indexes from type-aware indexers | Measuring L1 recall | **Only as an offline benchmark run by maintainers**, never in the agent workflow. That keeps to the tree-sitter-only decision while giving a ground truth for recall (P6) |

---

## 5. Proposals

Ordered by value for the cost. Each proposal states what it bets on.

### P1. One confidence vocabulary (fixes G3) — *small*

Define one scale in `core/glossary.md` and map every skill's labels onto it.

| Class | Meaning | Who can assign it |
|---|---|---|
| **Verified** | A deterministic checker re-derived the claim from the sources at a recorded commit | Checker only |
| **Evidenced** | Valid citations exist (checked mechanically), and whether they support the claim was judged | Agent + checker |
| **Inferred** | Reasoned from patterns, with no direct supporting evidence | Agent, and must say so |
| **Doc-asserted** | Stated by a mirrored doc and not confirmed in code | Agent |
| **Gap** | Could not be determined (access gap, unsupported language, dynamic) | Any |

The code-graph tiers stay as they are; they describe resolution quality inside L1. The rule this introduces is that no agent marks its own output Verified. Only the checker can.

*Bets on:* agents applying the classes consistently. P2 enforces the Verified class, and P5 measures the rest.

### P2. Trust-base statement per metarepo (fixes G9) — *small, start here*

Generate `TRUST.md` from data already in the manifest and stats:
- what is extracted statically, and in which languages;
- what comes from AI fallback;
- measured precision, with sample size, date and reviewer kind;
- mechanisms detected but not extracted;
- docs with access gaps, and how old each gap is;
- assumptions, such as "HTTP base URLs resolved by suffix" or "Spring DI not resolved";
- staleness per repo.

This is a direct copy of Rattle's threat-model idea, and it needs no new measurement.

*Bets on:* readers reading it. Each view would link to it from its header.

### P3. Claim ledger (fixes G2, enables P4–P7) — *medium, core*

Every L2 view also writes machine-readable claims, for example as a `claims` table in the metarepo SQLite or as `claims.jsonl`:

```json
{
  "id": "arch.dataflow.orders->payments.001",
  "view": "architecture-docs/analysis/05-data-flows.md",
  "type": "dependency",
  "statement": "order-service calls payment-service POST /charges",
  "subject": "order-service", "object": "payment-service",
  "class": "Evidenced",
  "evidence": [
    {"repo": "order-service", "commit": "a1b2c3d", "path": "src/pay.ts",
     "lines": [41, 44], "sha256": "…", "kind": "code"}
  ],
  "producedBy": {"skill": "arch-analysis", "skillVersion": "3.4.1", "agent": "model-id", "date": "2026-12-21"}
}
```

The prose stays as it is. Each claim gets an ID marker the reader can follow. Claim types begin with the checkable ones: `dependency`, `endpoint`, `tech-used`, `datastore`, `entry-point`, `cycle`, `ownership`. Everything else falls under `free`.

*Bets on:* a meaningful share of each view's value sitting in claims that can be broken down into checkable atomic statements. **This assumption decides the direction.** If most of the value is interpretation, such as "why it is built this way" or "who is responsible", P4 covers little and P5 (sampling) does most of the work. Experiment E1 below tests the assumption before anything is built.

### P4. Mechanical claim checker (fixes G1) — *medium, core*

Add a deterministic `cg-verify-claims.js` to the engine, written to be small and auditable: Rattle's "small trusted checker".
1. **Citation check, for every claim.** The file exists at the recorded commit, the line range is valid, and the content hash matches. The result is `valid`, `moved` (same content found elsewhere), or `broken`.
2. **Re-derivation, for checkable types.** `dependency` is checked against cross-repo edges and mechanism edges. `endpoint` is checked against routes. `tech-used` is checked against package manifests. `cycle` and `entry-point` are checked against the graph views. The result is `verified`, `contradicted` or `not-checkable`.
3. **Output.** A table per view (verified / evidenced / inferred / contradicted / broken citation), written to the manifest and to `TRUST.md`.

A contradicted claim is the most valuable output here: the AI said something that the graph says is false.

*Bets on:* L1 being trustworthy enough to serve as the reference. Measured edge precision (P6) sets that bound, so the claim figures need to be reported next to the edge precision.

### P5. Claim-level staleness (refines G2) — *small once P3 exists*

During `/update`, re-hash the evidence spans of every claim. Only claims whose evidence changed are flagged as stale, and only those views are re-run. This makes re-runs cheaper and gives an exact list of what may now be wrong. Rattle's incremental checking works on the same principle.

### P6. Sampled precision for AI claims, with recorded reviewers (fixes G1 for unverifiable claims, and G6) — *medium*

- Generalize `cg-precision-sample.js` into one sampler. Strata are layer × claim type × confidence class.
- Add `reviewer: {kind: human|ai, id}` to every verdict. Report precision separately for human and AI review, and report how often the AI judge agrees with humans on the overlapping subset.
- Give each tier and class a precision target. When measured precision misses the target with enough items sampled, flag the label for re-tiering (fixes G4).
- Fix the `NaN%` case in `weightedPrecision`.

*Bets on:* someone doing the human reviews. A small overlap subset of 20–30 items per stratum is enough to calibrate an AI judge. Without human calibration, AI-judged precision is a self-assessment and has to be labelled as one.

### P7. Doc vs code reconciliation (fixes G7) — *medium*

Extract claims from the mirrored docs into the same ledger with class Doc-asserted. Match them against code-derived claims by subject and type. The output has three groups: **agree**, **doc-only** (stale docs, or code the engine can't see), and **code-only** (undocumented behaviour). Each item in the last two groups goes on the review queue.

Of all the proposals, this is the one stakeholders see directly, and it is the clearest evidence that a metarepo knows more than either source alone.

### P8. Recall measurement (fixes G5) — *medium, maintainer-only*

- **Toolkit level.** Benchmark fixture repos with hand-labelled ground truth (extending `engine/tests/fixtures.js`). Additionally, maintainers run an offline comparison against a type-aware index (SCIP) on one or two open-source repos per language. This is never in the agent workflow, so it doesn't conflict with the tree-sitter-only decision.
- **Metarepo level.** Sample `unresolved_calls`, plus files with outbound HTTP or queue calls and no matching edge. Then estimate the miss rate per mechanism.

Recall figures go into `TRUST.md`.

### P9. Carry input confidence into derived outputs (fixes G8) — *small per skill*

Every L3 output (reports, roadmaps, TOGAF artifacts) states the weakest class among the claims it uses. It also lists the IDs of any Inferred or Doc-asserted claims a recommendation depends on. The rule: a roadmap item built only on inferred claims is labelled that way.

### P10. Architecture rules as checks (formal methods, scaled to fit) — *small*

Express invariants as SQL over the graph: layering, forbidden dependencies, no cycles between bounded contexts. Run them as fitness functions. This is the useful part of "use Lean" for this domain: rules checked mechanically, with a trusted base of SQLite plus the extractor. The `fitness-functions` skill already exists. The work is to make graph-backed rules first-class and have them write Verified claims to the ledger.

---

## 6. Recommended order

| Step | Proposals | Why this order |
|---|---|---|
| 1 | **E1 experiment** (below) | Tests the P3 assumption before anything is built |
| 2 | P1 + P2 | Cheap. Make what is already known visible and consistent |
| 3 | P3 + P4 | Core. Turn AI claims from unchecked prose into checked records |
| 4 | P6 + G6 fixes | Measure what P4 cannot check |
| 5 | P5, P7 | Builds on the ledger: cheaper updates, plus the doc/code comparison |
| 6 | P8, P9, P10 | Recall, propagation into derived outputs, invariant checks |

### E1: test the P3/P4 assumption on a real metarepo

1. Take two existing views from a real metarepo (for example, data flows and integration).
2. Break each one into atomic claims, by hand or with the agent.
3. Sort the claims into checkable types (`dependency`, `endpoint`, `tech-used`, ...) and `free`.
4. Check the checkable ones against `code_graph.sqlite` and the cited files.

This gives three numbers:
- the share of claims that can be checked;
- the share of those that check out;
- the share of citations that are broken.

How to read the result:
- If the checkable share is high (above roughly half), build P3 and P4.
- If it is low, put P6 (sampling) and P7 (doc/code comparison) first.
- If many citations are broken, G1 is confirmed as urgent either way.

E1 needs about one session and no code changes.

---

## 7. Out of scope

- Using Rattle, AnTT or Lean as a toolkit dependency.
- Type-aware extractors in the agent workflow. The tree-sitter-only decision stands; P8 uses type-aware indexes for maintainer benchmarks only.
- Signing or cryptographic attestation of artifacts. Hashes are enough for integrity here. Revisit if metarepos cross trust boundaries.
