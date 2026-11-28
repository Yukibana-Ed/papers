/** How this browser builds the preview of a LaTeX document: `incremental` (the default), each build goes on from where
 *  the last one was still the same (our pdfTeX, which keeps what it needs for that in memory); otherwise every build
 *  starts again, with the engine that keeps nothing between builds. Kept per browser, once the user has chosen. */

const KEY = 'yk-papers.incremental-build';

function load(): boolean {
    try {
        return localStorage.getItem(KEY) !== 'off';
    } catch {
        return true;
    }
}

class BuildSettings {
    incremental = $state(typeof localStorage === 'undefined' ? true : load());

    toggle(): void {
        this.incremental = !this.incremental;
        try {
            localStorage.setItem(KEY, this.incremental ? 'on' : 'off');
        } catch {
            // Storage may be off; the choice then lasts for this page.
        }
    }
}

export const buildSettings = new BuildSettings();
