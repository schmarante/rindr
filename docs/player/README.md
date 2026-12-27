# Embedding the RINDR player

RINDR also runs as an HTML element, `<rindr-player>`, inside your own pages – a product page, a PIM, a configurator. One
script per page, as many players as you like:

```html
<script type="module" src="https://<host>/player/0.1.0/rindr-player.js"></script>

<rindr-player src="/media/0815.glb" style="height:480px"></rindr-player>
```

- The script is small (≈ 80 KB); the viewer itself (≈ 4 MB) loads when the first player starts.
- The version is part of the path – a new version never changes what a page already embeds.
- Without a height from the page, a player is 480 px high and as wide as a block element.
- Needs WebGPU (current Chrome or Edge) for everything including path tracing. Without WebGPU only the first player of a
  page shows a picture (raster, no path tracing), the others show a notice.
- The interface language follows the visitor's browser (English or German).

| Page | |
|---|---|
| [API reference](api.md) | attributes, methods, addressing parts by name, events, GLB export |
| [Materials](materials.md) | assigning and changing materials, parameters, own material libraries |
| [Hosting](hosting.md) | where the script comes from, CORS, Content Security Policy, iframe fallback, render manager |

## Example: a configurator

```html
<rindr-player id="p" src="/media/0815.glb" features="materials save"></rindr-player>
<select id="colour"><option value="metal-chrome">Chrome</option><option value="paint-car-red">Red</option></select>
<script type="module">
  const p = document.getElementById('p');
  colour.onchange = () => p.setMaterial('Housing/Lid', colour.value);
  p.addEventListener('rindr-select', e => e.detail?.path && showInfo(e.detail.path));
  imageButton.onclick = async () => upload(await p.render({ width: 2000, transparent: true }));
</script>
```

## Colours

On the element (or an ancestor) – or for every player of the page with `RINDR.configure`:

```css
rindr-player {
  --rindr-accent: #e30613;      /* accent (buttons, selection, sliders) – lighter and darker shades are mixed from it */
  --rindr-panel: #001a33;       /* base tone of panels and windows (shown at their opacity) */
  --rindr-background: #202020;  /* behind the canvas, while the player starts (the 3D background: attribute background) */
  --rindr-font: system-ui, sans-serif;
}
```

```js
RINDR.configure({ theme: { accent: '#e30613' } });   // null removes a value; a rule of the page on the element wins
```

`--rindr-background` is the page colour behind the player's canvas (seen while it starts); the 3D background is the `background` attribute. Its colours look exactly as picked with the exposure and tone curve of that moment; afterwards they are part of the scene – another exposure or tone curve changes them like the model. The RINDR logo always stays visible and links to the RINDR repository (new tab). `RINDR.configure({ base })` – where the player's files lie (default: the script's
folder); `RINDR.version` – the exact version.

## Several players on a page

All players of a page share the GPU and one renderer. Only one path traces at a time (the one used last; several
`mode="hq"` one after the other), the others keep their last picture; players out of sight sleep. For grids of many
products: `activate="visible"` + `poster` – then even the big script loads only with the first visible player.
