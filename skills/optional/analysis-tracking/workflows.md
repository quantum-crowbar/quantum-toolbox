# Analysis Tracking Workflows

The procedures of the analysis-tracking skill: initial setup, staleness checks, regenerating and logging an update, and tracking regenerable artefacts. Purpose, what is tracked, templates and customization are in [README.md](README.md).

---

## Workflow

### 1. Initial Setup

After running `arch-analysis` or `coding-profile` skills:

1. Create `specs/analysis-manifest.json` from template
2. Fill in current commit SHAs and artifact paths
3. **Create first update log** in `docs/update-logs/` (see Step 3 below)
4. Commit manifest + update log to your documentation/metarepo

### 2. Check Staleness

Periodically check if analysis is out-of-date:

```bash
bash scripts/check-analysis-status.sh
```

Output shows which repos have new commits since last analysis:
```
  api-service        ... ✓ Up-to-date (a1b2c3d)
  worker-service     ... ⚠ Stale (5 commits behind: e4f5g6h → x7y8z9w)
  frontend           ... ⚠ Not cloned (analyzed: j1k2l3m)
```

When stale repos are reported, read the most recent `updateLog` from `updateHistory` in the manifest to understand the current documentation state before deciding what to regenerate.

### 3. Decide What to Regenerate

Based on staleness report:
- **Minor changes** (bug fixes, small features): Usually OK to skip
- **Significant changes** (new patterns, major refactors): Re-run analysis
- **Specific repos**: Regenerate only affected analysis files

### 3b. Update Analysis Views (toolkit upgrade path)

If the check reports a **toolkit version change** — quantum-toolbox was updated in `.quantum-toolbox/` — you may have new views available that weren't generated with the prior version.

**Trigger phrase:** `"Update analysis views"`

**Agent workflow:**

1. Read `specs/analysis-manifest.json` — note `lastAnalysis.artifacts["architecture-docs"].toolboxVersion` and `views[]`
2. Read `.quantum-toolbox/skills/optional/analysis-outputs/architecture-docs/README.md` — note all views the current toolkit supports
3. Diff: which views are in the toolkit but absent from the manifest's `views[]` list?
4. For each missing view: generate it from the **existing analysis model** in memory (no re-cloning or re-scanning of source code)
5. Write the new view files to `docs/architecture-docs/analysis/`
6. Update `manifest.json`: add new view IDs to `views[]`, update `toolboxVersion`
7. Create an update log in `docs/update-logs/` documenting which views were added
8. Commit everything together

**Key principle:** If the analysis model is still current (source code hasn't changed significantly), new views can be generated without touching the source repos. The model already exists in the prior analysis docs — the agent reads those and synthesises the new view format.

### 4. Create Update Log

**Before committing any changes**, create an update log at:

```
{docs-directory}/update-logs/YYYY-MM-DD-<topic-slug>.md
```

Template:

```markdown
# Update: <short human-readable title>

**Date**: YYYY-MM-DD
**Changed by**: <name or agent>
**Topic**: <tech stack / initiative slug>
**Trigger**: <why this ran — staleness detected, new repos cloned, new context, etc.>
**Method**: quantum-toolbox `arch-analysis` | `security-analysis` | `coding-profile`

---

## Files Changed

| File | Change |
|------|--------|
| `docs/architecture-docs/...` | ... |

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
- `YYYY-MM-DD` = date of this analysis pass
- `<topic-slug>` = kebab-case key repos or initiative: `initial-full-scan`, `hero-search-gw`, `events-gw-ml51`
- One file per session; each incremental pass gets its own file

### 5. Update Manifest

After creating the update log and regenerating analysis:

```bash
bash scripts/update-analysis-manifest.sh
```

Interactive script asks:
- Which artifacts did you regenerate?
- Detects current commit SHAs automatically
- Updates manifest with new versions
- Adds entry to update history

The `updateHistory` entry must include a `updateLog` field pointing to the file created in Step 4:

```json
{
  "date": "YYYY-MM-DD",
  "action": "Incremental update — <topic>",
  "toolboxVersion": "2.6.2",
  "artifacts": ["architecture-docs"],
  "repos": ["repo-a", "repo-b"],
  "updateLog": "docs/update-logs/YYYY-MM-DD-<topic-slug>.md",
  "note": "<one-line summary of what changed>"
}
```

This links the machine-readable commit state to the human-readable account of what changed and why.

### 6. Commit Everything Together

```bash
git add specs/analysis-manifest.json docs/update-logs/ docs/architecture-docs/ .ai-coding-skills/
git commit -m "docs: update analysis — <topic> (YYYY-MM-DD)"
git push
```

---

## Regenerable Artefacts

Not all tracked artefacts are markdown documents. Binary and regenerable artefacts (SQLite graphs, YAML call graphs, pre-computed view files) use a different staleness check pattern from document-based artefacts.

### Manifest fields for regenerable artefacts

```json
{
  "artifacts": {
    "code-graph": {
      "generatedDate": "2026-04-28",
      "method": "ts-morph v21 static AST extraction + node:sqlite",
      "regenerate": "node scripts/cg-extract.js && node scripts/cg-reports.js",
      "sourceRepos": ["api-service", "worker-service", "core-lib"],
      "files": ["libs.sqlite", "consumers.sqlite"],
      "stats": { "totalNodes": 4200, "resolvedEdges": 18000, "crossRepoCalls": 340 }
    }
  }
}
```

| Field | Purpose |
|-------|---------|
| `generatedDate` | ISO date when the artefact was last produced |
| `regenerate` | Exact command to reproduce the artefact from scratch |
| `sourceRepos` | Repos whose source files were consumed during generation |
| `files` | Output files produced by the regeneration |

### Staleness check for regenerable artefacts

**Check:** compare `generatedDate` against the newest commit date of any repo in `sourceRepos`.

```
For each repo in sourceRepos:
  Get current HEAD commit date: git -C code/{repo} log -1 --format=%ci HEAD
  If HEAD commit date > generatedDate → artefact is stale
```

This is distinct from commit-SHA staleness (which tracks individual analysis runs). For regenerable artefacts the question is: "has anything in the source repos been committed since this artefact was built?"

### Output format in check script

```
Regenerable artefacts:
  ⚠ code-graph  — generated 2026-04-28, 2 source repos have newer commits
      - api-service    (2 commits since 2026-04-28)
      - worker-service (7 commits since 2026-04-28)
      regenerate: node scripts/cg-extract.js && node scripts/cg-reports.js

  ✓ code-graph  — current (generated 2026-04-28, all source repos up-to-date)
```

### When this section is absent (artefact not yet generated)

If `artifacts.code-graph` is absent from the manifest, the check script notes:
```
  — code-graph  — not yet generated
```
