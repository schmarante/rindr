// The pictures a material took from its model file (def.render.maps) as plain data for the node editor (engine side,
// notes/render-split.md stage 2): per map key an id of its texture (several maps can share one – glTF metallicRoughness)
// and a small preview image (data URL; compressed textures and raw data: none).
//   importMaps(manager, materialId, slots) → { [mapKey]: { id, thumb } }

const thumbs = new WeakMap();   // texture → data URL

export function importMaps(manager, materialId, slots) {
    const maps = manager.get(materialId)?.def.render?.maps || {};
    return Object.fromEntries(Object.entries(maps).filter(([k]) => slots[k]).map(([k, tex]) => [k, { id: tex?.uuid ?? String(tex), thumb: textureThumb(tex) }]));
}

function textureThumb(tex) {
    const img = tex?.image;
    if (!img || !(img.width > 0) || img.data) return null;
    let url = thumbs.get(tex);
    if (!url) {
        try {
            const c = document.createElement('canvas');
            c.width = c.height = 48;
            const ctx = c.getContext('2d');
            // pictures flipped while decoding (USD): upright again for the eye
            if (tex.userData?.flippedImage) { ctx.translate(0, 48); ctx.scale(1, -1); }
            ctx.drawImage(img, 0, 0, 48, 48);
            url = c.toDataURL();
        } catch {
            return null;
        }
        thumbs.set(tex, url);
    }
    return url;
}
