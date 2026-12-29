// The end of a player (notes/player.md "Releasing a player"): what it registers on the page ends with its signal, the rest
// with onEnd(); releaseGpu() frees what its systems hold on the GPU. The app never ends – its signal is never aborted.

/** A player's lifetime: listeners take `signal`, observers, timers and page-wide registrations go into onEnd() */
export class Lifetime {
    constructor() {
        this._controller = new AbortController();
        this._ends = [];
        this.signal = this._controller.signal;
    }

    get ended() { return this.signal.aborted; }

    /** fn() when the player ends; returns `value` (so an observer can be registered where it is made) */
    onEnd(fn, value) {
        this._ends.push(fn);
        return value;
    }

    /** once: signal first, then the registered steps in reverse order (one failing does not keep the others from running) */
    end() {
        if (this.ended) return;
        this._controller.abort();
        for (const fn of this._ends.splice(0).reverse()) {
            try { fn(); } catch (err) { console.warn('[Player] release:', err); }
        }
    }
}

// what a walk through a system does not enter: the DOM, the renderer, node graphs (shared between materials)
const foreign = o => o.isRenderer || o.isWebGPURenderer || o.isNode || o.nodeType !== undefined || o.window === o
    || ArrayBuffer.isView(o) || o instanceof ArrayBuffer || o instanceof Promise;

/**
 * Free what these systems own on the GPU: render targets, geometries, materials with their textures, shadow maps; their
 * workers end. Walks their fields – three.js builds anything disposed anew when it is used again, so an object another
 * player shares only costs an upload. Textures counted page-wide (environment.js sharedKey) and those without data of
 * their own (computed on the GPU: they could not come back) are left alone.
 * @param {object[]} systems
 * @param {{ skip?: object[] }} [options]  objects not to enter
 */
export function releaseGpu(systems, { skip = [] } = {}) {
    const seen = new Set(skip);
    const disposeTexture = t => {
        if (t.isRenderTargetTexture || t.isStorageTexture || t.userData?.sharedKey || (!t.image && !t.mipmaps?.length)) return;
        t.dispose();
    };
    const visit = (o, depth) => {
        if (!o || typeof o !== 'object' || seen.has(o) || foreign(o)) return;
        seen.add(o);
        if (typeof Worker !== 'undefined' && o instanceof Worker) { o.terminate(); return; }
        if (o.isRenderTarget) { o.dispose(); return; }
        if (o.isTexture) { disposeTexture(o); return; }
        if (o.isBufferGeometry) { o.dispose(); return; }
        if (o.isMaterial) {
            for (const v of Object.values(o)) if (v?.isTexture) disposeTexture(v);
            o.dispose();
            return;
        }
        if (o.isObject3D) {
            // (dispatchEvent as well: three keeps an object's render data until then – CLAUDE.md "Freeing meshes")
            if (o.isLight || o.isInstancedMesh || o.isBatchedMesh) o.dispose?.();
            o.dispatchEvent({ type: 'dispose' });
            visit(o.geometry, depth);
            for (const m of [].concat(o.material ?? [])) visit(m, depth);
            for (const c of o.children) visit(c, depth);
            return;
        }
        if (depth >= 5) return;
        const values = o instanceof Map ? [...o.keys(), ...o.values()] : o instanceof Set ? [...o] : Object.values(o);
        for (const v of values) visit(v, depth + 1);
    };
    for (const s of systems) visit(s, 0);
}
