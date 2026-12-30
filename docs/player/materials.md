# Player: materials

Every part and surface has a material. The materials of the scene come from the model file (its colours and materials)
or were added later; `getMaterials()` lists them (`{ id, name, library, source }`). The library holds about 250 ready
materials (`getLibrary()` → `{ library, name, category }`).

**Assigning** – `setMaterial(parts, material)`: `parts` is a path pattern or a list of them (see [Parts by name](api.md#parts-by-name) – a part
gives the material to everything below it, `'Path#k'` to one surface). `material` is one of:

| `material` | |
|---|---|
| `'metal-chrome'` | a library material by its id – added to the scene the first time it is used |
| `'mat-…'` | a material of the scene by its id (`getMaterials()`, or the id `setMaterial` returned) |
| `'Lacquer'` | a material of the scene by its name |
| `{ library: 'metal-chrome' }`, `{ id: 'mat-…' }`, `{ name: 'Lacquer' }` | the same, explicitly |
| `{ name: 'Lacquer', params: { … } }` | a new material from parameters (below) |
| an entry of a material export | `{ name, params, graph }` from RINDR's material export (JSON) – node graph included |

It resolves to the material's id. Assign that id to more parts to share the material; `updateMaterial(id or name,
params)` then changes all of them at once – for a configurator: create the material once, then change its colour.

```js
const lacquer = await p.setMaterial('Housing', { name: 'Lacquer', params: { color: '#e30613', roughness: 0.3, clearcoat: 1 } });
await p.setMaterial(['Lid', 'Door*'], lacquer);           // the same material on more parts
colour.oninput = () => p.updateMaterial(lacquer, { color: colour.value });
await p.setMaterial('Housing/Lid#1', 'metal-alu-brushed'); // one surface of a part
```

**Parameters** (physically based, after OpenPBR; colours as hex, sRGB; lengths in scene units – millimetres for CAD
files). The common ones:

| Parameter | Range (default) | |
|---|---|---|
| `color` | hex (`#808080`) | base colour |
| `metalness` | 0–1 (0) | 0 = dielectric (plastic, paint), 1 = metal |
| `roughness` | 0–1 (0.5) | 0 = mirror-like, 1 = matte |
| `specularIntensity`, `specularColor` | 0–1 (1), hex (`#ffffff`) | strength and tint of the reflection (metals: edge tint) |
| `anisotropy`, `anisotropyRotation` | 0–1 (0), −180–180° (0) | brushed metal |
| `clearcoat`, `clearcoatRoughness` | 0–1 (0), 0–1 (0) | lacquer layer on top (car paint) |
| `clearcoatColor`, `clearcoatIor` | hex (`#ffffff`), 1–3 (1.5) | tint and index of the lacquer |
| `transmission`, `ior` | 0–1 (0), 1–3.5 (1.5) | glass and clear plastics, index of refraction |
| `thickness`, `thinWalled` | 0–50 (0), 0/1 (0) | glass thickness; thin-walled = a sheet without inside |
| `attenuationColor`, `attenuationDistance` | hex (`#ffffff`), 0.1–100 (100) | tinted glass: colour reached after that distance |
| `dispersion`, `dispersionAbbe` | 0–1 (0), 2–91 (20) | rainbow fringes in glass |
| `sheen`, `sheenColor`, `sheenRoughness` | 0–1 (0), hex, 0–1 (1) | velvet, fabric |
| `subsurface`, `subsurfaceColor`, `subsurfaceRadius` | 0–1 (0), hex, 0.05–50 (2) | wax, skin, jelly – light scattering inside |
| `iridescence`, `iridescenceThickness`, `iridescenceIOR` | 0–1 (0), 50–1200 nm (400), 1–2.5 (1.3) | thin-film colours (soap, oil) |
| `emissive`, `emissiveIntensity` | hex (`#000000`), 0–20 (1) | self-illumination |
| `opacity` | 0–1 (1) | cut-out transparency |
| `edgeRadius` | 0–20 (0) | rounded edges in the shading (scene units) |
| `edgeWear` | 0–1 (0) | outer edges polished by use, within `edgeRadius` |

**Hair and bristles** – real fibres, traced as such in path tracing (hair scattering model) and drawn as lines in the
raster view. Assign the material to a part: by default its shape is *filled* with fibres running upwards from where the
shape begins to its surface – the part itself is only the outline (a shaving brush: model the knot as a bulb; a cylinder
becomes a bundle of hair). `hairAxis` sets the direction the fibres run when filling (roots → tips): `up` (default), `down`, `x`, `-x`, `z`, `-z` (the
scene's axes as seen, Y up) or `long` (the shape's longest extent – a cylinder lying on its side). `hairGrow: 1` lets them
*grow* from the surface instead (fur). Library: `hair-badger`,
`bristles-white` (fill), `fur-grey`, `hair-brown-long` (grow). Parameters: `color` (at the root), `hairTipColor`,
`hairThickness` (mm, 0.12), `hairDensity` (share of the area the fibres cover, 0.35), `hairLength` (mm, growing),
`hairSpread` (fill: the roots drawn towards the middle – fanning out), `hairTaper`, `hairCurl`, `hairClump`,
`hairVariation` (shorter fibres at random), `hairDroop` (growing: tips bend down), `roughness` (the fibres' sheen). The
number of fibres follows the device's memory – above it fewer, thicker ones.

```js
await p.setMaterial('Brush/Knot', 'hair-badger');
await p.setMaterial('Brush/Knot', { name: 'Knot', params: { hair: 1, color: '#2b211b', hairTipColor: '#f2ede4', hairThickness: 0.08, hairSpread: 0.4 } });
```

Missing parameters take their defaults. Special materials (toon, cloud, wool, grass, hair, soap film, glowing marble) come
from the library; their parameters and the full list are in [`src/scripts/material-manager.js`](../../src/scripts/material-manager.js) (`PARAMS`) and
[`src/scripts/material-types.js`](../../src/scripts/material-types.js). The scene keeps every assignment by part names (`getScene()`), together with the materials
themselves.

## Own material libraries

Attribute `libraries`: a library package `<name>.rindr-lib.zip` is made in RINDR (material panel →
"Export as library", or a MAX material library `.mat` dropped with its pictures and saved from the library tab). It holds
the materials in RINDR's own lossless description plus their pictures (`library.json`, `textures/…`, `previews/…`; a
plain zip). Each library is a category of its own; its materials have the ids `lib:<library id>/<material id>`
(`getLibrary()` lists them). Scenes saved with such materials carry them (and their pictures), so they open complete
without the library.

```html
<rindr-player src="/media/0815.glb" features="materials" libraries="/media/house-colours.rindr-lib.zip"></rindr-player>
```
