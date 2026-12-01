// Key of a material preview image (material-thumbs.js): a hash of the description + THUMB_VERSION. Its own small module –
// the panel's previews (engine/material-previews.js) name images at start, the renderer loads with the material panel.

export const THUMB_VERSION = 28;   // raise when the look changes (old images are not used any more)

/** Short hash of a material description (part of the image key) */
export function thumbKey(description) {
    const str = JSON.stringify(description);
    let h1 = 0xdeadbeef ^ THUMB_VERSION, h2 = 0x41c6ce57 ^ THUMB_VERSION;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `v${THUMB_VERSION}-${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}
