// Icons: Obsidian names Lucide icons as `lucide-<name>` (and accepts the bare name); plugins add their own with addIcon.

import { icons } from 'lucide';

const custom = new Map<string, string>();

function kebab(name: string): string {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
        .replace(/([a-zA-Z])([0-9])/g, '$1-$2')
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
    const name = id.startsWith('lucide-') ? id.slice(7) : id;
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

/** Obsidian's TooltipOptions. */
export interface TooltipOptions {
    placement?: 'bottom' | 'right' | 'left' | 'top';
    classes?: string[];
    gap?: number;
    delay?: number;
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
