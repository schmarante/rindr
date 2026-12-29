// The import queue of a player: what is loaded next, one after another. A main model (open), the same one again (reload:
// another tessellation, parts: single parts), further models (add). It decides the order, what a newer request replaces
// and what happens when the user declines a file; how something is loaded is the caller's (viewer.js).

const RANK = { parts: 1, reload: 2, open: 3 };   // the more comprehensive request wins

/**
 * @param {object} hooks
 * @param {() => object|null} hooks.getModel  the source of the model shown
 * @param {(source: object|null) => void} hooks.setModel
 * @param {() => object|null} hooks.getRoot   what is shown of it (another object after every load)
 * @param {() => boolean} hooks.openingScene  a scene is being opened (declined as a whole; tells itself when it is complete)
 * @param {(source: object, run: (safe: boolean) => Promise, options: { opening?: boolean }) => Promise<boolean>} hooks.guarded
 *        run with the crash guard; asks before large files – false: declined, run was not called
 * @param {(reload: boolean, safe: boolean) => Promise} hooks.loadModel  load the model named by getModel()
 * @param {() => Promise} hooks.retessellateParts
 * @param {(source: object, options: object) => Promise} hooks.loadExtra  load a further model
 * @param {(run: () => Promise) => Promise} hooks.turn  run it when it is this player's turn on the page
 * @param {() => void} hooks.abortImport   stop the workers of the running import
 * @param {() => void} hooks.onStart       something was requested
 * @param {() => void} hooks.onIdle        after every single load
 * @param {() => Promise} hooks.beforeEnd  everything requested is loaded, before it is told
 * @param {() => number} hooks.errors      errors shown so far
 * @param {() => void} hooks.onLoaded      everything requested is there, without errors
 */
export function createImportQueue(hooks) {
    let loading = null;     // promise of the running load
    let abort = null;       // … its AbortController
    let loop = null;        // promise until everything requested is loaded
    let pending = null;     // null | 'parts' | 'reload' | 'open'
    let next = null;        // { source, onDeclined } to open
    let stopped = false;
    const additions = [];   // { source, options } waiting to be added
    let opened = 0, declines = 0;

    // one load at a time; false = declined
    async function single(run) {
        abort = new AbortController();
        loading = hooks.turn(() => run(abort.signal));
        try { return await loading; } finally { loading = abort = null; }
    }

    async function loadMain(kind) {
        // take over the new model only now – a running load reads the model until it finishes –, and only once the user has
        // accepted it: the model names the source of what is shown
        const opens = kind === 'open' ? next : null;
        if (opens) next = null;
        const source = opens?.source ?? hooks.getModel();
        if (!source || (kind !== 'open' && source.type !== 'step')) return null;
        const shown = { model: hooks.getModel(), root: hooks.getRoot() };
        const accepted = await single(signal => (kind === 'parts' ? hooks.retessellateParts() : hooks.guarded(source, async safe => {
            if (signal.aborted) return;   // replaced while the question was open
            hooks.setModel(source);
            await hooks.loadModel(kind === 'reload', safe);
            // failed before the old model was cleared away (file not readable): that one is still shown
            if (shown.root && hooks.getRoot() === shown.root) hooks.setModel(shown.model);
        }, { opening: kind === 'open' }))) !== false;
        if (accepted) return true;
        if (pending === 'open') return null;   // another model replaced it meanwhile, with its own additions
        declines++;
        opens?.onDeclined?.();
        // what came along with the declined model belongs to it: what is shown stays as it is. Nothing shown yet (several
        // files dropped): the next of them becomes the main model – not for a scene, declined as a whole
        const rest = additions.splice(0);
        if (!hooks.getRoot() && !hooks.openingScene() && rest.length) {
            next = { source: rest.shift().source, onDeclined: null };
            pending = 'open';
            additions.push(...rest);
        }
        return false;
    }

    async function run() {
        const errorsBefore = hooks.errors();
        let loaded = false, declined = false;
        while (pending || additions.length) {
            let result;
            if (pending) {
                const kind = pending;
                pending = null;
                result = await loadMain(kind);
            } else {   // (a further model only when no main one is waiting)
                const { source, options } = additions.shift();
                result = await single(() => hooks.guarded(source, () => hooks.loadExtra(source, options), {})) !== false;
            }
            if (result === true) loaded = true;
            if (result === false) declined = true;
            hooks.onIdle();
        }
        await hooks.beforeEnd();
        // (only declined: nothing was loaded)
        if (!hooks.openingScene() && hooks.errors() === errorsBefore && (loaded || !declined)) hooks.onLoaded();
    }

    /** Request a load; if one is running it is done once afterwards. null: wait for what is requested already */
    function request(kind) {
        if (stopped) return Promise.resolve();
        hooks.onStart();
        if (kind && (!pending || RANK[kind] > RANK[pending])) pending = kind;
        return loading ? loop : (loop = run());
    }

    return {
        request,
        /**
         * Open a new model (replaces the current one). A running import is aborted – the new model loads right after.
         * Models still waiting to be added belonged to the replaced one and are dropped; those for the new one are added
         * after this call. onDeclined: called when the user declines the file (too large) – what is shown stays
         */
        open(source, { onDeclined = null } = {}) {
            opened++;
            next = { source, onDeclined };
            additions.length = 0;
            this.abort();
            return request('open');
        },
        /** a further model next to what is shown */
        add(source, options = {}) {
            additions.push({ source, options });
            return request(null);
        },
        /** the running load ends early */
        abort() {
            if (!loading) return;
            abort.abort();
            hooks.abortImport();
        },
        /** the player ends: nothing more is loaded, the running load is aborted */
        stop() {
            stopped = true;
            pending = next = null;
            additions.length = 0;
            this.abort();
        },
        get loading() { return !!loading; },
        /** until everything requested is loaded (null: nothing was) */
        get done() { return loop; },
        /** signal of the running load */
        get signal() { return abort?.signal; },
        /** models opened / declined so far (whoever opened one notices that another replaced it) */
        get opened() { return opened; },
        get declines() { return declines; },
    };
}
