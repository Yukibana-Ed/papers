<script lang="ts">
    import { goto } from '$app/navigation';
    import {
        galleryTemplate,
        galleryUrl,
        kindsOf,
        latexTemplate,
        loadGallery,
        loadLatexCatalog,
        loadUniverseCatalog,
        parseUniverseSpec,
        planFiles,
        repoTemplate,
        repositoryName,
        safeFolder,
        TYPST_VERSION,
        universeTemplate,
        universeThumbnail,
        zipTemplate,
        type GalleryEntry,
        type LatexCatalog,
        type Template,
        type UniverseCatalog,
    } from '@yukibana/papers-templates';
    import { onMount } from 'svelte';
    import { githubToken, session as githubSession, SignInNeeded, type Viewer } from '#lib/github/token.ts';
    import { ownInstallation, writableRepos, type RepoSummary } from '#lib/github/repos.ts';
    import AccountButton from '#lib/account/AccountButton.svelte';
    import Icon from '#lib/ui/Icon.svelte';
    import TooltipLayer from '#lib/ui/TooltipLayer.svelte';
    import { tip } from '#lib/ui/tooltip.ts';
    import { createPaper, newRepositoryUrl, waitForRepository } from './create.ts';
    import { droppedEntries, folderTemplate, type FolderFile } from './folder.ts';
    import { setPending } from './pending.ts';
    import TemplateBrowser, { type BrowseItem } from './TemplateBrowser.svelte';

    /** New paper: pick a template (one list of the curated gallery, Typst Universe and the templates TeX Live's classes
     *  ship) or import one (a folder, a .zip, a GitHub repository or folder), name it, choose where it goes, Create.
     *  `initial` preselects a template: `owner/repo/folder` (imported) or `@preview/name:version`. */
    let { initial = null, signInConfigured }: { initial?: string | null; signInConfigured: boolean } = $props();

    // svelte-ignore state_referenced_locally
    let source = $state<'templates' | 'import'>(initial && !initial.startsWith('@preview/') ? 'import' : 'templates');
    let gallery = $state<{ commit: string; templates: GalleryEntry[] } | null>(null);
    let universe = $state<UniverseCatalog | null>(null);
    let latex = $state<LatexCatalog | null>(null);
    /** Sources that did not load. */
    let failures = $state(0);
    /** The chosen template: `gallery:<id>`, `@preview/<name>:<version>` or `texlive:<package>`. */
    // svelte-ignore state_referenced_locally
    let choice = $state<string | null>(initial?.startsWith('@preview/') ? initial : null);
    // svelte-ignore state_referenced_locally
    let link = $state(initial && !initial.startsWith('@preview/') ? initial : '');
    let loaded = $state<Template | null>(null);
    let loading = $state(false);
    let dragging = $state(false);
    let failure = $state<string | null>(null);

    let title = $state('');
    let me = $state<Viewer | null>(null);
    let repos = $state<RepoSummary[]>([]);
    let target = $state<'repository' | 'folder' | 'here'>('here');
    let visibility = $state<'private' | 'public'>('private');
    let repoChoice = $state('');
    let folder = $state('');
    let folderTouched = $state(false);
    let busy = $state<string | null>(null);
    let waiting = $state<{ url: string; access: string | null } | null>(null);
    let abort: AbortController | null = null;

    /** The kinds the list groups by, in its order. */
    const KINDS = ['thesis', 'paper', 'report', 'presentation', 'poster', 'cv', 'letter', 'book', 'exam', 'notes', 'office', 'flyer', 'fun', 'other'];
    const KIND_NAMES: Record<string, string> = {
        thesis: 'Thesis',
        paper: 'Paper',
        report: 'Report',
        presentation: 'Presentation',
        poster: 'Poster',
        cv: 'CV',
        letter: 'Letter',
        book: 'Book',
        exam: 'Exam',
        notes: 'Notes',
        office: 'Office',
        flyer: 'Flyer',
        fun: 'Fun',
        other: 'Other',
    };

    /** The curated gallery first (it builds as it is), then Typst Universe, then TeX Live's classes. */
    const items = $derived.by((): BrowseItem[] | null => {
        if (!gallery && !universe && !latex && failures < 3) return null;
        const g = gallery;
        const fromGallery = (g?.templates ?? []).map(
            (t): BrowseItem => ({
                id: `gallery:${t.id}`,
                name: t.name,
                version: '',
                description: t.description,
                format: t.format,
                kinds: [t.category === 'slides' ? 'presentation' : Object.hasOwn(KIND_NAMES, t.category) ? t.category : 'other'],
                thumbnail: g ? galleryUrl(g.commit, `${t.id}/${t.thumbnail}`) : null,
                standIn: '',
                hint: t.licence === '0BSD' ? 'free to use, no notice' : t.licence,
                search: `${t.name} ${t.description} ${t.category}`.toLowerCase(),
            }),
        );
        const fromUniverse = (universe?.templates ?? []).map(
            (t): BrowseItem => ({
                id: `@preview/${t.name}:${t.version}`,
                name: t.name,
                version: t.version,
                description: t.description,
                format: 'typst',
                kinds: kindsOf(t),
                thumbnail: universeThumbnail(t),
                standIn: '',
                hint: ['Typst Universe', t.authors.join(', '), t.license].filter(Boolean).join(' · '),
                search: [t.name, t.description, ...t.authors, ...t.keywords, ...t.categories, ...t.disciplines].join(' ').toLowerCase(),
            }),
        );
        const fromTexLive = (latex?.templates ?? []).map(
            (t): BrowseItem => ({
                id: `texlive:${t.name}`,
                name: t.name,
                version: t.version,
                description: t.description,
                format: 'latex',
                kinds: t.kinds,
                thumbnail: null,
                standIn: `\\documentclass\n{${t.class}}`,
                hint: ['TeX Live', t.licence].join(' · '),
                search: `${t.name} ${t.class} ${t.description}`.toLowerCase(),
            }),
        );
        return [...fromGallery, ...fromUniverse, ...fromTexLive];
    });
    const galleryChoice = $derived(choice?.startsWith('gallery:') ? (gallery?.templates.find((t) => `gallery:${t.id}` === choice) ?? null) : null);
    const chosen = $derived(source === 'templates' ? choice : loaded);
    const slug = $derived(repositoryName(title || 'paper').toLowerCase());
    const repo = $derived(repos.find((r) => `${r.owner}/${r.name}` === repoChoice) ?? null);
    const ready = $derived(chosen !== null && title.trim() !== '' && busy === null && (target !== 'folder' || (repo !== null && safeFolder(folder) !== null)));

    $effect(() => {
        if (!folderTouched) folder = slug;
    });

    onMount(() => {
        const failed = (): void => {
            failures++;
        };
        void loadGallery().then((g) => {
            gallery = g;
            choice ??= g.templates[0] ? `gallery:${g.templates[0].id}` : null;
        }, failed);
        void loadUniverseCatalog('/universe.json', TYPST_VERSION).then((c) => (universe = c), failed);
        void loadLatexCatalog('/catalog/latex.json').then((c) => (latex = c), failed);
        void githubSession().then(
            async (s) => {
                me = s.viewer;
                target = 'repository';
                repos = await writableRepos(s.token).catch(() => []);
                repoChoice = repos[0] ? `${repos[0].owner}/${repos[0].name}` : '';
            },
            (e: unknown) => {
                if (!(e instanceof SignInNeeded)) failure = 'GitHub did not answer';
            },
        );
        if (initial && source === 'import') void read(() => repoTemplate(link, null));
    });

    /** Enter in the search field: a typed `@preview/name[:version]` is chosen as it is. */
    function typedSpec(query: string): boolean {
        const s = parseUniverseSpec(query);
        if (!query.trim().startsWith('@preview/') || !s) return false;
        choice = `@preview/${s.name}${s.version ? `:${s.version}` : ''}`;
        return true;
    }

    /** Imports a template: what `get` reads becomes the chosen one, or its failure is shown. */
    async function read(get: () => Promise<Template>): Promise<void> {
        loading = true;
        failure = null;
        loaded = null;
        try {
            loaded = await get();
            if (!title) title = loaded.info.name;
        } catch (e) {
            failure = e instanceof Error ? e.message : 'Could not read the template';
        } finally {
            loading = false;
        }
    }

    /** A dropped or chosen .zip, or folder. */
    function readFiles(entries: FolderFile[]): void {
        const only = entries.length === 1 ? entries[0] : undefined;
        if (only && /\.zip$/i.test(only.path)) void read(async () => zipTemplate(new Uint8Array(await only.file.arrayBuffer()), only.path.replace(/\.zip$/i, '')));
        else void read(() => folderTemplate(entries));
    }

    async function template(): Promise<Template> {
        if (source === 'import') {
            if (!loaded) throw new Error('No template');
            return loaded;
        }
        if (!choice) throw new Error('No template');
        if (choice.startsWith('@preview/')) return universeTemplate(choice);
        if (choice.startsWith('texlive:')) {
            const t = latex?.templates.find((x) => `texlive:${x.name}` === choice);
            if (!t) throw new Error('No template');
            return latexTemplate(t, '/catalog/');
        }
        if (!galleryChoice || !gallery) throw new Error('No template');
        return galleryTemplate(galleryChoice, gallery.commit);
    }

    async function create(): Promise<void> {
        failure = null;
        const authors = me ? [me.name] : [];
        try {
            busy = 'template';
            const t = await template();
            if (target === 'here') {
                const plan = planFiles(t, { folder: '', title, authors });
                setPending({ name: title, files: plan.files, root: plan.root });
                await goto('/try');
                return;
            }
            if (!me) throw new Error('Sign in');
            if (target === 'folder') {
                if (!repo) throw new Error('Pick a repository');
                busy = 'commit';
                const c = await createPaper(await githubToken(), t, { owner: repo.owner, repo: repo.name, branch: repo.defaultBranch, folder }, { title, authors });
                await goto(`/p/${c.owner}/${c.repo}?branch=${encodeURIComponent(c.branch)}&root=${encodeURIComponent(c.root)}`);
                return;
            }
            // A new repository: GitHub's own page creates it; this page waits for it, then commits the paper.
            const d = { kind: 'repository' as const, owner: me.login, name: slug, visibility };
            const url = newRepositoryUrl(d, title);
            window.open(url, '_blank', 'noopener');
            const install = await ownInstallation(await githubToken(), me.login);
            waiting = { url, access: install?.selected ? `https://github.com/settings/installations/${install.id}` : null };
            busy = 'repository';
            abort = new AbortController();
            const r = await waitForRepository(githubToken, me.login, slug, abort.signal);
            busy = 'commit';
            const c = await createPaper(await githubToken(), t, { owner: me.login, repo: slug, branch: r.defaultBranch, folder: '' }, { title, authors });
            waiting = null;
            await goto(`/p/${c.owner}/${c.repo}?branch=${encodeURIComponent(c.branch)}&root=${encodeURIComponent(c.root)}`);
        } catch (e) {
            if (!(e instanceof DOMException && e.name === 'AbortError')) failure = e instanceof Error ? e.message : 'Could not create the paper';
            waiting = null;
        } finally {
            busy = null;
        }
    }

    function cancelWait(): void {
        abort?.abort();
        waiting = null;
        busy = null;
    }

</script>

<div class="np">
    <header class="np-bar">
        <a class="brand" href="/" {...tip('Projects', null, 'back to all papers')}><img src="/logo.svg" alt="" width="18" height="18" /></a>
        <h1 class="np-title">New paper</h1>
        <span class="grow"></span>
        <div class="yk-segmented seg-xs" role="group" aria-label="Template from">
            <button type="button" aria-pressed={source === 'templates'} onclick={() => (source = 'templates')} {...tip('Templates', null, 'the gallery, Typst Universe and TeX Live')}>Templates</button>
            <button type="button" aria-pressed={source === 'import'} onclick={() => (source = 'import')} {...tip('Import', null, 'a folder, a .zip or a GitHub repository')}>Import</button>
        </div>
        {#if me}<AccountButton login={me.login} name={me.name} />{/if}
    </header>

    <main class="np-body">
        {#if source === 'templates'}
            <TemplateBrowser
                {items}
                kinds={KINDS}
                kindNames={KIND_NAMES}
                selected={choice}
                failed={failures === 3}
                searchHint="or @preview/name:version"
                onselect={(id) => (choice = id)}
                onopen={() => void create()}
                ontyped={typedSpec}
            />
            {#if galleryChoice?.seeAlso.length}
                <div class="np-see">
                    {#each galleryChoice.seeAlso as s (s.url)}
                        <a href={s.url} target="_blank" rel="noopener noreferrer" {...tip(s.name, null, 'the publisher’s own template')}>{s.name} <Icon name="link" size={12} /></a>
                    {/each}
                </div>
            {/if}
        {:else}
            <div class="np-import">
                <div
                    class="np-drop"
                    class:over={dragging}
                    role="region"
                    aria-label="Drop a folder or a .zip"
                    ondragover={(e) => {
                        e.preventDefault();
                        dragging = true;
                    }}
                    ondragleave={() => (dragging = false)}
                    ondrop={(e) => {
                        e.preventDefault();
                        dragging = false;
                        if (e.dataTransfer) void droppedEntries(e.dataTransfer.items).then(readFiles);
                    }}
                >
                    <Icon name="files" size={18} />
                    <label class="yk-btn yk-btn--secondary btn-sm" {...tip('Folder', null, 'a paper’s source folder')}>
                        Folder
                        <input
                            type="file"
                            webkitdirectory
                            onchange={(e) => {
                                const files = [...(e.currentTarget.files ?? [])];
                                if (files.length) readFiles(files.map((file) => ({ path: file.webkitRelativePath || file.name, file })));
                            }}
                        />
                    </label>
                    <label class="yk-btn yk-btn--secondary btn-sm" {...tip('.zip', null, 'an Overleaf export or a source archive')}>
                        .zip
                        <input
                            type="file"
                            accept=".zip,application/zip"
                            onchange={(e) => {
                                const file = e.currentTarget.files?.[0];
                                if (file) readFiles([{ path: file.name, file }]);
                            }}
                        />
                    </label>
                </div>
                <form
                    class="np-source"
                    onsubmit={(e) => {
                        e.preventDefault();
                        void read(async () => repoTemplate(link, me ? await githubToken() : null));
                    }}
                >
                    <input class="yk-input mono" placeholder="github.com/owner/repository/tree/main/folder" aria-label="Repository" bind:value={link} spellcheck="false" />
                    <button type="submit" class="yk-btn yk-btn--secondary" disabled={loading || !link.trim()} {...tip('Read', 'Enter')}>Read</button>
                </form>
                {#if loading}
                    <div class="np-empty"><span class="yk-spinner" role="status" aria-label="Reading"></span></div>
                {:else if loaded}
                    <div class="np-loaded">
                        <Icon name="doc" size={18} />
                        <span class="np-card-name">{loaded.info.name}</span>
                        <span class="yk-chip {loaded.info.format === 'typst' ? 'yk-chip--teal' : 'yk-chip--blue'}">{loaded.info.format === 'typst' ? 'Typst' : 'LaTeX'}</span>
                        <span class="mono muted">{loaded.info.root}</span>
                        <span class="grow"></span>
                        <span class="muted">{loaded.files.size} files</span>
                    </div>
                {/if}
            </div>
        {/if}
    </main>

    <footer class="np-foot">
        <input class="yk-input np-name" placeholder="Title" aria-label="Title" bind:value={title} {...tip('Title', null, 'goes into the paper')} />
        <div class="yk-segmented" role="group" aria-label="Create in">
            <button type="button" aria-pressed={target === 'repository'} disabled={!me} onclick={() => (target = 'repository')} {...tip('New repository', null, me ? 'on GitHub, yours' : 'sign in first')}>
                New repository
            </button>
            <button type="button" aria-pressed={target === 'folder'} disabled={!me} onclick={() => (target = 'folder')} {...tip('Folder', null, me ? 'in a repository you can push to' : 'sign in first')}>Folder</button>
            <button type="button" aria-pressed={target === 'here'} onclick={() => (target = 'here')} {...tip('Open here', null, 'try it without saving')}>Open here</button>
        </div>
        {#if target === 'repository'}
            <span class="mono muted np-where">{me?.login}/{slug}</span>
            <div class="yk-segmented seg-xs" role="group" aria-label="Visibility">
                <button type="button" aria-pressed={visibility === 'private'} onclick={() => (visibility = 'private')} {...tip('Private')}>Private</button>
                <button type="button" aria-pressed={visibility === 'public'} onclick={() => (visibility = 'public')} {...tip('Public')}>Public</button>
            </div>
        {:else if target === 'folder'}
            <select class="yk-input np-repo" aria-label="Repository" bind:value={repoChoice} {...tip('Repository')}>
                {#each repos as r (`${r.owner}/${r.name}`)}<option value="{r.owner}/{r.name}">{r.owner}/{r.name}</option>{/each}
            </select>
            <input class="yk-input mono np-folder" aria-label="Folder" bind:value={folder} oninput={() => (folderTouched = true)} spellcheck="false" {...tip('Folder', null, repo ? `on ${repo.defaultBranch}` : null)} />
        {/if}
        <span class="grow"></span>
        {#if failure}<span class="np-failure" role="alert">{failure}</span>{/if}
        {#if !me && signInConfigured}<a class="yk-btn yk-btn--ghost" href="/auth/login?to=/new" {...tip('Sign in', null, 'with GitHub')}>Sign in</a>{/if}
        <button type="button" class="yk-btn yk-btn--primary" disabled={!ready} onclick={() => void create()} {...tip('Create', 'Enter')}>
            {#if busy}<span class="yk-spinner np-spin" role="status" aria-label="Creating"></span>{/if}
            {target === 'here' ? 'Open' : 'Create'}
        </button>
    </footer>

    {#if waiting}
        <div class="np-wait" role="dialog" aria-label="Waiting for the repository">
            <span class="yk-spinner" role="status" aria-label="Waiting"></span>
            <span class="mono">{me?.login}/{slug}</span>
            <a class="yk-btn yk-btn--ghost btn-sm" href={waiting.url} target="_blank" rel="noopener" {...tip('Open GitHub again', null, 'create the repository there')}>GitHub</a>
            {#if waiting.access}
                <a class="yk-btn yk-btn--ghost btn-sm" href={waiting.access} target="_blank" rel="noopener" {...tip('Give access', null, 'add the new repository to the app')}>Access</a>
            {/if}
            <button type="button" class="yk-btn yk-btn--ghost btn-sm" onclick={cancelWait} {...tip('Cancel', 'Esc')}>Cancel</button>
        </div>
    {/if}
    <TooltipLayer />
</div>

<svelte:window
    onkeydown={(e) => {
        if (e.key === 'Escape' && waiting) cancelWait();
        else if (e.key === 'Enter' && ready && !(e.target instanceof HTMLInputElement && (e.target.type === 'file' || e.target.type === 'search')) && source === 'templates') void create();
    }}
/>

<style>
    .np {
        display: grid;
        grid-template-rows: auto minmax(0, 1fr) auto;
        height: 100%;
        background: var(--yk-bg);
    }
    .np-bar {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 0 12px 0 13px;
        min-height: 40px;
        background: var(--yk-surface);
        border-bottom: 1px solid var(--yk-line);
    }
    .np-title {
        margin: 0;
        font-family: var(--yk-font-family-heading);
        font-size: 14px;
        font-weight: 650;
    }
    .np-body {
        overflow: auto;
        padding: 16px 20px 24px;
    }
    /* The page's top, where the title is, filling the card: a whole A4 page at this size is unreadable. */
    .np-card-name {
        font-weight: var(--yk-font-weight-semibold);
        font-size: var(--yk-font-size-sm);
        flex: 1;
    }
    .np-see {
        display: flex;
        justify-content: center;
        gap: 14px;
        margin-top: 16px;
        font-size: var(--yk-font-size-xs);
    }
    .np-see a {
        color: var(--yk-soft);
        display: inline-flex;
        align-items: center;
        gap: 4px;
    }
    .np-import {
        display: grid;
        gap: 16px;
        max-width: 640px;
        margin: 24px auto 0;
    }
    .np-source {
        display: flex;
        gap: 8px;
    }
    .np-source .yk-input {
        flex: 1;
    }
    .np-drop {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        min-height: 140px;
        border: 1px dashed var(--yk-line-strong);
        border-radius: var(--yk-radius-md);
        color: var(--yk-soft);
    }
    .np-drop.over {
        border-color: var(--yk-ink);
        color: var(--yk-ink);
        background: var(--yk-sunken);
    }
    .np-drop input {
        position: absolute;
        opacity: 0;
        width: 1px;
        height: 1px;
    }
    .np-loaded {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 12px;
        border: 1px solid var(--yk-line);
        border-radius: var(--yk-radius-md);
        background: var(--yk-surface);
    }
    .np-loaded .np-card-name {
        flex: none;
    }
    .np-empty {
        display: grid;
        place-items: center;
        min-height: 160px;
    }
    .np-foot {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
        padding: 10px 16px;
        background: var(--yk-surface);
        border-top: 1px solid var(--yk-line);
    }
    .np-name {
        width: min(320px, 100%);
    }
    .np-repo {
        width: 220px;
    }
    .np-folder {
        width: 160px;
    }
    .np-where {
        font-size: 12px;
    }
    .np-failure {
        color: var(--yk-danger);
        font-size: var(--yk-font-size-sm);
    }
    .np-spin {
        width: 12px;
        height: 12px;
        margin-right: 6px;
    }
    .np-wait {
        position: fixed;
        left: 50%;
        bottom: 72px;
        translate: -50% 0;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 14px;
        background: var(--yk-surface);
        border: 1px solid var(--yk-line);
        border-radius: var(--yk-radius-lg);
        box-shadow: 0 16px 40px -20px oklch(0% 0 0 / 0.45);
    }
    @media (max-width: 640px) {

        .np-bar .yk-segmented button {
            padding: 3px 6px;
        }
        .np-repo,
        .np-folder {
            width: 100%;
        }
    }
</style>
