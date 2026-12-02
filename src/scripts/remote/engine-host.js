// Engine side of a remote 3D window (docs/render-split.md stage 4): this page renders, a UI page (?remote) shows the
// panels and the picture. What the engine reports to its UI (viewer.js toUi, the Scene Graph view's calls) goes over the
// link as well; the UI's commands come back by name; the canvas goes as video (remote/video.js); input from the UI's 3D
// area is replayed on the canvas as pointer/wheel/key events (orbiting, picking, gizmo work as here).
// Pairing: ?engine=<session> – a UI tab of this browser (?remote=<session>); ?engine#pair=<code> – a UI on another
// computer (WebRTC, the code from its pairing link; the answer code is shown here).
import { broadcastTransport, createLink } from './link.js';
import { startVideoSender } from './video.js';

/**
 * @param {object} api  viewer.js: { toUi, sceneView, refreshTree(), keys(name, arg), cube, setViewMode(mode), mode(),
 *                      openFiles(files, how), cancel(), status(), refreshHq(), canvas, element, layer (windows), setViewSize({ width,
 *                      height, dpr }) }
 */
export async function startEngineHost(api) {
    let link = null, video = null, lastPrepare = null;
    const forward = (type, data) => { if (link) link.notify(type, data); };

    // everything the engine tells its UI (toUi, also nested groups like hq.*) – here and to the remote UI
    const wrap = (target, path) => {
        for (const [name, value] of Object.entries(target)) {
            if (typeof value === 'function') {
                target[name] = (...args) => {
                    const result = value(...args);
                    forward('toUi', { path: [...path, name], args });
                    return result;
                };
            } else if (value && typeof value === 'object') wrap(value, [...path, name]);
        }
    };
    // the camera's view matrix comes every frame: here as before, to the remote UI only when it changed
    const ownView = api.toUi.view;
    let lastView = '';
    delete api.toUi.view;
    wrap(api.toUi, []);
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

    function connect(transport) {
        link?.close();
        link = createLink(transport);
        link.onclose = () => { video?.stop(); video = null; link = null; };
        link.handle('hello', () => {
            // a new UI: the picture with a key frame, and the state it shows
            video ??= startVideoSender(canvas, m => forward('video', m));
            video.keyFrame();
            lastView = '';   // the view cube's turn with the next frame
            api.refreshHq();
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
        const answer = await answerOffer(offer);
        view.showCode(answer.code);
        const channel = await answer.channel;
        view.close();
        connect(channelTransport(channel));
    } catch (err) {
        view.fail(err?.message || String(err));
    }
}
