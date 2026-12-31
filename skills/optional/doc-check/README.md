# Doc Check Skill

> **Audience:** AI Agents

Check facts that come from documents against the code before an analysis uses them. Flag each fact and each document, and write the lists of documents people should review.

---

## When to Use

- A metarepo mirrors documents (Confluence pages, wikis) or reads READMEs and specs from its repositories
- `/update` fetched a new or changed page
- An analysis is about to use something only a document says
- Someone asks which documents are wrong, outdated or unverified

**Triggers:** `"Check documents against code"`, `"Which docs are outdated?"`, `"List documents for review"`

---

## The Rule

The agent takes facts out of documents. Only the script gives a verdict.

- Never write a verdict yourself, and never edit `doc_check/results.json`.
- Never answer a review as `human:` unless that person gave you the answer.
- Where a script can check a fact, the code wins over the document in every analysis output.

---

## Verdicts

| Verdict | Meaning | In analysis outputs |
|---------|---------|---------------------|
| `confirmed` | The script found it in the code | Use as a fact |
| `contradicted` | The code shows something else, or the search was complete and it is not there | Leave out; it is on the review list |
| `not-found` | Not seen, but the search cannot prove absence | Use only with the label "from a document, not confirmed in code" |
| `not-checkable` | No script can decide it (behaviour, ownership, reasons) | Same label |
| `plan-or-history` | The document does not say it is true now | Keep out of the current picture |

A contradiction does not say which side is right. Sometimes the document is right and the code has the bug.

| Document status | Condition | `accuracy` in the analysis model |
|-----------------|-----------|----------------------------------|
| `contradicts-code` | At least one contradicted fact | `outdated` |
| `matches-code` | Facts were checked, all confirmed, none `not-found` | `verified` |
| `partly-checked` | None contradicted, some `not-found` | `unverified` |
| `could-not-check` | Nothing a script could decide | `unverified` |

---

## What the Script Can Check

| Type | Checked against | Known limits |
|------|-----------------|--------------|
| `file`, `command` | Files at `HEAD`, `package.json` scripts, Makefile targets | Paths ignored by git are `not-found` |
| `technology` | `package.json`, `pom.xml`, Gradle, `go.mod`, `requirements*.txt`, `Gemfile` | With other manifest types present, absence is `not-found` |
| `setting` | JSON, YAML, properties, TOML, INI and `.env` files | Values filled in at deploy time are `not-found` |
| `table`, `column` | SQL and common ORM definitions | Columns are read from SQL only |
| `endpoint` | Routes in `code_graph.sqlite` (`offers_uses`) | A route of a framework the engine does not know is `not-found`, never `contradicted`, as long as its last word appears in the code |
| `dependency` | Cross-repo links in `code_graph.sqlite` | A missing link is never a contradiction |

`endpoint` and `dependency` need the `code-graph` skill's database. The other types do not.

---

## Files

| Path (in the metarepo) | Written by | Commit it? |
|------------------------|------------|------------|
| `doc_check/facts/*.json` | Agent, one file per document | Yes |
| `doc_check/reviews.json` | `cg-doc-check.js review` | Yes: people's answers |
| `doc_check/results.json`, `doc_check/review-lists.md` | `cg-doc-check.js check` | Yes |
| `lastAnalysis.docs[url].codeCheck` in the manifest | `cg-doc-check.js check` | Yes |

Procedure: [workflows.md](workflows.md). Fact format: [doc-facts.schema.json](../code-graph/engine/schema/doc-facts.schema.json).
