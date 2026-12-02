// Engine side of a remote 3D window (docs/render-split.md stage 4): this page renders, a UI page (?remote) shows the
// panels and the picture. What the engine reports to its UI (viewer.js toUi, the Scene Graph view's calls) goes over the
// link as well; the UI's commands come back by name; the canvas goes as video (remote/video.js); input from the UI's 3D
// area is replayed on the canvas as pointer/wheel/key events (orbiting, picking, gizmo work as here).
// Pairing: ?engine=<session> – a UI tab of this browser (?remote=<session>); ?engine#pair=<code> – a UI on another
// computer (WebRTC, the code from its pairing link; the answer code is shown here).
import { broadcastTransport, createLink } from './link.js';
import { startVideoSender } from './video.js';

// properties panel (properties.js): which calls into its ctx only read (their results are recorded and sent with the panel
// messages – the UI page's panel builds from them); every other function is a command the UI sends back
export const PANEL_READS = new Set(['get', 'list', 'available', 'shown', 'posed', 'poses', 'joint', 'inherited', 'info', 'only',
    'isLocked', 'isHidden', 'isOpen', 'partSize', 'splats', 'item', 'sceneSize', 'focusRange', 'currentLook', 'bim']);
// toUi messages of the panel: they carry the reads made while the panel here handled them
const PANEL_MESSAGES = new Set(['panel', 'cameraValues', 'focusValues', 'viewState', 'environmentPreview']);
const plain = value => { try { return value === undefined ? null : JSON.parse(JSON.stringify(value)); } catch { return null; } };
const readKey = (path, args) => JSON.stringify([path, args]);

// the panel's ctx with its reads recorded: { ctx (use instead of the panel's own), reads (key → entry), flush() → changed
// entries since the last flush, refresh() – evaluate all recorded reads anew (after a command), shape (functions/values) }
function panelRecorder(real) {
    const reads = new Map();   // key → { path, args, value, call }
    let changed = new Set();
    const record = (path, args, value, call) => {
        const key = readKey(path, args);
        const v = plain(value);
        const old = reads.get(key);
        if (!old || JSON.stringify(old.value) !== JSON.stringify(v)) changed.add(key);
        reads.set(key, { path, args: plain(args), value: v, call });
    };
    const wrap = (target, path) => new Proxy(target, {
        get(obj, prop) {
            const value = Reflect.get(obj, prop);
            if (typeof prop !== 'string') return value;
            const at = path ? `${path}.${prop}` : prop;
            if (typeof value === 'function') {
                if (!PANEL_READS.has(prop)) return value.bind(obj);
                return (...args) => {
                    const result = value.apply(obj, args);
                    record(at, args, result, () => value.apply(obj, args));
                    return result;
                };
            }
            if (value && typeof value === 'object' && !Array.isArray(value)) return wrap(value, at);
            record(at, null, value, () => Reflect.get(obj, prop));
            return value;
        },
    });
    // the ctx's form for the UI page: functions ('f') and objects, plain values as such
    const shapeOf = (obj, depth) => Object.fromEntries(Object.keys(obj).map(k => {
        const v = obj[k];
        if (typeof v === 'function') return [k, 'f'];
        if (v && typeof v === 'object' && !Array.isArray(v) && depth < 3) return [k, shapeOf(v, depth + 1)];
        return [k, { value: plain(v) }];
    }));
    return {
        real,
        ctx: wrap(real, ''),
        shape: () => shapeOf(real, 0),
        clear() { reads.clear(); changed.clear(); },
        flush() {
            const out = [...changed].filter(k => reads.has(k)).map(k => [k, reads.get(k).value]);
            changed = new Set();
            return out;
        },
        refresh() {
            for (const [key, entry] of reads) {
                try { record(entry.path, entry.args, entry.call(), entry.call); } catch { reads.delete(key); }
            }
        },
    };
}

/**
 * @param {object} api  viewer.js: { toUi, sceneView, panel (properties.js PropertiesPanel | null), showProperties(), refreshTree(),
 *                      keys(name, arg), cube, setViewMode(mode), mode(),
 *                      openFiles(files, how), cancel(), status(), refreshHq(), canvas, element, layer (windows), setViewSize({ width,
 *                      height, dpr }) }
 */
export async function startEngineHost(api) {
    let link = null, video = null, lastPrepare = null;
    const forward = (type, data) => { if (link) link.notify(type, data); };
    // the properties panel here records what it reads (the UI page's panel builds from that)
    const recorder = api.panel && panelRecorder(api.panel.ctx);
    if (recorder) {
        api.panel.ctx = recorder.ctx;
        // gizmo moved (values of the selection): the panel here refreshed its fields – the UI's too
        recorder.real.params.transform.onChange(() => forward('panelRefresh', { reads: recorder.flush() }));
    }

    // everything the engine tells its UI (toUi, also nested groups like hq.*) – here and to the remote UI
    const wrap = (target, path) => {
        for (const [name, value] of Object.entries(target)) {
            if (typeof value === 'function') {
                const panelMessage = !path.length && PANEL_MESSAGES.has(name);
                target[name] = (...args) => {
                    if (name === 'panel') recorder?.clear();   // a new panel: only what it reads now
                    const result = value(...args);
                    forward('toUi', { path: [...path, name], args, ...(panelMessage && recorder ? { reads: recorder.flush(), full: name === 'panel' } : {}) });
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
    const own = { notice: api.toUi.notice, confirm: api.toUi.confirm, choice: api.toUi.choice, download: api.toUi.download, quadMenu: api.toUi.quadMenu };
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
    api.toUi.view = matrix => {
        ownView(matrix);
        const key = matrix.join();
        if (key === lastView) return;
        lastView = key;
        forward('toUi', { path: ['view'], args: [[...matrix]] });
    };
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
        let pending = null;
        const changed = kind => {
            if (!pending) queueMicrotask(() => { const kindNow = pending; pending = null; forward('materials', { kind: kindNow, ...materialState() }); });
            pending = pending === 'change' ? 'change' : kind;
        };
        mats.manager.addEventListener('change', () => changed('change'));
        mats.manager.addEventListener('update', () => changed('update'));
        mats.thumbs?.addEventListener('start', e => forward('thumbs', { start: e.detail.key }));
        mats.thumbs?.addEventListener('ready', e => { sendImage(e.detail.key, e.detail.url).catch(() => forward('thumbs', { ready: e.detail.key, bytes: null })); });
        mats.thumbs?.addEventListener('reload', () => forward('thumbs', { reload: true, checker: mats.thumbs.checker }));
    }

    // video over its own transport when there is one (another computer: its own data channel – frames not held up behind a
    // large file), else as messages of the link
    function connect(transport, videoTransport = null) {
        link?.close();
        link = createLink(transport);
        link.onclose = () => { video?.stop(); video = null; link = null; };
        const sendVideo = videoTransport ? m => videoTransport.send(m) : m => forward('video', m);
        link.handle('hello', () => {
            // a new UI: the picture with a key frame, and the state it shows
            video ??= startVideoSender(canvas, sendVideo);
            video.keyFrame();
            lastView = '';   // the view cube's turn with the next frame
            api.refreshHq();
            setTimeout(() => { api.showProperties(); api.refreshSelectionMaterials?.(); api.refreshTools?.(); });   // the panels with their values (after this answer)
            return { status: api.status(), mode: api.mode(), tree: { prepare: lastPrepare, expanded: [...api.sceneView.expanded] } };
        });
        link.handle('viewSize', size => { api.setViewSize(size); video?.keyFrame(); });
        link.handle('tree', (command, ...args) => {
            if (command === 'rows') return api.sceneView.commands.rows(new Set(args[0]));
            api.sceneView.commands[command](...args);
            return null;
        });
        link.handle('key', (name, arg) => { api.keys(name, arg); });
        link.handle('cube', (name, ...args) => { api.cube[name](...args); });
        link.handle('mode', mode => { api.setViewMode(mode); });
        link.handle('cancel', () => { api.cancel(); });
        link.handle('files', (files, how) => { api.openFiles(files, how); });
        link.on('input', events => events.forEach(replay));
        // the properties panel of the UI page: its ctx's form; a command of it (then all values it read anew); build it
        // anew (the panel here shows the selection again – its message carries the reads); the environment preview
        link.handle('panelShape', () => recorder?.shape() ?? null);
        // material panel: its data now; manager commands (the UI picks the id of a new material – it opens it at once);
        // the panel's hooks (assign to the selection, select its users, merge duplicates …); previews
        link.handle('materials.state', () => (mats ? { ...materialState(), checker: mats.thumbs?.checker ?? true } : null));
        link.handle('materials.call', (name, args) => {
            const m = mats.manager;
            if (name === 'create') return !!m.create(args[0]);
            if (name === 'duplicate') {
                const src = m.get(args[0]);
                return !!src && !!m.create({ ...src.def, id: args[1], name: args[2], source: 'custom', libraryId: null });
            }
            if (name === 'fromLibrary') return !!m.fromLibrary(args[0], null, { id: args[1] });
            if (name === 'fromJSON') { m.fromJSON(args[0]); return true; }
            return plain(m[name](...args));
        });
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
        link.handle('treeMenu', key => { api.treeMenu(key); });
        link.handle('quadMenu.action', (panel, item) => { menuActions[panel]?.[item]?.(); });
        link.handle('export.info', () => api.exportInfo());
        link.handle('export.image', (transparent, scale, samples, type) => api.exportImage(transparent, scale, samples, type));
        link.handle('setup.state', () => api.setup.state());
        link.handle('setup.hq', on => { api.setup.hq(on); });
        link.handle('setup.option', (name, value) => { api.setup.option(name, value); });
        link.handle('setup.tessellation', quality => { api.setup.tessellation(quality); });
        link.handle('panel.write', async (path, args) => {
            const names = path.split('.');
            const owner = names.slice(0, -1).reduce((o, k) => o[k], recorder.real);
            const value = await owner[names.at(-1)](...args);
            recorder.refresh();
            return { value: plain(value), reads: recorder.flush() };
        });
        link.handle('panel.reshow', () => { api.showProperties(); });
        link.handle('panel.preview', (width, height) => {
            const image = recorder.real.params.environment.preview(width, height);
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
        const answer = await answerOffer(offer, { extra: ['video'] });
        view.showCode(answer.code);
        const [channel, videoChannel] = await Promise.all([answer.channel, answer.channels.video]);
        view.close();
        connect(channelTransport(channel), channelTransport(videoChannel));
    } catch (err) {
        view.fail(err?.message || String(err));
    }
}
