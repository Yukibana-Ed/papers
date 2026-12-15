/** The messages between the app (papers.yukibana.dev) and the content frame it embeds (user-content-papers.yukibana.run).
 *
 *  The app holds the user's token and the project; the frame compiles, checks and renders user content and never sees
 *  a token. They talk over one MessagePort that the frame hands the app after the app's `hello`, so after the handshake
 *  no message travels through `window.postMessage` and no other window can inject one.
 *
 *  Positions are 1-based lines and columns of a project file, as in the editor. Paths are project-relative with `/`. */

/** A project file's contents: text for sources, bytes for everything else (images, fonts). */
export type FileContents = string | Uint8Array;

/** The engines the frame can run. */
export type Engine = 'pdflatex' | 'xelatex' | 'lualatex' | 'typst';

/** A source position. */
export interface SourcePoint {
    readonly file: string;
    readonly line: number;
    readonly column?: number;
}

/** A range of source lines, `startLine <= endLine`: whole lines, or from `startColumn` on `startLine` to before
 *  `endColumn` on `endLine` when both are given (1-based, as the editor counts). */
export interface SourceLines {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly startColumn?: number;
    readonly endColumn?: number;
}

/** A comment's anchor as the preview should mark it. */
export interface PreviewMark extends SourceLines {
    readonly id: string;
    /** `active` is the comment the user is on; at most one mark is. */
    readonly kind: 'comment' | 'active' | 'suggestion';
}

/** Someone else's cursor, for the dot in the page margin. */
export interface PreviewPresence extends SourcePoint {
    readonly user: string;
    /** Their initials, as on their avatar in the app (an older app sends only the first). */
    readonly initial: string;
    /** The user's hue, 0 to 360, as the app draws their avatar. */
    readonly hue: number;
    /** Their picture, an https address, when they have one: shown over the initials once it loads. */
    readonly picture?: string;
}

/** A problem a build or a language server found in the document. */
export interface Diagnostic {
    readonly file: string;
    readonly line: number;
    /** `info`: notes a build makes that change nothing (an overfull box); hidden unless asked for. */
    readonly severity: 'error' | 'warning' | 'info';
    readonly message: string;
    /** The last line the problem spans, when the reporter knows it (an overfull box in a paragraph). */
    readonly endLine?: number;
    /** For a TeX error: the log's lines after the message (the `l.<n>` context showing where TeX stopped). */
    readonly excerpt?: string;
}

/** A part of the build service the frame could not start: the TeX engine, the Typst compiler, or the TeX Live store.
 *  Not a problem with the document. */
export interface ServiceFailure {
    readonly what: 'tex-engine' | 'typst-compiler' | 'texlive';
    /** What failed, for people: the file and HTTP status when a download failed. */
    readonly detail: string;
}

/** The smallest and the largest scale of the pages: 1 shows a PDF point as a CSS pixel (100%). */
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 8;

/** How large the preview's pages are: `page`, each page whole in the pane; `width`, as wide as the pane; or a scale,
 *  `MIN_SCALE` to `MAX_SCALE`, where 1 shows a PDF point as a CSS pixel (100%). */
export type Zoom = 'page' | 'width' | number;

/** What the app sends the frame. */
export type AppMessage =
    /** The whole project, once, and again when the user switches branch: replaces every file the frame holds. `key`
     *  names the project and branch: the frame keeps its last PDF under it, and shows that at once until it built. */
    | { readonly type: 'project'; readonly files: Readonly<Record<string, FileContents>>; readonly root: string; readonly engine: Engine; readonly key: string }
    /** Files changed, added (`contents` set) or removed (`contents` null) since the last message. */
    | { readonly type: 'files'; readonly changes: readonly { readonly path: string; readonly contents: FileContents | null }[] }
    /** Which file compiles: the frame builds it now and after every later change. */
    | { readonly type: 'root'; readonly root: string; readonly engine: Engine }
    /** Show this source position. `follow`: move only if it is off-screen (the cursor moved); `jump`: always, and flash. */
    | { readonly type: 'reveal'; readonly at: SourcePoint; readonly mode: 'follow' | 'jump' | 'stay' }
    /** The selection made in the source, shown in the preview in place of any selection made there; null when the
     *  source's selection is gone, which clears both. */
    | { readonly type: 'mirror'; readonly lines: SourceLines | null }
    | { readonly type: 'marks'; readonly marks: readonly PreviewMark[] }
    | { readonly type: 'presence'; readonly presence: readonly PreviewPresence[] }
    /** How large the pages are: fitting the pane, or a scale of its own (see `Zoom`). */
    | { readonly type: 'zoom'; readonly zoom: Zoom }
    /** Scroll to the top of page `page` (from 1; past the last, the last). */
    | { readonly type: 'page'; readonly page: number }
    /** Asks for a `centre` reply: the source line in the middle of the view. */
    | { readonly type: 'centre?' }
    | { readonly type: 'theme'; readonly dark: boolean }
    /** Who builds: `browser` (the frame's own engine, the default) or `external` (the user's computer, through the app):
     *  then the frame keeps the files only for display and shows the `output`s it is sent. */
    | { readonly type: 'builder'; readonly builder: 'browser' | 'external' }
    /** Whether the frame's own builds of a LaTeX document go on from where the last build was still the same, or start
     *  again each time, with the engine that keeps nothing between builds (so until this is sent). */
    | { readonly type: 'incremental'; readonly on: boolean }
    /** A build made elsewhere: the PDF, its SyncTeX (gzip as the engine writes it, or plain), and its diagnostics. The
     *  frame renders it as one of its own builds; `ok` false keeps the last good pages. */
    | {
          readonly type: 'output';
          readonly ok: boolean;
          readonly pdf: Uint8Array | null;
          readonly synctex: Uint8Array | null;
          readonly ms: number;
          readonly diagnostics: readonly Diagnostic[];
      }
    /** Starts `server` in the frame (once; later starts are ignored). Its messages then flow as `lsp`. */
    | { readonly type: 'lsp-start'; readonly server: LanguageServer }
    /** Stops `server` (its worker ends); a later `lsp-start` starts a fresh one. */
    | { readonly type: 'lsp-stop'; readonly server: LanguageServer }
    /** A JSON-RPC message for `server`: a request, a notification, or the response to one of the server's requests. */
    | { readonly type: 'lsp'; readonly server: LanguageServer; readonly message: unknown }
    /** Try again after a `service` failure: the frame starts the failed part afresh and builds. */
    | { readonly type: 'retry' }
    /** Print the shown build through the browser's print dialog; nothing when no build is shown. */
    | { readonly type: 'print' }
    /** Asks for the shown build's PDF, to save it as a file; the frame answers with `pdf`. */
    | { readonly type: 'pdf?' }
    /** TeX Live files (paths from its root) the last builds of the project fetched one at a time: the frame fetches
     *  them together before its next first build. */
    | { readonly type: 'ahead'; readonly paths: readonly string[] }
    /** For the frame at `/view`: shows `bytes`, a project file that is not text, as what they are (a PDF's pages, an
     *  image), in place of what it showed; the frame answers with `viewed`. */
    | { readonly type: 'view'; readonly bytes: Uint8Array }
    /** Show the project's Markdown file `file`, rendered, in place of the document (null: the document again). It is
     *  rendered again as it changes; `reveal`, `centre?` and clicks then concern it. */
    | { readonly type: 'markdown'; readonly file: string | null };

/** The language servers the frame can run: tinymist for Typst, ours for LaTeX (packages/latex-lsp). They read user
 *  content, so they run on the content origin; the editor, on the app's, talks to them through the frame. */
export type LanguageServer = 'tinymist' | 'latex';

/** A box in a window's viewport, in CSS pixels. */
export interface ViewportRect {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
}

/** What the frame sends the app. */
export type FrameMessage =
    /** A build finished. `ok` false keeps the last good pages on screen. */
    | {
          readonly type: 'built';
          readonly ok: boolean;
          readonly pages: number;
          readonly ms: number;
          readonly diagnostics: readonly Diagnostic[];
          /** The engine's log (TeX's, the last 256 KB), for "Show log". */
          readonly log?: string;
          /** A Typst build's Typst Universe packages so far, each with its archive's SHA-256, for papers.lock. */
          readonly packages?: readonly { readonly namespace: string; readonly name: string; readonly version: string; readonly sha256: string }[];
          /** The TeX Live files (paths from its root) the frame's engine has fetched one at a time so far, for `ahead`. */
          readonly fetched?: readonly string[];
      }
    /** The engine is loading or running, for the status in the preview's bar. */
    | { readonly type: 'status'; readonly status: 'loading' | 'compiling' | 'idle' }
    /** A part of the build service could not start (`failure`), or works again (`failure` null). While it fails there
     *  are no builds and no `built` messages. */
    | { readonly type: 'service'; readonly failure: ServiceFailure | null }
    /** The user clicked a spot in the preview: go to its source. `word` is the word under the pointer, if any. */
    | { readonly type: 'jump'; readonly at: SourcePoint; readonly word: string | null }
    /** The text selected in the preview changed (`lines` null: nothing is selected there now). The app makes it the
     *  source's selection. */
    | { readonly type: 'selection'; readonly lines: SourceLines | null; readonly text: string }
    /** Where the preview's selection is (the box around its lines, in the frame's viewport pixels) once the pointer has
     *  let go of it, and again as it scrolls; null when nothing is selected or the selection is out of view. The app
     *  puts its comment box under it. */
    | { readonly type: 'selection-box'; readonly rect: ViewportRect | null }
    /** Typed in the preview while text is selected there (a printable key, or "" for Enter): the app moves into its
     *  comment box with it. */
    | { readonly type: 'type'; readonly text: string }
    | { readonly type: 'centre'; readonly at: SourcePoint | null }
    /** The pointer, at `x`, is over the marks of these comments (`ids`, the marks' own ids, smallest mark first), in
     *  the box `rect` (the frame's viewport pixels); or over none (`ids` empty, `rect` null). Sent when that changes. */
    | { readonly type: 'marks-hover'; readonly ids: readonly string[]; readonly rect: ViewportRect | null; readonly x: number }
    /** The pointer is over the picture of the `index`th of the `presence` the app sent last, in the box `rect` (the
     *  frame's viewport pixels); or over none (both null). Sent when that changes. */
    | { readonly type: 'presence-hover'; readonly index: number | null; readonly rect: ViewportRect | null }
    /** Ctrl+click on a web link of the document, or a preview's button for a cited work: open `url` in a new tab. Only
     *  http, https and mailto addresses (`isOpenableUrl`). */
    | { readonly type: 'open'; readonly url: string }
    /** The person zoomed in the frame (a pinch, Ctrl with the wheel): the scale the frame now shows, `MIN_SCALE` to
     *  `MAX_SCALE`. */
    | { readonly type: 'zoomed'; readonly zoom: number }
    /** The answer to `pdf?`: the shown build's PDF, byte for byte, or null when no build is shown. The app only saves
     *  it as a file (a download started inside a cross-origin frame does not work in every browser); it never opens
     *  or reads it. */
    | { readonly type: 'pdf'; readonly pdf: Uint8Array | null }
    /** The scale the pages are shown at, for the zoom readout: a fit's too. */
    | { readonly type: 'scale'; readonly scale: number }
    /** The page that fills most of the view (from 1), sent when that changes. */
    | { readonly type: 'page'; readonly page: number }
    /** The frame wants the app's keyboard shortcut handled (the frame has focus, so the app does not see the key). */
    | { readonly type: 'key'; readonly key: string; readonly code: string; readonly ctrl: boolean; readonly shift: boolean; readonly alt: boolean }
    /** A JSON-RPC message from `server`: a response, a notification, or a request of its own for the editor. */
    | { readonly type: 'lsp'; readonly server: LanguageServer; readonly message: unknown }
    | { readonly type: 'lsp-status'; readonly server: LanguageServer; readonly status: 'starting' | 'ready' | 'failed'; readonly detail?: string }
    /** The answer to `view`: what the file was shown as, or null when it is neither a PDF nor an image the browser
     *  reads (nothing is shown then). */
    | { readonly type: 'viewed'; readonly kind: 'pdf' | 'image' | null };

/** The handshake, over `window.postMessage`: the app sends `hello` to the frame's origin; the frame answers `welcome`
 *  to the app's origin with the port that carries every later message. */
export const HELLO = 'yukibana-papers/hello' as const;
export const WELCOME = 'yukibana-papers/welcome' as const;
export const PROTOCOL_VERSION = 1;

export interface Hello {
    readonly kind: typeof HELLO;
    readonly version: number;
}
export interface Welcome {
    readonly kind: typeof WELCOME;
    readonly version: number;
}

function isRecord(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null;
}

/** Whether `x` is the app's hello (any version: the frame answers only its own). */
export function isHello(x: unknown): x is Hello {
    return isRecord(x) && x['kind'] === HELLO && typeof x['version'] === 'number';
}

/** Whether `x` is the frame's welcome, which carries the port. */
export function isWelcome(x: unknown): x is Welcome {
    return isRecord(x) && x['kind'] === WELCOME && typeof x['version'] === 'number';
}

/** Posted by the frame to the app's origin once its scripts run: a `hello` sent before then (on the iframe's `load`,
 *  which can fire before the frame's code starts) may be lost, so the app answers `ready` with a `hello` too. The frame
 *  also keeps any `hello` that arrived before its code started, so either side may go first. */
export const READY = 'yukibana-papers/ready' as const;

export interface Ready {
    readonly kind: typeof READY;
    readonly version: number;
}

/** Whether `x` is the frame saying it is ready to be greeted. */
export function isReady(x: unknown): x is Ready {
    return isRecord(x) && x['kind'] === READY && typeof x['version'] === 'number';
}

// --- validation ---------------------------------------------------------------------------------------------------------
// Each side checks every field of what it receives: the frame runs user content, so the app treats its messages as
// untrusted; the frame checks the app's messages against version skew. A message that is not exactly one of the shapes
// above is dropped, never half-used.

const isString = (x: unknown): x is string => typeof x === 'string';
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const isLine = (x: unknown): x is number => isNumber(x) && Number.isInteger(x) && x >= 0;
const isPage = (x: unknown): x is number => isLine(x) && x >= 1;

/** Whether the frame renders the project file `path` as Markdown (`markdown`): `.md`, `.markdown` and their rarer
 *  spellings, in any case. */
export function isMarkdownPath(path: string): boolean {
    return /\.(md|markdown|mdown|mkd|mkdn)$/i.test(path);
}

/** Whether `x` is a `Zoom`. */
export function isZoom(x: unknown): x is Zoom {
    return x === 'page' || x === 'width' || (isNumber(x) && x >= MIN_SCALE && x <= MAX_SCALE);
}
const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array;
const isContents = (x: unknown): x is FileContents => isString(x) || isBytes(x);

/** Whether `x` is one of `values`. */
function oneOf(x: unknown, ...values: readonly string[]): boolean {
    return isString(x) && values.includes(x);
}

/** Whether `x` is an array whose every item passes `item`. */
function arrayOf(x: unknown, item: (y: unknown) => boolean): boolean {
    return Array.isArray(x) && x.every(item);
}

function isViewportRect(x: unknown): x is ViewportRect {
    return isRecord(x) && isNumber(x['left']) && isNumber(x['top']) && isNumber(x['right']) && isNumber(x['bottom']);
}
function isPoint(x: unknown): x is SourcePoint {
    return isRecord(x) && isString(x['file']) && isLine(x['line']) && (x['column'] === undefined || isLine(x['column']));
}
function isLines(x: unknown): x is SourceLines {
    return (
        isRecord(x) &&
        isString(x['file']) &&
        isLine(x['startLine']) &&
        isLine(x['endLine']) &&
        x['startLine'] <= x['endLine'] &&
        (x['startColumn'] === undefined || isLine(x['startColumn'])) &&
        (x['endColumn'] === undefined || isLine(x['endColumn']))
    );
}
function isDiagnostic(x: unknown): boolean {
    return (
        isRecord(x) &&
        isString(x['file']) &&
        isLine(x['line']) &&
        oneOf(x['severity'], 'error', 'warning', 'info') &&
        isString(x['message']) &&
        (x['endLine'] === undefined || isLine(x['endLine'])) &&
        (x['excerpt'] === undefined || isString(x['excerpt']))
    );
}
function isServiceFailure(x: unknown): boolean {
    return isRecord(x) && oneOf(x['what'], 'tex-engine', 'typst-compiler', 'texlive') && isString(x['detail']);
}
function isMark(x: unknown): boolean {
    return isLines(x) && isString(Reflect.get(x, 'id')) && oneOf(Reflect.get(x, 'kind'), 'comment', 'active', 'suggestion');
}
function isPresence(x: unknown): boolean {
    if (!isPoint(x)) return false;
    const picture: unknown = Reflect.get(x, 'picture');
    const isPicture = picture === undefined || (isString(picture) && picture.length <= 2048 && picture.startsWith('https://'));
    return isString(Reflect.get(x, 'user')) && isString(Reflect.get(x, 'initial')) && isNumber(Reflect.get(x, 'hue')) && isPicture;
}
function isPackage(x: unknown): boolean {
    return isRecord(x) && isString(x['namespace']) && isString(x['name']) && isString(x['version']) && isString(x['sha256']);
}
function isChange(x: unknown): boolean {
    return isRecord(x) && isString(x['path']) && (x['contents'] === null || isContents(x['contents']));
}

/** Whether the fields of `x` (whose `type` is a string) match the app message of that type. */
function appFieldsMatch(x: Record<string, unknown>): boolean {
    switch (x['type']) {
        case 'project':
            return (
                isRecord(x['files']) &&
                Object.values(x['files']).every(isContents) &&
                isString(x['root']) &&
                oneOf(x['engine'], 'pdflatex', 'xelatex', 'lualatex', 'typst') &&
                isString(x['key'])
            );
        case 'files':
            return arrayOf(x['changes'], isChange);
        case 'root':
            return isString(x['root']) && oneOf(x['engine'], 'pdflatex', 'xelatex', 'lualatex', 'typst');
        case 'reveal':
            return isPoint(x['at']) && oneOf(x['mode'], 'follow', 'jump', 'stay');
        case 'mirror':
            return x['lines'] === null || isLines(x['lines']);
        case 'marks':
            return arrayOf(x['marks'], isMark);
        case 'presence':
            return arrayOf(x['presence'], isPresence);
        case 'zoom':
            return isZoom(x['zoom']);
        case 'page':
            return isPage(x['page']);
        case 'centre?':
            return true;
        case 'theme':
            return isBool(x['dark']);
        case 'builder':
            return oneOf(x['builder'], 'browser', 'external');
        case 'incremental':
            return isBool(x['on']);
        case 'output':
            return (
                isBool(x['ok']) &&
                (x['pdf'] === null || isBytes(x['pdf'])) &&
                (x['synctex'] === null || isBytes(x['synctex'])) &&
                isNumber(x['ms']) &&
                arrayOf(x['diagnostics'], isDiagnostic)
            );
        case 'lsp-start':
        case 'lsp-stop':
            return oneOf(x['server'], 'tinymist', 'latex');
        case 'lsp':
            return oneOf(x['server'], 'tinymist', 'latex') && 'message' in x;
        case 'retry':
        case 'print':
            return true;
        case 'pdf?':
            return true;
        case 'view':
            return isBytes(x['bytes']);
        case 'ahead':
            return arrayOf(x['paths'], isString);
        case 'markdown':
            return x['file'] === null || isString(x['file']);
        default:
            return false;
    }
}

/** Whether the fields of `x` (whose `type` is a string) match the frame message of that type. */
function frameFieldsMatch(x: Record<string, unknown>): boolean {
    switch (x['type']) {
        case 'built':
            return (
                isBool(x['ok']) &&
                isLine(x['pages']) &&
                isNumber(x['ms']) &&
                arrayOf(x['diagnostics'], isDiagnostic) &&
                (x['packages'] === undefined || arrayOf(x['packages'], isPackage)) &&
                (x['log'] === undefined || isString(x['log'])) &&
                (x['fetched'] === undefined || arrayOf(x['fetched'], isString))
            );
        case 'service':
            return x['failure'] === null || isServiceFailure(x['failure']);
        case 'status':
            return oneOf(x['status'], 'loading', 'compiling', 'idle');
        case 'jump':
            return isPoint(x['at']) && (x['word'] === null || isString(x['word']));
        case 'selection':
            return (x['lines'] === null || isLines(x['lines'])) && isString(x['text']);
        case 'selection-box':
            return x['rect'] === null || isViewportRect(x['rect']);
        case 'type':
            return isString(x['text']) && x['text'].length <= 8;
        case 'centre':
            return x['at'] === null || isPoint(x['at']);
        case 'marks-hover': {
            const ids = x['ids'];
            const rect = x['rect'];
            return Array.isArray(ids) && ids.length <= 64 && ids.every(isString) && (rect === null || isViewportRect(rect)) && isNumber(x['x']);
        }
        case 'presence-hover': {
            const index = x['index'];
            const rect = x['rect'];
            return (index === null && rect === null) || (isNumber(index) && Number.isInteger(index) && index >= 0 && isViewportRect(rect));
        }
        case 'open':
            return isString(x['url']) && isOpenableUrl(x['url']);
        case 'pdf':
            return x['pdf'] === null || isBytes(x['pdf']);
        case 'viewed':
            return x['kind'] === null || oneOf(x['kind'], 'pdf', 'image');
        case 'scale':
            return isNumber(x['scale']) && x['scale'] > 0;
        case 'zoomed':
            return isNumber(x['zoom']) && x['zoom'] >= MIN_SCALE && x['zoom'] <= MAX_SCALE;
        case 'page':
            return isPage(x['page']);
        case 'key':
            return isString(x['key']) && isString(x['code']) && isBool(x['ctrl']) && isBool(x['shift']) && isBool(x['alt']);
        case 'lsp':
            return oneOf(x['server'], 'tinymist', 'latex') && 'message' in x;
        case 'lsp-status':
            return oneOf(x['server'], 'tinymist', 'latex') && oneOf(x['status'], 'starting', 'ready', 'failed') && (x['detail'] === undefined || isString(x['detail']));
        default:
            return false;
    }
}

/** Whether `url` is an address a document's link may open in a new tab: http, https or mailto, at most 4096
 *  characters. */
export function isOpenableUrl(url: string): boolean {
    if (url.length > 4096 || !URL.canParse(url)) return false;
    const p = new URL(url).protocol;
    return p === 'https:' || p === 'http:' || p === 'mailto:';
}

/** Whether `x` is exactly one of `AppMessage`'s shapes: every field is checked, not only `type`. */
export function isAppMessage(x: unknown): x is AppMessage {
    return isRecord(x) && isString(x['type']) && appFieldsMatch(x);
}

/** Whether `x` is exactly one of `FrameMessage`'s shapes: every field is checked, not only `type`. The frame runs user
 *  content, so a message that is not exactly right is dropped; and the app still uses the fields only as data (a path
 *  is only ever looked up, never used to build a URL or HTML). */
export function isFrameMessage(x: unknown): x is FrameMessage {
    return isRecord(x) && isString(x['type']) && frameFieldsMatch(x);
}
