# Player: API reference

## Attributes

| Attribute | |
|---|---|
| `src` | model URL (any format RINDR opens) |
| `scene` | RINDR scene (JSON from "Save scene" or `getScene()`); its models lie next to it or come from `resolveAsset` |
| `hdr` | HDRI URL (.hdr/.exr) – wins over the scene's HDRI |
| `background` | what is shown behind the model: `hdri`, a colour (`#ffffff`), `linear(top, bottom)`, `radial(centre, edge)`, `default` (the dark gradient) – wins over the scene's background; shown from the first moment, while the player still loads |
| `mode` | `default` (raster) or `hq` (path tracing as soon as the camera stands still); also `basic`, `uv`, `wire` |
| `features` | interface parts, separated by spaces or commas: `scene-graph`, `properties`, `materials`, `material-editor`, `explode`, `transform`, `section`, `views`, `view-cube`, `view-modes`, `open`, `save`, `export`, `render`, `ki`, `animation`, `setup`, `fullscreen` – `all` = everything. Without `features`: the 3D view only (orbit, zoom, key 3 for path tracing) |
| `activate` | `auto` (at once, default), `visible` (when the player comes near the visible part of the page), `click` (a start button) |
| `poster` | picture shown until the player shows its model |
| `frame` | run the player in an iframe (see [iframe](hosting.md#iframe)) |
| `libraries` | URLs of own material libraries (`.rindr-lib.zip`, separated by spaces) – shown as categories of the material library (feature `materials`), their materials usable with `setMaterial({ library })`; loaded for the visit only (see [Own material libraries](materials.md#own-material-libraries)) |
| `render-manager` | address of a render manager in the local network (`192.168.1.10`, `render-pc.local`, optionally `:port`) – the render window (feature `render`) then renders with its render nodes (see [Render manager](hosting.md#render-manager)) |

`src`, `scene`, `hdr`, `mode` and `background` may change after the start (the player loads or switches), `render-manager` is
read whenever a picture is rendered, the others count from the start. All names are plain HTML attributes (valid, no `data-` prefix).

## Methods

Every method returns a promise. A player still waiting for its activation (`activate="click"` / `"visible"`) starts on the
first call; methods that look at parts wait until the model is loaded.

| Method | |
|---|---|
| `load(url)` / `load({ src, scene, hdr, files, package })` | load a model or a scene; `scene` as URL or as data (`getScene()`), `files` = `{ fileName: URL or Blob }` for the files the scene names, `package` = zip from `getPackage()`. Resolves to `{ models, missing, parts }` |
| `getParts(pattern?)` | parts: `[{ path, name, model, visible, materials }]` |
| `setMaterial(parts, material)` | assign a material to parts or surfaces (one undo step) – resolves to the material id; see [Materials](materials.md) |
| `updateMaterial(material, params)` | change parameters of a scene material (id or name) – every part with it follows |
| `getMaterials()` / `getLibrary()` | materials of the scene / of the library |
| `setVisible(parts, visible)` | show or hide |
| `select(parts \| null)` | select, as a click does |
| `frame(parts?)` | fly the camera to the parts (or everything) |
| `getViews()` / `setView(name \| { position, target, fov })` | saved views / set the camera |
| `setMode(mode)` / `getMode()` | view mode |
| `setBackground(background)` | as the attribute, or `{ type: 'radial' \| 'linear' \| 'solid', colors }` |
| `render({ preset, width, height, scale, transparent, samples, hq, type, quality })` | an image as Blob: path traced (default) or the raster view as it is (`hq: false`: always at the player's size and with its background); size: `preset` `'view'`, `'fullhd'` (1920 × 1080), `'uhd'` (3840 × 2160), `'8k'` (7680 × 4320) or `'file'` (the output aspect of the model file's camera, as large as allowed), or `width` × `height` in pixels – another aspect than the player's frames the view like the render window (the view's frame fitted in, a wider picture crops the height), `width` alone keeps the player's aspect, `scale` multiplies the player's pixels; the long edge at most 8192 px (less if the GPU allows less); `type` `image/png` (default) or `image/jpeg`, `quality` 0–1 for JPEG (default 1, the highest) |
| `getScene()` | the scene as data (the same JSON as "Save scene") |
| `getPackage()` | the scene with its model files (and HDRI) as a zip |
| `save()` | what the save button does (fires `rindr-save`) |
| `exportGlb({ camera })` | the visible models with their materials as one GLB file: `{ file, warnings }` – see [GLB export](#glb-export) |
| `start()` | start a waiting player |
| `dispose()` | end the player for good and free its memory – see [Removing a player](#removing-a-player) |

### Removing a player

An element taken out of the page keeps its player: put back (frameworks move elements), it goes on. On a page that stays
open – an app that switches its views – end a player that is no longer needed:

```js
await p.dispose();   // running loads and renders are cancelled, GPU memory, workers and listeners freed
p.remove();
```

The element is empty then and every method rejects with the code `disposed`; for a new player make a new element. Other
players on the page go on.

### Parts by name

A path is the chain of node names from the file, joined with `/`:

- `'Housing/Lid'` – the node Lid below Housing
- `'Wheel'` – every node of that name on this level; `'Wheel[2]'` only the second one (in file order)
- `'Housing/*'` – every child; `*` inside a name matches any characters (`'Screw*'`)
- `'**/Screw*'` – at any depth
- `'Housing/Lid#1'` – the second surface of Lid (its own meshes, e.g. the colour groups of a STEP part; 0-based, listed in
  `getParts()` as `surfaces`) – for materials, selection and framing; hiding works on whole parts
- Names containing `/ [ ] * # \` get a backslash in front of that character. Several patterns as a list: `['Lid', 'Base']`.

Saved scenes remember these names: when a configurator exports a variant of the model (nodes added or reordered),
materials, hidden parts and transforms still find their parts.

Errors carry a `code`: `no-part`, `no-material`, `no-view`, `bad-argument`, `load-failed`,
`load-cancelled` (the user declined a very large file – the model shown before stays), `render-failed`,
`disposed` (the player was ended).

## Events

On the element; they bubble and cross the shadow DOM:

| Event | `detail` |
|---|---|
| `rindr-ready` | – (the player runs) |
| `rindr-progress` | `{ active, text, fraction }` |
| `rindr-load` | `{ models, missing, parts }` – a model or scene is complete |
| `rindr-select` | `{ kind, name, path }` (`kind`: `part`, `surface`, `parts` with `paths`, `light`, `view` …) or `null` |
| `rindr-change` | `{ action, label }` – a change that can be undone (`record`), or undo/redo |
| `rindr-mode` | `{ mode }` |
| `rindr-error` | `{ message, name, title }` (`start: true`: the player could not start) |
| `rindr-save` | `{ scene, json, name, package() }` – **cancelable** |
| `rindr-export` | `{ file, name, format: 'glb', warnings }` – the export button (`features="export"`); **cancelable** |

**Saving into your own system:** call `preventDefault()` in `rindr-save` and the page keeps the scene (no file dialog).
Not cancelled, the player saves a file as usual. `element.resolveAsset = (name, kind) => URL | Blob | null` (`kind`:
`model`, `hdri`) tells the player where a file lies that a scene names.

```js
const p = document.querySelector('rindr-player');
p.addEventListener('rindr-save', async e => {
  e.preventDefault();
  await fetch('/pim/scene/0815', { method: 'PUT', body: e.detail.json });
});
// open it again later – the PIM knows the model files:
p.resolveAsset = (name, kind) => kind === 'model' ? `/pim/files/${encodeURIComponent(name)}` : null;
await p.load({ scene: await (await fetch('/pim/scene/0815')).json() });
```

## GLB export

`exportGlb()` (and the export button, feature `export`) writes the visible models as one glTF binary: node tree and
names, materials as glTF PBR with their extensions (clearcoat, transmission, volume, IOR, specular, sheen, iridescence,
anisotropy, dispersion, emissive strength), textures – node-graph materials as baked maps –, repeated parts as GPU
instances, in metres. `camera: true` adds the current camera. Hidden parts stay out; lights, the environment and render
settings are no part of the file (a glTF viewer lights the model itself).

What glTF cannot hold comes back in `warnings` as `[{ code, names }]`: `special` (cloud, wool, grass, hair, soap film,
marble, toon – written as plain materials), `subsurface`, `edges` (rounded edges), `hair` (the fibres – the shape is
included), `splats`, `volumes`, `animation` (the current pose is written), `texture` (compressed or floating-point
maps left out).

```js
p.addEventListener('rindr-export', async e => {   // the export button: keep the file instead of downloading it
  e.preventDefault();
  await fetch('/pim/glb/0815', { method: 'PUT', body: e.detail.file });
});
const { file, warnings } = await p.exportGlb();     // or from your own button
```
