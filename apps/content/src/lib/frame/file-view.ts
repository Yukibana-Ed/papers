import type { AppMessage } from '@yukibana/papers-frame-protocol';
import { Bridge } from './bridge.ts';
import { Viewer } from './viewer.ts';

/** Whether `bytes` start as a PDF file does. */
function isPdf(bytes: Uint8Array): boolean {
    return new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).includes('%PDF-');
}

/** The frame at `/view`: shows one project file that is not text, as the app sends it (`view`): a PDF's pages in the
 *  preview's viewer, or an image as the browser reads it. What it is comes from its bytes, never its name. */
export class FileView {
    readonly #bridge: Bridge;
    readonly #pages: HTMLElement;
    readonly #image: HTMLImageElement;
    #viewer: Viewer | null = null;
    #url = '';
    /** The `view` being shown: a later one replaces it, and the answer to an earlier one is dropped. */
    #shown = 0;

    /** Precondition: `pages` is an empty element that scrolls; `image` an image element beside it; `appOrigin` the
     *  app's origin. */
    constructor(pages: HTMLElement, image: HTMLImageElement, appOrigin: string) {
        this.#pages = pages;
        this.#image = image;
        this.#bridge = new Bridge(
            appOrigin,
            m => this.#handle(m),
            () => {},
        );
    }

    #handle(m: AppMessage): void {
        if (m.type === 'theme') document.documentElement.dataset['theme'] = m.dark ? 'dark' : 'light';
        else if (m.type === 'zoom') this.#viewer?.setZoom(m.zoom);
        else if (m.type === 'view') void this.#show(m.bytes);
    }

    async #show(bytes: Uint8Array): Promise<void> {
        const n = ++this.#shown;
        this.#clear();
        if (isPdf(bytes)) {
            this.#pages.hidden = false;
            this.#viewer ??= new Viewer(this.#pages, {
                scale: () => {},
                zoomed: zoom => this.#viewer?.setZoom(zoom),
                page: () => {},
                jump: () => {},
                selection: () => {},
                selectionBox: () => {},
                marksHover: () => {},
                presenceHover: () => {},
                open: url => this.#bridge.send({ type: 'open', url }),
            });
            try {
                await this.#viewer.show(bytes, null);
                if (n === this.#shown) this.#bridge.send({ type: 'viewed', kind: 'pdf' });
            } catch {
                if (n === this.#shown) this.#bridge.send({ type: 'viewed', kind: null });
            }
            return;
        }
        this.#url = URL.createObjectURL(new Blob([bytes.slice()]));
        this.#image.src = this.#url;
        try {
            await this.#image.decode();
            if (n !== this.#shown) return;
            this.#image.hidden = false;
            this.#bridge.send({ type: 'viewed', kind: 'image' });
        } catch {
            if (n === this.#shown) this.#bridge.send({ type: 'viewed', kind: null });
        }
    }

    #clear(): void {
        this.#pages.hidden = true;
        this.#image.hidden = true;
        this.#image.removeAttribute('src');
        if (this.#url !== '') URL.revokeObjectURL(this.#url);
        this.#url = '';
    }

    dispose(): void {
        this.#clear();
        this.#viewer?.dispose();
        this.#bridge.dispose();
    }
}
