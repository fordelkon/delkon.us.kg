# Repository Instructions

## Working agreement

- Use Chinese for conversation and English for code, comments, technical documentation, and commit messages. Follow the requested language and existing site conventions for blog content and UI copy.
- Inspection requests authorize reporting. Change requests authorize the complete fix, direct dependents, and relevant verification within scope. Preserve unrelated user changes.
- Inspect relevant source before asking questions. Ask when a material ambiguity, missing access, scope expansion, or high-impact action remains unresolved; continue authorized work that does not depend on the answer.
- State the intended outcome, material assumptions, and evidence needed to establish completion.

## Architecture and files

- Fix a limitation in its owning module and update affected consumers. Discuss changes that exceed the authorized contract or require architectural restructuring.
- Keep commits focused and independently reviewable. Follow the conventional commit format and scope conventions established by repository history.

## Verification

Before handing off changes, apply [the verification contract](docs/agent-guide.md#verification), including the vendored-source boundary when formatting or linting. Report resulting behavior, command outcomes, and unresolved checks; distinguish introduced failures from confirmed pre-existing failures with actionable diagnostics. Partial checks do not establish aggregate success.

## Task context

- [Planning and execution](docs/agent-guide.md#working-method) · [Source or config changes](docs/agent-guide.md)
- [UI behavior or layout](.agents/skills/site-engineering/references/ui-verification.md) · [Routes, visibility, feeds, search, canonical URLs or social metadata](.agents/skills/site-engineering/references/production-output.md)
- [Write, change, review or delete tests](docs/testing.md) · [Posts, notes or tags](docs/writing.md)
- [Documentation or user-facing errors](.agents/skills/site-engineering/references/documentation.md) · [Start or manage the dev server](docs/agent-guide.md#development)
- [Source owners or Astro guidance](docs/agent-references.md) · [Maintain instructions, skills or context hooks](docs/agent-context-loading.md)

Follow the matching links unless the [Claude Code project hook](.claude/hooks/context.mjs) has supplied the full contract. Shell reads and clients without hooks need the links; `docs/` does not load itself.
