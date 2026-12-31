# Doc Check Workflows

`CHECK` below stands for `node .quantum-toolbox/skills/optional/code-graph/engine/cg-doc-check.js`, run from the metarepo root (Node 22.13 or later).

---

## 1. Choose the Documents

Mirrored pages in `lastAnalysis.docs` are always included. Add other files or directories in `code-graph.config.json`:

```json
{ "docCheck": { "documents": ["code/orders/README.md", "code/orders/docs"] } }
```

## 2. Find What Needs Extraction

```bash
CHECK pending
```

Prints each new or changed document with its `contentHash` and the `factsFile` to write. An unchanged document keeps its facts, so do not extract it again.

## 3. Extract the Facts

For each pending document, read all of it and write `factsFile`:

```json
{
  "document": "docs/confluence/orders.md",
  "contentHash": "<copied from pending>",
  "extractedBy": "<model id>",
  "facts": [
    { "quote": "Orders listens on port 8080", "tense": "current", "type": "setting",
      "repo": "orders", "claim": { "key": "server.port", "value": "8080" } },
    { "quote": "We will move to Kafka in Q3", "tense": "plan", "type": "technology",
      "repo": "orders", "claim": { "package": "kafkajs" } }
  ]
}
```

| Type | Claim fields |
|------|--------------|
| `file` | `path`, from the repository root |
| `command` | `command`, as written |
| `technology` | `package` as a manifest names it (`pg`, not PostgreSQL), optional `version` |
| `setting` | `key`, optional `value` and `file` |
| `table` / `column` | `name` / `table` and `name` |
| `endpoint` | `path`, optional `method` |
| `dependency` | `to` (repository name), optional `via`: `http`, `queue`, `grpc`, `graphql`, `import` |
| `behaviour`, `ownership`, `other` | none; listed, not checked |

Rules:

1. **Copy the quote exactly.** A fact whose quote is not in the document is rejected.
2. **One fact per row.** Split "uses Express and PostgreSQL" into two.
3. **Do not look at the code first.** Record what the document says, including what you think is wrong.
4. **The claim must say no more than the quote.** If the quote also says something the claim leaves out ("only", "always", "never"), add a second fact of type `behaviour` for that part.
5. **Set `tense` from the document.** Future or "coming soon" is `plan`. Decision records and past releases are `history`.
6. **Leave `repo` null when the document does not make it clear.** Do not guess.
7. **Take every fact, not a selection.** Skipped facts make a document look better than it is.

## 4. Check

Refresh the code graph first when documents name endpoints or links between services. Then:

```bash
CHECK check
```

If `review-lists.md` has a "Rejected" section, correct those facts and run it again.

## 5. Review

Give people `doc_check/review-lists.md`. It has the documents to fix, those to rewrite or archive, and those that could not be checked. Record each answer:

```bash
CHECK review --fact <id> --answer fix-document --by human:<name>
```

| Answer | Meaning |
|--------|---------|
| `fix-document` | The document is wrong |
| `fix-code` | The document is right and the code is wrong |
| `archive` | The document is not worth fixing |
| `correct` | The verdict is right, no action chosen |
| `false-alarm` | The verdict is wrong. From a person, it takes the flag off the list |

An answer stays valid until the verdict changes. You may add your own answers as `ai:<model>`; they are shown and scored apart, and never remove a flag.

## 6. Measure

```bash
CHECK sample --per 50     # confirmed and contradicted facts for a person to judge
CHECK score               # precision, people and AI apart
```

Judge confirmed facts too: a match can be wrong. Quote the figures only with the number reviewed and who reviewed them.

## 7. Use the Results

- Apply the verdict table in [README.md](README.md) to every output that uses a fact from a document.
- Set `reconnaissance.documentation[].accuracy` from the document status.
- Commit `doc_check/` and the manifest together.
