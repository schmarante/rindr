// What the status line shows (engine side, notes/render-split.md stage 3): the message in the middle (a text, the drop
// hint, hidden) and the progress display at the bottom (label + fraction), with the timers of short messages. The UI
// draws it (ui/status-line.js render) – every change is reported with the part that changed; a remote engine sends the
// same. The engine asks this state, never the page.
//   state  { message: { kind: null (the page's start text) | 'text' | 'dropHint', text, visible },
//            progress: { visible, label, fraction (0…1 | null = indeterminate) }, dark (dark text on a light backdrop) }

const clamp01 = v => Math.min(Math.max(v, 0), 1);

/** @param {(state, part: 'message'|'progress'|'dark') => void} onChange */
export function createStatus(onChange) {
    const state = {
        message: { kind: null, text: null, visible: true },
        progress: { visible: false, label: '', fraction: null },
        dark: false,
    };
    let flashTimer = 0, progressTimer = 0;
    const setMessage = message => { state.message = message; onChange(state, 'message'); };
    const setProgress = progress => { state.progress = progress; onChange(state, 'progress'); };

    const status = {
        state,
        show: text => setMessage({ kind: 'text', text, visible: true }),
        hide: () => setMessage({ ...state.message, visible: false }),
        /** empty scene: drop hint + "open file" */
        dropHint: () => setMessage({ kind: 'dropHint', text: null, visible: true }),
        /** short message, disappears by itself (unless it has been replaced in the meantime) */
        flash(text, ms = 1500) {
            status.show(text);
            clearTimeout(flashTimer);
            flashTimer = setTimeout(() => { if (state.message.kind === 'text' && state.message.text === text) status.hide(); }, ms);
        },
        /** the text dark (on a light picked background) */
        setDark(dark) { state.dark = dark; onChange(state, 'dark'); },

        /** progress: label + fraction (undefined = indeterminate) – returns the fraction shown (null: indeterminate) */
        showProgress(label, fraction) {
            const shown = Number.isFinite(fraction) ? clamp01(fraction) : null;
            setProgress({ visible: true, label, fraction: shown });
            return shown;
        },
        /** hides the progress display – onShown runs before, if it was shown (the engine reports the end) */
        hideProgress(onShown) {
            clearTimeout(progressTimer);
            if (state.progress.visible) onShown?.();
            setProgress({ ...state.progress, visible: false });
        },
        /** a finished task's result stays for a moment – unless another task takes the display over */
        hideProgressLater(label, ms) {
            clearTimeout(progressTimer);
            progressTimer = setTimeout(() => { if (state.progress.label === label) setProgress({ ...state.progress, visible: false }); }, ms);
        },
        progressVisible: () => state.progress.visible,
        progressLabel: () => state.progress.label,
    };
    return status;
}
