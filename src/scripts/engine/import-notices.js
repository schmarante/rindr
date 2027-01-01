// What loading a model asks and tells the user: files too large for this device, limits reached, what a file contains that
// cannot be shown (notices). The limits come from the device (memory-budget.js, notes/memory.md).

import { triangleLimits, formatBytes, BYTES_PER_TRIANGLE, memoryBudget, setSafeMode } from '../memory-budget.js';
import { IMPORT } from '../config.js';
import { t, getLocale } from '../i18n.js';
import { isSafe, beginLoad, clearSafe } from '../load-guard.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createImportNotices(ctx) {
    const {
        choiceDialog, displayName, deviceMemoryText, flashStatus, showNotice, tessellated, settings,
    } = ctx;

    // Memory protection (IMPORT in config.js): the tessellation would exceed the triangle limit.
    // kind 'open': nothing loaded. 'reload' (quality changed) / 'parts': the old model stays, the setting
    // returns to the level the model has.
    // ?debug&triangleBudget=…&triangleLimit=… (testing): override the limits from config.js
    // triangle budget/limit of this device (memory-budget.js: config values are the upper end, smaller devices and the
    // safe mode scale down); ?debug&triangleBudget=…&triangleLimit=… override
    const importLimits = () => {
        const params = new URLSearchParams(location.search), debug = params.has('debug');
        const get = (name, fallback) => (debug && Number(params.get(name)) > 0 ? Number(params.get(name)) : fallback);
        const device = triangleLimits({ budget: IMPORT.triangleBudget, limit: IMPORT.triangleLimit });
        return { budget: get('triangleBudget', device.budget), limit: get('triangleLimit', device.limit) };
    };

    async function confirmLargeModel({ name, triangles }) {
        if (triangles <= importLimits().limit) return true;
        const ok = await choiceDialog({
            icon: 'warning', title: t('memory.large.title'),
            message: t('memory.large.message', { name: displayName(name), triangles: formatCount(triangles) }),
            facts: [
                [t('memory.large.triangles'), formatCount(triangles)],
                [t('memory.large.needed'), formatBytes(triangles * BYTES_PER_TRIANGLE, getLocale())],
                [t('memory.device'), deviceMemoryText()],
            ],
            buttons: [
                { label: t('memory.large.load'), value: true, kind: 'secondary' },
                { label: t('dialog.cancel'), value: false, kind: 'primary', cancel: true },
            ],
        });
        if (!ok) flashStatus(t('memory.cancelled'), 3000);
        return ok;
    }
    async function confirmLargeFile({ name, size }) {
        const ok = await choiceDialog({
            icon: 'warning', title: t('memory.file.title'),
            message: t('memory.file.message', { name: displayName(name) }),
            facts: [[t('memory.file.size'), formatBytes(size, getLocale())], [t('memory.device'), deviceMemoryText()]],
            buttons: [
                { label: t('memory.large.load'), value: true, kind: 'secondary' },
                { label: t('dialog.cancel'), value: false, kind: 'primary', cancel: true },
            ],
        });
        if (!ok) flashStatus(t('memory.cancelled'), 3000);
        return ok;
    }
    // Crash guard around a model load (load-guard.js): marker while loading; the model that ended the tab last time is
    // opened in safe mode (half the memory budget: coarser tessellation, fewer workers in parallel)
    // false: the user declined the file – nothing was loaded, what is shown stays
    async function guardedLoad(source, run, { opening = true } = {}) {
        const info = { name: source.name, size: source.file?.size ?? source.main?.size ?? source.content?.byteLength ?? source.size ?? null, url: source.url ?? null };
        // a file that alone takes a large share of the budget (reading it needs its size, parsing about as much again):
        // ask before reading – the triangle check comes only after it
        // (.bip: read in parts, never as a whole)
        if (opening && info.size && !/\.bip$/i.test(info.name) && info.size * 2 > memoryBudget() && !await confirmLargeFile(info)) return false;
        const safe = isSafe(info);
        setSafeMode(safe);
        if (safe) showNotice({ id: 'safe-mode', icon: 'info', title: t('memory.safe.title'), message: t('memory.safe.message', { name: displayName(info.name) }), timeout: 15000 });
        const loadEnded = beginLoad(info);
        try {
            await run(safe);
            return true;
        } finally {
            loadEnded();
            if (safe) clearSafe();
            setSafeMode(false);
        }
    }
    const formatCount = n => new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n);
    function showLimitError(err, kind) {
        console.warn('[Load]', err.message);
        const params = { triangles: formatCount(err.triangles), limit: formatCount(err.limit), quality: t(`tessellation.quality.${err.quality}`) };
        const notice = message => showNotice({ id: 'limit', icon: 'warning', title: t('memory.limit.title'), message: `${message}\n${t('memory.device')}: ${deviceMemoryText()}` });
        if (kind === 'parts') notice(t('status.partsTooFine', params));
        else if (kind === 'reload' && tessellated.quality) {
            settings.meshQuality = tessellated.quality;
            ctx.qualityController?.refresh();
            notice(t('status.qualityTooFine', { ...params, previous: t(`tessellation.quality.${tessellated.quality}`) }));
        } else notice(t('status.modelTooLarge', params));
    }

    // faces or curves of an SAT model the conversion could not take (procedural surfaces without approximation …)
    function satNotice(stats, name) {
        const what = Object.entries(stats?.skipped || {}).map(([k, n]) => `${n} × ${k}`);
        if (what.length) showNotice({ id: 'sat-skipped', icon: 'info', title: t('import.cad.skipped.title'), timeout: 15000,
            message: t('import.cad.skipped.message', { name: displayName(name), what: what.join(', ') }) });
    }

    // What an import could not show completely (main and added models): .fbx without animation, MAX objects whose
    // modifier stack we cannot rebuild (left out) or only approximate (Noise: own noise function), .c4d objects the reader
    // does not build (generators, splines …) – named in a notice
    function importNotices(result, name) {
        if (result.warnings?.includes('fbxStatic')) showNotice({ id: 'fbx-static', icon: 'info', title: t('memory.fbxStatic.title'), message: t('memory.fbxStatic.message', { name: displayName(name) }) });
        const skipped = result.maxSkipped;
        if (skipped?.count) showNotice({
            id: 'max-skipped', icon: 'info', title: t('import.max.skipped.title', { count: skipped.count }),
            message: t('import.max.skipped.message', { name: displayName(name), what: [...new Set(skipped.what)].join(', ') }),
        });
        if (result.blendModifiers?.length) showNotice({
            id: 'blend-modifiers', icon: 'info', title: t('import.blend.modifiers.title'),
            message: t('import.blend.modifiers.message', { name: displayName(name), what: result.blendModifiers.join(', ') }),
        });
        const c4d = result.c4dSkipped;
        if (c4d?.count) showNotice({
            id: 'c4d-skipped', icon: 'info', title: t('import.c4d.skipped.title', { count: c4d.count }),
            message: t('import.c4d.skipped.message', { name: displayName(name), what: [...new Set(c4d.what)].join(', ') }),
        });
        const bip = result.bipSkipped;
        if (bip?.length) showNotice({
            id: 'bip-skipped', icon: 'info', title: t('import.bip.skipped.title', { count: bip.length }),
            message: t('import.bip.skipped.message', { name: displayName(name), what: [...new Set(bip)].slice(0, 5).join(', ') + (new Set(bip).size > 5 ? ' …' : '') }),
        });
        if (result.bipSets) showNotice({
            id: 'bip-sets', icon: 'info', title: t('import.bip.sets.title', { count: result.bipSets.count }), timeout: 15000,
            message: t('import.bip.sets.message', { shown: result.bipSets.shown }),
        });
        if (result.bipSimplified) showNotice({
            id: 'bip-simplified', icon: 'info', title: t('import.bip.simplified.title'), timeout: 15000,
            message: t('import.bip.simplified.message', { name: displayName(name), from: formatCount(result.bipSimplified.from), to: formatCount(result.bipSimplified.to) }),
        });
        if (result.pbrtSkipped?.what.length) showNotice({
            id: 'pbrt-skipped', icon: 'info', title: t('import.pbrt.skipped.title'), timeout: 15000,
            message: t('import.pbrt.skipped.message', { name: displayName(name), what: result.pbrtSkipped.what.join(', ') }),
        });
        // hair over this device's budget: every k-th hair kept, thicker (curves/curve-mesh.js curvePieceBudget)
        if (result.curvesThinned) showNotice({
            id: 'curves-thinned', icon: 'info', title: t('import.curves.thinned.title'), timeout: 15000,
            message: t('import.curves.thinned.message', { name: displayName(name), share: Math.round(100 / result.curvesThinned.stride) }),
        });
        const approx = result.maxApprox;
        if (approx?.count) showNotice({
            id: 'max-approx', icon: 'info', title: t('import.max.approx.title', { count: approx.count }), timeout: 15000,
            message: t('import.max.approx.message', { name: displayName(name), what: [...new Set(approx.what)].join(', ') }),
        });
    }

    return {
        satNotice, importLimits, showLimitError, confirmLargeModel, formatCount, importNotices, guardedLoad,
    };
}
