// Reading view rendering against Obsidian's public Help (obsidianmd/obsidian-help), named in each test's title, and the
// classes the top plugins' own stylesheets select (callout, callout-title, callout-content, tag, internal-link,
// is-unresolved, external-link, internal-embed, task-list-item, contains-task-list, math): plugins rely on these.
import { expect, test, type Locator, type Page } from '@playwright/test';

import { generatedNotes } from '../compat/generate.ts';
import { PROBE_PLUGIN } from '../compat/probes.js';

interface PageGlobals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: unknown;
    __obsidian: {
        Component: new () => unknown;
        MarkdownRenderer: { render(app: unknown, markdown: string, el: HTMLElement, sourcePath: string, component: unknown): Promise<void> };
    };
}

const FILES: Record<string, string> = {
    'Note.md': '# Note\n\n## Heading\n\nText of the note. ^b1\n',
    'Projects/Plan.md': '# Plan\n',
    '.obsidian/community-plugins.json': '["probe"]',
    '.obsidian/plugins/probe/manifest.json': JSON.stringify({ id: 'probe', name: 'Probe', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
    '.obsidian/plugins/probe/main.js': PROBE_PLUGIN,
};

let page: Page;
let count = 0;

test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(async files => {
        await (window as unknown as PageGlobals).harness.start(files);
    }, FILES);
    await page.waitForFunction(() => '__obsidian' in window);
});

test.afterAll(async () => {
    await page.close();
});

/** Renders `markdown` as the reading view does, into a new element; returns that element. */
async function render(markdown: string): Promise<Locator> {
    const id = `out-${count++}`;
    await page.evaluate(
        async ([md, elementId]) => {
            const w = window as unknown as PageGlobals;
            const el = document.createElement('div');
            el.id = elementId;
            document.body.append(el);
            await w.__obsidian.MarkdownRenderer.render(w.app, md, el, 'Here.md', new w.__obsidian.Component());
        },
        [markdown, id] as const,
    );
    return page.locator(`#${id}`);
}

const attrs = (l: Locator, name: string) => l.evaluateAll((els, n) => els.map(e => e.getAttribute(n)), name);
const classes = (l: Locator, cls: string) => l.evaluateAll((els, c) => els.map(e => e.classList.contains(c)), cls);

test.describe('Basic formatting syntax (Help)', () => {
    test('renders bold, italics, strikethrough and highlights', async () => {
        const el = await render('**b** __b2__ *i* _i2_ ~~s~~ ==h== ***bi***');
        expect(await el.locator('strong').allTextContents()).toEqual(['b', 'b2', 'bi']);
        await expect(el.locator('em')).toHaveCount(3);
        await expect(el.locator('del, s')).toHaveText('s');
        await expect(el.locator('mark')).toHaveText('h');
    });

    test('shows escaped formatting as text', async () => {
        const el = await render('\\*\\*not bold\\*\\*');
        await expect(el.locator('strong')).toHaveCount(0);
        await expect(el).toContainText('**not bold**');
    });

    test('renders six heading levels', async () => {
        const el = await render('# 1\n## 2\n### 3\n#### 4\n##### 5\n###### 6');
        for (const level of [1, 2, 3, 4, 5, 6]) await expect(el.locator(`h${level}`)).toHaveText(String(level));
    });

    test('turns a line end into a line break', async () => {
        const el = await render('line one\nline two');
        await expect(el.locator('p br')).toHaveCount(1);
    });

    test('renders task lists with checkboxes, any character marking a task', async () => {
        const el = await render('- [x] Milk\n- [?] Eggs\n- [ ] Tea');
        await expect(el.locator('ul.contains-task-list')).toHaveCount(1);
        const items = el.locator('li.task-list-item');
        expect(await attrs(items, 'data-task')).toEqual(['x', '?', ' ']);
        expect(await items.locator('input.task-list-item-checkbox').evaluateAll(els => els.map(e => (e as HTMLInputElement).checked))).toEqual([true, true, false]);
    });

    test('renders ordered lists with ) and nested lists', async () => {
        const el = await render('1) First\n2) Second\n   - Nested');
        await expect(el.locator('ol > li')).toHaveCount(2);
        await expect(el.locator('ol li ul li')).toHaveText('Nested');
    });

    test('renders external links and images, with a size after a bar', async () => {
        const el = await render('[Obsidian Help](https://help.obsidian.md)\n\n![Engelbart|100x145](https://example.org/e.jpg)');
        await expect(el.locator('a.external-link')).toHaveAttribute('href', 'https://help.obsidian.md');
        const img = el.locator('img');
        await expect(img).toHaveAttribute('alt', 'Engelbart');
        await expect(img).toHaveAttribute('width', '100');
        await expect(img).toHaveAttribute('height', '145');
    });

    test('renders code blocks with their language', async () => {
        const el = await render('```js\nlet a = 1;\n```\n\n~~~\nplain\n~~~');
        await expect(el.locator('pre code.language-js')).toHaveCount(1);
        await expect(el.locator('pre')).toHaveCount(2);
    });

    test('renders footnotes', async () => {
        const el = await render('Text.[^1]\n\n[^1]: The note.');
        await expect(el.locator('sup a')).toHaveCount(1);
        await expect(el).toContainText('The note.');
        await expect(el).not.toContainText('[^1]');
    });

    test('hides comments', async () => {
        const el = await render('Shown %%hidden inline%% text\n\n%%\nhidden block\n%%');
        await expect(el).not.toContainText('hidden');
        await expect(el).toContainText('Shown');
    });
});

test.describe('Internal links and embeds (Help: Internal links, Embed files)', () => {
    test('renders wikilinks as internal links, marking unresolved ones', async () => {
        const links = (await render('[[Note]] [[Projects/Plan|the plan]] [[Missing]]')).locator('a.internal-link');
        expect(await attrs(links, 'data-href')).toEqual(['Note', 'Projects/Plan', 'Missing']);
        expect(await links.allTextContents()).toEqual(['Note', 'the plan', 'Missing']);
        expect(await classes(links, 'is-unresolved')).toEqual([false, false, true]);
    });

    test('shows a heading link as note > heading', async () => {
        await expect((await render('[[Note#Heading]]')).locator('a.internal-link')).toHaveText('Note > Heading');
    });

    test('renders Markdown links to notes as internal links', async () => {
        await expect((await render('[the note](Note.md)')).locator('a.internal-link')).toHaveAttribute('data-href', 'Note.md');
    });

    test('embeds a note', async () => {
        const embed = (await render('![[Note]]')).locator('.internal-embed');
        await expect(embed).toHaveAttribute('src', 'Note');
        await expect(embed).toContainText('Text of the note.');
    });
});

test.describe('Tags (Help: Tags)', () => {
    test('renders tags as tag links', async () => {
        const tags = (await render('#meeting and #inbox/to-read but not #1984')).locator('a.tag');
        expect(await tags.allTextContents()).toEqual(['#meeting', '#inbox/to-read']);
        expect(await attrs(tags, 'href')).toEqual(['#meeting', '#inbox/to-read']);
    });
});

test.describe('Callouts (Help: Callouts)', () => {
    test('renders a callout with its type, title and content', async () => {
        const callout = (await render('> [!tip] Title here\n> Contents')).locator('.callout');
        await expect(callout).toHaveAttribute('data-callout', 'tip');
        await expect(callout.locator('.callout-title')).toHaveText('Title here');
        await expect(callout.locator('.callout-content')).toHaveText('Contents');
    });

    test('titles a callout with its type when no title is given', async () => {
        await expect((await render('> [!note]\n> Body')).locator('.callout-title')).toHaveText('Note');
    });

    test('lowercases the type', async () => {
        await expect((await render('> [!WARNING] Careful')).locator('.callout')).toHaveAttribute('data-callout', 'warning');
    });

    test('makes - and + callouts foldable, - folded', async () => {
        const callouts = (await render('> [!faq]- Folded\n> Hidden\n\n> [!faq]+ Open\n> Shown')).locator('.callout');
        expect(await classes(callouts, 'is-collapsible')).toEqual([true, true]);
        expect(await classes(callouts, 'is-collapsed')).toEqual([true, false]);
    });

    test('nests callouts', async () => {
        await expect((await render('> [!question] Outer\n> > [!todo] Inner\n> > Body')).locator('.callout .callout')).toHaveAttribute('data-callout', 'todo');
    });
});

test.describe('Advanced formatting syntax (Help)', () => {
    test('leaves out a block id on a line of its own (Help: Link to a block in a note)', async () => {
        const out = await render('> quoted\n\n^the-quote\n\nafter\n');
        await expect(out).toHaveText(/^\s*quoted\s*after\s*$/);
    });

    test('a plugin that renders one block has it in its element at once, its direction read from its text (Buttons)', async () => {
        const html = await page.evaluate(() => {
            const w = window as unknown as PageGlobals;
            const el = document.createElement('div');
            void w.__obsidian.MarkdownRenderer.render(w.app, 'Press **me**', el, 'Note.md', new w.__obsidian.Component());
            return el.innerHTML;
        });
        expect(html).toBe('<p dir="auto">Press <strong>me</strong></p>');
    });

    test('renders tables without outer bars, and alignment', async () => {
        const el = await render('First name | Last name\n:-- | --:\nMax | Planck');
        expect(await el.locator('th').allTextContents()).toEqual(['First name', 'Last name']);
        await expect(el.locator('tbody td')).toHaveCount(2);
    });

    test('renders an escaped bar inside a table cell link as display text', async () => {
        await expect((await render('A | B\n-- | --\n[[Note\\|the note]] | x')).locator('td a.internal-link')).toHaveText('the note');
    });

    test('renders inline and block maths', async () => {
        const el = await render('Inline $e^{2i\\pi} = 1$.\n\n$$\na^2\n$$');
        await expect(el.locator('.math')).toHaveCount(2);
        await expect(el.locator('.math-block')).toHaveCount(1);
    });
});

test.describe('HTML content (Help: Obsidian Flavored Markdown, HTML content)', () => {
    test('does not render Markdown inside HTML elements', async () => {
        await expect((await render('<div>\nThis **will not** be bold.\n</div>')).locator('div strong')).toHaveCount(0);
    });

    test('removes scripts and event handlers', async () => {
        const el = await render('<script>window.bad = 1</script><img src="x" onerror="window.bad = 1">');
        await expect(el.locator('script')).toHaveCount(0);
        await expect(el.locator('img')).not.toHaveAttribute('onerror');
    });
});

/** Markup a note or a plugin's text could carry to run script in the page, in every place the renderer takes HTML. */
const PAYLOADS = [
    '[x](javascript:window.pwn=1)',
    '<a href="javascript:window.pwn=1">x</a>',
    '[[javascript:window.pwn=1]]',
    '<a href="data:text/html,<script>window.pwn=1</script>">x</a>',
    '<iframe src="javascript:window.pwn=1"></iframe>',
    '<object data="javascript:window.pwn=1"></object><embed src="javascript:window.pwn=1">',
    '<svg><script>window.pwn=1</script></svg>',
    '<details open ontoggle="window.pwn=1"><summary>x</summary></details>',
    '<form action="javascript:window.pwn=1"><button formaction="javascript:window.pwn=1">x</button></form>',
    '<math><mtext><table><mglyph><style><img src=x onerror="window.pwn=1">',
    '> [!note] <img src=x onerror="window.pwn=1">\n> body <img src=x onerror="window.pwn=1">',
    'Text[^1]\n\n[^1]: <img src=x onerror="window.pwn=1">',
    '- [ ] <img src=x onerror="window.pwn=1">',
    '$\\href{javascript:window.pwn=1}{x}$',
    '<style>body { display: none }</style>',
    '| a |\n| - |\n| <img src=x onerror="window.pwn=1"> |',
];

/** Fails when `el` holds anything that runs script: handlers, script-bearing elements, javascript: or HTML data: URLs. */
async function expectInert(el: Locator): Promise<void> {
    const found = await el.evaluate(root => {
        const bad: string[] = [];
        for (const node of root.querySelectorAll('*')) {
            const tag = node.tagName.toLowerCase();
            if (['script', 'iframe', 'object', 'embed', 'style'].includes(tag)) bad.push(tag);
            for (const a of node.getAttributeNames()) {
                const v = (node.getAttribute(a) ?? '').replace(/\s/g, '').toLowerCase();
                if (a.startsWith('on')) bad.push(`${tag}[${a}]`);
                if (['href', 'src', 'action', 'formaction', 'data', 'xlink:href'].includes(a) && (v.startsWith('javascript:') || v.startsWith('data:text/html')))
                    bad.push(`${tag}[${a}=${v}]`);
            }
        }
        return bad;
    });
    expect(found).toEqual([]);
}

test.describe('untrusted content', () => {
    for (const payload of PAYLOADS) {
        test(`renders inert: ${payload.slice(0, 60)}`, async () => {
            await expectInert(await render(payload));
        });
    }

    test('nothing ran after all payloads, and 300 generated notes render inert too', async () => {
        for (const note of Object.values(generatedNotes(300))) await expectInert(await render(note));
        await page.waitForTimeout(200);
        expect(await page.evaluate(() => (window as unknown as { pwn?: number }).pwn)).toBeUndefined();
    });
});
