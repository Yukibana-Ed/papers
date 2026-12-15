import { describe, expect, it } from 'vitest';
import { HELLO, isAppMessage, isFrameMessage, isHello } from '../src/index.ts';

describe('guards', () => {
    it('accept well-formed messages', () => {
        expect(isAppMessage({ type: 'zoom', zoom: 1 })).toBe(true);
        expect(isAppMessage({ type: 'zoom', zoom: 'page' })).toBe(true);
        expect(isAppMessage({ type: 'zoom', zoom: 'width' })).toBe(true);
        expect(isAppMessage({ type: 'page', page: 3 })).toBe(true);
        expect(isFrameMessage({ type: 'page', page: 1 })).toBe(true);
        expect(isAppMessage({ type: 'print' })).toBe(true);
        expect(isAppMessage({ type: 'pdf?' })).toBe(true);
        expect(isAppMessage({ type: 'markdown', file: 'README.md' })).toBe(true);
        expect(isAppMessage({ type: 'markdown', file: null })).toBe(true);
        expect(isAppMessage({ type: 'markdown', file: 3 })).toBe(false);
        expect(isAppMessage({ type: 'markdown' })).toBe(false);
        expect(isFrameMessage({ type: 'pdf', pdf: new Uint8Array([37, 80, 68, 70]) })).toBe(true);
        expect(isFrameMessage({ type: 'pdf', pdf: null })).toBe(true);
        expect(isFrameMessage({ type: 'pdf', pdf: '%PDF' })).toBe(false);
        expect(
            isAppMessage({
                type: 'files',
                changes: [
                    { path: 'a.tex', contents: 'x' },
                    { path: 'b.png', contents: new Uint8Array(1) },
                    { path: 'c', contents: null },
                ],
            }),
        ).toBe(true);
        expect(isFrameMessage({ type: 'built', ok: true, pages: 2, ms: 10, diagnostics: [{ file: 'a.tex', line: 3, severity: 'error', message: 'x' }] })).toBe(true);
        expect(isFrameMessage({ type: 'jump', at: { file: 'a.tex', line: 1 }, word: null })).toBe(true);
        expect(isFrameMessage({ type: 'selection', lines: null, text: '' })).toBe(true);
        expect(isFrameMessage({ type: 'selection-box', rect: { left: 1, top: 2, right: 3, bottom: 4 } })).toBe(true);
        expect(isFrameMessage({ type: 'selection-box', rect: null })).toBe(true);
        expect(isFrameMessage({ type: 'type', text: 'a' })).toBe(true);
        expect(isFrameMessage({ type: 'type', text: '' })).toBe(true);
        expect(isFrameMessage({ type: 'marks-hover', ids: ['t1', 't2'], rect: { left: 1, top: 2, right: 3, bottom: 4 }, x: 2 })).toBe(true);
        expect(isFrameMessage({ type: 'marks-hover', ids: [], rect: null, x: 0 })).toBe(true);
        expect(isFrameMessage({ type: 'marks-hover', ids: [], rect: null })).toBe(false);
        expect(isFrameMessage({ type: 'presence-hover', index: 1, rect: { left: 1, top: 2, right: 3, bottom: 4 } })).toBe(true);
        expect(isFrameMessage({ type: 'presence-hover', index: null, rect: null })).toBe(true);
        const ada = { user: 'ada', initial: 'AL', hue: 200, file: 'a.tex', line: 3 };
        expect(isAppMessage({ type: 'presence', presence: [ada, { ...ada, picture: 'https://avatars.githubusercontent.com/ada?s=64' }] })).toBe(true);
        expect(isFrameMessage({ type: 'open', url: 'https://doi.org/10.1145/359576.359579' })).toBe(true);
        expect(isFrameMessage({ type: 'open', url: 'mailto:a@b.org' })).toBe(true);
        expect(isFrameMessage({ type: 'open', url: 'javascript:alert(1)' })).toBe(false);
        expect(isFrameMessage({ type: 'open', url: 'file:///etc/passwd' })).toBe(false);
        expect(isFrameMessage({ type: 'open', url: 'not a url' })).toBe(false);
        expect(isAppMessage({ type: 'lsp-start', server: 'tinymist' })).toBe(true);
        expect(isAppMessage({ type: 'lsp-start', server: 'latex' })).toBe(true);
        expect(isAppMessage({ type: 'lsp', server: 'latex', message: { id: 1 } })).toBe(true);
        expect(isFrameMessage({ type: 'lsp-status', server: 'latex', status: 'ready' })).toBe(true);
        for (const mode of ['follow', 'jump', 'stay']) expect(isAppMessage({ type: 'reveal', at: { file: 'a.tex', line: 1 }, mode })).toBe(true);
        expect(isAppMessage({ type: 'reveal', at: { file: 'a.tex', line: 1 }, mode: 'leap' })).toBe(false);
        expect(isAppMessage({ type: 'lsp-stop', server: 'tinymist' })).toBe(true);
        expect(isAppMessage({ type: 'incremental', on: true })).toBe(true);
        expect(isAppMessage({ type: 'incremental' })).toBe(false);
    });

    it('reject shapes that only have the right type', () => {
        expect(isFrameMessage({ type: 'built', ok: true })).toBe(false);
        expect(isFrameMessage({ type: 'built', ok: true, pages: 1, ms: 1, diagnostics: [{ file: 'a', line: 'x', severity: 'error', message: '' }] })).toBe(false);
        expect(isFrameMessage({ type: 'jump', at: { file: 'a.tex' }, word: null })).toBe(false);
        expect(isFrameMessage({ type: 'selection', lines: { file: 'a', startLine: 5, endLine: 2 }, text: '' })).toBe(false);
        expect(isFrameMessage({ type: 'scale', scale: Number.NaN })).toBe(false);
        expect(isFrameMessage({ type: 'selection-box', rect: { left: 1 } })).toBe(false);
        expect(isFrameMessage({ type: 'type', text: 'a long pasted text' })).toBe(false);
        expect(isFrameMessage({ type: 'action', action: 'comment', lines: { file: 'a', startLine: 1, endLine: 1 }, text: '' })).toBe(false);
        expect(isFrameMessage({ type: 'marks-hover', ids: [1], rect: null, x: 0 })).toBe(false);
        expect(isFrameMessage({ type: 'marks-hover', ids: ['a'], rect: { left: 1, top: 2, right: 3 }, x: 0 })).toBe(false);
        expect(isFrameMessage({ type: 'marks-hover', ids: Array.from({ length: 65 }, (_, i) => `t${i}`), rect: null, x: 0 })).toBe(false);
        expect(isFrameMessage({ type: 'scale', scale: -1 })).toBe(false);
        expect(isFrameMessage({ type: 'presence-hover', index: 1, rect: null })).toBe(false);
        expect(isFrameMessage({ type: 'presence-hover', index: 1.5, rect: { left: 1, top: 2, right: 3, bottom: 4 } })).toBe(false);
        expect(isFrameMessage({ type: 'presence-hover', index: -1, rect: { left: 1, top: 2, right: 3, bottom: 4 } })).toBe(false);
        const ada = { user: 'ada', initial: 'AL', hue: 200, file: 'a.tex', line: 3 };
        expect(isAppMessage({ type: 'presence', presence: [{ ...ada, picture: 'javascript:alert(1)' }] })).toBe(false);
        expect(isAppMessage({ type: 'presence', presence: [{ ...ada, picture: 7 }] })).toBe(false);
        expect(isFrameMessage({ type: 'zoomed', zoom: 1.37 })).toBe(true);
        expect(isFrameMessage({ type: 'zoomed', zoom: 9 })).toBe(false);
        expect(isAppMessage({ type: 'zoom', zoom: 'height' })).toBe(false);
        expect(isAppMessage({ type: 'zoom', zoom: 0.1 })).toBe(false);
        expect(isAppMessage({ type: 'page', page: 0 })).toBe(false);
        expect(isFrameMessage({ type: 'page', page: 1.5 })).toBe(false);
        expect(isFrameMessage({ type: 'zoomed', zoom: Number.NaN })).toBe(false);
        expect(isFrameMessage({ type: 'key', key: 'k', code: 'KeyK', ctrl: 'yes', shift: false, alt: false })).toBe(false);
        expect(isFrameMessage({ type: 'lsp-status', server: 'texlab', status: 'ready' })).toBe(false);
        expect(isAppMessage({ type: 'built' })).toBe(false);
        expect(isAppMessage({ type: 'lsp-stop', server: 'texlab' })).toBe(false);
        expect(isAppMessage({ type: 'root', root: 'a.tex', engine: 'troff' })).toBe(false);
        expect(isAppMessage({ type: 'files', changes: [{ path: 'a', contents: 3 }] })).toBe(false);
        expect(isFrameMessage(null)).toBe(false);
    });

    it('recognise the handshake', () => {
        expect(isHello({ kind: HELLO, version: 1 })).toBe(true);
        expect(isHello({ kind: HELLO })).toBe(false);
    });
});
