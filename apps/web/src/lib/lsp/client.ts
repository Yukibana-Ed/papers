import type { editor as Editor, IDisposable, IRange, languages, Position } from 'monaco-editor/editor/editor.api';
import { PROJECT_ROOT_URI, monaco } from '#lib/editor/monaco.ts';
import type { Reported } from '#lib/problems/model.ts';

/** A JSON-RPC message, as LSP frames them. */
interface Rpc {
    readonly jsonrpc?: '2.0';
    readonly id?: number | string;
    readonly method?: string;
    readonly params?: unknown;
    readonly result?: unknown;
    readonly error?: { readonly code: number; readonly message: string };
}

interface LspPosition {
    line: number;
    character: number;
}
interface LspRange {
    start: LspPosition;
    end: LspPosition;
}
interface LspDiagnostic {
    range: LspRange;
    severity?: number;
    message: string;
    source?: string;
}
interface LspCompletionItem {
    label: string | { label: string };
    labelDetails?: { detail?: string; description?: string };
    kind?: number;
    detail?: string;
    documentation?: string | { value: string };
    insertText?: string;
    insertTextFormat?: number;
    textEdit?: { range?: LspRange; insert?: LspRange; newText: string };
    sortText?: string;
    filterText?: string;
    command?: { title: string; command: string };
}
interface LspHover {
    contents: string | { value: string } | (string | { value: string })[];
    range?: LspRange;
}
interface LspLocation {
    uri?: string;
    targetUri?: string;
    range?: LspRange;
    targetSelectionRange?: LspRange;
}
interface LspLink {
    range: LspRange;
    target?: string;
}
interface LspHighlight {
    range: LspRange;
    kind?: number;
}
interface LspFoldingRange {
    startLine: number;
    endLine: number;
    kind?: string;
}
interface LspCodeAction {
    title: string;
    kind?: string;
    isPreferred?: boolean;
    diagnostics?: LspDiagnostic[];
    edit?: { changes?: Record<string, { range: LspRange; newText: string }[]> };
}
interface LspSymbol {
    name: string;
    kind: number;
    range?: LspRange;
    selectionRange?: LspRange;
    location?: { uri: string; range: LspRange };
    children?: LspSymbol[];
}

const toLsp = (p: Position): LspPosition => ({ line: p.lineNumber - 1, character: p.column - 1 });
const toRange = (r: LspRange): { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } => ({
    startLineNumber: r.start.line + 1,
    startColumn: r.start.character + 1,
    endLineNumber: r.end.line + 1,
    endColumn: r.end.character + 1,
});
/** Monaco's completion kind for an LSP one (the two enumerations order the kinds differently). */
function completionKind(kind: number | undefined): languages.CompletionItemKind {
    const K = monaco.languages.CompletionItemKind;
    const byLsp = [
        K.Text,
        K.Text,
        K.Method,
        K.Function,
        K.Constructor,
        K.Field,
        K.Variable,
        K.Class,
        K.Interface,
        K.Module,
        K.Property,
        K.Unit,
        K.Value,
        K.Enum,
        K.Keyword,
        K.Snippet,
        K.Color,
        K.File,
        K.Reference,
        K.Folder,
        K.EnumMember,
        K.Constant,
        K.Struct,
        K.Event,
        K.Operator,
        K.TypeParameter,
    ];
    return byLsp[kind ?? 1] ?? K.Text;
}

/** Monaco's symbol kind for an LSP one: the same order, counted from 0 instead of 1. */
function symbolKind(kind: number): languages.SymbolKind {
    const K = monaco.languages.SymbolKind;
    const all = [
        K.File,
        K.Module,
        K.Namespace,
        K.Package,
        K.Class,
        K.Method,
        K.Property,
        K.Field,
        K.Constructor,
        K.Enum,
        K.Interface,
        K.Function,
        K.Variable,
        K.Constant,
        K.String,
        K.Number,
        K.Boolean,
        K.Array,
        K.Object,
        K.Key,
        K.Null,
        K.EnumMember,
        K.Struct,
        K.Event,
        K.Operator,
        K.TypeParameter,
    ];
    return all[kind - 1] ?? K.Variable;
}

/** LSP's error code for a request about a document that changed before the server came to it. */
const CONTENT_MODIFIED = -32801;

/** An error the server answered with. */
class RpcError extends Error {
    constructor(
        message: string,
        readonly code: number,
    ) {
        super(message);
    }
}

/** No code actions. */
const NO_ACTIONS: languages.CodeActionList = { actions: [], dispose: () => {} };

const text = (c: string | { value: string } | undefined): string => (c === undefined ? '' : typeof c === 'string' ? c : c.value);

/** What the editor can take from a language server. */
export type Feature = 'completion' | 'hover' | 'definition' | 'documentSymbol' | 'references' | 'documentHighlight' | 'documentLink' | 'foldingRange' | 'codeAction';

/** What differs between language servers: what they are started with, the requests of their own they make, the
 *  diagnostics the editor leaves out (ones that are the compiler's business, not the editor's), the features the editor
 *  takes from them (completion, hover, definition and document symbols unless said), and the characters that open
 *  completion (the server's own unless said). */
export interface ServerProfile {
    readonly initializationOptions?: unknown;
    readonly requests?: Readonly<Record<string, (params: unknown, client: LanguageClient) => unknown>>;
    readonly ignoreDiagnostic?: (message: string) => boolean;
    readonly features?: readonly Feature[];
    readonly triggerCharacters?: readonly string[];
}

const FEATURES: readonly Feature[] = ['completion', 'hover', 'definition', 'documentSymbol'];

/** Our LaTeX server (packages/latex-lsp, in the content frame): everything it answers but rename, which the editor
 *  does itself (it refuses one while suggesting or without write access). It reports only a citation key that is in no
 *  database, and its quick fixes are for the problems under the cursor, the build's among them. */
export const LATEX_PROFILE: ServerProfile = {
    features: ['completion', 'hover', 'definition', 'documentSymbol', 'references', 'documentHighlight', 'documentLink', 'foldingRange', 'codeAction'],
};

/** The document link of `links` at `p`, if any. */
function linkAt(links: readonly LspLink[], p: LspPosition): LspLink | undefined {
    const before = (a: LspPosition, b: LspPosition): boolean => a.line < b.line || (a.line === b.line && a.character <= b.character);
    return links.find(l => l.target !== undefined && before(l.range.start, p) && before(p, l.range.end));
}

/** How long the server may take to answer `initialize`, and any other request. */
export const INITIALIZE_TIMEOUT_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 10_000;

/** Where a language server stands, as the editor shows it: starting, ready, or unavailable with why. */
export type ServerStatus = { readonly status: 'starting' } | { readonly status: 'ready' } | { readonly status: 'unavailable'; readonly detail: string };

/** A language server in the content frame, from the editor's side: JSON-RPC over `send`/`receive`, the project's models
 *  of `languages` kept open on the server (incremental changes), its diagnostics as markers, and the profile's features
 *  in Monaco. Go to definition where the server knows none leads to the document link there, if any.
 *
 *  It never leaves the editor waiting: `initialize` and every request time out, and while the server is not ready (still
 *  starting, or unavailable) completion, hover and the rest answer at once with nothing, so Monaco shows no "Loading...".
 *  The server reads only what the editor opens on it: the frame gives it no other access to the project. */
export class LanguageClient {
    private seq = 0;
    private readonly waiting = new Map<number | string, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();
    private readonly disposables: IDisposable[] = [];
    private readonly versions = new Map<string, number>();
    private ready: Promise<void>;
    private state: ServerStatus = { status: 'starting' };
    /** The server's completion trigger characters, from its answer to `initialize`. */
    private triggers: readonly string[] = [];
    /** The server's own items behind Monaco's, for `completionItem/resolve`. */
    private readonly lspItems = new WeakMap<languages.CompletionItem, LspCompletionItem>();

    /** Precondition: `send` delivers to the server, and the server's messages are passed to `receive`. `onStatus` hears
     *  every change of the server's status. */
    constructor(
        private readonly languages: readonly string[],
        private readonly owner: string,
        private readonly send: (message: Rpc) => void,
        private readonly profile: ServerProfile = {},
        private readonly onStatus: (s: ServerStatus) => void = () => {},
        /** Receives each file's diagnostics as well, for the Problems panel: (project path, its problems). */
        private readonly onDiagnostics?: (file: string, items: readonly Reported[]) => void,
    ) {
        this.ready = this.initialize().then(
            () => this.setStatus({ status: 'ready' }),
            (e: unknown) => this.fail(e instanceof Error ? e.message : String(e)),
        );
    }

    /** The server's status now. */
    get status(): ServerStatus {
        return this.state;
    }

    private setStatus(s: ServerStatus): void {
        if (this.state.status === 'unavailable') return;
        this.state = s;
        this.onStatus(s);
    }

    /** Marks the server unavailable (it crashed, its files are missing, the frame cannot be reached): every pending and
     *  later request answers at once. */
    fail(detail: string): void {
        if (this.state.status === 'unavailable') return;
        this.state = { status: 'unavailable', detail };
        this.onStatus(this.state);
        for (const w of this.waiting.values()) w.reject(new Error(detail));
        this.waiting.clear();
    }

    /** Handles one message from the server. */
    receive(m: Rpc): void {
        if (m.method !== undefined && m.id !== undefined) return this.serverRequest(m);
        if (m.method !== undefined) return this.notification(m.method, m.params);
        if (m.id === undefined) return;
        const w = this.waiting.get(m.id);
        if (!w) return;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new RpcError(m.error.message, m.error.code));
        else w.resolve(m.result);
    }

    /** Sends a request, once the server is initialized (`initialize` itself goes at once), and resolves with its
     *  result. */
    async request<T>(method: string, params: unknown): Promise<T> {
        if (method !== 'initialize') await this.ready;
        if (this.state.status === 'unavailable') throw new Error(this.state.detail);
        return this.send1<T>(method, params, method === 'initialize' ? INITIALIZE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    }

    private send1<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
        const id = `c${++this.seq}`;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiting.delete(id);
                reject(new Error(`no answer to ${method} in ${Math.round(timeoutMs / 1000)} s`));
            }, timeoutMs);
            const done = (): void => clearTimeout(timer);
            this.waiting.set(id, {
                resolve: (r: unknown) => {
                    done();
                    resolve(r as T);
                },
                reject: (e: Error) => {
                    done();
                    reject(e);
                },
            });
            this.send({ jsonrpc: '2.0', id, method, params });
        });
    }

    /** `ask()`'s answer when the server is ready and answers in time; `none` at once otherwise. */
    private async answer<T>(none: T, ask: () => Promise<T>): Promise<T> {
        if (this.state.status !== 'ready') return none;
        try {
            return await ask();
        } catch {
            return none;
        }
    }

    notify(method: string, params: unknown): void {
        this.send({ jsonrpc: '2.0', method, params });
    }

    /** The server asks the editor something: configuration (none: the server's defaults), progress tokens and
     *  registrations (accepted); anything else is not supported. */
    private serverRequest(m: Rpc): void {
        const id = m.id ?? 0;
        if (m.method === 'workspace/configuration') {
            const items = (m.params as { items?: unknown[] } | undefined)?.items ?? [];
            return this.send({ jsonrpc: '2.0', id, result: items.map(() => null) });
        }
        const own = m.method === undefined ? undefined : this.profile.requests?.[m.method];
        if (own) return this.send({ jsonrpc: '2.0', id, result: own(m.params, this) ?? null });
        if (m.method === 'window/workDoneProgress/create' || m.method === 'client/registerCapability' || m.method === 'client/unregisterCapability')
            return this.send({ jsonrpc: '2.0', id, result: null });
        this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Not supported: ${m.method ?? ''}` } });
    }

    private notification(method: string, params: unknown): void {
        if (method !== 'textDocument/publishDiagnostics') return;
        const p = params as { uri: string; diagnostics: LspDiagnostic[] };
        const prefix = `${PROJECT_ROOT_URI}/`;
        const file = p.uri.startsWith(prefix) ? decodeURIComponent(p.uri.slice(prefix.length)) : null;
        if (this.onDiagnostics && file !== null)
            this.onDiagnostics(
                file,
                p.diagnostics
                    .filter(d => !this.profile.ignoreDiagnostic?.(d.message))
                    .map(d => ({
                        file,
                        line: d.range.start.line + 1,
                        column: d.range.start.character + 1,
                        endLine: d.range.end.line + 1,
                        endColumn: d.range.end.character + 1,
                        severity: d.severity === 1 ? 'error' : d.severity === 2 ? 'warning' : 'info',
                        message: d.message,
                    })),
            );
        const model = monaco.editor.getModel(monaco.Uri.parse(p.uri));
        if (!model) return;
        monaco.editor.setModelMarkers(
            model,
            this.owner,
            p.diagnostics
                .filter(d => !this.profile.ignoreDiagnostic?.(d.message))
                .map(d =>
                    Object.assign(toRange(d.range), {
                        severity: d.severity === 1 ? monaco.MarkerSeverity.Error : d.severity === 2 ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
                        message: d.message,
                        source: d.source ?? this.owner,
                    }),
                ),
        );
    }

    private async initialize(): Promise<void> {
        const r = await this.request<{ capabilities?: { completionProvider?: { triggerCharacters?: string[] } } } | null>('initialize', {
            processId: null,
            rootUri: PROJECT_ROOT_URI,
            initializationOptions: this.profile.initializationOptions ?? {},
            workspaceFolders: [{ uri: PROJECT_ROOT_URI, name: 'project' }],
            capabilities: {
                textDocument: {
                    synchronization: { didSave: false, dynamicRegistration: false },
                    completion: {
                        completionItem: { snippetSupport: true, documentationFormat: ['markdown', 'plaintext'], labelDetailsSupport: true },
                        completionList: { itemDefaults: [] },
                    },
                    hover: { contentFormat: ['markdown', 'plaintext'] },
                    definition: { linkSupport: true },
                    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
                    references: {},
                    documentHighlight: {},
                    documentLink: { tooltipSupport: false },
                    foldingRange: { lineFoldingOnly: true },
                    codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } }, isPreferredSupport: true },
                    publishDiagnostics: {},
                },
                workspace: { configuration: true, workspaceFolders: true },
            },
        });
        this.triggers = r?.capabilities?.completionProvider?.triggerCharacters ?? [];
        this.notify('initialized', {});
        for (const model of monaco.editor.getModels()) this.track(model);
        this.disposables.push(monaco.editor.onDidCreateModel(model => this.track(model)));
        this.registerProviders();
    }

    /** Opens `model` on the server if it is of this client's language, and sends its changes as they happen. */
    private track(model: Editor.ITextModel): void {
        const languageId = model.getLanguageId();
        if (!this.languages.includes(languageId)) return;
        const uri = model.uri.toString();
        this.versions.set(uri, 1);
        this.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text: model.getValue() } });
        this.disposables.push(
            model.onDidChangeContent(e => {
                const version = (this.versions.get(uri) ?? 1) + 1;
                this.versions.set(uri, version);
                const contentChanges = e.changes.map(c => ({
                    range: {
                        start: { line: c.range.startLineNumber - 1, character: c.range.startColumn - 1 },
                        end: { line: c.range.endLineNumber - 1, character: c.range.endColumn - 1 },
                    },
                    rangeLength: c.rangeLength,
                    text: c.text,
                }));
                this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges });
            }),
            model.onWillDispose(() => this.notify('textDocument/didClose', { textDocument: { uri } })),
        );
    }

    /** Registers the profile's features for each of the client's languages. */
    private registerProviders(): void {
        const doc = (model: Editor.ITextModel): { uri: string } => ({ uri: model.uri.toString() });
        const at = (model: Editor.ITextModel, position: Position): { textDocument: { uri: string }; position: LspPosition } => ({
            textDocument: doc(model),
            position: toLsp(position),
        });
        const features = new Set(this.profile.features ?? FEATURES);
        const location = (l: LspLocation): languages.Location[] => {
            const uri = l.targetUri ?? l.uri;
            const range = l.targetSelectionRange ?? l.range;
            return uri && range ? [{ uri: monaco.Uri.parse(uri), range: toRange(range) }] : [];
        };
        const links = async (model: Editor.ITextModel): Promise<LspLink[]> =>
            (await this.request<LspLink[] | null>('textDocument/documentLink', { textDocument: doc(model) })) ?? [];
        const providers: Partial<Record<Feature, (id: string) => IDisposable>> = {
            completion: id =>
                monaco.languages.registerCompletionItemProvider(id, {
                    triggerCharacters: [...(this.profile.triggerCharacters ?? this.triggers)],
                    provideCompletionItems: (model, position): Promise<languages.CompletionList> => this.answer({ suggestions: [] }, () => this.complete(model, position)),
                    resolveCompletionItem: (item): Promise<languages.CompletionItem> =>
                        this.answer(item, async (): Promise<languages.CompletionItem> => {
                            const lsp = this.lspItems.get(item);
                            if (lsp === undefined) return item;
                            const r = await this.request<LspCompletionItem | null>('completionItem/resolve', lsp);
                            return r?.documentation === undefined ? item : { ...item, documentation: { value: text(r.documentation) } };
                        }),
                }),
            hover: id =>
                monaco.languages.registerHoverProvider(id, {
                    provideHover: (model, position): Promise<languages.Hover | null> =>
                        this.answer(null, async (): Promise<languages.Hover | null> => {
                            const h = await this.request<LspHover | null>('textDocument/hover', at(model, position));
                            if (!h) return null;
                            const parts = Array.isArray(h.contents) ? h.contents : [h.contents];
                            return { contents: parts.map(p => ({ value: text(p) })), ...(h.range ? { range: toRange(h.range) } : {}) };
                        }),
                }),
            definition: id =>
                monaco.languages.registerDefinitionProvider(id, {
                    provideDefinition: (model, position): Promise<languages.Location[]> =>
                        this.answer([], async (): Promise<languages.Location[]> => {
                            const r = await this.request<LspLocation | LspLocation[] | null>('textDocument/definition', at(model, position));
                            const found = (r === null ? [] : Array.isArray(r) ? r : [r]).flatMap(location);
                            if (found.length > 0 || !features.has('documentLink')) return found;
                            const link = linkAt(await links(model), toLsp(position));
                            return link?.target === undefined ? [] : [{ uri: monaco.Uri.parse(link.target), range: new monaco.Range(1, 1, 1, 1) }];
                        }),
                }),
            documentSymbol: id =>
                monaco.languages.registerDocumentSymbolProvider(id, {
                    provideDocumentSymbols: (model): Promise<languages.DocumentSymbol[]> =>
                        this.answer([], async (): Promise<languages.DocumentSymbol[]> => {
                            const r = await this.request<LspSymbol[] | null>('textDocument/documentSymbol', { textDocument: doc(model) });
                            const map = (s: LspSymbol): languages.DocumentSymbol => {
                                const range = s.range ?? s.location?.range ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
                                return {
                                    name: s.name,
                                    detail: '',
                                    kind: symbolKind(s.kind),
                                    tags: [],
                                    range: toRange(range),
                                    selectionRange: toRange(s.selectionRange ?? range),
                                    children: (s.children ?? []).map(map),
                                };
                            };
                            return (r ?? []).map(map);
                        }),
                }),
            references: id =>
                monaco.languages.registerReferenceProvider(id, {
                    provideReferences: (model, position, context): Promise<languages.Location[]> =>
                        this.answer([], async (): Promise<languages.Location[]> =>
                            ((await this.request<LspLocation[] | null>('textDocument/references', { ...at(model, position), context })) ?? []).flatMap(location),
                        ),
                }),
            documentHighlight: id =>
                monaco.languages.registerDocumentHighlightProvider(id, {
                    provideDocumentHighlights: (model, position): Promise<languages.DocumentHighlight[]> =>
                        this.answer([], async (): Promise<languages.DocumentHighlight[]> =>
                            ((await this.request<LspHighlight[] | null>('textDocument/documentHighlight', at(model, position))) ?? []).map(h => ({
                                range: toRange(h.range),
                                kind:
                                    h.kind === 3
                                        ? monaco.languages.DocumentHighlightKind.Write
                                        : h.kind === 2
                                          ? monaco.languages.DocumentHighlightKind.Read
                                          : monaco.languages.DocumentHighlightKind.Text,
                            })),
                        ),
                }),
            documentLink: id =>
                monaco.languages.registerLinkProvider(id, {
                    provideLinks: (model): Promise<languages.ILinksList> =>
                        this.answer({ links: [] }, async (): Promise<languages.ILinksList> => ({
                            links: (await links(model)).flatMap(l => (l.target === undefined ? [] : [{ range: toRange(l.range), url: l.target }])),
                        })),
                }),
            foldingRange: id =>
                monaco.languages.registerFoldingRangeProvider(id, {
                    // Null, not none, while the server cannot answer: Monaco then folds by indentation.
                    provideFoldingRanges: (model): Promise<languages.FoldingRange[] | null> =>
                        this.answer(null, async (): Promise<languages.FoldingRange[] | null> =>
                            ((await this.request<LspFoldingRange[] | null>('textDocument/foldingRange', { textDocument: doc(model) })) ?? []).map(f => {
                                const range: languages.FoldingRange = { start: f.startLine + 1, end: f.endLine + 1 };
                                if (f.kind === 'comment') range.kind = monaco.languages.FoldingRangeKind.Comment;
                                else if (f.kind === 'region') range.kind = monaco.languages.FoldingRangeKind.Region;
                                return range;
                            }),
                        ),
                }),
            codeAction: id =>
                monaco.languages.registerCodeActionProvider(
                    id,
                    {
                        provideCodeActions: (model, range, context): Promise<languages.CodeActionList> =>
                            this.answer(NO_ACTIONS, () => this.quickFixes(model, range, context.markers)),
                    },
                    { providedCodeActionKinds: ['quickfix'] },
                ),
        };
        for (const id of this.languages) for (const f of features) this.disposables.push(providers[f]?.(id) ?? { dispose: () => {} });
    }

    /** The server's completion at `position` of `model`, asked again where the caret is now while the server answers
     *  that the text changed before it came to the request: what is typed right after a trigger character must not
     *  lose the completion it triggered. */
    private async complete(model: Editor.ITextModel, position: Position): Promise<languages.CompletionList> {
        type Answer = LspCompletionItem[] | { isIncomplete?: boolean; items: LspCompletionItem[] } | null;
        let at: Position = position;
        let r: Answer = null;
        for (let tries = 1; ; tries++) {
            try {
                // oxlint-disable-next-line no-await-in-loop -- each try waits for the server's answer to the one before
                r = await this.request<Answer>('textDocument/completion', { textDocument: { uri: model.uri.toString() }, position: toLsp(at) });
                break;
            } catch (e) {
                const caret = monaco.editor
                    .getEditors()
                    .find(ed => ed.getModel() === model)
                    ?.getPosition();
                const again = e instanceof RpcError && e.code === CONTENT_MODIFIED && tries < 5 && caret?.lineNumber === position.lineNumber && caret.column >= position.column;
                if (!again) throw e;
                at = caret;
            }
        }
        const items = Array.isArray(r) ? r : (r?.items ?? []);
        const word = model.getWordUntilPosition(position);
        const fallback = { startLineNumber: position.lineNumber, startColumn: word.startColumn, endLineNumber: position.lineNumber, endColumn: word.endColumn };
        return {
            suggestions: items.map(i => {
                const suggestion = this.suggestion(i, fallback);
                this.lspItems.set(suggestion, i);
                return suggestion;
            }),
            incomplete: !Array.isArray(r) && r?.isIncomplete === true,
        };
    }

    /** The server's quick fixes for `markers`, the problems Monaco shows in `range` of `model` (any owner's: the build's
     *  too). None without a problem there. Each fix's edits are of the text as it is now: Monaco refuses them once it
     *  changed. */
    private async quickFixes(model: Editor.ITextModel, range: IRange, markers: readonly Editor.IMarkerData[]): Promise<languages.CodeActionList> {
        if (markers.length === 0) return NO_ACTIONS;
        const versionId = model.getVersionId();
        const lspRange = (r: IRange): LspRange => ({
            start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
            end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
        });
        const diagnostics: LspDiagnostic[] = markers.map(m => ({
            range: lspRange(m),
            severity: m.severity === monaco.MarkerSeverity.Error ? 1 : m.severity === monaco.MarkerSeverity.Warning ? 2 : 3,
            message: m.message,
            ...(m.source === undefined ? {} : { source: m.source }),
        }));
        const r = await this.request<LspCodeAction[] | null>('textDocument/codeAction', {
            textDocument: { uri: model.uri.toString() },
            range: lspRange(range),
            context: { diagnostics, only: ['quickfix'] },
        });
        const actions = (r ?? [])
            .filter(a => a.kind === 'quickfix' && a.edit?.changes !== undefined)
            .map((a): languages.CodeAction => ({
                title: a.title,
                kind: 'quickfix',
                isPreferred: a.isPreferred === true,
                diagnostics: markers.filter(m => a.diagnostics?.some(d => d.message === m.message) === true),
                edit: {
                    edits: Object.entries(a.edit?.changes ?? {}).flatMap(([uri, edits]) =>
                        edits.map(e => ({
                            resource: monaco.Uri.parse(uri),
                            textEdit: { range: toRange(e.range), text: e.newText },
                            versionId: uri === model.uri.toString() ? versionId : undefined,
                        })),
                    ),
                },
            }));
        return { actions, dispose: () => {} };
    }

    /** Monaco's completion item for the server's `i`; `fallback` is the range replaced when `i` names none. */
    private suggestion(i: LspCompletionItem, fallback: languages.CompletionItem['range']): languages.CompletionItem {
        const edit = i.textEdit;
        const range = edit?.range ?? edit?.insert;
        const name = typeof i.label === 'string' ? i.label : i.label.label;
        const suggestion: languages.CompletionItem = {
            label: i.labelDetails === undefined ? name : { label: name, ...i.labelDetails },
            kind: completionKind(i.kind),
            insertText: edit?.newText ?? i.insertText ?? name,
            range: range ? toRange(range) : fallback,
        };
        if (i.detail !== undefined) suggestion.detail = i.detail;
        if (i.documentation !== undefined) suggestion.documentation = { value: text(i.documentation) };
        if (i.insertTextFormat === 2) suggestion.insertTextRules = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
        if (i.sortText !== undefined) suggestion.sortText = i.sortText;
        if (i.filterText !== undefined) suggestion.filterText = i.filterText;
        if (i.command !== undefined) suggestion.command = { id: i.command.command, title: i.command.title };
        return suggestion;
    }

    /** Resolves once the server has answered `initialize` and the models are open on it. */
    whenReady(): Promise<void> {
        return this.ready;
    }

    dispose(): void {
        for (const d of this.disposables) d.dispose();
        for (const model of monaco.editor.getModels()) if (this.languages.includes(model.getLanguageId())) monaco.editor.setModelMarkers(model, this.owner, []);
        for (const w of this.waiting.values()) w.reject(new Error('Language server stopped'));
        this.waiting.clear();
    }
}
