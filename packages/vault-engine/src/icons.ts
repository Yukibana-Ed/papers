// Icons: Obsidian names Lucide icons as `lucide-<name>` (and accepts the bare name); plugins add their own with addIcon.

import { icons } from 'lucide';

import type { TooltipOptions } from 'obsidian';
export type { TooltipOptions } from 'obsidian';

const custom = new Map<string, string>();

/** Lucide's own name for an icon it exports as `name`: `arrow-down-a-z` for ArrowDownAZ, `grid-2x2` for Grid2x2. */
export function kebab(name: string): string {
    return name
        .replace(/(?<=[a-zA-Z0-9])(?=[A-Z])|(?<=[a-zA-Z])(?=[0-9])|(?<=(?:Down|Up)[0-9])(?=[0-9])/g, '-')
        .replace(/(\d)x-(\d)/, '$1x$2')
        .toLowerCase();
}

let lucideByName: Map<string, [string, Record<string, string | number | undefined>][]> | undefined;

function lucide(): Map<string, [string, Record<string, string | number | undefined>][]> {
    if (!lucideByName) {
        lucideByName = new Map();
        for (const [name, node] of Object.entries(icons)) {
            lucideByName.set(kebab(name), node);
            lucideByName.set(name.toLowerCase(), node);
        }
    }
    return lucideByName;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Obsidian's icon names from before Lucide, which plugins still pass, and the Lucide icon each stands for now. */
const LEGACY: Record<string, string> = {
    dice: 'dices',
    gear: 'settings',
    document: 'file',
    documents: 'files',
    hashtag: 'hash',
    checkmark: 'check',
    enter: 'corner-down-left',
    sync: 'refresh-cw',
    cross: 'x',
    'cross-in-box': 'square-x',
    'popup-open': 'external-link',
    'bullet-list': 'list',
    'pdf-file': 'file-text',
    'image-file': 'image',
    'audio-file': 'file-audio',
    'vertical-three-dots': 'ellipsis-vertical',
    'three-horizontal-bars': 'menu',
    'up-chevron-glyph': 'chevron-up',
    'down-chevron-glyph': 'chevron-down',
    'left-chevron-glyph': 'chevron-left',
    'right-chevron-glyph': 'chevron-right',
    'left-arrow': 'arrow-left',
    'right-arrow': 'arrow-right',
    'up-arrow-with-tail': 'arrow-up',
    'down-arrow-with-tail': 'arrow-down',
    'left-arrow-with-tail': 'arrow-left',
    'right-arrow-with-tail': 'arrow-right',
    'plus-with-circle': 'circle-plus',
    'minus-with-circle': 'circle-minus',
    'calendar-with-checkmark': 'calendar-check',
    help: 'circle-help',
    'lines-of-text': 'align-left',
    reset: 'rotate-ccw',
    switch: 'repeat',
    'go-to-file': 'file-symlink',
    'paper-plane': 'send',
    'stacked-levels': 'layers',
    'magnifying-glass': 'search',
    'restore-file-glyph': 'archive-restore',
    install: 'download',
    'uppercase-lowercase-a': 'case-sensitive',
    'broken-link': 'unlink',
    'links-coming-in': 'log-in',
    'links-going-out': 'log-out',
    'any-key': 'keyboard',
    'create-new': 'square-pen',
    'pane-layout': 'layout',
    'percent-sign-glyph': 'percent',
    'star-list': 'list-checks',
    'logo-crystal': 'gem',
    microphone: 'mic',
    'microphone-filled': 'mic',
    'open-vault': 'vault',
    'sheets-in-box': 'archive',
    'note-glyph': 'file-text',
    'bracket-glyph': 'brackets',
    'heading-glyph': 'heading',
    'bold-glyph': 'bold',
    'italic-glyph': 'italic',
    'strikethrough-glyph': 'strikethrough',
    'code-glyph': 'code',
    'quote-glyph': 'quote',
    'link-glyph': 'link',
    'image-glyph': 'image',
    'number-list-glyph': 'list-ordered',
    'bullet-list-glyph': 'list',
    'checkbox-glyph': 'square-check',
    'highlight-glyph': 'highlighter',
    sweep: 'brush-cleaning',
    'dot-network': 'git-fork',
    'filled-pin': 'pin',
};

/** The SVG of icon `id` (`lucide-x`, `x`, or one added with addIcon), or null. */
export function getIcon(id: string): SVGSVGElement | null {
    const own = custom.get(id);
    if (own !== undefined) {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('xmlns', SVG_NS);
        svg.setAttribute('viewBox', '0 0 100 100');
        svg.setAttribute('class', `svg-icon ${id}`);
        svg.setAttribute('width', '24');
        svg.setAttribute('height', '24');
        svg.innerHTML = own;
        return svg;
    }
    const bare = id.startsWith('lucide-') ? id.slice(7) : id;
    const name = LEGACY[bare] ?? bare;
    const node = lucide().get(name);
    if (!node) return null;
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs: Record<string, string> = {
        xmlns: SVG_NS,
        width: '24',
        height: '24',
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        class: `svg-icon lucide-${name}`,
    };
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
    for (const [tag, a] of node) {
        const child = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(a)) if (v !== undefined) child.setAttribute(k, String(v));
        svg.appendChild(child);
    }
    return svg;
}

/** Replaces the contents of `parent` with icon `iconId`; an unknown id leaves it empty. */
export function setIcon(parent: HTMLElement, iconId: string): void {
    parent.replaceChildren();
    const svg = getIcon(iconId);
    if (svg) parent.appendChild(svg);
}

/** Adds icon `iconId` from SVG content drawn in a 0 0 100 100 box. */
export function addIcon(iconId: string, svgContent: string): void {
    custom.set(iconId, svgContent);
}

/** Removes an icon added with addIcon. */
export function removeIcon(iconId: string): void {
    custom.delete(iconId);
}

/** Every icon id. */
export function getIconIds(): string[] {
    return [...[...lucide().keys()].filter(k => k.includes('-') || !/[A-Z]/.test(k)).map(k => `lucide-${k}`), ...custom.keys()];
}

/** Gives `el` a tooltip, which Obsidian keeps in `aria-label`. */
export function setTooltip(el: HTMLElement, tooltip: string, options?: TooltipOptions): void {
    if (tooltip) el.setAttribute('aria-label', tooltip);
    else el.removeAttribute('aria-label');
    if (options?.placement) el.setAttribute('data-tooltip-position', options.placement);
    el.setAttribute('title', tooltip);
}

/** Shows a tooltip for `el` now (Obsidian's displayTooltip); the engine uses the browser's title tooltip. */
export function displayTooltip(el: HTMLElement, tooltip: string, options?: TooltipOptions): void {
    setTooltip(el, tooltip, options);
}
