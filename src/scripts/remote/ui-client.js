// UI page of a remote 3D window (docs/render-split.md stage 4): the panels of the player without an engine – the
// engine page (?engine) renders, its picture comes as video (remote/video.js), what it reports (toUi, the Scene Graph
// view's calls) arrives over the link (remote/link.js), commands go back by name. Input in the 3D area (pointer, wheel,
// keys) goes to the engine as fractions of the area and is replayed on its canvas.
// Pairing: ?remote=<session> – an engine tab of this browser (?engine=<session>); ?remote alone – an engine on another
// computer: a pairing link to open there, its answer code back here (WebRTC, distributed/rtc.js).
import { broadcastTransport, createLink } from './link.js';
import { createVideoReceiver } from './video.js';
import { createStatusLine } from '../ui/status-line.js';
import { createHqStatus } from '../ui/hq-status.js';
import { SceneGraphView } from '../ui/scene-graph-view.js';
import { installKeys } from '../ui/keys.js';
import { createDropArea } from '../ui/drop.js';
import { eventTarget } from '../shadow-dom.js';
import { t } from '../i18n.js';

/** @param {object} options  rindr-player.js: { dom, host, preloader, … } */
export async function createRemoteUi(options) {
    const { dom } = options;
    const [{ ViewModeBar }, { ViewCube }] = await Promise.all([import('../view-mode.js'), import('../view-cube.js')]);
    const preloader = options.preloader ?? dom.getElementById('preloader');
    preloader?.remove();

    const link = createLink(await transportFor(options));
    const call = (method, ...args) => link.call(method, ...args).catch(err => console.warn(`[Remote] ${method}:`, err.message));

    // --- the panels: views of what the engine reports ---
    const fileInput = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true });
    fileInput.onchange = () => { sendFiles([...fileInput.files].map(file => ({ path: file.name, file }))); fileInput.value = ''; };
    options.host.append(fileInput);
    const statusLine = createStatusLine(dom, { onOpenFile: () => fileInput.click() });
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
    // what the engine reports (viewer.js toUi) – the parts this page has
    const toUi = {
        status: (state, part) => statusLine.render(state, part),
        hq: {
            pathTracing: data => hqStatus.showPathTracing(data),
            distributed: data => hqStatus.showDistributed(data),
            invalidate: () => hqStatus.invalidate(),
            endDistributed: () => hqStatus.endDistributed(),
        },
        tree: () => sceneView.render(),
        mode: (mode, modeOptions) => viewModeBar.set(mode, modeOptions),
        view: matrix => viewCube.update(matrix),
    };
    link.on('toUi', ({ path, args }) => {
        const fn = path.reduce((o, k) => o?.[k], toUi);
        if (typeof fn === 'function') fn(...args);
    });
    link.on('tree', ({ m, a }) => sceneView[m](...a));

    // --- the 3D area: the engine's picture, input back to it ---
    const viewport = dom.getElementById('viewport');
    const canvas = document.createElement('canvas');
    canvas.className = 'block size-full';
    canvas.style.touchAction = 'none';
    viewport.prepend(canvas);
    const video = createVideoReceiver(canvas);
    link.on('video', m => video.receive(m));

    // pointer and wheel as fractions of the area, batched per frame (moves merged – the newest counts)
    let queue = [];
    const flush = () => { if (queue.length) { link.notify('input', queue); queue = []; } };
    const send = e => {
        if (e.type === 'pointermove' && queue.at(-1)?.type === 'pointermove') queue.pop();
        queue.push(e);
        if (queue.length === 1) requestAnimationFrame(flush);
    };
    const where = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
    const mods = e => ({ shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
        canvas.addEventListener(type, e => {
            if (type === 'pointerdown') canvas.setPointerCapture(e.pointerId);
            send({ type, ...where(e), button: e.button, buttons: e.buttons, ...mods(e) });
        });
    }
    canvas.addEventListener('pointerleave', e => send({ type: 'pointerleave', ...where(e), ...mods(e) }));
    canvas.addEventListener('wheel', e => { e.preventDefault(); send({ type: 'wheel', ...where(e), deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ...mods(e) }); }, { passive: false });
    canvas.addEventListener('dblclick', e => send({ type: 'dblclick', ...where(e), button: e.button, ...mods(e) }));
    canvas.addEventListener('contextmenu', e => { e.preventDefault(); send({ type: 'contextmenu', ...where(e), button: 2, ...mods(e) }); });
    // keys: the shortcuts by command name (ui/keys.js), the rest (orbit keys) replayed
    installKeys({
        owns: () => true, targetOf: eventTarget, editing: true, selecting: true, panels: true,
        run: (name, arg) => { call('key', name, arg); return true; },
    });

    // the size of the 3D area: the engine renders at it (pixel ratio limited – the hardware encoder takes ≤ 1920 × 1080)
    const reportSize = () => {
        const width = Math.max(1, Math.round(viewport.clientWidth)), height = Math.max(1, Math.round(viewport.clientHeight));
        const [long, short] = width >= height ? [1920, 1080] : [1080, 1920];
        const dpr = Math.min(window.devicePixelRatio || 1, long / width, short / height);
        call('viewSize', { width, height, dpr });
    };
    let sizeTimer = 0;
    new ResizeObserver(() => { clearTimeout(sizeTimer); sizeTimer = setTimeout(reportSize, 150); }).observe(viewport);

    // files dropped or opened: sent to the engine, which opens them as if dropped there
    function sendFiles(files, how) { call('files', files, how); }
    createDropArea(dom, {
        owns: () => true, enabled: () => true, hasModel: () => false, assets: { isOpen: false, setDragActive() {} },
        hasMissingAssets: () => false, isMaterialDrag: () => false, viewport, viewWidth: () => viewport.clientWidth,
        onCover: covered => statusLine.setCovered(covered), onFiles: (files, how) => sendFiles(files, how),
    });

    // the engine's state now: status line, view mode, Scene Graph
    const hello = await link.call('hello');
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
    if (session) return broadcastTransport(session, 'ui');
    const [{ createOffer, channelTransport }, { showPairing }] = await Promise.all([import('../distributed/rtc.js'), import('./pairing-view.js')]);
    const offer = await createOffer();
    const link = `${location.origin}${location.pathname}?engine#pair=${offer.code}`;
    const view = showPairing(options.host, { role: 'ui', link });
    for (;;) {
        const code = await view.answer();
        try {
            const channel = await offer.accept(code);
            view.close();
            return channelTransport(channel);
        } catch (err) {
            view.fail(err?.message || String(err));
        }
    }
}
