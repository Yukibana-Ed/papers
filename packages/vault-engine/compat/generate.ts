// Generated notes, from a fixed seed so every run checks the same inputs: adversarial mixes of Obsidian's syntax for the
// index and rendering checks.

import * as fc from 'fast-check';

const SEED = 20261219;

const word = fc.constantFrom('alpha', 'beta', 'Gamma', 'delta', 'x', 'ünï', '中文', 'a-b', 'a_b', '1', '2x', 'é');
const target = fc.constantFrom('a', 'b', 'links', 'render', 'sub/s', 'Missing', 'gen-0', 'gen-1', 'a.md', 'render#Rendering', 'a#Sub heading', 'a#^item1', '#local');
const words = fc.array(word, { minLength: 1, maxLength: 4 }).map(w => w.join(' '));

const inline = fc.oneof(
    words,
    target.map(t => `[[${t}]]`),
    fc.tuple(target, words).map(([t, w]) => `[[${t}|${w}]]`),
    target.map(t => `![[${t}]]`),
    target.map(t => `[md](${t.replace(/#.*/, '')}.md)`),
    fc.constant('[ext](https://example.org/p)'),
    word.map(w => `#${w}`),
    fc.tuple(word, word).map(([a, b]) => `#${a}/${b}`),
    words.map(w => `\`${w} [[a]]\``),
    words.map(w => `$${w}$`),
    words.map(w => `%%${w} [[b]]%%`),
    words.map(w => `==${w}==`),
    words.map(w => `**${w}**`),
    words.map(w => `*${w}*`),
    fc.constant('[^1]'),
    fc.constant('<b>html [[a]]</b>'),
);
const line = fc.array(inline, { minLength: 1, maxLength: 6 }).map(parts => parts.join(' '));

const block = fc.oneof(
    fc.tuple(fc.integer({ min: 1, max: 6 }), line).map(([n, l]) => `${'#'.repeat(n)} ${l}`),
    fc.array(line, { minLength: 1, maxLength: 3 }).map(ls => ls.join('\n')),
    fc.tuple(line, word).map(([l, w]) => `${l} ^${w.replace(/[^a-z0-9-]/gi, '') || 'id'}`),
    fc
        .array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.constantFrom('- ', '* ', '1. ', '- [ ] ', '- [x] ', '2) '), line), { minLength: 1, maxLength: 5 })
        .map(items => items.map(([depth, marker, l]) => `${'  '.repeat(depth)}${marker}${l}`).join('\n')),
    fc.tuple(fc.constantFrom('js', 'md', '', 'python'), line).map(([lang, l]) => `\`\`\`${lang}\n${l}\n\`\`\``),
    line.map(l => `$$\n${l}\n$$`),
    fc.tuple(fc.constantFrom('', '[!note] ', '[!tip]- ', '[!warning]+ '), line, line).map(([c, a, b]) => `> ${c}${a}\n> ${b}`),
    fc.tuple(line, line).map(([a, b]) => `| h1 | h2 |\n| --- | --- |\n| ${a} | ${b} |`),
    line.map(l => `[^1]: ${l}`),
    line.map(l => `<div>${l}</div>`),
    line.map(l => `%%\n${l}\n%%`),
    fc.constant('---'),
    line.map(l => `${l}\n===`),
);

const frontmatter = fc.option(
    fc
        .record({ tags: fc.array(word, { maxLength: 3 }), aliases: fc.array(words, { maxLength: 2 }), link: target })
        .map(r => `---\ntags: [${r.tags.join(', ')}]\naliases: [${r.aliases.map(a => JSON.stringify(a)).join(', ')}]\nlink: "[[${r.link}]]"\n---\n`),
    { nil: '' },
);

const note = fc.tuple(frontmatter, fc.array(block, { minLength: 1, maxLength: 10 }), fc.constantFrom('\n', '', '\n\n')).map(([fm, blocks, end]) => fm + blocks.join('\n\n') + end);

/** `count` generated notes, named gen-0.md, gen-1.md, … */
export function generatedNotes(count: number): Record<string, string> {
    const out: Record<string, string> = {};
    fc.sample(note, { numRuns: count, seed: SEED }).forEach((text, i) => (out[`gen-${i}.md`] = text));
    return out;
}
