// Status text in the middle (#loading: start, drop hint, short messages) and the progress display at the bottom
// (#progress: phase + bar) – a view of the engine's status (engine/status.js: what is shown, its timers).
import { t } from '../i18n.js';
import { icon } from '../icons.js';

const ICON_OPEN_FILE = icon('open', 'size-4');

export function createStatusLine(dom, { onOpenFile }) {
    const loadingEl = dom.getElementById('loading');
    const progressEl = dom.getElementById('progress');
    const progressLabel = progressEl.querySelector('[data-label]');
    const progressBar = progressEl.querySelector('[data-bar]');
    // empty scene: drop hint, the formats (narrow – the long list ran across the window) and "open file" below
    const dropHint = () => {
        const title = document.createElement('div');
        title.textContent = t('status.dropHint');
        const formats = document.createElement('div');
        formats.className = 'mx-auto mt-1 max-w-md text-sm text-white/60';
        // a format never breaks inside (e.g. ".usd/.usdz"), only between the entries
        t('status.dropFormats').split(' · ').forEach((f, i) => {
            if (i) formats.append(' · ');
            formats.append(Object.assign(document.createElement('span'), { className: 'whitespace-nowrap', textContent: f }));
        });
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'pointer-events-auto mt-4 inline-flex items-center gap-1.5 rounded bg-white/10 px-3 py-1.5 text-sm text-white/90 transition-colors hover:bg-white/20';
        open.innerHTML = ICON_OPEN_FILE;
        open.append(t('status.openFile'));
        open.onclick = () => onOpenFile();
        loadingEl.replaceChildren(title, formats, open);
    };

    return {
        /** draw the part of the status (engine/status.js) that changed */
        render(state, part) {
            if (part === 'message') {
                const m = state.message;
                // a message shown (text, drop hint) writes its content; hiding keeps what is there
                if (m.kind && m.visible) {
                    if (m.kind === 'dropHint') dropHint(); else loadingEl.textContent = m.text;
                }
                // hidden = inert as well: only faded out, the drop hint's "open file" button stayed clickable in the middle
                // of the window – a drag to orbit (while a model loads and after) opened the file dialog instead
                loadingEl.style.opacity = m.visible ? '1' : '0';
                loadingEl.inert = !m.visible;
            } else if (part === 'progress') {
                const p = state.progress;
                if (p.visible) {
                    progressEl.hidden = false;
                    progressLabel.textContent = p.label;
                    const known = p.fraction !== null;
                    progressBar.style.width = known ? `${Math.round(p.fraction * 100)}%` : '100%';
                    progressBar.classList.toggle('animate-pulse', !known);
                    progressBar.classList.toggle('opacity-50', !known);
                } else progressEl.hidden = true;
            } else if (part === 'dark') loadingEl.style.color = state.dark ? '#262626' : '';
        },
        /** the drop area covers the middle: the status text behind it hidden (no two texts on top of each other) */
        setCovered(covered) { loadingEl.style.visibility = covered ? 'hidden' : ''; },
    };
}
