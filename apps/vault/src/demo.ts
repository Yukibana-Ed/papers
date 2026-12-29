// The vault a new browser starts with.

export const DEMO_VAULT: Record<string, string> = {
    'Welcome.md': `---
tags: [start]
---
# Welcome

This vault lives in this browser. Links work: [[Ideas]], [[Ideas#Later|a heading]], and [[Not yet written]].

- [ ] Edit the properties and the table of [[Field trip]]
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
    'Field trip.md': `---
tags: [biology, field-trip]
lead: "[[Ada]]"
date: 2027-05-14
students: 24
booked: true
---
What each group measures at the pond, and with what.

| Group  | Instrument | Samples |
| ------ | ---------- | ------: |
| Water  | pH meter   |      12 |
| Soil   | Auger      |       8 |
| Plants | Quadrat    |      15 |

Bring boots.
`,
    'Ada.md': `---
aliases: [Ada L.]
tags: [person, botany]
---
Leads the [[Field trip]].
`,
};
