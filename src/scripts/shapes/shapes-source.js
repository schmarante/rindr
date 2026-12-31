// Model sources from base geometry in a scene file (shapes-model.js builds them) – small, part of the viewer.

/** The source the viewer loads (as from a file): the description stays with it, saving writes it back into the scene. */
export function shapesSource(name, shapes) {
    return { name, type: 'mesh', main: new File([JSON.stringify(shapes)], name, { type: 'application/json' }), files: [], shapes };
}

// the sample scene was a model file of its own once: scenes saved with it get the geometry of today's scene file
const FORMER_SAMPLE = 'samplescene.usda';
export async function formerSampleSource(name, assetBase) {
    if (name !== FORMER_SAMPLE) return null;
    const res = await fetch(`${assetBase}samplescene/samplescene.json`, { cache: 'no-cache' });
    const file = res.ok ? (await res.json()).models?.[0]?.file : null;
    return file?.shapes ? shapesSource(file.name, file.shapes) : null;
}
