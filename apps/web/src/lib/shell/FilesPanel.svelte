<script lang="ts">
    import { untrack } from 'svelte';
    import { SvelteSet } from 'svelte/reactivity';
    import { allFolders, childPath, entriesIn, foldersOf, moveInto, nameProblem, parentOf, renameTo, takenIn, treeRows, type TreeRow } from '#lib/model/filetree.ts';
    import type { Session } from '#lib/session.svelte.ts';
    import Icon from '#lib/ui/Icon.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { MARGIN } from '#lib/ui/place.ts';
    import { tip } from '#lib/ui/tooltip.ts';

    /** The Files panel: the tree of the project's files, whose folders open and close, and, where the tree can be
     *  changed, new files and folders (buttons, right-click menu), rename (F2), delete (Delete, with Undo) and moving
     *  by drag and drop, onto a folder or onto a file of the folder. `head` renders more buttons in the panel's head. */
    let { session: s, onOpen, head }: { session: Session; onOpen: (file: string) => void; head?: import('svelte').Snippet } = $props();

    /** The closed folders, kept per project in this browser. Until one is toggled, a large project has its folders
     *  closed and a small one has them open. */
    const foldersKey = untrack(() => `papers.folders.${s.repo.owner}/${s.repo.name}`);
    function keptFolders(): string[] | null {
        try {
            const kept: unknown = JSON.parse(localStorage.getItem(foldersKey) ?? 'null');
            return Array.isArray(kept) ? kept.filter((k): k is string => typeof k === 'string') : null;
        } catch {
            return null;
        }
    }
    const closedFolders = new SvelteSet<string>(untrack(() => keptFolders() ?? (s.entries.length > 40 ? allFolders(s.entries) : [])));
    // The folders of the file in the editor are open: the list always shows where one is.
    $effect(() => {
        for (const folder of foldersOf(s.activeFile)) closedFolders.delete(folder);
    });
    function setFolder(path: string, open: boolean): void {
        if (open === !closedFolders.has(path)) return;
        if (open) closedFolders.delete(path);
        else closedFolders.add(path);
        try {
            localStorage.setItem(foldersKey, JSON.stringify([...closedFolders]));
        } catch {
            // Without storage the folders are as they are until the page is left.
        }
    }
    function openFolders(path: string): void {
        for (const f of [...foldersOf(path), path]) if (f !== '') setFolder(f, true);
    }

    const canChange = $derived(s.canChangeTree);

    /** The row last clicked or focused: where New file and New folder of the head make theirs. */
    let selected = $state<{ path: string; folder: boolean } | null>(null);
    /** The folder new files go in from the head: the selected folder, the selected file's, or the open file's. */
    const target = $derived(selected ? (selected.folder ? selected.path : parentOf(selected.path)) : parentOf(s.activeFile));

    // --- naming: a new file or folder, or a rename, typed in the list -------------------------------------------------
    type Naming = { readonly kind: 'file' | 'folder'; readonly folder: string; readonly from: null } | { readonly kind: 'rename'; readonly folder: string; readonly from: string };
    let naming = $state<Naming | null>(null);
    let name = $state('');
    const taken = $derived(takenIn(s.entries));
    const problem = $derived.by(() => {
        if (!naming) return null;
        if (naming.kind === 'rename' && name === (naming.from.split('/').at(-1) ?? '')) return null;
        return nameProblem(name, naming.folder, naming.kind !== 'rename', taken);
    });

    function startNew(kind: 'file' | 'folder', folder: string): void {
        if (!canChange) return;
        if (folder !== '') openFolders(folder);
        naming = { kind, folder, from: null };
        name = '';
    }
    function startRename(path: string): void {
        if (!canChange) return;
        naming = { kind: 'rename', folder: parentOf(path), from: path };
        name = path.split('/').at(-1) ?? path;
    }
    /** Makes what is being named, when the name is good; leaves naming either way unless `keep` and the name is bad. */
    function finishNaming(keep: boolean): void {
        const n = naming;
        if (!n) return;
        if (problem !== null || name === '') {
            if (!keep) naming = null;
            return;
        }
        naming = null;
        if (n.kind === 'rename') {
            if (name === (n.from.split('/').at(-1) ?? '')) return;
            const moves = renameTo(n.from, name, s.entries);
            s.move(moves);
            const to = childPath(n.folder, name);
            if (selected?.path === n.from) selected = { path: to, folder: selected.folder };
            if (closedFolders.has(n.from)) {
                setFolder(n.from, true);
                setFolder(to, false);
            }
            focusRow(to);
            return;
        }
        const path = childPath(n.folder, name);
        openFolders(parentOf(path));
        if (n.kind === 'file') s.createFile(path);
        else {
            s.createFolder(path);
            selected = { path, folder: true };
            focusRow(path);
        }
    }
    /** The name field: focused, with the name up to its extension selected. */
    function nameField(el: HTMLInputElement): void {
        // Once, as the field appears: not again as the name changes.
        untrack(() => {
            el.focus();
            const dot = naming?.kind === 'rename' && s.entries.includes(naming.from) ? name.lastIndexOf('.') : -1;
            el.setSelectionRange(0, dot > 0 ? dot : name.length);
        });
    }
    function focusRow(path: string): void {
        requestAnimationFrame(() => list?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)?.focus());
    }

    // --- deleting -------------------------------------------------------------------------------------------------------
    function remove(path: string): void {
        if (!canChange) return;
        s.remove(entriesIn(path, s.entries));
        if (selected && (selected.path === path || selected.path.startsWith(`${path}/`))) selected = null;
    }

    // --- the rows ---------------------------------------------------------------------------------------------------------
    type Row = TreeRow | { readonly kind: 'new'; readonly path: string; readonly depth: number };
    const rows = $derived.by((): Row[] => {
        const tree = treeRows(s.entries, closedFolders);
        const n = naming;
        if (!n || n.kind === 'rename') return tree;
        const at = n.folder === '' ? 0 : tree.findIndex((r) => r.kind === 'folder' && r.path === n.folder) + 1;
        const depth = n.folder === '' ? 0 : foldersOf(n.folder).length + 1;
        return [...tree.slice(0, at), { kind: 'new', path: `${n.folder}/\u0000new`, depth }, ...tree.slice(at)];
    });

    /** Problems by file, for the list's marks. */
    const problemFiles = $derived.by(() => {
        const m = new Map<string, 'error' | 'warning'>();
        for (const p of s.problems) {
            if (p.severity === 'error') m.set(p.file, 'error');
            else if (p.severity === 'warning' && !m.has(p.file)) m.set(p.file, 'warning');
        }
        return m;
    });
    /** The worst problem in the files of `folder`, which a closed folder shows for them. */
    function folderProblem(folder: string): 'error' | 'warning' | undefined {
        let worst: 'error' | 'warning' | undefined;
        for (const [file, severity] of problemFiles) {
            if (!file.startsWith(`${folder}/`)) continue;
            if (severity === 'error') return 'error';
            if (severity === 'warning') worst = 'warning';
        }
        return worst;
    }
    const changed = $derived(new Set([...s.changes.map((c) => c.file), ...s.treeChanges.map((c) => c.path)]));

    let list = $state<HTMLElement>();

    /** The list by the keyboard, as a tree: Up and Down move between rows, Left closes a folder and Right opens it; F2
     *  renames and Delete deletes. */
    function onKey(e: KeyboardEvent): void {
        const row = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('[data-path]') : null;
        if (row === null || !list || e.ctrlKey || e.metaKey || e.altKey || e.target instanceof HTMLInputElement) return;
        const path = row.dataset['path'] ?? '';
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const all = [...list.querySelectorAll<HTMLElement>('[data-path]')];
            all[all.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
        } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && row.dataset['folder'] !== undefined) setFolder(path, e.key === 'ArrowRight');
        else if (e.key === 'F2' && canChange) startRename(path);
        else if (e.key === 'Delete' && canChange) remove(path);
        else return;
        e.preventDefault();
    }

    // --- the menu ---------------------------------------------------------------------------------------------------------
    /** The right-click menu: for a row (`path`), or for the list itself (`path` null). */
    let menu = $state<{ path: string | null; folder: boolean; x: number; y: number } | null>(null);
    let menuEl = $state<HTMLElement>();

    function openMenu(e: MouseEvent, path: string | null, folder: boolean): void {
        if (!canChange) return;
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
        const r = el?.getBoundingClientRect();
        // From the keyboard there is no pointer: open under the row's start.
        const pointed = e.button === 2 || (e.clientX !== 0 && e.clientY !== 0);
        menu = { path, folder, x: pointed || !r ? e.clientX : r.left + 16, y: pointed || !r ? e.clientY : r.bottom };
        if (path !== null) selected = { path, folder };
    }
    function showMenu(el: HTMLElement): void {
        el.showPopover();
        const r = el.getBoundingClientRect();
        if (!menu) return;
        el.style.left = `${Math.max(MARGIN, Math.min(menu.x, window.innerWidth - MARGIN - r.width))}px`;
        el.style.top = `${Math.max(MARGIN, Math.min(menu.y, window.innerHeight - MARGIN - r.height))}px`;
    }
    /** Does `act`, then closes the menu (what `act` reads of the menu is gone once it is closed). */
    function choose(act: () => void): void {
        act();
        menu = null;
    }
    function onMenuKey(e: KeyboardEvent): void {
        if (!menu) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            menu = null;
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const items = [...(menuEl?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
        const i = items.indexOf(document.activeElement as HTMLElement);
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }

    // --- drag and drop ------------------------------------------------------------------------------------------------------
    const DRAG_TYPE = 'application/x-yukibana-path';
    /** What is being dragged, from this list. */
    let dragging = $state<string | null>(null);
    /** The folder a drop would move it into (`''`: the top), or null where it cannot go. */
    let dropInto = $state<string | null>(null);
    let openTimer = 0;
    let openWaiting: string | null = null;

    /** Where dragging over `e.target` would drop: the folder of the row under the pointer (a folder row is its own
     *  folder, a file row its folder's), or the top below the rows. */
    function folderAt(e: DragEvent): string {
        const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-path]') : null;
        if (!row) return '';
        const path = row.dataset['path'] ?? '';
        return row.dataset['folder'] !== undefined ? path : parentOf(path);
    }
    function movesFor(folder: string): [string, string][] | null {
        return dragging === null ? null : moveInto([dragging], folder, s.entries);
    }
    function onDragStart(e: DragEvent, path: string): void {
        if (!canChange || !e.dataTransfer) return;
        dragging = path;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(DRAG_TYPE, path);
        e.dataTransfer.setData('text/plain', path);
    }
    function onDragOver(e: DragEvent): void {
        if (dragging === null || !e.dataTransfer) return;
        const folder = folderAt(e);
        const moves = movesFor(folder);
        // Over its own folder it stays: no move, but no refusal either.
        const allowed = moves !== null;
        e.preventDefault();
        e.dataTransfer.dropEffect = allowed ? 'move' : 'none';
        dropInto = allowed && moves.length > 0 ? folder : null;
        // A closed folder held under the pointer opens.
        const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-folder]') : null;
        const closed = row && closedFolders.has(row.dataset['folder'] ?? '') ? (row.dataset['folder'] ?? null) : null;
        if (closed !== openWaiting) {
            clearTimeout(openTimer);
            openWaiting = closed;
            if (closed !== null) openTimer = window.setTimeout(() => setFolder(closed, true), 600);
        }
    }
    function onDragLeave(e: DragEvent): void {
        if (!(e.relatedTarget instanceof Node && list?.contains(e.relatedTarget))) {
            dropInto = null;
            clearTimeout(openTimer);
            openWaiting = null;
        }
    }
    function onDrop(e: DragEvent): void {
        if (dragging === null) return;
        e.preventDefault();
        const folder = folderAt(e);
        const moves = movesFor(folder);
        const from = dragging;
        endDrag();
        if (!moves || moves.length === 0) return;
        const wasClosed = closedFolders.has(from);
        s.move(moves);
        openFolders(folder);
        const to = childPath(folder, from.split('/').at(-1) ?? from);
        if (wasClosed) setFolder(to, false);
        selected = { path: to, folder: s.entries.some((x) => x.startsWith(`${to}/`)) };
        focusRow(to);
    }
    function endDrag(): void {
        dragging = null;
        dropInto = null;
        clearTimeout(openTimer);
        openWaiting = null;
    }
    const inDrop = (path: string): boolean => dropInto !== null && dropInto !== '' && (path === dropInto || path.startsWith(`${dropInto}/`));
</script>

<svelte:window
    onpointerdowncapture={(e) => {
        if (menu && !(e.target instanceof Node && menuEl?.contains(e.target))) menu = null;
    }}
    onkeydowncapture={onMenuKey}
    onblur={() => (menu = null)}
    onresize={() => (menu = null)}
/>

<div class="panel-head">
    <span>Files</span>
    <span class="grow"></span>
    {#if canChange}
        <button type="button" class="yk-icon-btn icon-xs" onclick={() => startNew('file', target)} {...tip('New file', null, target === '' ? null : `in ${target}`)}>
            <Icon name="newFile" size={14} />
        </button>
        <button type="button" class="yk-icon-btn icon-xs" onclick={() => startNew('folder', target)} {...tip('New folder', null, target === '' ? null : `in ${target}`)}>
            <Icon name="newFolder" size={14} />
        </button>
    {/if}
    {@render head?.()}
</div>

{#snippet marks(path: string, worst: 'error' | 'warning' | undefined)}
    {#if worst === 'error'}<span class="file-problem sev-error" {...tip('Errors')}><Icon name="alert" size={12} /></span>
    {:else if worst === 'warning'}<span class="file-problem sev-warning" {...tip('Warnings')}><Icon name="warning" size={12} /></span>{/if}
    {#if changed.has(path)}<span class="mod" role="img" aria-label="uncommitted">M</span>{/if}
{/snippet}

{#snippet actions(path: string, label: string)}
    {#if canChange}
        <span class="row-acts">
            <button type="button" class="yk-icon-btn mini" tabindex="-1" onclick={() => startRename(path)} {...tip(`Rename ${label}`, 'F2')}><Icon name="edit" size={13} /></button>
            <button type="button" class="yk-icon-btn mini" tabindex="-1" onclick={() => remove(path)} {...tip(`Delete ${label}`, 'Delete')}><Icon name="trash" size={13} /></button>
        </span>
    {/if}
{/snippet}

{#snippet nameInput(depth: number, icon: 'files' | 'chevron')}
    <div class="row-btn naming" style:padding-left="{10 + depth * 14}px">
        <Icon name={icon} size={14} />
        <input
            class="yk-input name-field"
            class:is-invalid={problem !== null}
            aria-invalid={problem !== null}
            aria-label={naming?.kind === 'rename' ? 'New name' : naming?.kind === 'folder' ? 'Folder name' : 'File name'}
            spellcheck="false"
            autocomplete="off"
            bind:value={name}
            {@attach nameField}
            onkeydown={(e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    finishNaming(true);
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    const from = naming?.from ?? null;
                    naming = null;
                    if (from !== null) focusRow(from);
                }
            }}
            onblur={() => finishNaming(false)}
        />
    </div>
    {#if problem !== null && name !== ''}<div class="name-problem" role="alert" style:margin-left="{30 + depth * 14}px">{problem}</div>{/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<ul
    class="filelist"
    class:is-drop-top={dropInto === ''}
    class:is-dragging={dragging !== null}
    bind:this={list}
    onkeydown={onKey}
    oncontextmenu={(e) => openMenu(e, null, true)}
    ondragover={onDragOver}
    ondragleave={onDragLeave}
    ondrop={onDrop}
>
    {#each rows as row (`${row.kind}:${row.path}`)}
        {@const drop = inDrop(row.path)}
        {#if row.kind === 'new'}
            <li>{@render nameInput(row.depth, naming?.kind === 'folder' ? 'chevron' : 'files')}</li>
        {:else if naming?.kind === 'rename' && naming.from === row.path}
            <li>{@render nameInput(row.depth, row.kind === 'folder' ? 'chevron' : 'files')}</li>
        {:else if row.kind === 'folder'}
            {@const worst = row.open ? undefined : folderProblem(row.path)}
            <li class:is-drop={drop} class:is-drop-head={dropInto === row.path}>
                <button
                    type="button"
                    class="row-btn folder"
                    class:is-closed={!row.open}
                    class:is-dragged={dragging === row.path}
                    aria-expanded={row.open}
                    style:padding-left="{10 + row.depth * 14}px"
                    data-folder={row.path}
                    data-path={row.path}
                    draggable={canChange}
                    onclick={() => {
                        selected = { path: row.path, folder: true };
                        setFolder(row.path, !row.open);
                    }}
                    onfocus={() => (selected = { path: row.path, folder: true })}
                    oncontextmenu={(e) => openMenu(e, row.path, true)}
                    ondragstart={(e) => onDragStart(e, row.path)}
                    ondragend={endDrag}
                    {...tip(row.path)}
                >
                    <Icon name="chevron" size={14} />
                    <span>{row.name}</span>
                    <span class="grow"></span>
                    {@render marks(row.path, worst)}
                </button>
                {@render actions(row.path, 'folder')}
            </li>
        {:else if s.files[row.path] === undefined}
            {@const why = s.unread[row.path]}
            <li class:is-drop={drop}>
                <span
                    class="row-btn is-unread"
                    class:is-dragged={dragging === row.path}
                    role="button"
                    tabindex="-1"
                    style:padding-left="{10 + row.depth * 14}px"
                    data-path={row.path}
                    draggable={canChange}
                    onfocus={() => (selected = { path: row.path, folder: false })}
                    oncontextmenu={(e) => openMenu(e, row.path, false)}
                    ondragstart={(e) => onDragStart(e, row.path)}
                    ondragend={endDrag}
                    {...tip(row.path, null, why === undefined ? 'not text' : `not loaded: ${why}`)}
                >
                    <Icon name="files" size={14} />
                    <span>{row.name}</span>
                    <span class="grow"></span>
                    {@render marks(row.path, undefined)}
                </span>
                {@render actions(row.path, 'file')}
            </li>
        {:else}
            {@const f = row.path}
            {@const isRoot = s.roots.includes(f)}
            <li class:is-drop={drop}>
                <button
                    type="button"
                    class="row-btn"
                    class:is-current={f === s.activeFile}
                    class:is-dragged={dragging === f}
                    style:padding-left="{10 + row.depth * 14}px"
                    data-path={f}
                    draggable={canChange}
                    onclick={() => {
                        selected = { path: f, folder: false };
                        onOpen(f);
                    }}
                    onfocus={() => (selected = { path: f, folder: false })}
                    oncontextmenu={(e) => openMenu(e, f, false)}
                    ondragstart={(e) => onDragStart(e, f)}
                    ondragend={endDrag}
                    {...isRoot ? tip(f, null, 'compiles by itself') : tip(f)}
                >
                    <Icon name={isRoot ? 'doc' : 'files'} size={14} />
                    <span class:strong={row.depth === 0}>{row.name}</span>
                    <span class="grow"></span>
                    {@render marks(f, problemFiles.get(f))}
                </button>
                {@render actions(f, 'file')}
            </li>
        {/if}
    {/each}
</ul>

{#if menu}
    {@const at = menu}
    {@const into = at.path === null ? '' : at.folder ? at.path : parentOf(at.path)}
    <div class="ctx-menu" popover="manual" role="menu" tabindex="-1" aria-label="File" bind:this={menuEl} {@attach showMenu} {@attach dialogFocus}>
        {#if at.path !== null && !at.folder && s.files[at.path] !== undefined}
            {@const path = at.path}
            <button type="button" class="row-btn" role="menuitem" onclick={() => choose(() => onOpen(path))}>Open</button>
            <div class="pop-sep"></div>
        {/if}
        <button type="button" class="row-btn" role="menuitem" onclick={() => choose(() => startNew('file', into))}>
            <Icon name="newFile" size={14} />
            New file
        </button>
        <button type="button" class="row-btn" role="menuitem" onclick={() => choose(() => startNew('folder', into))}>
            <Icon name="newFolder" size={14} />
            New folder
        </button>
        {#if at.path !== null}
            {@const path = at.path}
            <div class="pop-sep"></div>
            <button type="button" class="row-btn" role="menuitem" onclick={() => choose(() => startRename(path))}>
                <Icon name="edit" size={14} />
                Rename
                <span class="grow"></span>
                <span class="tip-kbd">F2</span>
            </button>
            <button type="button" class="row-btn is-danger" role="menuitem" onclick={() => choose(() => remove(path))}>
                <Icon name="trash" size={14} />
                Delete
                <span class="grow"></span>
                <span class="tip-kbd">Delete</span>
            </button>
        {/if}
    </div>
{/if}
