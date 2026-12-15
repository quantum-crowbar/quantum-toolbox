# Analysis Output Workflows

How to choose and invoke output adapters, and how to add a new one. The adapter catalog, the adapter contract and the per-adapter reference live in [_index.md](_index.md).

---

## Adapter Selection

When invoking analysis, select output adapters:

### Single Adapter

```
"Generate core architecture docs"     → core-architecture
"Generate architecture documentation" → architecture-docs
"Create coding context"               → coding-context
"Extract product spec"                → product-spec
"Generate C4 model"                   → structurizr
"Generate ArchiMate model"            → archimate
"Analyse this excalidraw file"        → excalidraw-import
"Convert excalidraw to Mermaid"       → excalidraw-import
"Use this excalidraw as input"        → excalidraw-import
```

### Multiple Adapters

```
"Analyze this codebase"
    ↓
Multi-choice prompt:
  What outputs do you need?
  ☑ Core architecture (canonical docs)
  ☐ Detailed analysis reports
  ☑ Coding context (AGENTS.md)
  ☐ Product specification
  ☐ C4 model (Structurizr)
  ☐ ArchiMate model
```

Analysis runs ONCE, selected adapters generate their outputs in sequence.

---

## Invocation Patterns

### Direct Adapter Request

```
"Generate AGENTS.md for this project"
    ↓
1. Check if analysis model exists (recent)
2. If not, run codebase-analysis first
3. Apply coding-context adapter
4. Output AGENTS.md
```

### Full Analysis with Outputs

```
"Analyze and document this codebase"
    ↓
1. Run codebase-analysis (all phases)
2. Prompt for output adapter selection
3. Apply each selected adapter
4. Report completion
```

### Reuse Existing Analysis

```
"Generate C4 model from last analysis"
    ↓
1. Load cached analysis model
2. Apply structurizr adapter
3. Output workspace.dsl
```

---

## Creating New Adapters

To add a new output adapter:

### 1. Create Directory

```
analysis-outputs/{adapter-name}/
├── README.md       # Purpose, usage, output description
└── templates.md    # Output templates
```

### 2. Document Requirements

In README.md:
- Required model sections
- Output format/structure
- Example output

### 3. Create Templates

In templates.md:
- Output file templates
- Transformation rules
- Model-to-output mapping

### 4. Register

Add to this index with:
- Summary description
- Required sections
- Invocation examples

---

## Adapter Development Guidelines

### Model Access

```yaml
# Reference model sections clearly
analysis_model.technologies.languages[0].name
analysis_model.interfaces.apis[].path
```

### Evidence Preservation

Maintain traceability in output:
```markdown
## UserService
*Location: src/services/user.ts*

Responsibilities:
- Handle user CRUD (src/services/user.ts:15)
- Password hashing (src/services/user.ts:45)
```

### Diagram Generation

Use preference from `meta.preferences.diagram_format`:
- `mermaid`: Generate Mermaid syntax (recommended - GitHub/GitLab native support)
- `ascii`: Generate ASCII diagrams (universal compatibility)
- `plantuml`: Generate PlantUML syntax (feature-rich)
- `excalidraw`: Generate `.excalidraw` JSON files (hand-drawn style, VS Code extension)

See [Excalidraw Output Format](excalidraw-output.md) for detailed JSON templates and generation guidance.

### Partial Model Handling

```markdown
## Dependencies

*Dependency analysis not performed. Run Phase 6 for health assessment.*
```
