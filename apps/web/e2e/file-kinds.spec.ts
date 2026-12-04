import { expect, test } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { makeRepo, signedInToFake } from './signed-in.ts';

/** A `width` by `height` PNG of a diagonal gradient. */
function png(width: number, height: number): Buffer {
    const crcTable = Array.from({ length: 256 }, (_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        return c >>> 0;
    });
    const crc = (b: Buffer): number => {
        let c = 0xffffffff;
        for (const x of b) c = (crcTable[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type), data]);
        const sum = Buffer.alloc(4);
        sum.writeUInt32BE(crc(body));
        return Buffer.concat([len, body, sum]);
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width, 0);
    head.writeUInt32BE(height, 4);
    head.set([8, 2, 0, 0, 0], 8);
    const rows = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) rows.set([Math.round((255 * x) / width), Math.round((255 * y) / height), 200], y * (width * 3 + 1) + 1 + x * 3);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** A one-page PDF that says `text`, with the binary comment line real PDFs have. */
function pdf(text: string): Buffer {
    const content = `BT /F1 36 Tf 72 700 Td (${text}) Tj ET 0.2 0.4 0.8 rg 72 560 300 80 re f`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
    const offsets: number[] = [];
    objects.forEach((o, i) => {
        offsets.push(Buffer.byteLength(out, 'latin1'));
        out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
}

const b64 = (b: Buffer): string => `base64:${b.toString('base64')}`;

/** A repository whose document is deep in a folder, with files of kinds no list names: each opens as what its bytes
 *  are, and the image the document names is read for the build without being opened. */
test('every file of a repository opens as what it is: text in the editor, images and PDFs in a view', async ({ page }, info) => {
    const repo = `ada/kinds-${Math.random().toString(36).slice(2, 10)}`;
    await makeRepo(repo, {
        'paper/main.tex': '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nHello from the repository.\n\\includegraphics{fig/plot}\n\\end{document}\n',
        'paper/fig/plot.png': b64(png(64, 48)),
        'tools/solver.rs': 'fn main() {\n    println!("solved");\n}\n',
        'notes/scan.png': b64(png(320, 200)),
        'handouts/week1.pdf': b64(pdf('Week 1 handout')),
        'data/blob.bin': b64(Buffer.from([0, 1, 2, 3, 255, 254, 0, 7])),
    });
    await signedInToFake(page, 'ada');
    await page.goto(`/p/${repo}`);
    await expect(page.locator('.monaco-editor .view-lines')).toContainText('Hello from the repository.', { timeout: 30_000 });
    await page.keyboard.press('Control+Shift+E');
    await expect(page.locator('.filelist')).toBeVisible();
    // Nothing is marked as left out: every file is there to open.
    await expect(page.locator('.filelist .is-unread')).toHaveCount(0);
    // The image the document names was read for the build; the files nothing names were not read.
    const held = (): Promise<string[]> =>
        page.evaluate(() => {
            const s = (Reflect.get(window, '__papersTest') as { session: { assets: Record<string, unknown>; files: Record<string, string> } }).session;
            return [...Object.keys(s.files), ...Object.keys(s.assets)].toSorted();
        });
    await expect.poll(held).toEqual(['paper/fig/plot.png', 'paper/main.tex']);

    // Text whatever its name: a Rust file opens in the editor.
    await page.locator('.filelist .row-btn', { hasText: 'solver.rs' }).click();
    await expect(page.locator('.monaco-editor .view-lines')).toContainText('println!("solved");');
    await page.screenshot({ path: info.outputPath('1-rust.png') });

    // An image opens in a view, drawn by the content frame.
    await page.locator('.filelist .row-btn', { hasText: 'scan.png' }).click();
    const view = page.frameLocator('.fv-frame');
    await expect(view.locator('.fv-image img')).toBeVisible();
    await expect(page.locator('.fv-frame')).toHaveClass(/is-shown/);
    await page.screenshot({ path: info.outputPath('2-image.png') });

    // A PDF opens as its pages.
    await page.locator('.filelist .row-btn', { hasText: 'week1.pdf' }).click();
    await expect(page.frameLocator('.fv-frame').locator('.pv-page canvas').first()).toBeVisible();
    await expect(page.frameLocator('.fv-frame').locator('.textLayer')).toContainText('Week 1 handout');
    await page.screenshot({ path: info.outputPath('3-pdf.png') });

    // Anything else: its name, size and Download.
    await page.locator('.filelist .row-btn', { hasText: 'blob.bin' }).click();
    await expect(page.locator('.fv-file')).toContainText('blob.bin');
    await expect(page.locator('.fv-file').getByRole('button', { name: 'Download' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('4-other.png') });

    // Back to text: the view goes.
    await page.locator('.filelist .row-btn', { hasText: 'main.tex' }).click();
    await expect(page.locator('.file-view')).toHaveCount(0);
});

/** A file no source names plainly (a path a macro builds) is read when the build looks for it, and the build goes on. */
test('a file the build looks for is read then, and the document builds', async ({ page }) => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the real TeX engine (E2E_ENGINE=1)');
    const repo = `ada/missing-${Math.random().toString(36).slice(2, 10)}`;
    await makeRepo(repo, {
        'paper/main.tex': '\\documentclass{article}\n\\newcommand\\piece[1]{\\input{parts/#1}}\n\\begin{document}\nHello.\n\\piece{body}\n\\end{document}\n',
        'paper/parts/body.tex': 'Body from a macro path.\n',
    });
    await signedInToFake(page, 'ada');
    await page.goto(`/p/${repo}`);
    await expect(page.frameLocator('.pv-frame').locator('.textLayer').first()).toContainText('Body from a macro path.', { timeout: 120_000 });
    await expect(page.locator('.pv-count.sev-error')).toHaveCount(0);
});
