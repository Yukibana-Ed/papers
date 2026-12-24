// The vault a new browser starts with.

export const DEMO_VAULT: Record<string, string> = {
    'Welcome.md': `---
tags: [start]
---
# Welcome

This vault lives in this browser. Links work: [[Ideas]], [[Ideas#Later|a heading]], and [[Not yet written]].

- [ ] Install a plugin from a folder
- [x] Open this note

> [!tip] Callouts
> Render as in Obsidian.

Inline maths $e^{i\\pi} + 1 = 0$, ==highlights==, %%comments%% and #tags.
`,
    'Ideas.md': `# Ideas

Back to [[Welcome]].

## Later

![[Welcome#Welcome]]
`,
};
