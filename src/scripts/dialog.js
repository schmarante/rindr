// Dialogs inside the interface instead of the browser's confirm()/alert(): same style as the other panels
// (black, translucent, blur, rounded, no outline), centred, without darkening the viewer.
// Enter = confirm, Esc or a click next to it = cancel. Returns a promise. One dialog at a time per player (option anchor:
// a node of the player – its layer, shadow-dom.js; without: the page's default layer).
import { layerFor } from './shadow-dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

const BUTTON = 'rounded px-3 py-1 outline-none transition-colors';
const open = new Map();   // layer -> its dialog (one at a time per player)

/** Is a dialog open – in the player of `node`, or anywhere without? (other panels must not react to its clicks/keys) */
export const dialogOpen = (node = null) => (node ? open.has(layerFor(node)) : open.size > 0);

/** The player of `layer` ends: its dialog is answered as with Esc */
export const endDialogs = layer => open.get(layer)?.dismiss();

/**
 * Question with two buttons.
 * @param {{ title: string, message: string, confirmLabel?: string, danger?: boolean }} o
 * @returns {Promise<boolean>}  true = confirmed
 */
export function confirmDialog({ title, message, confirmLabel = t('dialog.ok'), danger = false, anchor = null }) {
    return show({ title, message, anchor, buttons: [
        { label: t('dialog.cancel'), value: false, className: 'bg-white/10 text-white/80 hover:bg-white/20' },
        { label: confirmLabel, value: true, primary: true, className: danger ? 'bg-red-500/80 text-white hover:bg-red-500' : 'bg-sky-500/80 text-white hover:bg-sky-500' },
    ] });
}

const KIND = {
    primary: 'bg-sky-500/80 text-white hover:bg-sky-500',
    secondary: 'bg-white/15 text-white hover:bg-white/25',
    cancel: 'bg-white/10 text-white/80 hover:bg-white/20',
    danger: 'bg-red-500/80 text-white hover:bg-red-500',
};
const ICONS = {
    warning: icon('warning', 'size-4 shrink-0 fill-amber-400'),
    info: icon('info', 'size-4 shrink-0 fill-sky-400'),
};

/**
 * Question with several answers, optional icon ('warning' | 'info') and facts below the text (label/value rows,
 * e.g. memory needed vs. device memory). Esc / a click next to it → the button with `cancel: true` (or null).
 * @param {{ title: string, message: string, icon?: string, facts?: [string, string][],
 *   buttons: { label: string, value: any, kind?: 'primary'|'secondary'|'cancel'|'danger', cancel?: boolean }[], list?: boolean }} o
 *   list: the answers one below the other (a choice among several items, e.g. the scene files of a folder)
 */
export function choiceDialog({ title, message, icon, facts, buttons, list = false, anchor = null }) {
    const cancel = buttons.find(b => b.cancel);
    return show({ title, message, icon, facts, list, anchor, cancelValue: cancel ? cancel.value : null,
        buttons: buttons.map(b => ({ ...b, primary: b.kind === 'primary', className: KIND[b.kind || 'secondary'] })) });
}

/** Message with one button (e.g. an error) */
export function messageDialog({ title, message, anchor = null }) {
    return show({ title, message, anchor, buttons: [{ label: t('dialog.ok'), value: true, primary: true, className: 'bg-white/15 text-white hover:bg-white/25' }] });
}

function show({ title, message, buttons, icon, facts, cancelValue, list = false, anchor = null }) {
    const layer = layerFor(anchor);
    open.get(layer)?.close(false);
    return new Promise(resolve => {
        const root = document.createElement('div');
        root.dataset.dialog = '';
        root.className = 'fixed inset-0 z-50 flex items-center justify-center p-4 text-xs text-white/90';
        const panel = document.createElement('div');
        panel.className = 'w-[min(26rem,100%)] overflow-hidden rounded-lg bg-black/60 shadow-2xl backdrop-blur-sm';
        panel.setAttribute('role', 'dialog');
        const head = document.createElement('div');
        head.className = 'flex items-center gap-2 border-b border-white/10 px-4 py-2.5 font-medium';
        if (ICONS[icon]) head.insertAdjacentHTML('beforeend', ICONS[icon]);
        head.append(document.createTextNode(title));
        const body = document.createElement('div');
        body.className = 'whitespace-pre-line px-4 py-3 text-white/80 select-text';
        body.textContent = message;
        if (facts?.length) {
            const grid = document.createElement('div');
            grid.className = 'mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded bg-white/5 px-2.5 py-1.5 whitespace-normal';
            for (const [label, value] of facts) {
                const l = document.createElement('span');
                l.className = 'text-white/50';
                l.textContent = label;
                const v = document.createElement('span');
                v.className = 'text-right tabular-nums text-white/90';
                v.textContent = value;
                grid.append(l, v);
            }
            body.append(grid);
        }
        const foot = document.createElement('div');
        foot.className = list ? 'flex max-h-[50cqh] flex-col gap-1 overflow-y-auto px-4 pb-3' : 'flex justify-end gap-2 px-4 pb-3';
        let primary = null;
        for (const b of buttons) {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = `${BUTTON} ${b.className}${list ? ' text-left' : ''}`;
            el.textContent = b.label;
            el.onclick = () => close(b.value);
            if (b.primary) primary = el;
            foot.append(el);
        }
        panel.append(head, body, foot);
        root.append(panel);
        layer.append(root);
        // the player the dialog is in: keys typed in another player or a field of the page are not its answer (focus on
        // the page itself or in the player: they are)
        const layerRoot = layer.getRootNode?.();
        const host = typeof ShadowRoot !== 'undefined' && layerRoot instanceof ShadowRoot ? layerRoot.host : null;

        const dismissed = cancelValue !== undefined ? cancelValue : buttons.length > 1 ? false : true;
        const onKey = e => {
            const target = e.composedPath()[0];
            if (host && target !== document.body && target !== document.documentElement && !e.composedPath().includes(host)) return;
            if (e.key === 'Escape' || e.key === 'Enter') {
                e.preventDefault();
                e.stopImmediatePropagation();
                close(e.key === 'Enter' ? buttons.find(b => b.primary)?.value ?? true : dismissed);
            }
        };
        // click next to the panel = cancel; pointer events must not reach the viewer/other panels
        const onDown = e => { if (!panel.contains(e.target)) { e.stopImmediatePropagation(); close(dismissed); } };
        window.addEventListener('keydown', onKey, true);
        root.addEventListener('pointerdown', onDown);
        function close(value) {
            if (open.get(layer) !== self) return;
            open.delete(layer);
            window.removeEventListener('keydown', onKey, true);
            root.remove();
            resolve(value);
        }
        const self = { close, dismiss: () => close(dismissed) };
        open.set(layer, self);
        primary?.focus();
    });
}
