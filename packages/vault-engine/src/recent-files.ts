// The files opened last (`app.workspace.recentFileTracker`): the quick switcher lists them, and plugins ask for them by
// kind.
import { IMAGE_EXTENSIONS } from './util.ts';
import type { TAbstractFile, TFile } from './vault.ts';

/** Which files getRecentFiles gives. */
export interface RecentFileOptions {
    showMarkdown: boolean;
    showCanvas: boolean;
    showImages: boolean;
    /** Files that are neither notes, canvases nor images. */
    showNonImageAttachments: boolean;
    maxCount: number;
}

/** How many files are remembered. */
const REMEMBERED = 50;

/** The paths of the files opened last, newest first. They follow renames; a deleted file's path stays until it falls off the end. */
export class RecentFileTracker {
    paths: string[] = [];

    /** Puts `file` first. */
    onOpen(file: TFile): void {
        this.paths = [file.path, ...this.paths.filter(p => p !== file.path)].slice(0, REMEMBERED);
    }

    onRename(file: TAbstractFile, oldPath: string): void {
        this.paths = this.paths.map(p => (p === oldPath ? file.path : p));
    }

    /** The paths of at most `maxCount` files of the kinds asked for, newest first. */
    getRecentFiles(options: RecentFileOptions): string[] {
        return this.paths
            .filter(path => {
                const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
                if (extension === 'md') return options.showMarkdown;
                if (extension === 'canvas') return options.showCanvas;
                return IMAGE_EXTENSIONS.has(extension) ? options.showImages : options.showNonImageAttachments;
            })
            .slice(0, options.maxCount);
    }
}
