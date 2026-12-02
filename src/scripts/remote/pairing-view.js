// Pairing of a remote 3D window between two computers (WebRTC by code, like distributed rendering – distributed/rtc.js):
// the UI shows a link to open on the render computer and takes its answer code; the render computer shows that code.
//   showPairing(layer, { role: 'ui', link }) → { answer() → Promise<code>, fail(message), close() }
//   showPairing(layer, { role: 'engine' })   → { showCode(code), fail(message), close() }
import { t } from '../i18n.js';
import { INPUT } from '../ui-controls.js';

const BUTTON = 'rounded bg-white/10 px-3 py-1 text-white/90 hover:bg-white/20';

export function showPairing(layer, { role, link = '' }) {
    const box = document.createElement('div');
    box.dataset.pairing = role;
    box.className = 'pointer-events-auto absolute top-1/2 left-1/2 z-50 w-[min(34rem,90%)] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-black/60 p-4 text-sm text-white backdrop-blur-sm';
    const title = el('div', 'mb-2 font-medium', t(role === 'ui' ? 'remote.pairTitleUi' : 'remote.pairTitleEngine'));
    const message = el('div', 'mt-2 text-red-300');
    message.hidden = true;
    box.append(title);
    const copyRow = (text, name) => {
        const field = el('input', INPUT.replace('text-right', 'text-left') + ' min-w-0 flex-1 select-all');
        field.dataset[name] = '';
        field.readOnly = true;
        field.value = text;
        const copy = el('button', BUTTON + ' shrink-0', t('remote.copy'));
        copy.onclick = () => navigator.clipboard?.writeText(field.value).then(() => { copy.textContent = t('remote.copied'); });
        const row = el('div', 'flex items-center gap-2');
        row.append(field, copy);
        return { row, field };
    };
    layer.append(box);
    const fail = text => { message.textContent = t('remote.failed', { message: text }); message.hidden = false; };
    const close = () => box.remove();

    if (role === 'ui') {
        box.append(el('div', 'mb-1 text-white/70', t('remote.pairLinkHint')), copyRow(link, 'pairLink').row);
        const label = el('div', 'mt-3 mb-1 text-white/70', t('remote.answerLabel'));
        const code = el('input', INPUT.replace('text-right', 'text-left') + ' min-w-0 flex-1');
        code.dataset.pairAnswer = '';
        const connect = el('button', BUTTON + ' shrink-0', t('remote.connect'));
        connect.dataset.pairConnect = '';
        const row = el('div', 'flex items-center gap-2');
        row.append(code, connect);
        box.append(label, row, message);
        return {
            answer: () => new Promise(resolve => {
                const go = () => { const v = code.value.trim(); if (v) { message.hidden = true; resolve(v); } };
                connect.onclick = go;
                code.onkeydown = e => { if (e.key === 'Enter') go(); };
            }),
            fail, close,
        };
    }
    const hint = el('div', 'mb-1 text-white/70', t('remote.waiting'));
    const { row, field } = copyRow('', 'pairCode');
    row.hidden = true;
    box.append(hint, row, message);
    return {
        showCode(code) { hint.textContent = t('remote.answerHint'); field.value = code; row.hidden = false; },
        fail, close,
    };
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}
