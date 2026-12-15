# TOGAF Workflows

How to apply the TOGAF skill family: which ADM phase fits a task, how to invoke it, how far to tailor the method and where to start. The phase catalog, the ADM cycle and the core concepts live in [_index.md](_index.md).

---

## When to Use Each Phase

### Starting a New Initiative

```
"We need to modernize our order management system"
```

**Start with**: Phase A (Architecture Vision)
- Define scope and objectives
- Identify stakeholders
- Create high-level vision
- Get approval to proceed

### Understanding the Business

```
"What capabilities do we need to support the new strategy?"
```

**Use**: Phase B (Business Architecture)
- Map business capabilities
- Model value streams
- Document processes
- Identify gaps

### Designing Systems

```
"How should we structure our data and applications?"
```

**Use**: Phase C (Information Systems Architecture)
- Define data entities and relationships
- Design application components
- Plan integrations

### Planning Technology

```
"What infrastructure and platforms do we need?"
```

**Use**: Phase D (Technology Architecture)
- Define technology standards
- Design infrastructure
- Plan platform evolution

### Planning Implementation

```
"How do we get from here to there?"
```

**Use**: Phases E + F (Opportunities & Migration)
- Identify projects
- Create roadmap
- Plan transitions

### Ensuring Compliance

```
"Is this implementation following our architecture?"
```

**Use**: Phase G (Implementation Governance)
- Review implementations
- Manage contracts
- Handle exceptions

### Managing Change

```
"The requirements have changed, now what?"
```

**Use**: Phase H (Change Management)
- Assess impact
- Update architectures
- Restart cycle if needed

---

## Invocation Patterns

```
"Apply TOGAF"                           → Determine phase, guide through
"Create Architecture Vision"            → Phase A workflow
"Develop Business Architecture"         → Phase B workflow
"Map business capabilities"             → Phase B specific task
"Assess architecture compliance"        → Phase G workflow
"What TOGAF phase for {task}?"          → ADM navigation help
```

---

## Tailoring TOGAF

TOGAF is meant to be tailored. These skills support:

### Full Formal Application

Complete ADM cycle with all artifacts for major initiatives.

### Lightweight Application

Subset of phases for smaller projects:
- Vision only (quick alignment)
- Vision + one architecture domain
- Vision + Roadmap (E/F)

### Partial Use

Individual phases used standalone:
- Business capability mapping
- Technology standards definition
- Compliance assessment

### Iteration

ADM is iterative, not waterfall:
- Re-enter at any phase
- Iterate between phases
- Track architecture versions

---

## Getting Started

### For New Architecture Capability

1. Read [architecture-thinking.md](../../../core/architecture-thinking.md) for foundation
2. Start with [preliminary/](preliminary/) to establish principles and governance
3. Proceed to Phase A for specific initiatives

### For New Architecture Work (Capability Exists)

1. Start with [vision/](vision/) (Phase A) to define scope
2. Proceed through relevant phases based on scope

### For Existing Projects

1. Use `arch-analysis` to document current state
2. Apply relevant TOGAF phase for planning changes
3. Use gap analysis to create roadmap

### Quick Reference

```
Need to...                          Use...
─────────────────────────────────────────────────────
Establish architecture practice   → Preliminary
Define scope and get buy-in       → Phase A (Vision)
Understand business needs         → Phase B (Business)
Design data/apps                  → Phase C (Info Systems)
Plan infrastructure               → Phase D (Technology)
Create implementation plan        → Phase E/F (Planning)
Ensure compliance                 → Phase G (Governance)
Handle changes                    → Phase H (Change Mgmt)
```
