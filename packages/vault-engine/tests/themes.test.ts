// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { createEngine, MemoryAdapter, stopEngine } from '../src/index.ts';

afterEach(stopEngine);

const THEME = '/* @settings\nname: Sample\nid: sample\nsettings: []\n*/\nbody { --background-primary: rgb(1, 2, 3); }';

function container(): HTMLElement {
    return document.body.appendChild(document.createElement('div'));
}

function vault(): MemoryAdapter {
    const adapter = new MemoryAdapter('themes');
    adapter.seed({
        'Note.md': '# Note\n',
        '.obsidian/appearance.json': JSON.stringify({ cssTheme: 'Sample', theme: 'obsidian', enabledCssSnippets: ['wide'] }),
        '.obsidian/themes/Sample/manifest.json': JSON.stringify({ name: 'Sample', version: '1.0.0' }),
        '.obsidian/themes/Sample/theme.css': THEME,
        '.obsidian/snippets/wide.css': '.markdown-preview-view { max-width: none; }',
        '.obsidian/snippets/off.css': 'body { color: red; }',
    });
    return adapter;
}

describe('themes and snippets (Help: Themes, CSS snippets)', () => {
    it('applies the chosen theme, colour scheme and enabled snippets from appearance.json, after plugin styles', async () => {
        document.head.innerHTML = '';
        document.body.className = '';
        const app = await createEngine({ adapter: vault(), containerEl: container() });
        expect(Object.keys(app.customCss.themes)).toEqual(['Sample']);
        expect(document.getElementById('css-theme')?.textContent).toBe(THEME);
        expect(document.body.classList.contains('theme-dark')).toBe(true);
        expect(app.customCss.snippets.toSorted()).toEqual(['off', 'wide']);
        const snippets = [...document.querySelectorAll('style[data-snippet]')].map(e => e.getAttribute('data-snippet'));
        expect(snippets).toEqual(['wide']);
        const order = [...document.head.querySelectorAll('style')].map(e => e.id || e.getAttribute('data-snippet'));
        expect(order.indexOf('css-theme')).toBeLessThan(order.indexOf('wide'));
    });

    it('saves a change of theme, scheme and snippet, and removes the theme CSS for the default look', async () => {
        document.head.innerHTML = '';
        const adapter = vault();
        const app = await createEngine({ adapter, containerEl: container() });
        let changes = 0;
        app.workspace.on('css-change', () => changes++);
        app.customCss.setTheme('');
        app.changeTheme('moonstone');
        app.customCss.setCssEnabledStatus('off', true);
        await new Promise(r => setTimeout(r, 0));
        const saved = JSON.parse(await adapter.read('.obsidian/appearance.json')) as Record<string, unknown>;
        expect(saved).toMatchObject({ cssTheme: '', theme: 'moonstone', enabledCssSnippets: ['wide', 'off'] });
        expect(document.getElementById('css-theme')).toBeNull();
        expect(document.body.classList.contains('theme-light')).toBe(true);
        expect(changes).toBeGreaterThan(0);
    });

    it('installs a theme into .obsidian/themes', async () => {
        const adapter = vault();
        const app = await createEngine({ adapter, containerEl: container() });
        await app.customCss.installTheme({ name: 'Other', version: '2.0.0' }, 'body { color: blue; }');
        expect(await adapter.read('.obsidian/themes/Other/theme.css')).toBe('body { color: blue; }');
        expect(app.customCss.themes['Other']?.version).toBe('2.0.0');
        expect(await app.customCss.resolveThemeRepo('owner/repo')).toBe('owner/repo');
    });
});
