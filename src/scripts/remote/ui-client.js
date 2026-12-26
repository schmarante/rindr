// UI page of a remote 3D window (notes/render-split.md stage 4): the panels of the player without an engine – the
// engine page (?engine) renders, its picture comes as video (remote/video.js), what it reports (toUi, the Scene Graph
// view's calls) arrives over the link (remote/link.js), commands go back by name. Input in the 3D area (pointer, wheel,
// keys) goes to the engine as fractions of the area and is replayed on its canvas.
// Pairing: ?remote=<session> – an engine tab of this browser (?engine=<session>); ?remote alone – an engine on another
// computer: a pairing link to open there, its answer code back here (WebRTC, distributed/rtc.js).
import { broadcastTransport, createLink } from './link.js';
import { createVideoReceiver, MAX_VIDEO_PIXELS } from './video.js';
import { createStatusLine } from '../ui/status-line.js';
import { createHqStatus } from '../ui/hq-status.js';
import { createBucketLabels } from '../ui/bucket-labels.js';
import { SceneGraphView } from '../ui/scene-graph-view.js';
import { installKeys } from '../ui/keys.js';
import { createDropArea } from '../ui/drop.js';
import { eventTarget } from '../shadow-dom.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { KI } from '../config.js';
import { PANEL_READS } from './engine-host.js';
import { createMaterialsMirror } from './materials-mirror.js';
import { MATERIAL_MIME } from '../material-mime.js';
import { TAB_ID } from '../material-transfer.js';

/** @param {object} options  rindr-player.js: { dom, host, preloader, … } */
export async function createRemoteUi(options) {
    const { dom } = options;
    const [{ ViewModeBar }, { ViewCube }, { PropertiesPanel }, { MaterialPanel }] = await Promise.all([import('../view-mode.js'), import('../view-cube.js'),
        import('../properties.js'), import('../material-panel.js')]);
    const preloader = options.preloader ?? dom.getElementById('preloader');
    preloader?.remove();

    const { transport, video: videoTransport, files: filesTransport } = await transportFor(options);
    const link = createLink(transport);
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));

    // --- the panels: views of what the engine reports ---
    const fileInput = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true });
    fileInput.onchange = () => { sendFiles([...fileInput.files].map(file => ({ path: file.name, file }))); fileInput.value = ''; };
    options.host.append(fileInput);
    const statusLine = createStatusLine(dom, { onOpenFile: () => fileInput.click() });
    // calls with files (models, pictures to relink …): over their own channel when there is one – input, panels and
    // commands go on meanwhile; their transfer as progress (then the engine's own status again)
    let engineStatus = null;
    if (filesTransport) {
        const fileLink = createLink(filesTransport);
        const plainCall = link.call;
        link.call = (method, ...args) => {
            const file = firstFile(args);
            if (!file) return plainCall(method, ...args);
            const label = t('remote.uploading', { name: file.name || '' });
            const show = (sent, total) => statusLine.render({ progress: { visible: true, label, fraction: total ? sent / total : null } }, 'progress');
            show(0, 0);
            const done = () => statusLine.render(engineStatus ?? { progress: { visible: false } }, 'progress');
            return fileLink.callWith(method, args, { onProgress: show }).finally(done);
        };
    }
    const hqStatus = createHqStatus(dom, { onCancel: () => call('cancel') });
    const viewModeBar = new ViewModeBar(dom.getElementById('view-mode'), mode => call('mode', mode));
    const viewCube = new ViewCube(dom.getElementById('view-cube'), {
        onSelect: dir => call('cube', 'onSelect', dir),
        onOrbitStart: () => call('cube', 'onOrbitStart'),
        onOrbit: (dx, dy) => call('cube', 'onOrbit', dx, dy),
        onOrbitEnd: () => call('cube', 'onOrbitEnd'),
    });
    const sceneView = new SceneGraphView(dom.getElementById('scene-graph'), {
        rows: expanded => link.call('tree', 'rows', [...expanded]),
        ...Object.fromEntries(['visible', 'select', 'toggleSelect', 'activate', 'warn', 'skeleton', 'hover']
            .map(name => [name, (...args) => call('tree', name, ...args)])),
    });
    // the properties panel: its ctx from the engine's form – reads from what the engine's panel read (sent with each panel
    // message, after each command anew), every other call a command to the engine
    const panelShape = await link.call('panelShape');
    const panelCtx = panelShape && remotePanelCtx(panelShape, link);
    const properties = panelCtx && new PropertiesPanel(dom.getElementById('properties'), panelCtx);
    if (panelCtx) panelCtx.onPreview = () => properties.refreshEnvironmentPreview();
    // the panel built from the engine's values: what it reads and is not here yet is fetched, then it is built again
    const showPanel = fn => panelCtx?.render(fn);
    // values that changed on the engine (camera, focus, gizmo …): fetched anew, then the panel's fields refreshed
    // (one per kind at a time – while orbiting the camera values come every frame: the newest is fetched after the running one)
    const refreshing = new Map();   // kind → 'running' | 'again'
    const refreshPanel = (prefixes, fn) => {
        const kind = prefixes.join();
        if (refreshing.has(kind)) { refreshing.set(kind, 'again'); return; }
        refreshing.set(kind, 'running');
        panelCtx?.refresh(prefixes).then(() => showPanel(fn)).finally(() => {
            const again = refreshing.get(kind) === 'again';
            refreshing.delete(kind);
            if (again) refreshPanel(prefixes, fn);
        });
    };
    // the material panel on a mirror of the engine's materials (remote/materials-mirror.js); its hooks are engine commands
    let selected = null;   // the selected entry as the panel got it (a part: materials can be assigned)
    const isPart = () => ['node', 'model', 'surface', 'selection'].includes(selected?.kind);
    const materialState = await link.call('materials.state');
    const mirror = materialState && createMaterialsMirror(link, materialState);
    const hook = name => (...args) => link.call('materials.hook', name, args).catch(err => console.warn(`[Remote] ${name}:`, err.message));
    const materialPanel = mirror && new MaterialPanel(dom.getElementById('materials'), mirror.manager, {
        editing: true,
        hasSelection: () => isPart(),
        onAssignToSelection: hook('onAssignToSelection'),
        onOpenNodeEditor: (id, nodeId) => nodes.open(id, nodeId),
        onCurrentChange: id => nodes.follow(id),
        onMergeDuplicates: hook('onMergeDuplicates'),
        onExportMaterial: hook('onExportMaterial'),
        onImportMaterials: hook('onImportMaterials'),
        onSelectUsers: hook('onSelectUsers'),
        thumbs: mirror.previews,
    });
    link.on('materials', m => mirror?.apply(m));
    // the node editor here, on the mirrored materials (its previews and the pictures from the file come from the engine)
    const nodes = createRemoteNodes(dom, link, mirror, () => materialPanel);
    // the engine's notices and dialogs here (buttons call back to the engine; a dialog's answer is the call's answer)
    const [{ showNotice }, dialogs] = await Promise.all([import('../notice.js'), import('../dialog.js')]);
    const notices = new Map();
    link.on('notice', n => notices.set(n.id, showNotice({ ...n, anchor: options.host,
        actions: n.actions.map((a, i) => ({ ...a, onClick: () => link.call('notice.action', n.id, i).catch(() => {}) })) })));
    link.on('noticeClose', id => { notices.get(id)?.close(); notices.delete(id); });
    link.handle('dialog', (kind, o) => (kind === 'confirm' ? dialogs.confirmDialog({ ...o, anchor: options.host }) : dialogs.choiceDialog({ ...o, anchor: options.host })));
    // settings window (gear in the bar): the renderer's settings from the engine by name; AI and BIM settings are this
    // browser's (as in the app); the render clients are the engine's (it is the master)
    const setupState = { value: await link.call('setup.state') };
    const settingsUi = await createSettings(dom, viewModeBar, setupState, link);
    // the play bar of animations: its state from the engine, play/scrub/clip as commands
    const { createPlaybar, showPlaybar } = await import('../animation.js');
    const playbar = createPlaybar(dom.getElementById('playbar'), Object.fromEntries(['onPlay', 'onScrub', 'onScrubEnd', 'onClip']
        .map(name => [name, (...args) => call('playbar', name, ...args)])), { t });
    playbar.setVisible(false);
    // undo steps of this page's windows (their own state): the closures stay here, the engine records a step that calls
    // back (history.run) – Ctrl+Z on either page undoes them in order with the engine's own steps
    const remoteSteps = new Map();
    let stepSeq = 0;
    const recordRemote = step => {
        const id = ++stepSeq;
        remoteSteps.set(id, step);
        call('history.record', { label: step.label, mergeKey: step.mergeKey ?? null, id });
    };
    link.handle('history.run', (id, which) => { remoteSteps.get(id)?.[which]?.(); });
    // the HDRI editor: here with its own worker for its canvas; the scene gets the description (rendered on the engine)
    const hdri = createRemoteHdri(dom, options, link, recordRemote);
    if (panelCtx?.hdriEditor) panelCtx.hdriEditor.isOpen = id => hdri.isOpen(id);   // the pencil: this page's editor
    // the asset window: its rows from the engine (with show/render/refresh), relinking = dropping files on it (sent with
    // { relink }), loading textures from their servers as engine commands
    const assets = createRemoteAssets(options, link);
    // the bar's other tools: undo/redo/reset and explode (engine commands, their state from the engine), render (the export
    // dialog here, the picture from the engine), GLB (the file comes as a download), hide the panels, full screen (this page)
    const command = name => call('command', name);
    const tools = {
        explode: viewModeBar.addTool({ icon: icon('explode', 'size-4'), label: t('toolbar.explodeLabel'), title: t('toolbar.explode'), onClick: () => command('toggleExplode'), start: true }),
        undo: viewModeBar.addTool({ icon: icon('undo', 'size-4'), title: t('toolbar.undo'), onClick: () => command('undo'), start: true, group: 'history' }),
        redo: viewModeBar.addTool({ icon: icon('redo', 'size-4'), title: t('toolbar.redo'), onClick: () => command('redo'), start: true, group: 'history' }),
    };
    viewModeBar.addTool({ icon: icon('reset', 'size-4'), title: t('toolbar.resetModel'), onClick: () => command('resetModel'), start: true, group: 'history' });
    viewModeBar.addTool({ icon: icon('download', 'size-4'), title: t('toolbar.exportGlb'), onClick: () => command('exportGlb'), group: 'scene' });
    const assetsTool = viewModeBar.addTool({ icon: icon('assets', 'size-4'), title: t('toolbar.assets'), onClick: () => (assets.isOpen ? assets.call('hide', []) : command('showAssets')), group: 'scene' });
    tools.assets = (on, title, missing) => { assetsTool(on, title); assetsTool.button.classList.toggle('text-amber-300', missing > 0); };
    const imageExport = createRemoteExport(options, link, () => settingsUi.showDistributed(), () => dom.getElementById('viewport'));
    viewModeBar.addCompanion({ icon: icon('teapot', 'size-4'), title: t('toolbar.render'), onClick: () => imageExport.open() });
    let uiHidden = false;
    const setUiTool = viewModeBar.addTool({ icon: icon('panels', 'size-4'), title: t('toolbar.hideUi'), onClick: () => toggleUi() });
    function toggleUi(hidden = !uiHidden) {
        uiHidden = hidden;
        options.uiRoot?.classList.toggle('ui-hidden', hidden);
        setUiTool(hidden, t(hidden ? 'toolbar.showUi' : 'toolbar.hideUi'));
    }
    const fullscreenEl = document.documentElement;
    const setFullTool = viewModeBar.addTool({ icon: icon('fullscreen', 'size-4'), title: t('toolbar.fullscreen'),
        onClick: () => (document.fullscreenElement ? document.exitFullscreen() : fullscreenEl.requestFullscreen()).catch(() => {}) });
    document.addEventListener('fullscreenchange', () => {
        const full = document.fullscreenElement === fullscreenEl;
        setFullTool(full, t(full ? 'toolbar.exitFullscreen' : 'toolbar.fullscreen'));
        setFullTool.button.innerHTML = icon(full ? 'fullscreen-exit' : 'fullscreen', 'size-4');
    });
    link.on('download', file => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file);
        a.download = file.name || 'rindr';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    link.on('thumbs', m => mirror?.thumbsMessage(m));
    // what the engine reports (viewer.js toUi) – the parts this page has
    let bucketLabels = null;
    const toUi = {
        panel: item => { selected = item; panelCtx?.clear(); showPanel(() => properties?.show(item)); },
        selectionMaterials: (ids, { select = true } = {}) => (select ? materialPanel?.setSelection(ids) : materialPanel?.refresh(ids)),
        openMaterial: (id, tab) => materialPanel?.open(id, tab),
        cameraValues: () => refreshPanel(['params.camera'], () => properties?.refreshCamera()),
        focusValues: () => refreshPanel(['params.dof'], () => properties?.refreshFocus()),
        viewState: state => showPanel(() => properties?.refreshViewState(state)),
        environmentPreview: () => refreshPanel(['params.environment'], () => properties?.refreshEnvironmentPreview()),
        status: (state, part) => { engineStatus = state; statusLine.render(state, part); },
        hq: {
            pathTracing: data => hqStatus.showPathTracing(data),
            distributed: data => hqStatus.showDistributed(data),
            invalidate: () => hqStatus.invalidate(),
            endDistributed: () => hqStatus.endDistributed(),
        },
        // the buckets being rendered over the engine's picture: drawn here (the engine sends only the data)
        buckets: state => (bucketLabels ??= createBucketLabels(dom.getElementById('viewport'))).draw(state),
        tree: () => sceneView.render(),
        mode: (mode, modeOptions) => viewModeBar.set(mode, modeOptions),
        tool: (name, ...args) => tools[name]?.(...args),
        playbar: state => showPlaybar(playbar, state),
        assets: (method, ...args) => assets.call(method, args),
        hdri: { open: doc => hdri.open(doc), close: () => hdri.close() },
        nodes: { open: (id, nodeId) => nodes.open(id, nodeId), follow: id => nodes.follow(id) },
        ies: createRemoteIes(dom, link),
        settings: () => link.call('setup.state').then(s => { setupState.value = s; settingsUi.refresh(); }).catch(() => {}),
        dist: () => settingsUi.refreshDistributed(),
        view: matrix => viewCube.update(matrix),
    };
    link.on('toUi', ({ path, args }) => {
        const fn = path.reduce((o, k) => o?.[k], toUi);
        if (typeof fn === 'function') fn(...args);
    });
    link.on('tree', ({ m, a }) => sceneView[m](...a));
    link.on('panelRefresh', () => refreshPanel(['params.transform', 'params.partSize'], () => panelCtx.transformChanged()));

    // the right-click menu: the engine says what is in it, shown here at the pointer (3D area or a Scene Graph row)
    const { QuadMenu } = await import('../quad-menu.js');
    const { layerFor } = await import('../shadow-dom.js');
    const quadMenu = new QuadMenu(layerFor(dom.getElementById('viewport')));
    let menuAt = { x: 0, y: 0 };
    link.on('quadMenu', panels => quadMenu.open(menuAt.x, menuAt.y, panels.map((p, pi) => ({ ...p,
        items: p.items.map((it, ii) => ({ ...it, onClick: () => call('quadMenu.action', pi, ii) })) }))));
    dom.querySelector('#scene-graph [data-tree-list]').addEventListener('contextmenu', e => {
        const key = sceneView.keyAt(e.target);
        if (key === null) return;
        e.preventDefault();
        menuAt = { x: e.clientX, y: e.clientY };
        call('treeMenu', key);
    });

    // --- the 3D area: the engine's picture, input back to it ---
    const viewport = dom.getElementById('viewport');
    const canvas = document.createElement('canvas');
    canvas.className = 'block size-full object-contain';   // (a picture of another aspect than the view: letterboxed)
    canvas.style.touchAction = 'none';
    viewport.prepend(canvas);
    // ?debug: the video's numbers bottom left – size, codec, frames a second encoded / shown here, bit rate (sent and
    // aimed at), frames dropped (way full / encoder busy)
    let shown = 0;
    const videoInfo = new URLSearchParams(location.search).has('debug') ? document.createElement('div') : null;
    if (videoInfo) {
        videoInfo.className = 'pointer-events-none absolute bottom-28 left-4 z-30 rounded bg-black/60 px-2 py-1 font-mono text-[11px] text-white/80 backdrop-blur-sm';
        viewport.append(videoInfo);
        link.on('videoStats', s => {
            videoInfo.textContent = `video ${s.size?.join('×')} ${s.codec}${s.hardware ? ' hw' : ' sw'} · ${s.fps} fps → ${shown} shown · ${s.mbit}/${s.target} Mbit/s · dropped ${s.congested} way, ${s.busy} encoder · scale ${s.scale}${s.qp != null ? ` · qp ${s.qp}` : ''}`;
            shown = 0;
        });
    }
    const video = createVideoReceiver(canvas, { onBehind: () => link.notify('video.keyFrame'), onFrame: () => { shown++; } });
    link.on('video', m => video.receive(m));
    link.on('cursor', cursor => { canvas.style.cursor = cursor; });   // the engine canvas's pointer (crosshair while picking)
    if (videoTransport) videoTransport.onmessage = m => video.receive(m);
    // the transform gizmo: drawn here over the video, its pointer gestures stay here
    const gizmo = createRemoteGizmo(canvas, link);
    let gizmoGesture = false;

    // pointer and wheel as fractions of the area, batched per frame (moves merged – the newest counts)
    let queue = [];
    const flush = () => { if (queue.length) { link.notify('input', queue); queue = []; } };
    const send = e => {
        if ((e.type === 'pointermove' || e.type === 'dragover') && queue.at(-1)?.type === e.type) queue.pop();
        queue.push(e);
        if (queue.length === 1) requestAnimationFrame(flush);
    };
    const where = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
    const mods = e => ({ shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
        canvas.addEventListener(type, e => {
            if (type === 'pointerdown') {
                canvas.setPointerCapture(e.pointerId);
                gizmo.shift = e.shiftKey;   // Shift at the start of a gizmo drag: a copy is moved
                if (gizmo.busy) gizmoGesture = true;
            }
            if (gizmoGesture) {   // on the gizmo: not the engine's (no orbit, no selection)
                if (type === 'pointerup' || type === 'pointercancel') gizmoGesture = false;
                return;
            }
            if (type === 'pointerup' && e.button === 2) menuAt = { x: e.clientX, y: e.clientY };
            send({ type, ...where(e), button: e.button, buttons: e.buttons, ...mods(e) });
        });
    }
    canvas.addEventListener('pointerleave', e => send({ type: 'pointerleave', ...where(e), ...mods(e) }));
    canvas.addEventListener('wheel', e => { e.preventDefault(); send({ type: 'wheel', ...where(e), deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ...mods(e) }); }, { passive: false });
    canvas.addEventListener('dblclick', e => send({ type: 'dblclick', ...where(e), button: e.button, ...mods(e) }));
    canvas.addEventListener('contextmenu', e => { e.preventDefault(); send({ type: 'contextmenu', ...where(e), button: 2, ...mods(e) }); });
    // a material dragged onto the 3D view: the engine picks the part under the pointer (lit in the picture), assigns it on
    // the drop – dragover only when the pointer or Alt changed (it fires ~every 50 ms)
    let dragKey = '';
    canvas.addEventListener('dragover', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        const key = `${e.clientX},${e.clientY},${e.altKey}`;
        if (key !== dragKey) { dragKey = key; send({ type: 'dragover', ...where(e), ...mods(e) }); }
    });
    canvas.addEventListener('dragleave', e => { dragKey = ''; send({ type: 'dragleave', ...where(e), ...mods(e) }); });
    canvas.addEventListener('drop', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        dragKey = '';
        send({ type: 'drop', ...where(e), ...mods(e), data: materialDropData(e) });
    });
    // … and onto a row of the Scene Graph (by its key)
    const treeList = dom.querySelector('#scene-graph [data-tree-list]');
    let treeKey = null;
    const rowKey = e => e.target?.closest?.('[data-key]')?.dataset.key ?? null;
    treeList.addEventListener('dragover', e => {
        if (!isMaterialDrag(e)) return;
        const key = rowKey(e);
        if (!key) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (key !== treeKey) { treeKey = key; call('materialDrop.over', key); }
    });
    treeList.addEventListener('dragleave', () => { treeKey = null; call('materialDrop.over', null); });
    treeList.addEventListener('drop', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        treeKey = null;
        call('materialDrop.drop', rowKey(e), materialDropData(e), e.altKey);
    });
    // keys: the shortcuts by command name (ui/keys.js), the rest (orbit keys) replayed
    installKeys({
        owns: () => true, targetOf: eventTarget, editing: true, selecting: true, panels: true,
        run: (name, arg) => {
            if (name === 'toggleUi') toggleUi();
            else if (name === 'escape' && nodes.isOpen) nodes.close();   // an open node editor closes first (as in the app)
            else call('key', name, arg);
            return true;
        },
    });

    // the size of the 3D area: the engine renders at it (pixel ratio limited – the hardware encoder takes ≤ 1920 × 1080)
    // (HiDPI, any aspect ratio: the screen's pixel ratio – MAX_VIDEO_PIXELS at most; the engine picks the video's codec and
    // scale – remote/video.js)
    const reportSize = () => {
        const width = Math.max(1, Math.round(viewport.clientWidth)), height = Math.max(1, Math.round(viewport.clientHeight));
        const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_VIDEO_PIXELS / (width * height)));
        call('viewSize', { width, height, dpr });
    };
    let sizeTimer = 0;
    new ResizeObserver(() => { clearTimeout(sizeTimer); sizeTimer = setTimeout(reportSize, 150); }).observe(viewport);

    // files dropped or opened: sent to the engine, which opens them as if dropped there
    function sendFiles(files, how) { call('files', files, how); }
    createDropArea(dom, {
        owns: () => true, enabled: () => true, hasModel: () => assets.rows.some(r => r.kind === 'model' && r.status === 'ok'),
        assets: { get isOpen() { return assets.isOpen; }, setDragActive: on => assets.call('setDragActive', [on]) },
        hasMissingAssets: () => assets.rows.some(r => r.status === 'missing'), isMaterialDrag, viewport, viewWidth: () => viewport.clientWidth,
        onCover: covered => statusLine.setCovered(covered), onFiles: (files, how) => sendFiles(files, how),
    });

    // the engine's state now: status line, view mode, Scene Graph
    const hello = await link.call('hello');
    engineStatus = hello.status;
    for (const part of ['message', 'progress', 'dark']) statusLine.render(hello.status, part);
    viewModeBar.set(hello.mode.mode, hello.mode.options);
    if (hello.tree.prepare) sceneView.prepare({ ...hello.tree.prepare, reset: true });
    sceneView.expand(hello.tree.expanded);
    sceneView.render();
    reportSize();
    link.onclose = () => statusLine.render({ message: { kind: 'text', text: t('remote.disconnected'), visible: true } }, 'message');
    return { link };
}

// ?remote=<session>: a tab of this browser; ?remote (no session): another computer, paired by code
async function transportFor(options) {
    const session = new URLSearchParams(location.search).get('remote');
    if (session) return { transport: broadcastTransport(session, 'ui') };
    const [{ createOffer, channelTransport }, { showPairing }] = await Promise.all([import('../distributed/rtc.js'), import('./pairing-view.js')]);
    const offer = await createOffer({ extra: ['video', 'files'] });
    const link = `${location.origin}${location.pathname}?engine#pair=${offer.code}`;
    const view = showPairing(options.host, { role: 'ui', link });
    for (;;) {
        const code = await view.answer();
        try {
            const [channel, videoChannel, filesChannel] = await Promise.all([offer.accept(code), offer.channels.video, offer.channels.files]);
            view.close();
            return { transport: channelTransport(channel), video: channelTransport(videoChannel), files: channelTransport(filesChannel, { buffer: FILES_BUFFER }) };
        } catch (err) {
            view.fail(err?.message || String(err));
        }
    }
}

/**
 * The properties panel's ctx on the UI page, built from the engine's form (engine-host.js shape): reads come from values
 * fetched from the engine (panel.read) – render(fn) builds the panel, fetches what it read and was missing, and builds it
 * again until nothing is missing (a few rounds: what a panel reads can depend on what it read before); commands go to the
 * engine (panel.write), then every value read so far is fetched anew; rebuilding asks the engine to show the selection
 * again (reshow – its panel message rebuilds this one). The environment preview comes as pixels, BIM properties on demand.
 */
function remotePanelCtx(shape, link) {
    const cache = new Map();   // JSON [path, args] → value
    let missing = new Map();   // JSON [path, args] → [path, args] read but not here
    const transformListeners = [];
    const bimOpen = new Set();
    let preview = null, previewWanted = null;   // { key, image } of the environment preview
    let generation = 0;
    const read = (path, args) => {
        const key = JSON.stringify([path, args]);
        if (!cache.has(key)) { missing.set(key, [path, args]); return undefined; }
        return structuredClone(cache.get(key));
    };
    const fetchValues = async calls => {
        const values = await link.call('panel.read', calls);
        calls.forEach((c, i) => cache.set(JSON.stringify(c), values[i]));
    };
    // a command of the panel; a slider sends one per input event – at most one per field on its way, a newer value
    // replaces the one waiting (the same path, the same fields of its patch; another field is another write). Sent one by
    // one, every step queued up on the engine and the way back: the UI showed the slider's picture seconds late
    const writes = new Map();   // coalescing key → { args, waiting: [resolve], running }
    const writeKey = (path, args) => path + JSON.stringify(args.map(a => (a && typeof a === 'object' && !Array.isArray(a) && !('undo' in a) ? Object.keys(a).sort() : a)));
    const write = (path, args) => new Promise(resolve => {
        const key = writeKey(path, args);
        let w = writes.get(key);
        if (w) { w.args = args; w.waiting.push(resolve); return; }
        w = { args, waiting: [resolve] };
        writes.set(key, w);
        const send = async () => {
            const { args: now, waiting } = w;
            w.waiting = [];
            w.args = null;
            const value = await link.call('panel.write', path, now).catch(err => { console.warn(`[Remote] ${path}:`, err.message); return undefined; });
            const refreshed = refreshAll();
            if (w.args) send(); else writes.delete(key);   // the newest value on its way while the values are read
            await refreshed;
            waiting.forEach(done => done(value));   // (answered once the panel's values are fresh, as before)
        };
        send();
    });
    // the values read so far anew after a command – one round at a time, one more if commands came meanwhile
    let refreshing = null, refreshAgain = false;
    const refreshAll = () => {
        if (refreshing) { refreshAgain = true; return refreshing; }
        refreshing = (async () => {
            do { refreshAgain = false; await ctx.refresh(['']).catch(() => {}); } while (refreshAgain);
            refreshing = null;
        })();
        return refreshing;
    };
    const build = (form, path) => {
        const o = {};
        for (const [name, v] of Object.entries(form)) {
            const at = path ? `${path}.${name}` : name;
            if (v === 'f') {
                if (at === 'params.transform.onChange') o[name] = fn => transformListeners.push(fn);
                else if (at === 'params.environment.preview') o[name] = (w, h) => previewImage(w, h);
                // IFC properties: whether there are some (a value), the sections loaded on demand
                else if (at === 'bim') o[name] = key => (read(at, [key]) ? { openSections: bimOpen, load: () => link.call('panel.bim', key) } : null);
                else if (PANEL_READS.has(name)) o[name] = (...args) => read(at, args);
                else o[name] = (...args) => write(at, args);
            } else if (v && typeof v === 'object' && !('value' in v)) o[name] = build(v, at);
            else o[name] = v.value;   // plain values (kinds, presets …) as the engine has them
        }
        return o;
    };
    // the preview at the canvas size asked for: the last one while a new one comes, then drawn again
    function previewImage(width, height) {
        const key = `${width}x${height}`;
        if (previewWanted !== key) {
            previewWanted = key;
            link.call('panel.preview', width, height).then(p => {
                previewWanted = null;
                preview = p && { key, image: new ImageData(new Uint8ClampedArray(p.data.buffer, p.data.byteOffset, p.data.byteLength), p.width, p.height) };
                ctx.onPreview?.();
            }).catch(() => { previewWanted = null; });
        }
        return preview?.key === key ? preview.image : null;
    }
    const ctx = build(shape, '');
    Object.assign(ctx, {
        clear() { cache.clear(); },
        /** build (fn) with the engine's values – the newest call wins */
        async render(fn) {
            const mine = ++generation;
            for (let round = 0; round < 8; round++) {
                missing = new Map();
                let error = null;
                try { fn(); } catch (err) { error = err; }
                if (!missing.size) { if (error) console.warn('[Remote] panel:', error.message); return; }
                await fetchValues([...missing.values()]);
                if (mine !== generation) return;
            }
        },
        /** fetch again the values read so far whose path starts with one of the prefixes ('' = all) */
        async refresh(prefixes) {
            const calls = [...cache.keys()].map(k => JSON.parse(k)).filter(([path]) => prefixes.some(p => path.startsWith(p)));
            if (calls.length) await fetchValues(calls);
        },
        reshow: () => link.call('panel.reshow').catch(() => {}),
        transformChanged: () => transformListeners.forEach(fn => fn()),
    });
    return ctx;
}

// the settings window of the UI page (setup-menu.js + ui/setup-gui.js like the app): values from the engine (state.value)
async function createSettings(dom, viewModeBar, state, link) {
    const [{ SetupMenu }, { buildAbout }, { kiSettings }, { floatWindow }, { buildSetupSections }] = await Promise.all([
        import('../setup-menu.js'), import('../about.js'), import('../ki-gemini.js'), import('../float-window.js'), import('../ui/setup-gui.js')]);
    const clients = state.value.distributed ? await remoteClients(link) : null;
    const root = dom.getElementById('setup-menu');
    let open = false;
    const setup = new SetupMenu(root, t('setup.title'), { onClose: () => setOpen(false) });
    const gear = viewModeBar.addTool({ icon: icon('settings', 'size-4'), title: t('toolbar.setup'), onClick: () => setOpen(!open) });
    const win = floatWindow(root, setup.header, { storeKey: 'rindr.setup.window', width: 560, height: 420, minWidth: 440, minHeight: 240 });
    function setOpen(on) {
        open = on;
        gear(on);
        root.hidden = !on;
        if (on) win.apply();
    }
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));
    const s = () => state.value;
    const bcfAuthor = {
        get: () => { try { return localStorage.getItem('rindr.bcf.author') || ''; } catch { return ''; } },
        set: v => { try { localStorage.setItem('rindr.bcf.author', v); } catch { /* storage blocked */ } },
    };
    buildSetupSections(setup, {
        hq: { supported: s().hq.supported, adaptiveSupported: s().hq.adaptiveSupported, get on() { return s().hq.on; }, set: on => { s().hq.on = on; call('setup.hq', on); } },
        options: { get: name => s().options[name], set: (name, value) => { s().options[name] = value; call('setup.option', name, value); } },
        benchmark: null,
        tessellation: { presets: s().tessellation.presets, get: () => s().tessellation.value, set: q => { s().tessellation.value = q; call('setup.tessellation', q); }, built: () => {} },
        ki: { settings: kiSettings, config: KI },
        bim: { author: bcfAuthor },
        distributed: clients?.build ?? null,
        about: { build: buildAbout, gpu: s().gpu, onLanguage: null },
    });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && open) setOpen(false); }, true);
    return {
        refresh: () => setup.refresh(),
        refreshDistributed: () => clients?.refresh(),
        showDistributed: () => { if (!clients) return; setOpen(true); setup.show('distributed'); },
    };
}

// the render clients of the engine (it is the master) in the settings: distributed/settings.js on a copy of its state
// (dist.state – anew when the engine reports a change), switches as commands; pairing a render computer in the network
// through the engine (its connection carries the client)
async function remoteClients(link) {
    const { buildDistributedSection } = await import('../distributed/settings.js');
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));
    let st = await link.call('dist.state');
    const settings = { ...st.settings };
    const master = {
        get job() {
            const j = st.job;
            return j && { ...j, perClient: new Map(j.perClient), pending: new Map(j.pending.map((p, i) => [i, p])) };
        },
        list: () => st.clients,
        get clients() { return { size: st.clients.length }; },
        get running() { return !!st.job && !st.job.finished; },
        setRenderLocal: on => call('dist.setRenderLocal', on),
    };
    let section = null;
    return {
        build: s => {
            section = buildDistributedSection(s, {
                master, settings,
                remote: true,   // the master is the render computer (its own buckets: "Render computer", not "This computer")
                save: () => call('dist.setBucket', settings.bucket),
                cancel: () => call('dist.cancel'),
                // no render client tab: next to an engine page in the same browser a tab got no GPU work done (its
                // pipelines never compiled – notes/render-split.md); render slaves pair as computers (RINDR-Render)
                openClient: null,
                pair: {
                    async create() {
                        const { id, code } = await link.call('dist.offer');
                        return { code, accept: answer => link.call('dist.accept', id, answer), close: () => call('dist.closeOffer', id) };
                    },
                },
                get lastResult() { return st.lastResult; },
            });
        },
        async refresh() {
            st = await link.call('dist.state').catch(() => st);
            Object.assign(settings, st.settings);
            section?.refresh();
        },
    };
}

// the export dialog of the UI page (image-export.js): sizes from the engine, the picture rendered there – also distributed
// (the engine is the master of the render clients) and as light passes (EXR/PSD, transparent PNG); the file comes back as
// bytes and is saved here
function createRemoteExport(options, link, manageClients, viewportEl) {
    let info = { maxSize: 8192, samples: 128, width: 1280, height: 720, name: 'rindr', hasModel: false };
    let dist = { available: false, passes: false, clients: 0, local: true };
    let dialog = null;
    const refresh = () => Promise.all([link.call('export.info'), link.call('dist.info')]).then(([i, d]) => { info = i; dist = d; }).catch(() => {});
    const asCanvas = async bytes => {
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        bitmap.close();
        return canvas;
    };
    const FILE_TYPES = { png: 'image/png', exr: 'image/x-exr', psd: 'image/vnd.adobe.photoshop' };
    return {
        async open() {
            await refresh();
            if (!info.hasModel) return;
            dialog ??= (await import('../image-export.js')).createImageExport({
                layer: options.host,
                // (sent as PNG – lossless; a transparent one is the finished file, otherwise a canvas: the dialog makes
                // PNG or JPEG from it)
                // (size: { width, height } – export-size.js)
                exportImage: async (transparent, onProgress, isOpen, size = 1, samples = 0) => {
                    const png = new Blob([await link.call('export.image', transparent, size, samples, 'image/png')], { type: 'image/png' });
                    if (transparent) return png;
                    const bitmap = await createImageBitmap(png);
                    const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
                    canvas.getContext('2d').drawImage(bitmap, 0, 0);
                    bitmap.close();
                    return canvas;
                },
                getName: () => info.name,
                getSize: () => ({ width: info.width, height: info.height }),
                maxSize: () => info.maxSize,
                fileAspect: () => info.fileAspect ?? null,
                viewElement: viewportEl,
                samples: () => info.samples,
                onError: err => console.warn('[Remote] export:', err?.message || err),
                // (the dialog asks ready() while it draws: the engine's state of its opening)
                distributed: dist.available ? {
                    ready: () => ({ clients: dist.clients, local: dist.local }),
                    render: async (size, samples, transparent) => {
                        const bytes = await link.call('dist.render', size, samples, transparent, 'image/png');
                        return transparent ? new Blob([bytes], { type: 'image/png' }) : asCanvas(bytes);
                    },
                    manage: () => manageClients(),
                } : null,
                renderPasses: dist.passes ? async (size, samples, distributed, format) => {
                    const bytes = await link.call('dist.passes', size, samples, distributed, format);
                    return bytes && new Blob([bytes], { type: FILE_TYPES[format] });
                } : null,
            });
            dialog.open();
        },
    };
}

// the IES editor on the UI page (ies-editor.js): its starting state from the engine by the light's key; while a point is
// dragged the distribution is computed here from the shape (scene-lights.js), the shape goes to the engine as a preview;
// a release is one change with its undo step there. toUi.ies of the engine: open, reload (undo …), lights (gone → close)
function createRemoteIes(dom, link) {
    const states = new Map();   // key → { name, profile, shape, presets, preview }
    let editor = null;
    const fetchState = async key => { const st = await link.call('ies.state', key); states.set(key, st); return st; };
    const get = async () => {
        if (editor) return editor;
        const [{ IesEditor }, { curveValues, planesValues }] = await Promise.all([import('../ies-editor.js'), import('../scene-lights.js')]);
        const fromShape = shape => (shape.planes ? { rows: 360, values: planesValues(shape.planes) } : { rows: 1, values: curveValues(shape.curve) });
        editor = new IesEditor(dom.getElementById('ies-editor'), {
            name: key => states.get(key)?.name ?? '',
            profile: key => { const st = states.get(key); return st.preview ? fromShape(st.preview) : st.profile; },
            shape: key => states.get(key).shape,
            presets: [...states.values()][0]?.presets ?? [],
            onPreview: (key, shape) => { states.get(key).preview = shape; link.notify('ies.preview', { key, shape }); },
            onDrag: active => link.call('ies.drag', active).catch(() => {}),
            onCommit: (key, before, after) => link.call('ies.commit', key, before, after).catch(() => {}),
            onPreset: async (key, id) => { await link.call('ies.preset', key, id); await fetchState(key); },
            onExport: (key, text) => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
                a.download = `${(states.get(key)?.name || 'rindr').replace(/[\\/:*?"<>|]+/g, '_')}.ies`;
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            },
        });
        return editor;
    };
    return {
        open: async key => { await fetchState(key); (await get()).open(key); },
        reload: async key => { if (editor?.isOpen && editor.lightKey === key) { await fetchState(key); editor.load(key); } },
        lights: keys => { if (editor?.isOpen && !keys.includes(editor.lightKey)) editor.close(); },
    };
}

// the asset window on the UI page (assets.js) on the rows the engine sends with show/render/refresh
function createRemoteAssets(options, link) {
    let rows = [], win = null;
    const get = async () => (win ??= (await import('../assets.js')).createAssetsWindow({
        layer: options.host,
        rows: () => rows,
        onFiles: files => link.call('files', files, { relink: true }).catch(() => {}),
        remote: {
            count: () => rows.filter(r => r.url && r.status === 'missing').length,
            start: urls => link.call('assets.remoteStart', urls).catch(() => {}),
            cancel: () => link.call('assets.remoteCancel').catch(() => {}),
        },
    }));
    return {
        get rows() { return rows; },
        get isOpen() { return !!win?.isOpen; },
        call(method, args) {
            if (['show', 'render', 'refresh'].includes(method) && args[0]) rows = args[0];
            if (['show', 'setRemoteBusy', 'setRemoteFile', 'clearRemoteFiles'].includes(method)) get().then(w => w[method](...(method === 'show' ? [] : args)));
            else win?.[method](...(['render', 'refresh'].includes(method) ? [] : args));
        },
    };
}

// the HDRI editor on the UI page (hdri/hdri-editor.js): its canvas from a worker here, the scene from the description
// (hdri.apply – live small while dragging, final in its resolution, rendered on the engine); saving, copies, deleting,
// importing an .hdri.json and "+ cube" (a light where the 3D view is clicked – the engine sends the hit back) as engine
// commands; its undo steps stay here (recorded on the engine through recordRemote)
function createRemoteHdri(dom, options, link, recordRemote) {
    let editor = null, pick = null;
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));
    link.handle('hdri.lightHit', hit => pick?.onHit(hit));
    link.on('hdri.lightEnd', () => { const p = pick; pick = null; p?.onEnd?.(); });
    const get = async () => {
        if (editor) return editor;
        const [{ HdriEditor }, { HdriRenderService }] = await Promise.all([import('../hdri/hdri-editor.js'), import('../hdri/hdri-service.js')]);
        editor = new HdriEditor(dom.getElementById('hdri-editor'), {
            service: new HdriRenderService(),
            onApply: (pixels, { final }) => { if (editor.doc) link.notify('hdri.apply', { doc: editor.doc, final }); },
            onSave: doc => call('hdri.save', doc),
            onDuplicate: doc => call('hdri.duplicate', doc),
            onDelete: doc => call('hdri.delete', doc),
            onDrag: active => call('hdri.drag', active),
            onImport: () => {
                const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json' });
                input.onchange = () => { if (input.files[0]) call('hdri.import', input.files[0]); };
                input.click();
            },
            pickLight: hooks => {
                pick = hooks;
                call('hdri.pickLight').then(ok => { if (!ok && pick === hooks) { pick = null; hooks.onEnd?.(); } });
                return () => { if (pick === hooks) pick = null; call('hdri.pickCancel'); };
            },
            record: step => recordRemote(step),
            onClose: () => call('hdri.close'),
        });
        return editor;
    };
    return {
        open: async doc => (await get()).open(doc),
        close: () => editor?.close(),
        isOpen: id => !!editor?.isOpen && editor.docId === id,
    };
}

// the node editor on the UI page (node-editor.js) on the mirrored materials: node previews as pixels from the engine, the
// material's sphere from this page's panel, the pictures from the model file (texture id + preview) fetched per material
// before it opens and after its material changed; linking or replacing a picture as engine commands (files uploaded)
function createRemoteNodes(dom, link, mirror, panel) {
    let editor = null;
    const maps = new Map();   // material id → { [mapKey]: { id, thumb } }
    let slots = null;
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));
    const fetchMaps = async id => { if (slots) maps.set(id, await link.call('nodes.importMaps', id, slots)); };
    const get = async () => {
        if (editor) return editor;
        const [{ NodeEditor }, graph] = await Promise.all([import('../node-editor.js'), import('../material-graph.js')]);
        slots = graph.IMPORT_SLOTS;
        editor = new NodeEditor(dom.getElementById('node-editor'), mirror.manager, {
            // (the description of the editor's graph with the material's id – the engine takes its pictures from the file)
            preview: (def, nodeId, port, size) => link.call('nodes.preview', { ...def, id: editor.materialId }, nodeId, port, size),
            importMaps: id => maps.get(id) ?? {},
            clearOf: () => dom.getElementById('materials'),
            materialThumb: (id, size) => panel()?.thumbUrl(id, size),
            onThumbReady: cb => mirror.previews.addEventListener('ready', cb),
            downloadTexture: url => call('nodes.downloadTexture', url),
            linkFiles: files => call('nodes.linkFiles', files),
            replaceImportMap: (id, key, file) => call('nodes.replaceImportMap', id, key, file),
        });
        // a material's pictures changed (relinked, replaced): fetched again, the editor drawn anew
        mirror.manager.addEventListener('update', async e => {
            const id = e.detail?.id;
            if (!editor?.isOpen || id !== editor.materialId || !maps.has(id)) return;
            await fetchMaps(id);
            editor.render();
        });
        return editor;
    };
    return {
        async open(id, nodeId) {
            const ed = await get();
            await fetchMaps(id);
            ed.open(id);
            if (nodeId) requestAnimationFrame(() => ed.reveal(nodeId));
        },
        async follow(id) { if (editor?.isOpen) { await fetchMaps(id); editor.open(id); } },
        get isOpen() { return !!editor?.isOpen; },
        close: () => editor?.close(),
    };
}

// the files channel waits with little (1 MB): its waiting bytes go before the commands on the shared connection
const FILES_BUFFER = { high: 1024 * 1024, low: 256 * 1024 };

// the first file among a call's arguments (also in lists and { path, file } entries)
function firstFile(value, depth = 0) {
    if (value instanceof Blob) return value;
    if (depth > 3 || !value || typeof value !== 'object') return null;
    for (const v of Array.isArray(value) ? value : Object.values(value)) {
        const f = firstFile(v, depth + 1);
        if (f) return f;
    }
    return null;
}

const isMaterialDrag = e => !!e.dataTransfer?.types.includes(MATERIAL_MIME);

// the drag data of a dropped material for the engine: a material of this page's panel is one of the engine's (the panel
// mirrors them) – by its id there, not as a copy from another tab (the data names this page as its source)
function materialDropData(e) {
    const text = e.dataTransfer.getData(MATERIAL_MIME);
    try {
        const data = JSON.parse(text);
        if (data.id && data.tab === TAB_ID) return JSON.stringify({ id: data.id });
    } catch { /* not ours */ }
    return text;
}

// the engine's gizmos drawn here over the video – the selection's (move/rotate/scale) and a joint's of the skeleton view:
// threes TransformControls on a stand-in at each gizmo's place, with the engine's camera (gizmo, gizmoCamera) – hover and
// drag answer at once. A drag goes to the engine as the stand-in's world matrix (gizmo.begin/move/end, moves once per
// frame); the engine moves the object as with its own gizmo (undo, multi-selection, Shift copy), the picture follows with
// the video's delay. Loaded with the first attached gizmo (a three.js renderer for the overlay).
function createRemoteGizmo(canvas, link) {
    const overlay = document.createElement('canvas');
    overlay.className = 'pointer-events-none absolute inset-0 block size-full';
    canvas.after(overlay);
    canvas.parentElement.classList.add('relative');   // (the overlay's box)
    const states = new Map();   // source → state | null
    let parts = null, loading = null, cam = null, drawQueued = false;
    const gizmos = new Map();   // source → { handle, controls, dragging, moveQueued }
    const draw = () => {
        if (drawQueued || !parts) return;
        drawQueued = true;
        requestAnimationFrame(() => {
            drawQueued = false;
            const { renderer, scene, camera, size } = parts;
            const dpr = window.devicePixelRatio || 1, w = overlay.clientWidth, h = overlay.clientHeight;
            if (!w || !h) return;
            if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
            if (renderer.getSize(size).x !== w || size.y !== h) renderer.setSize(w, h, false);
            renderer.render(scene, camera);
        });
    };
    const gizmoOf = source => {
        let g = gizmos.get(source);
        if (g) return g;
        const { THREE, TransformControls, widenDragPlane, scene, camera } = parts;
        const handle = new THREE.Object3D();
        const controls = new TransformControls(camera, canvas);
        widenDragPlane(controls);
        scene.add(handle, controls.getHelper());
        g = { handle, controls, dragging: false, moveQueued: false };
        const sendMove = () => {
            g.moveQueued = false;
            if (!g.dragging) return;
            handle.updateMatrixWorld(true);
            link.notify('gizmo.move', { source, matrix: [...handle.matrixWorld.elements] });
        };
        controls.addEventListener('change', draw);
        controls.addEventListener('dragging-changed', e => {
            g.dragging = e.value;
            if (e.value) { link.call('gizmo.begin', source, api.shift).catch(() => {}); return; }
            sendMove();   // the last place before the end
            link.call('gizmo.end', source).catch(() => {});
            apply(source);
        });
        controls.addEventListener('objectChange', () => { if (!g.moveQueued) { g.moveQueued = true; requestAnimationFrame(sendMove); } });
        gizmos.set(source, g);
        return g;
    };
    const load = () => loading ??= (async () => {
        const [THREE, { TransformControls }, { widenDragPlane }] = await Promise.all([
            import('three/webgpu'), import('three/addons/controls/TransformControls.js'), import('../transform-state.js')]);
        const renderer = new THREE.WebGPURenderer({ canvas: overlay, alpha: true, antialias: true });
        await renderer.init();
        renderer.setClearColor(0x000000, 0);
        parts = { THREE, TransformControls, widenDragPlane, renderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), m: new THREE.Matrix4(), size: new THREE.Vector2() };
        applyCamera();
        for (const source of states.keys()) apply(source);
    })().catch(err => console.warn('[Remote] gizmo:', err?.message || err));
    // what an engine gizmo shows: attached (mode, space, size, place) or nothing; while dragging here the place is ours
    function apply(source) {
        const state = states.get(source);
        if (!parts) { if (state) load(); return; }
        if (!state && !gizmos.has(source)) return;
        const g = gizmoOf(source), { controls, handle } = g;
        if (!state) { if (controls.object) controls.detach(); draw(); return; }
        if (!g.dragging) {
            parts.m.fromArray(state.matrix).decompose(handle.position, handle.quaternion, handle.scale);
            handle.updateMatrixWorld(true);
        }
        if (controls.mode !== state.mode) controls.setMode(state.mode);
        if (controls.space !== state.space) controls.setSpace(state.space);
        controls.size = state.size;
        if (controls.object !== handle) controls.attach(handle);
        draw();
    }
    function applyCamera() {
        if (!parts || !cam) return;
        const { camera, m } = parts;
        Object.assign(camera, { fov: cam.fov, zoom: cam.zoom, near: cam.near, far: cam.far, aspect: cam.aspect });
        m.fromArray(cam.matrix).decompose(camera.position, camera.quaternion, camera.scale);
        camera.updateMatrixWorld(true);
        camera.projectionMatrix.fromArray(cam.projection);
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        draw();
    }
    link.on('gizmo', ({ source, state }) => { states.set(source, state); apply(source); });
    link.on('gizmoCamera', c => { cam = c; applyCamera(); });
    new ResizeObserver(() => draw()).observe(overlay);
    const api = {
        shift: false,
        /** the pointer is on a gizmo (an axis lit) or drags one */
        get busy() {
            for (const [source, g] of gizmos) if (states.get(source) && (g.controls.dragging || g.controls.axis !== null)) return true;
            return false;
        },
    };
    return api;
}
