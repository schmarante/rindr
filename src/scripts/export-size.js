// Picture sizes of the render window (docs/export-ki.md "Größe"): presets with their own aspect instead of factors of the
// view. The picture shows what the camera frames at that aspect: the frame fitted into the view (the render window shows it
// as an overlay), the camera cropped to it while the picture renders (viewer.js applyExportScale) – a narrower picture keeps
// the view's height, a wider one its width (the camera's zoom), the focal length stays (depth of field as on screen).
export const EXPORT_LIMIT = 8192;   // px on the long edge at most (memory) – less where the GPU's textures are smaller
export const FILM_GAUGE = 35;       // three.js' film width (mm) of a camera – the focal length comes from it

/** the fixed presets (landscape) */
export const SIZE_PRESETS = [
    { id: 'fullhd', width: 1920, height: 1080 },
    { id: 'uhd', width: 3840, height: 2160 },
    { id: '8k', width: 7680, height: 4320 },
];

/** a size scaled down until its long edge fits max (aspect kept) */
export function fitSize(width, height, max) {
    const k = Math.min(1, max / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** the largest size of an aspect within max (the file's 4:3 at 8192 → 8192 × 6144) */
export function sizeForAspect(aspect, max) {
    return aspect >= 1 ? { width: max, height: Math.max(1, Math.round(max / aspect)) } : { width: Math.max(1, Math.round(max * aspect)), height: max };
}

/**
 * The picture's pixels for a size: { width, height } | { width } (the view's aspect) | { preset: 'view' | 'fullhd' | 'uhd' |
 * '8k' | 'file' } | a number (× the view's pixels – older callers). view: the view's pixels { width, height }; max: the long
 * edge's limit; fileAspect: the output aspect of the file's camera (null: none – 'file' is the view then).
 */
export function resolveExportSize(spec, { view, max, fileAspect = null }) {
    let w, h;
    if (typeof spec === 'number' || spec == null) {
        const s = spec > 0 ? spec : 1;
        w = view.width * s; h = view.height * s;
    } else if (spec.preset) {
        const preset = SIZE_PRESETS.find(p => p.id === spec.preset);
        if (preset) ({ width: w, height: h } = preset);
        else if (spec.preset === 'file' && fileAspect > 0) ({ width: w, height: h } = sizeForAspect(fileAspect, max));
        else ({ width: w, height: h } = view);
    } else if (spec.width > 0 && spec.height > 0) {
        w = spec.width; h = spec.height;
    } else if (spec.width > 0 || spec.height > 0) {
        w = spec.width > 0 ? spec.width : spec.height * view.width / view.height;
        h = spec.height > 0 ? spec.height : spec.width * view.height / view.width;
    } else ({ width: w, height: h } = view);
    return fitSize(Math.round(w), Math.round(h), max);
}

/** the frame of a picture aspect in a view of width × height: { x, y, w, h } – centred, as large as fits */
export function fitFrame(width, height, aspect) {
    const w = Math.min(width, height * aspect), h = Math.min(height, width / aspect);
    return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

/**
 * The camera for a picture of aspect in a view of viewAspect: zoom – the crop when the picture is wider than the view (it
 * keeps the view's width, a narrower one keeps its height through the aspect alone); gauge – the film width that keeps
 * the focal length (three.js derives it from the aspect – the depth of field's aperture would change with it).
 */
export function frameCamera(aspect, viewAspect, gauge = FILM_GAUGE) {
    return { aspect, zoom: Math.max(1, aspect / viewAspect), gauge: gauge * Math.max(aspect, 1) / Math.max(viewAspect, 1) };
}

/** a ratio as "4:3", "16:9" … (small whole numbers), else "1.85:1" */
export function aspectLabel(width, height, locale) {
    const a = width / height;
    for (let q = 1; q <= 16; q++) {
        const p = Math.round(a * q);
        if (p > 0 && Math.abs(p / q - a) < 0.004 * a) return `${p}:${q}`;
    }
    return `${a.toLocaleString(locale, { maximumFractionDigits: 2 })}:1`;
}
