// Files dragged into the window: the drop area (#drop-overlay) and the drop itself – files and folders collected
// (recursively) and handed on as [{ path, file }]. With a model loaded the area is split: left "replace models", right
// "add to the scene" – the half under the pointer decides. A view + input only; what happens with the files is the
// caller's (onFiles).
//   createDropArea(dom, { owns, enabled, hasModel, assets, hasMissingAssets, isMaterialDrag, viewport, viewWidth, onFiles, signal })
//   assets: { isOpen, setDragActive(on) } – the asset window takes drops itself (relink missing files)
import { MATERIAL_MIME } from '../material-mime.js';

// Only HDRIs dragged (when the system tells their type – often it does not, then the usual zones show and the drop
// still sets the environment): one zone "use as environment"
const HDRI_MIME = /^(image\/(vnd\.radiance|x-hdr|x-exr|aces)|application\/x-exr)$/i;

// Collect dropped files + folders (recursively)
export async function droppedFiles(dataTransfer) {
    const entries = [...dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return [...dataTransfer.files].map(file => ({ path: file.name, file }));
    const out = [];
    const walk = async (entry, prefix) => {
        if (entry.isFile) {
            const file = await new Promise((res, rej) => entry.file(res, rej));
            out.push({ path: prefix + file.name, file });
        } else if (entry.isDirectory) {
            const reader = entry.createReader();
            for (;;) {
                const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
                if (!batch.length) break;
                for (const e of batch) await walk(e, prefix + entry.name + '/');
            }
        }
    };
    for (const e of entries) await walk(e, '');
    return out;
}

export function createDropArea(dom, { owns, enabled, hasModel, assets, hasMissingAssets, isMaterialDrag, viewport, viewWidth, onCover, onFiles, signal }) {
    const overlay = dom.getElementById('drop-overlay');
    const zones = { replace: overlay.querySelector('[data-drop-zone="replace"]'), add: overlay.querySelector('[data-drop-zone="add"]') };
    let mode = 'single';

    // While the drop area is shown, the status text behind it (e.g. the drop hint) is hidden – no two texts on top of
    // each other (onCover). Gaussian splat scene loaded: only "replace" (one zone) – splats are never combined with other
    // models.
    function setOverlay(visible, m = hasModel() ? 'split' : 'single') {
        overlay.hidden = !visible;
        onCover(visible);
        if (!visible) return;
        mode = m;
        zones.add.hidden = m !== 'split';
        overlay.querySelector('[data-drop-single]').hidden = m !== 'single';
        overlay.querySelector('[data-drop-split]').hidden = m !== 'split' && m !== 'replace';
        overlay.querySelector('[data-drop-relink]').hidden = m !== 'relink';
        overlay.querySelector('[data-drop-hdri]').hidden = m !== 'hdri';
        if (m !== 'split') highlight(m === 'relink' || m === 'replace' || m === 'hdri' ? 'replace' : null);
    }
    function highlight(side) {
        for (const [key, zone] of Object.entries(zones)) {
            const active = side === key;
            zone.classList.toggle('bg-sky-500/25', active);
            zone.classList.toggle('border-solid', active);
            zone.classList.toggle('bg-black/55', !active);
            zone.classList.toggle('border-dashed', !active);
        }
    }
    // Only pictures dragged (textures – no 3D data): with missing files of the scene they are linked (one zone "link
    // missing files"), otherwise there is nothing to do (no drop plane). The browser tells the MIME types during the drag,
    // not the names – folders/unknown types count as possibly 3D.
    const isAssetDrag = e => {
        const items = [...(e.dataTransfer?.items || [])];
        return items.length > 0 && items.every(i => i.kind === 'file' && /^image\//.test(i.type) && !HDRI_MIME.test(i.type));
    };
    const isHdriDrag = e => {
        const items = [...(e.dataTransfer?.items || [])];
        return items.length > 0 && items.every(i => i.kind === 'file' && HDRI_MIME.test(i.type));
    };
    // Only real files from outside the page (Explorer/Finder/file manager: 'Files' without 'text/html'). Images/links
    // dragged within the page also report 'Files' but carry 'text/html'; material drags carry MATERIAL_MIME. Stateless on
    // purpose: a dragstart/dragend flag got stuck when the dragged element was removed during the drag (material panel
    // re-renders on assignment -> dragend never reached the document -> every later file drop was ignored and the browser
    // opened the file itself).
    const isFileDrag = e => {
        const types = e.dataTransfer?.types;
        return !!types && types.includes('Files') && !types.includes('text/html') && !types.includes(MATERIAL_MIME);
    };
    // anything carrying files that we do not accept: still prevent the browser from opening it itself (navigating away
    // from the viewer) – the drop is simply ignored
    const hasFiles = e => !!e.dataTransfer?.types.includes('Files');
    // left half of the view = replace, right half = add (measured from the view's own left edge)
    const leftHalf = e => e.clientX - viewport.getBoundingClientRect().left < viewWidth() / 2;

    let depth = 0;
    window.addEventListener('dragenter', e => {
        if (!owns(e) || !enabled() || !isFileDrag(e)) return;
        depth++;
        // asset window open: it is the drop target (relink) – no replace/add plane behind it
        if (assets.isOpen) assets.setDragActive(true);
        else if (isHdriDrag(e)) setOverlay(true, 'hdri');
        else if (isAssetDrag(e)) { if (hasMissingAssets()) setOverlay(true, 'relink'); }
        else setOverlay(true);
    }, { signal });
    window.addEventListener('dragleave', e => {
        if (!owns(e) || !enabled() || !isFileDrag(e)) return;
        if (--depth <= 0) { depth = 0; setOverlay(false); assets.setDragActive(false); }
    }, { signal });
    window.addEventListener('dragover', e => {
        if (!owns(e) || !enabled()) return;   // embedded: drags elsewhere on the page are none of the player's business
        if (!isFileDrag(e)) {
            if (hasFiles(e) && !isMaterialDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
            return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (isAssetDrag(e) && !hasMissingAssets() && !assets.isOpen) { e.dataTransfer.dropEffect = 'none'; return; }
        if (hasModel() && !assets.isOpen && mode === 'split') highlight(leftHalf(e) ? 'replace' : 'add');
    }, { signal });
    window.addEventListener('drop', async e => {
        if (!owns(e) || !enabled()) return;
        if (!isFileDrag(e)) {
            if (hasFiles(e) && !isMaterialDrag(e)) e.preventDefault();
            return;
        }
        e.preventDefault();
        depth = 0;
        const side = hasModel() ? (leftHalf(e) ? 'replace' : 'add') : 'add';
        setOverlay(false);
        const relink = assets.isOpen;
        assets.setDragActive(false);
        onFiles(await droppedFiles(e.dataTransfer), { side, relink });
    }, { signal });
    return { setOverlay };
}
