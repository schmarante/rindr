// Keyboard shortcuts: key → command name (run(name, arg)); what a command does and whether it applies (a model loaded, a
// selection, the player's features) the engine side decides. run returns true when a command acted (Space: only then
// the page does not scroll).
//   installKeys({ owns, targetOf, editing, selecting, panels, run, signal })   (signal: ends them with the player)
//   commands: undo, redo, selectAll, viewModeKey('1'|'2'|'3'), toggleUi, nextView, perspective, gizmo(mode), flyTo([x,y,z]),
//   explode, escape, frameSelection, frameAll, hideSelection, playPause, delete

// views like the view cube: T top, F front, B back, D bottom (down), L left, R right
const VIEW_KEYS = { t: [0, 1, 0], f: [0, 0, 1], b: [0, 0, -1], d: [0, -1, 0], l: [-1, 0, 0], r: [1, 0, 0] };
// text fields keep their own Ctrl+Z (sliders, colour pickers, checkboxes do not)
const isTextField = el => !!el.closest?.('textarea, select, input:not([type=range]):not([type=color]):not([type=checkbox]):not([type=button])');

export function installKeys({ owns, targetOf, editing, selecting, panels, run, signal }) {
    window.addEventListener('keydown', e => {
        if (!owns(e)) return;
        const key = e.key.toLowerCase();
        const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
            if (!editing || isTextField(targetOf(e))) return;   // without an editing feature nothing to undo
            e.preventDefault();
            run(key === 'y' || e.shiftKey ? 'redo' : 'undo');
            return;
        }
        if (targetOf(e).closest?.('input, textarea, select')) return;
        // Ctrl+A (Cmd+A): select all visible parts (in text fields it stays select-all text)
        if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'a') {
            if (!selecting) return;
            e.preventDefault();
            run('selectAll');
            return;
        }
        // 1: the analysis views (grey/UV/wire – already in one: the next), 2: standard, 3: High Quality
        if (plain && ['1', '2', '3'].includes(e.key)) run('viewModeKey', e.key);
        if (key === 'u' && plain && panels) run('toggleUi');
        // C: the next saved camera view; P: back to the perspective of 45°, the whole model framed
        if (key === 'c' && plain) run('nextView');
        if (key === 'p' && plain) run('perspective');
        // W/E/S: move/rotate/scale (a selected joint of the skeleton view: its gizmo)
        if (e.key === 'w' || e.key === 'W') run('gizmo', 'translate');
        if (e.key === 'e' || e.key === 'E') run('gizmo', 'rotate');
        // S: scale (was R – R is the right view now, user's choice)
        if (key === 's' && plain) run('gizmo', 'scale');
        const view = plain && VIEW_KEYS[key];
        if (view) run('flyTo', view);
        if (key === 'x' && plain) run('explode');
        if (e.key === 'Escape') run('escape');
        // A: frame the camera on the selection (was F – F is the front view now), Z: the whole (visible) model, H: hide
        if (key === 'a' && plain) run('frameSelection');
        if (key === 'z' && plain) run('frameAll');
        if (key === 'h') run('hideSelection');
        // Space: play/pause the animation
        if (e.key === ' ' && !e.ctrlKey && !e.metaKey && run('playPause')) e.preventDefault();
        // Del: delete the selection (parts, models, saved camera views, lights, missing models) – with an editing feature
        if (!editing) return;
        if (e.key === 'Delete' || e.key === 'Del') run('delete');
    }, { signal });
}
