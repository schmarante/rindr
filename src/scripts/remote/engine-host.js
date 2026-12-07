// Engine side of a remote 3D window (docs/render-split.md stage 4): this page renders, a UI page (?remote) shows the
// panels and the picture. What the engine reports to its UI (viewer.js toUi, the Scene Graph view's calls) goes over the
// link as well; the UI's commands come back by name; the canvas goes as video (remote/video.js); input from the UI's 3D
// area is replayed on the canvas as pointer/wheel/key events (orbiting, picking, gizmo work as here).
// Pairing: ?engine=<session> – a UI tab of this browser (?remote=<session>); ?engine#pair=<code> – a UI on another
// computer (WebRTC, the code from its pairing link; the answer code is shown here).
import { broadcastTransport, createLink } from './link.js';
import { startVideoSender } from './video.js';
import { MATERIAL_MIME } from '../material-mime.js';
import { MATERIAL_PRESETS, loadLibraryPresets } from '../material-presets.js';

// properties panel (properties.js) of the UI page: which calls into its ctx only read – the UI asks their values
// (panel.read), every other function is a command (panel.write); viewer.js panelCtx answers both, no panel here
// video bytes that may wait for the way to the UI (a key frame of a large picture ~100–300 KB) – more: frames dropped
const VIDEO_WAITING = 512 * 1024;

export const PANEL_READS = new Set(['get', 'list', 'available', 'shown', 'posed', 'poses', 'joint', 'inherited', 'info', 'only',
    'isLocked', 'isHidden', 'isOpen', 'partSize', 'splats', 'item', 'sceneSize', 'focusRange', 'currentLook', 'bim']);
const plain = value => { try { return value === undefined ? null : JSON.parse(JSON.stringify(value)); } catch { return null; } };
// the ctx's form for the UI page: functions ('f') and objects, plain values as such
const shapeOf = (obj, depth = 0) => Object.fromEntries(Object.keys(obj).map(k => {
    const v = obj[k];
    if (typeof v === 'function') return [k, 'f'];
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 3) return [k, shapeOf(v, depth + 1)];
    return [k, { value: plain(v) }];
}));
// a function of the ctx by its path ('params.light.get') with the object it belongs to
const resolve = (root, path) => {
    const names = path.split('.');
    const owner = names.slice(0, -1).reduce((o, k) => o?.[k], root);
    return { owner, name: names.at(-1) };
};

/**
 * @param {object} api  viewer.js: { toUi, sceneView, panelCtx (what the properties panel works with), showProperties(), refreshTree(),
 *                      keys(name, arg), cube, setViewMode(mode), mode(),
 *                      openFiles(files, how), cancel(), status(), refreshHq(), canvas, element, layer (windows), setViewSize({ width,
 *                      height, dpr }) }
 */
export async function startEngineHost(api) {
    let link = null, video = null, lastPrepare = null;
    const forward = (type, data) => { if (link) link.notify(type, data); };
    // without panels (api.headless): this page shows only the 3D view (and the pairing window) – what the engine reports
    // goes to the UI page alone; the template's status and panel areas stay hidden
    if (api.headless) {
        for (const id of ['loading', 'progress', 'pt-status', 'scene-graph', 'properties', 'materials', 'view-cube', 'view-mode', 'setup-menu', 'playbar']) {
            const el = api.dom.getElementById(id);
            if (el) el.style.display = 'none';
        }
    }
    const local = fn => (api.headless ? () => undefined : fn);
    const ctx = api.panelCtx;
    // gizmo moved (values of the selection): the UI's panel reads them anew
    ctx.params.transform.onChange(() => forward('panelRefresh'));

    // state the engine reports every frame (the HQ status): to the UI only when it changed – a new phase at once, progress
    // within one at most every THROTTLED ms (the last state always follows). Every frame flooded the channel: ~3000
    // messages a second without a frame limit, the files from the UI hardly got through the other way
    const THROTTLED = { 'hq.pathTracing': 100, buckets: 100 };
    const forgetSent = [];   // a new UI gets the state even if it did not change
    const throttled = path => {
        const every = THROTTLED[path.join('.')];
        let last = '', lastPhase = null, sentAt = 0, pending = null, timer = 0;
        forgetSent.push(() => { last = ''; lastPhase = null; });
        const flush = () => {
            clearTimeout(timer);
            timer = 0;
            if (!pending) return;
            forward('toUi', { path, args: pending });
            pending = null;
            sentAt = performance.now();
        };
        return args => {
            const json = JSON.stringify(args);
            if (json === last) return;
            last = json;
            pending = args;
            const phase = args[0]?.status?.phase ?? (args[0] === null ? 'none' : 'some');   // (buckets: a job's end at once)
            if (phase !== lastPhase || performance.now() - sentAt >= every) { lastPhase = phase; flush(); } else if (!timer) timer = setTimeout(flush, every - (performance.now() - sentAt));
        };
    };
    // everything the engine tells its UI (toUi, also nested groups like hq.*) – here and to the remote UI
    const wrap = (target, path) => {
        for (const [name, value] of Object.entries(target)) {
            if (typeof value === 'function') {
                const shown = local(value);
                const full = [...path, name];
                const send = THROTTLED[full.join('.')] ? throttled(full) : args => forward('toUi', { path: full, args });
                target[name] = (...args) => {
                    const result = shown(...args);
                    send(args);
                    return result;
                };
            } else if (value && typeof value === 'object') wrap(value, [...path, name]);
        }
    };
    // the camera's view matrix comes every frame: here as before, to the remote UI only when it changed
    const ownView = api.toUi.view;
    let lastView = '';
    // notices and dialogs: with a UI connected it shows them (button callbacks stay here, called by index) and answers
    // the dialogs; the notice is shown here as well
    const own = { notice: api.headless ? () => ({ close() {} }) : api.toUi.notice, confirm: api.toUi.confirm, choice: api.toUi.choice,
        download: api.toUi.download, quadMenu: local(api.toUi.quadMenu) };
    let menuActions = [];   // the open right-click menu's callbacks [panel][item]
    const noticeActions = new Map();   // id → actions
    let noticeSeq = 0;
    const dialogData = ({ anchor, ...o }) => plain({ ...o, buttons: o.buttons?.map(({ label, value, kind, cancel }) => ({ label, value, kind, cancel })) });
    for (const name of ['view', 'notice', 'confirm', 'choice', 'download', 'quadMenu']) delete api.toUi[name];
    wrap(api.toUi, []);
    api.toUi.notice = o => {
        const local = own.notice(o);
        if (!link) return local;
        const id = o.id ?? `notice-${++noticeSeq}`;
        noticeActions.set(id, o.actions || []);
        forward('notice', { id, icon: o.icon, title: o.title, message: o.message, timeout: o.timeout, actions: (o.actions || []).map(a => ({ label: a.label, primary: !!a.primary })) });
        return { close: () => { local.close(); forward('noticeClose', id); } };
    };
    // the right-click menu: shown by the UI (at its pointer), the items' callbacks called here by index
    api.toUi.quadMenu = (x, y, panels) => {
        if (!link) return own.quadMenu(x, y, panels);
        menuActions = panels.map(p => p.items.map(it => it.onClick));
        forward('quadMenu', panels.map(p => ({ title: p.title, quadrant: p.quadrant, items: p.items.map(({ label, shortcut, active, disabled }) => plain({ label, shortcut, active, disabled })) })));
    };
    // a file the engine made goes to the UI's browser while one is connected
    api.toUi.download = file => (link ? forward('download', file) : own.download(file));
    api.toUi.confirm = o => (link ? link.call('dialog', 'confirm', dialogData(o)) : own.confirm(o));
    api.toUi.choice = o => (link ? link.call('dialog', 'choice', dialogData(o)) : own.choice(o));
    const viewHere = local(ownView);
    api.toUi.view = matrix => {
        viewHere(matrix);
        sendGizmoCamera();
        const key = matrix.join();
        if (key === lastView) return;
        lastView = key;
        forward('toUi', { path: ['view'], args: [[...matrix]] });
    };
    // the gizmos are the UI's (drawn over the video, dragged there – the objects', the joints' of the skeleton view): these
    // hidden; what each shows (attached, mode, place – once per task, only when it changed: the skeleton view places its
    // handle every frame) and, while one is attached, the camera they are drawn with (when it changed)
    const gizmos = new Map();   // name → { remote, last }
    let lastGizmoCamera = '';
    const sendGizmo = (name, force = false) => {
        const g = gizmos.get(name);
        const state = g.remote.state;
        const json = JSON.stringify(state);
        if (!force && json === g.last) return;
        g.last = json;
        forward('gizmo', { source: name, state });
    };
    api.gizmos?.each((name, remote) => {
        remote.use();
        gizmos.set(name, { remote, last: '' });
        let queued = false;
        remote.addEventListener('state', () => {
            if (queued) return;
            queued = true;
            queueMicrotask(() => { queued = false; sendGizmo(name); });
        });
    });
    function sendGizmoCamera() {
        if (!link || ![...gizmos.values()].some(g => g.remote.state)) return;
        const cam = api.gizmos.camera();
        const key = cam.matrix.join() + cam.projection.join();
        if (key === lastGizmoCamera) return;
        lastGizmoCamera = key;
        forward('gizmoCamera', cam);
    }
    // the Scene Graph view's calls (rows drawn anew, prepared for new content, expanded, scrolled to, hover cleared)
    for (const name of ['render', 'prepare', 'expand', 'scrollTo', 'clearHover']) {
        const own = api.sceneView[name].bind(api.sceneView);
        api.sceneView[name] = (...args) => {
            if (name === 'prepare') lastPrepare = args[0];
            own(...args);
            forward('tree', { m: name, a: args });
        };
    }

    // replay the UI's input on the canvas (positions as fractions of the 3D area)
    const canvas = api.canvas;
    // the canvas's mouse pointer (crosshair while a click sets the focus or a light …): the UI's video shows it
    let lastCursor = '';
    new MutationObserver(() => {
        const cursor = canvas.style.cursor || '';
        if (cursor !== lastCursor) { lastCursor = cursor; forward('cursor', cursor); }
    }).observe(canvas, { attributes: true, attributeFilter: ['style'] });
    // synthetic pointers have no real pointer to capture – the orbit controls and the gizmo ask for it
    const capture = canvas.setPointerCapture.bind(canvas), release = canvas.releasePointerCapture.bind(canvas);
    canvas.setPointerCapture = id => { try { capture(id); } catch { /* replayed pointer */ } };
    canvas.releasePointerCapture = id => { try { release(id); } catch { /* replayed pointer */ } };
    function replay(e) {
        const r = canvas.getBoundingClientRect();
        const at = { clientX: r.left + e.x * r.width, clientY: r.top + e.y * r.height, screenX: 0, screenY: 0 };
        const mods = { shiftKey: !!e.shiftKey, ctrlKey: !!e.ctrlKey, altKey: !!e.altKey, metaKey: !!e.metaKey };
        const base = { bubbles: true, cancelable: true, composed: true, ...mods };
        if (e.type === 'wheel') {
            canvas.dispatchEvent(new WheelEvent('wheel', { ...base, ...at, deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode }));
        } else if (e.type === 'keydown' || e.type === 'keyup') {
            (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(e.type, { ...base, key: e.key, code: e.code, repeat: !!e.repeat }));
        } else if (e.type === 'dragover' || e.type === 'dragleave' || e.type === 'drop') {
            // a material dragged over the 3D view of the UI (only its type while over it, its data on the drop)
            const dataTransfer = new DataTransfer();
            dataTransfer.setData(MATERIAL_MIME, e.data ?? '{}');
            canvas.dispatchEvent(new DragEvent(e.type, { ...base, ...at, dataTransfer }));
        } else if (e.type === 'dblclick' || e.type === 'contextmenu') {
            canvas.dispatchEvent(new MouseEvent(e.type, { ...base, ...at, button: e.button ?? 0, buttons: e.buttons ?? 0 }));
        } else {
            canvas.dispatchEvent(new PointerEvent(e.type, { ...base, ...at, button: e.button ?? 0, buttons: e.buttons ?? 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
    }

    // the material panel's data (material-manager.js): descriptions without texture objects (render.maps as keys), usage
    // counts – sent with every change of the manager (once per task); previews as image bytes
    const mats = api.materials;
    const materialState = () => ({
        defs: mats.manager.list.map(({ def }) => plain({ ...def, render: def.render && { ...def.render, maps: Object.fromEntries(Object.keys(def.render.maps || {}).map(k => [k, true])) } })),
        usage: [...mats.manager.usageCounts()],
    });
    const sendImage = async (key, url) => {
        const bytes = url ? new Uint8Array(await (await fetch(url)).arrayBuffer()) : null;
        forward('thumbs', { ready: key, bytes });
    };
    if (mats) {
        // the manager's events with their details (the node editor takes a graph over on undo: restored, linked, outside;
        // 'layout' – nodes moved back) – once per task with the state after them
        let events = null;
        const changed = e => {
            if (!events) queueMicrotask(() => { const list = events; events = null; forward('materials', { events: list, ...materialState() }); });
            (events ??= []).push({ type: e.type, detail: plain(e.detail ?? null) });
        };
        for (const type of ['change', 'update', 'layout']) mats.manager.addEventListener(type, changed);
        mats.thumbs?.addEventListener('start', e => forward('thumbs', { start: e.detail.key }));
        mats.thumbs?.addEventListener('ready', e => { sendImage(e.detail.key, e.detail.url).catch(() => forward('thumbs', { ready: e.detail.key, bytes: null })); });
        mats.thumbs?.addEventListener('reload', () => forward('thumbs', { reload: true, checker: mats.thumbs.checker }));
    }

    // video over its own transport when there is one (another computer: its own data channel – frames not held up behind a
    // large file), else as messages of the link
    // files from the UI (models, pictures …) the same: over their own channel when there is one – its calls answered by
    // the link's handlers
    function connect(transport, videoTransport = null, filesTransport = null) {
        link?.close();
        link = createLink(transport);
        const filesLink = filesTransport ? createLink(filesTransport, { fallback: link }) : null;
        link.onclose = () => { video?.stop(); video = null; link = null; };
        // anything from the UI may change the picture (commands, pointer, a key frame for its video): the engine draws again
        // (it draws only while something changes – viewer.js wake)
        link.onreceive = () => api.wake?.('remote');
        api.toUi.settled = () => video?.settle();
        api.toUi.frameDone = () => video?.frame();   // (a frame drawn: the picture for the video)
        if (filesLink) filesLink.onreceive = link.onreceive;
        const sendVideo = videoTransport ? m => videoTransport.send(m) : m => forward('video', m);
        // the way to the UI full: more than the frame on its way waits (another computer – a tab of this browser takes all)
        const congested = videoTransport
            ? () => { const b = videoTransport.backlog; return b.messages > 1 || b.bytes > VIDEO_WAITING; }
            : () => false;
        link.handle('hello', () => {
            // a new UI: the picture with a key frame, and the state it shows
            video ??= startVideoSender(canvas, sendVideo, { congested, pathTracing: () => api.pathTracingBusy?.() ?? false,
                onStats: s => forward('videoStats', s),   // (the UI shows them with ?debug)
                needFrame: () => api.drawOnce?.() });   // (one more frame of a settled engine: its picture for a key frame)
            video.keyFrame();
            lastView = '';   // the view cube's turn with the next frame
            forgetSent.forEach(forget => forget());
            setTimeout(() => forward('cursor', canvas.style.cursor || ''));
            lastGizmoCamera = '';
            setTimeout(() => { for (const name of gizmos.keys()) sendGizmo(name, true); });   // (after this answer)
            api.refreshHq();
            setTimeout(() => { api.showProperties(); api.refreshSelectionMaterials?.(); api.refreshTools?.(); api.playbar?.refresh(); });   // the panels with their values (after this answer)
            return { status: api.status(), mode: api.mode(), tree: { prepare: lastPrepare, expanded: [...api.sceneView.expanded] } };
        });
        link.handle('viewSize', size => { api.setViewSize(size); video?.keyFrame(); });
        link.on('video.keyFrame', () => video?.keyFrame());   // the UI's decoder fell behind and dropped frames
        link.handle('tree', (command, ...args) => {
            if (command === 'rows') return api.sceneView.commands.rows(new Set(args[0]));
            api.sceneView.commands[command](...args);
            return null;
        });
        link.handle('key', (name, arg) => { api.keys(name, arg); });
        link.handle('cube', (name, ...args) => { api.cube[name](...args); });
        link.handle('mode', mode => { api.setViewMode(mode); });
        link.handle('cancel', () => { api.cancel(); });
        // (opened by the UI's file dialog: no replace/add – null over the channel, the default here)
        link.handle('files', (files, how) => { api.openFiles(files, how ?? undefined); });
        link.on('input', events => events.forEach(replay));
        link.handle('gizmo.begin', (source, shift) => { api.gizmos?.begin(source, shift); });
        link.on('gizmo.move', ({ source, matrix }) => gizmos.get(source)?.remote.move(matrix));
        link.handle('gizmo.end', source => { gizmos.get(source)?.remote.end(); });
        link.handle('materialDrop.over', key => api.materialDrop.over(key));
        link.handle('materialDrop.drop', (key, data, altKey) => { api.materialDrop.drop(key, data, altKey); });
        // the properties panel of the UI page: its ctx's form; a command of it (then all values it read anew); build it
        // anew (the panel here shows the selection again – its message carries the reads); the environment preview
        link.handle('panelShape', () => shapeOf(ctx));
        // material panel: its data now; manager commands (the UI picks the id of a new material – it opens it at once);
        // the panel's hooks (assign to the selection, select its users, merge duplicates …); previews
        link.handle('materials.state', () => (mats ? { ...materialState(), checker: mats.thumbs?.checker ?? true } : null));
        // (one after another: a command right after a library material waiting for its presets is for that material)
        let materialCalls = Promise.resolve();
        link.handle('materials.call', (name, args) => {
            const run = materialCalls.then(() => materialCall(name, args));
            materialCalls = run.catch(() => {});
            return run;
        });
        const materialCall = async (name, args) => {
            const m = mats.manager;
            // a library material of a category this page never loaded (the UI shows the library): its presets first
            if (name === 'fromLibrary' && !MATERIAL_PRESETS.some(p => p.libraryId === args[0])) await loadLibraryPresets();
            if (name === 'create') return !!m.create(args[0]);
            if (name === 'duplicate') {
                const src = m.get(args[0]);
                return !!src && !!m.create({ ...src.def, id: args[1], name: args[2], source: 'custom', libraryId: null });
            }
            if (name === 'fromLibrary') return !!m.fromLibrary(args[0], null, { id: args[1] });
            if (name === 'fromJSON') { m.fromJSON(args[0]); return true; }
            if (name === 'setGraph') { m.setGraph(...args); return true; }
            return plain(m[name](...args));
        };
        link.handle('materials.hook', (name, args) => plain(mats.hooks[name]?.(...args)));
        link.handle('previews.request', d => {
            if (mats.thumbs?.has(d.key)) sendImage(d.key, mats.thumbs.url(d.key)).catch(() => {});   // already there: no 'ready' would come
            else mats.previews.request(d);
        });
        link.handle('previews.cancel', (group, key) => mats.previews.cancel(group, key));
        link.handle('previews.setChecker', on => mats.previews.setChecker(on));
        link.handle('previews.reload', () => mats.previews.reload());
        // settings window of the UI page
        link.handle('notice.action', (id, index) => { noticeActions.get(id)?.[index]?.onClick?.(); });
        link.handle('command', name => { api.commands[name]?.(); });
        // the IES editor of the UI page
        link.handle('ies.state', key => api.ies.state(key));
        // an undo step of a UI window (its own state – the HDRI editor's description): recorded here, undone/redone there
        link.handle('history.record', ({ label, mergeKey, id }) => {
            const run = which => () => link?.call('history.run', id, which).catch(() => {});
            api.history.record({ label, mergeKey: mergeKey || undefined, undo: run('undo'), redo: run('redo') });
        });
        // the HDRI editor of the UI page: descriptions rendered and shown here; a light set by a click into the view (the
        // hit goes back to the UI)
        link.on('hdri.apply', ({ doc, final }) => api.hdri.apply(doc, final));
        for (const name of ['save', 'duplicate', 'delete', 'drag', 'close']) link.handle(`hdri.${name}`, arg => { api.hdri[name](arg); });
        link.handle('hdri.import', file => { api.hdri.importFile(file); });
        let pickCancel = null;
        link.handle('hdri.pickLight', () => {
            pickCancel = api.hdri.pickLight({ onHit: hit => link?.call('hdri.lightHit', plain(hit)).catch(() => {}), onEnd: () => forward('hdri.lightEnd') });
            return !!pickCancel;
        });
        link.handle('hdri.pickCancel', () => { pickCancel?.(); pickCancel = null; });
        // the node editor of the UI page
        link.handle('nodes.preview', (def, nodeId, port, size) => api.nodes.preview(def, nodeId, port, size));
        link.handle('nodes.importMaps', (id, slots) => api.nodes.importMaps(id, slots));
        link.handle('nodes.downloadTexture', url => { api.nodes.downloadTexture(url); });
        link.handle('nodes.linkFiles', files => { api.nodes.linkFiles(files); });
        link.handle('nodes.replaceImportMap', (id, key, file) => api.nodes.replaceImportMap(id, key, file));
        // the asset window of the UI page: loading textures from their servers
        link.handle('assets.remoteStart', urls => { api.assets.remoteStart(urls); });
        link.handle('assets.remoteCancel', () => { api.assets.remoteCancel(); });
        // the play bar of the UI page: play/pause, scrub, clip
        link.handle('playbar', (name, ...args) => { api.playbar[name]?.(...args); });
        link.on('ies.preview', ({ key, shape }) => api.ies.preview(key, shape));
        link.handle('ies.drag', active => { api.ies.drag(active); });
        link.handle('ies.commit', (key, before, after) => { api.ies.commit(key, before, after); });
        link.handle('ies.preset', (key, id) => api.ies.preset(key, id));
        link.handle('treeMenu', key => { api.treeMenu(key); });
        link.handle('quadMenu.action', (panel, item) => { menuActions[panel]?.[item]?.(); });
        link.handle('export.info', () => api.exportInfo());
        link.handle('export.image', (transparent, scale, samples, type) => api.exportImage(transparent, scale, samples, type));
        // distributed rendering and light passes (EXR/PSD) from the UI's export dialog: rendered here, the file back as
        // bytes (the UI saves it); the render clients for its settings
        link.handle('dist.info', () => api.dist.info());
        link.handle('dist.render', (scale, samples, transparent, type) => api.dist.render(scale, samples, transparent, type));
        link.handle('dist.passes', (scale, samples, distributed, format) => api.dist.passes(scale, samples, distributed, format));
        link.handle('dist.state', () => api.dist.state());
        link.handle('dist.setRenderLocal', on => { api.dist.setRenderLocal(on); });
        link.handle('dist.setBucket', size => { api.dist.setBucket(size); });
        link.handle('dist.cancel', () => { api.dist.cancel(); });
        link.handle('dist.offer', () => api.dist.offer());
        link.handle('dist.accept', (id, answer) => api.dist.accept(id, answer));
        link.handle('dist.closeOffer', id => { api.dist.closeOffer(id); });
        link.handle('setup.state', () => api.setup.state());
        link.handle('setup.hq', on => { api.setup.hq(on); });
        link.handle('setup.option', (name, value) => { api.setup.option(name, value); });
        link.handle('setup.tessellation', quality => { api.setup.tessellation(quality); });
        // values the UI's panel reads: [[path, args]] → [value] (a plain value of the ctx: args null; 'bim': whether there is
        // something to load – the sections come with panel.bim)
        link.handle('panel.read', calls => calls.map(([path, args]) => {
            try {
                const { owner, name } = resolve(ctx, path);
                const v = owner[name];
                if (typeof v !== 'function') return plain(v);
                const result = v.apply(owner, args ?? []);
                return name === 'bim' ? !!result : plain(result);
            } catch { return null; }
        }));
        link.handle('panel.write', async (path, args) => {
            const { owner, name } = resolve(ctx, path);
            return plain(await owner[name](...args));
        });
        link.handle('panel.reshow', () => { api.showProperties(); });
        link.handle('panel.bim', key => ctx.bim(key)?.load());
        link.handle('panel.preview', (width, height) => {
            const image = ctx.params.environment.preview(width, height);
            return image && { width: image.width, height: image.height, data: new Uint8Array(image.data.buffer) };
        });
    }

    const params = new URLSearchParams(location.search);
    const offer = new URLSearchParams(location.hash.slice(1)).get('pair');
    if (offer === null) {
        connect(broadcastTransport(params.get('engine') || 'default', 'engine'));
        return;
    }
    // another computer: answer its offer, show the answer code until it connects
    window.history.replaceState(null, '', location.pathname + location.search);   // an offer serves one connection
    const { answerOffer, channelTransport } = await import('../distributed/rtc.js');
    const { showPairing } = await import('./pairing-view.js');
    const view = showPairing(api.layer, { role: 'engine' });
    try {
        const answer = await answerOffer(offer, { extra: ['video', 'files'] });
        view.showCode(answer.code);
        const [channel, videoChannel, filesChannel] = await Promise.all([answer.channel, answer.channels.video, answer.channels.files]);
        view.close();
        connect(channelTransport(channel), channelTransport(videoChannel, { buffer: { high: VIDEO_WAITING, low: VIDEO_WAITING / 4 } }), channelTransport(filesChannel));
    } catch (err) {
        view.fail(err?.message || String(err));
    }
}
