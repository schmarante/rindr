// Status text in the middle (#loading: start, drop hint, short messages) and the progress display at the bottom
// (#progress: phase + bar) – a view only; the engine side wraps it (wake, 'progress' events of the player).
import { t } from '../i18n.js';
import { icon } from '../icons.js';

const ICON_OPEN_FILE = icon('open', 'size-4');

export function createStatusLine(dom, { onOpenFile }) {
    const loadingEl = dom.getElementById('loading');
    const progressEl = dom.getElementById('progress');
    const progressLabel = progressEl.querySelector('[data-label]');
    const progressBar = progressEl.querySelector('[data-bar]');
    let flashTimer = 0, progressFlash = null;

    const show = text => {
        loadingEl.textContent = text;
        loadingEl.style.opacity = '1';
        loadingEl.inert = false;
    };
    // hidden = inert as well: only faded out, the drop hint's "open file" button stayed clickable in the middle of the
    // window – a drag to orbit (while a model loads and after) opened the file dialog instead
    const hide = () => {
        loadingEl.style.opacity = '0';
        loadingEl.inert = true;
    };

    return {
        show,
        hide,
        /** empty scene: drop hint, the formats (narrow – the long list ran across the window) and "open file" below */
        dropHint() {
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
            loadingEl.style.opacity = '1';
            loadingEl.inert = false;
        },
        /** short message, disappears by itself (unless it has been replaced in the meantime) */
        flash(text, ms = 1500) {
            show(text);
            clearTimeout(flashTimer);
            flashTimer = setTimeout(() => { if (loadingEl.textContent === text) hide(); }, ms);
        },
        /** the status text dark (on a light picked background) */
        setDarkText(dark) { loadingEl.style.color = dark ? '#262626' : ''; },
        /** the drop area covers the middle: the status text behind it hidden (no two texts on top of each other) */
        setCovered(covered) { loadingEl.style.visibility = covered ? 'hidden' : ''; },

        /** progress: phase + bar; fraction undefined = indeterminate – returns the fraction shown (null: indeterminate) */
        showProgress(text, fraction) {
            progressEl.hidden = false;
            progressLabel.textContent = text;
            const known = Number.isFinite(fraction);
            progressBar.style.width = known ? `${Math.round(Math.min(Math.max(fraction, 0), 1) * 100)}%` : '100%';
            progressBar.classList.toggle('animate-pulse', !known);
            progressBar.classList.toggle('opacity-50', !known);
            return known ? Math.min(Math.max(fraction, 0), 1) : null;
        },
        /** hides the progress display – onShown runs before, if it was shown (the engine reports the end) */
        hideProgress(onShown) {
            clearTimeout(progressFlash);
            if (!progressEl.hidden) onShown?.();
            progressEl.hidden = true;
        },
        /** a finished task's result stays for a moment – unless another task takes the display over */
        hideProgressLater(text, ms) {
            clearTimeout(progressFlash);
            progressFlash = setTimeout(() => { if (progressLabel.textContent === text) progressEl.hidden = true; }, ms);
        },
        progressVisible: () => !progressEl.hidden,
        progressLabel: () => progressLabel.textContent,
    };
}
