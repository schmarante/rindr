# Material library (presets from the MAX libraries)

The library takes over the best materials from `tests/MatLibs` (615 MAX materials) as presets of its own. Rules: **similar ones only once**, **no textures** (the look is rebuilt procedurally with the nodes, MAX values are only a guide, own values and names), **no brand names**. Left out: printed motifs (floral carpets, patterned wallpapers, runners), geometry things (fences, wire mesh, tyre treads, glass blocks).

- Structure: one file per category `src/scripts/presets/<area>.js` (default export = preset array, appended via `import.meta.glob` in `material-presets.js`), graphs with the construction kit `presets/graph.js` (`graph({ size, relief })`, `node`, `link`, `out`, `done`). Names in `materials.presets.<id>` (both languages). 253 presets in total: 56 basic presets in `material-presets.js` (among them "Milk glass" and "Jade" with haze – notes/material-format.md "Scattering media") and 197 in the category files (among them 22 liquids, below).
- Workflow for a new area: one agent per area in its own worktree, the main agent checks (preview spheres + baked maps) and merges.
- Diamond clear / light blue (`gem-diamond-clear`, `gem-diamond-blue`, basic presets in `material-presets.js`, category Glass; model: brilliants clear and light blue; requirement: real material without a facet trick): IOR 2.417, dispersion 1 with Abbe number 55 (HQ: one wavelength per path → flashes of colour, rainbow caustics), roughness 0. The sparkle comes from the facets of the model – on a smooth sphere it is a strongly refracting glass sphere. Light blue via absorption #b0dcff over 180 mm (pale with small stones, stronger with large ones). Rejected: #a8dcf0/100 mm (steel blue at 18 cm), #9fe4f5 (tips into turquoise). Checked in HQ on a brilliant as a solid of revolution with flat facets (crown 34.5°, pavilion 40.75°, table 53 %).
- `presets/glass.js` (dispersion – notes/pathtracer.md "Dispersion in glass"): lead crystal (`glass-crystal`, IOR 1.56, Abbe 32 – real), glass with rainbow fringes (`glass-rainbow`, Abbe 4 – artistically exaggerated, about 5 × heavy flint glass), glass with flakes (`glass-flakes`, flake normal from the Flakes node, tile 50 mm, resolution 2048, Abbe 6). The fringes need HQ, many samples, thick glass and, for the multiple bands at the rim, more "Bounces refraction" (settings, tested 12 – costs noticeably more time).
- `presets/palette.js` (without graph): glass blue/bronze/bottle green, reflective solar glass, back-painted glass, mirror, piano lacquer black/white, aluminium anodised blue/red, neon red.
- Preview sphere: one tile across the visible half, independent of `size`; a light test pattern makes colours look lighter than in the scene.


## Own libraries (`material-libraries.js`, package `.rindr-lib.zip`)

Use case: recreating existing renderings from MAX with RINDR – the material library they were made with becomes an own library in RINDR. Also for own collections (house colours, a manufacturer's materials).

- **Package** `<name>.rindr-lib.zip` (zip without compression, `zipStore`): `library.json` (`format: "rindr-library"`, `version: 1`, `id`, `name`, `revision`, `created`, `generator`, `materials[]` – per material `id`, `name`, `params`, `graph?`, `maps?` (slot → `{ file, colorSpace, flipY, repeat, offset, center, rotation, wrapS/T, channel }`), `render?` (relief height, side, alpha test …), `preview?`), `textures/<file>` (the images as they came, otherwise PNG), `previews/<id>.png` (preview spheres, only for viewing elsewhere – RINDR renders its own). Materials in the lossless RINDR description like the `.rindr.json` of a material package (notes/material-format.md); materials with images have the import graph (image nodes "Imported texture" on the model UVs).
- **Loading:** material panel → Library tab → folder icon "Load library …" (package or `.mat` with the images), or drag the package / the `.mat` with images into the window (`openLibraryFiles` in engine/open-files.js; a zip counts as a library if it contains `library.json`). The app remembers loaded packages in this browser (IndexedDB `rindr-libraries`, the package bytes) until they are removed and loads them on the first look at the Library tab (`loadStoredLibraries`); nothing is uploaded. An embedded player remembers nothing – there libraries come via the attribute `libraries="url …"` (notes/player.md) or a drop for the duration of the visit.
- **Display:** each library is a category of its own (its name) before the built-in ones; dragging onto models/scene graph, double-click, host API as with presets. Preset id `lib:<Bibliotheks-Id>/<Material-Id>` (`MATERIAL_PRESETS`, entry `custom` with library, revision, images; name from the package instead of from the language file – `presetName`, `CUSTOM_CATEGORIES` in material-presets.js). Preview spheres as with presets (stored per browser, key with library@revision/material; the images are added before rendering – `libraryMaps`). On the category header: **Assign by name** (every scene material that – ignoring case and copy suffixes – has the same name as a material of the library is replaced by it on all parts – also a copy from an older revision of the same library, only the current one remains –, one undo step; this way MAX scenes built with the library get its materials), **Save package**, **Remove** (with confirmation; scenes keep their materials).
- **From MAX** (`.mat`, same object list as a scene – max-parse.js `library`): `readMaxLibrary` in mesh-importer.js converts the materials with the same code as the MAX import (`maxMaterialSet` + `convertMaterial` – same names and values as the materials of the scenes), Multi/Sub entries as their sub-materials, Matte/Shadow (floor for compositing) left out; images by their file name among the files supplied. Single-colour images (colour swatches of a colour system as base colour) become the base colour itself (`flatColor`: 64 × 64 points, each channel at most 3 levels of range) – same look, the colour stays adjustable, the package needs no images for it. Name = file name without `.mat`, id from the name (`file-<hash>`): converting the same file again replaces the library as the next revision.
- **Export as library** (Scene tab, download icon): all materials of the scene except STEP placeholders (`buildSceneLibrary`); the chosen file name becomes the name of the library (with the download fallback, the suggested name). If all of them come from one own library, it becomes that library's next revision (same id) – this way libraries can be maintained in RINDR; otherwise a new library. Images as they came (library images, model files), otherwise drawn as PNG.
- **Ids and revisions:** the library id stays the same across revisions, the material id is stable per library (from the name, made unique, on re-export the previous one). Scene materials from a library are copies (`source: 'library'`, `libraryId`, plus `def.library = { id, name, revision, material, maps }`). The scene keeps what it was saved with – if a newer revision is loaded, existing scenes do not change; dragging from the library gives the current revision (`fromLibrary` only takes an existing copy if it has the same revision and is unchanged). To bring a scene to the new revision: "Assign by name", or drag the materials again.
- What was loaded last is what counts (same id replaces the library, also with an older revision).
- Open: remote interface (notes/render-split.md) – the engine only knows own libraries if they are loaded there; the MAX path does not read images in `.tga`/`.tif` (browser) – such maps fall back to the preview colour.
- Checked: MAX library with images → library, preview spheres, package; open the file's scene, assign by name, save; assign a material with images, reopen the scene without the library, export as library.

## Wood presets (`src/scripts/presets/wood.js`, category `wood`)

21 presets, all procedural (Wood, Tiles & Bricks, Speckle, Noise nodes). Surface: oiled = without clearcoat, roughness
from the pores (open pores rougher); lacquered = clearcoat over a smoother base. Dimensions from reality (tile size 300–2400 mm).

| Preset | Structure | covers from the MAX libraries |
|---|---|---|
| Oak oiled (`wood-oak`) | flat cut, ring-porous | Wood_Oak, Oakgrtrt, Finish Carpentry Red/White Oak, Roble |
| Smoked oak (`wood-oak-smoked`) | dark oak | EnglishOak, Goncalo |
| Walnut (`wood-walnut`) | oiled | Wood_Walnut, Finish Carpentry Walnut |
| Maple lacquered (`wood-maple`) | light, almost pore-free, satin lacquer | Maple, Poplar, Wood Stairs Ash (light) |
| Cherry lacquered (`wood-cherry`) | reddish, satin lacquer | Cherry, Cherry.2, Red Birch, Lacquer |
| Pine / spruce (`wood-pine`) | softwood, strong annual rings, no pores | Pine, Spruce |
| Teak (`wood-teak`) | oiled | Teak, Ironwood |
| Ash (`wood-ash`) | coarse pores | Ash, Ashen, White Ash, Hickory, Wood Doors.Ash |
| Beech (`wood-beech`) | plain, reddish | Beech, Bubing |
| Mahogany high gloss (`wood-mahogany`) | rift cut, high-gloss lacquer | Mahogany, Andiroba, Redwood, Shellac, Urethane |
| Wenge (`wood-wenge`) | dark precious wood, rift cut | Bocote, Cocobolo |
| Bamboo (`wood-bamboo`) | 20 mm lamellas with staggered joints | Flooring.Bamboo |
| Weathered wood grey (`wood-weathered`) | weathered, strong relief, matt | Wood_Old, Driftwood, Grey_Plank |
| Birch plywood (`wood-plywood`) | rotary-cut veneer, wide flat grain | Laminate.Plywood, Paneling |
| OSB board (`wood-osb`) | 5 layers of elongated strands (noise with threshold) | – (new) |
| Chipboard raw (`wood-chipboard`) | 2 speckle layers | Cardboard.Chipboard, Pressboard.Paneling |
| MDF raw (`wood-mdf`) | fine noise | Hardboard panels |
| Cork (`wood-cork`) | granulate, 2 speckle layers | Flooring.Cork |
| Oak plank floor (`wood-floor-planks`) | planks 200 × ~1200 mm, tint per plank, satin lacquer | Flooring.Wood.Plank, Plank.Beech, Hardwood, Hardwood.1, White_Plank, Wood.Boards |
| Herringbone parquet (`wood-floor-herringbone`) | strips ~70 × 420 mm, oiled | Flooring.Wood.Parquet, Parquet.1 |
| Basket-weave parquet walnut (`wood-floor-basket`) | 240 mm squares of 4 strips, lacquered | Flooring.Wood.Inlay |

Similar ones combined (cherry 2×, oak red/white, several plank/hardwood variants, lacquer/shellac/urethane as surface instead of separate materials).

### Omitted
- Burl wood (BurrElm, Burloak): two attempts (turbulence noise + speckle eyes; Wood node with maximum irregularity) looked like leather/stone or like normal grain – would need a burl node of its own (swirls around eyes).
- RoseMyrtle (flame/cloud figure): like burl wood.
- Bark (Bark, Bark2, Treebark), fences (Fences & Gates), pegboard (hole pattern → rather metal/panels), shingles (Wood_Shingle), facade cladding/siding: geometry or the outdoor area.
- Plastic laminates (Plastic Laminates), wax colours (Wax.Black/Red), cardboard: plastic/other.
- Formwork concrete with board/plywood imprint: concrete area.

## Natural stone & masonry presets (`src/scripts/presets/stone.js`)

28 materials, all procedural (Marble / stone, Speckle, Tiles & Bricks, Cellular, Noise, Waves & Stripes nodes). Polished = flat (no relief) + clearcoat; honed/riven = matt with relief and roughness from the masks.

### Natural stone (`stone`)
| ID | covers (MAX templates, only a guide) |
|---|---|
| stone-marble-white | Marble White, White-Black, White-Black Large Veins, White-Brown(-Black), Finishes Flooring Marble White |
| stone-marble-black | Masonry Flooring Marble (dark), Onyx Black |
| stone-marble-green | Marble Green, Deep Green, Green Offset Squares, White & Green |
| stone-marble-beige | Marble Beige-Grid, Brown, Rose/Rose.1 (colour adjustable in the node) |
| stone-granite-grey | Granite Grey, Grey Speckled, Stacked Polished 4, Black-White, Stones White Granite |
| stone-granite-black | Granite Mauve-Black(1), Brown-Black, Mauve-Grey (dark kinds) |
| stone-granite-red | Granite Multi-colored, Copper-Black, Pink-Black-Grey, Brown Mauve-Black |
| stone-onyx-honey | Onyx Blue/Rose (banded, polished) |
| stone-travertine | Travertine Cream/DarkBrown/DarkRed, Flooring Travertine Mauve, Stones Travertine |
| stone-limestone | Stones Limestone(_3), Limestone (surface) |
| stone-sandstone | sandstone (banded) – added |
| stone-slate | Slate, Slate Green/Mottled/Red, Flooring Slate(.1/.Red) |
| stone-soapstone | Soapstone BlueGreen, DarkGrey |

### Masonry (`masonry`)
| ID | covers |
|---|---|
| brick-running-red | Brick Modular Running (Red, Brown, Grey), Common, Bricks_1/2, Face, Press, Cored, Header, Rowlock, Sailor, Soldier, Shiner |
| brick-clinker-dark | Brick Clinker, Fire |
| brick-english-red | English, English Cross, Garden Wall |
| brick-flemish-yellow | Flemish, Flemish Cross/Diagonal, Bricks_Yellow, Norman Soldier (light) |
| brick-glazed-white | Brick Glazed, Running Glazed Blue (colour adjustable), Stack, Stacked Grey |
| brick-herringbone | Herringbone, Herringbone.1 |
| brick-basket-weave | Basket Weave |
| masonry-block-grey | CMU Stretcher Running/Stacked, Retaining Wall, Sailor, Shadow, Sound Absorbing, Scored (similar joint grid), Sandblasted, Exposed Aggregate, Efflorescence, Glazed Blue |
| masonry-block-split-face | CMU Split-Face |
| masonry-block-ribbed | CMU Ribbed Stacked |
| masonry-ashlar | Ashlar Broken Coursed (Grouted), Ashlar Patterned, Limestone Ashlar Coursed |
| masonry-rustication | Limestone Rustication, Rustic Joint Pink |
| masonry-dry-stone | Limestone Rubble (coursed), layered rubble walls |
| masonry-rubble | Fieldstone Uncoursed Loose/Tight/Weathered |
| masonry-river-stone | river stone wall (round stones in mortar) |

### Omitted
- Glass Block, CMU Screen, Brick Screen: geometry (openings/glass), not sensible as a surface.
- Adobe brick, Norman One-Third Running: too similar to the existing bricks (stretcher bond, colour/bond changeable in the node).
- Terrazzo (Finishes): tiles & floors area; Flagstone, Cobble Stone, Riverstone paving, Pavers (SiteWork): outdoor area.
- Amethyst/gemstones: no natural stone covering.
- Control Joints Black: a pure joint colour.

### Notes
- Real sizes: NF brick 240 × 71 mm + 10 mm joint (4 × 12 per 1 m), concrete block 390 × 190 mm (3 × 6 per 1.2 m), pavers/basket-weave bricks 200 × 100 mm, ashlars 600–1200 mm.
- Granite: two chained Speckle nodes (dark mica + light quartz); bricks/ashlars: tile `uv` → noise for blotches per stone.

## SSS presets (`src/scripts/presets/subsurface.js`, category `subsurface`)

The plain SSS materials (jelly, slime, jade, wax) are basic presets in `material-presets.js`; here those with a node graph.

- "Jade cloudy" (`sss-jade-cloudy`, category SSS – `src/scripts/presets/subsurface.js`). Target look: deep green, polished jade up to raw jade in a strong emerald green – light shines through, darker clouds, fine fibres, fine dark cracks, crystal facets of differing brightness, a few yellow-green spots, glossy. Scattering medium (HQ: tint #14a86e over 9 mm – more light in the stone, haze white, IOR 1.62); the structure only tints the surface (colour map = tint of the glass lobe): cloud noise × hairline cracks from the Marble / stone node without sharp veins, coarse cracks (`cellular` chips, scale 2, joint 0.99, roughness 0.9 – the joints keep 45 % of the light), fine hairline cracks (`cellular` cells, scale 6, 70 %) and one brightness per chip (random value 0.5–1) → ramp #043a24 … #d8ffe8, yellow-green mixed in where it is clear; polish (roughness) 0.1–0.2. Rejected: transmission map (cloudy spots turn milky white – the diffuse remainder takes the base colour), exact SSS (red travels furthest → yellow-beige edges), roughness 0.07–0.13 (looks like green glass), roughness 0.2–0.32 (dull next to glossy stones), sharp veins (cell outlines like marble), thick joints (honeycomb pattern like snake skin), darker tint over 5–6 mm (cracks swallow the light). Besides it there is the plain "Jade" (`sss-jade`, homogeneous, basic preset).

## Concrete & plaster / tiles & floors presets (`src/scripts/presets/concrete.js`)

All looks procedural (node graph, baked on the GPU), own values and names; MAX libraries only as a guide.

### Concrete & plaster (`concrete`)
| Preset | Structure | covers (MAX) |
|---|---|---|
| concrete-smooth – Fair-faced concrete smooth | noise (clouds) + dents (air pores, darkened), 1000 mm | Concrete.Cast-In-Place.Flat.Grey.1/2/3, Precast.Smooth, Concrete_Grey/Grey2/Cement, Concrete.mat |
| concrete-tie-holes – Fair-faced concrete with tie holes | formwork panels 2400×1200 (tiles, grid) + tie holes every 600 mm (hole pattern) | Formwork.Holes, Formwork.Holes.Staggered, Formwork.Wood.Plywood |
| concrete-board-formed – Board-formed concrete | plank pattern (~120 mm boards) + grain imprint per board (noise via `uv` of the tile node) | Formwork.Wood.Boards |
| concrete-broom – Concrete broom finish | stretched noise (fine lines) | Flat.Broom.Grey |
| concrete-polished – Polished concrete | clouds + two speckles (darker/lighter aggregate), clearcoat 0.5 | Flat.Polished.Grey, Exposed Aggregate.Fine |
| concrete-exposed-aggregate – Exposed aggregate concrete | Cellular "Pebbles" (fractal 2) | Exposed Aggregate.Coarse/Medium/Recessed |
| concrete-sandblasted – Sandblasted concrete | speckle (aggregate) + dense dents | SandBlasted, Efflorescence (similar) |
| concrete-ribbed – Ribbed concrete | trapezoid waves, 150 mm grid, + pores | Ribbed.Vertical.1/2 |
| concrete-precast-panels – Precast concrete panels | grid 1500×750, 20 mm chamfered joint, light sand-coloured | Panels.Reveal.1/2/3/Smooth/Speckled, Panels.Square |
| plaster-fine – Plaster fine | swelled noise → height | Stucco.Fine.1/White/Brown/Mauve, Stucco.Medium.White |
| plaster-coarse – Plaster coarse | speckle as grain | Stucco.Coarse.White |
| plaster-troweled – Trowelled plaster | large, narrowly swelled noise → flat trowel faces with ridges | Stucco.Troweled.Grey/White/Light Yellow |
| plaster-wet-dash – Wet-dash render | soft round speckles → lumps | Stucco.Wet-Dash.Grey |
| plaster-venetian – Venetian plaster white | clouds + turbulence streaks, roughness following the streaks, clearcoat | Venetian.Smooth |
| plaster-venetian-terracotta – Venetian plaster terracotta | the same, blotchy, satin matt | Venetian.Rough |
| wallpaint-flat – Wall paint matt | only roller texture (height), colour freely selectable | Gypsum Board.Painted.White, Painting.Paint/White/Black, Fireproofing |
| wallpaint-eggshell – Wall paint eggshell | as above, roughness 0.5 | Painting.Eggshell.White, LightGloss.White |
| paint-flaking – Flaking paint | swelled noise = paint islands over a grey ground, fine craquelure (Cellular "Chips") in the paint | Paint.White.Flaking, Paint.Black.Flaking |

### Tiles & floors (`tiles`)
| Preset | Structure | covers (MAX) |
|---|---|---|
| tiles-white-15 – Wall tile white 15×15 | grid 4×4 / 600 mm, clearcoat only on the tile (mask) | white glazed wall tiles (Tiling.Ceramic) |
| tiles-grey-60 – Porcelain tile grey 60×60 | grid 2×2 / 1200 mm, clouds per tile, matt | Flooring.Tile.Square.Grey.Dark |
| tiles-terracotta – Terracotta tile | 30×30, unglazed, edges worn, colour mixing | Tile.Square.Terra Cotta/Brown/Tan |
| tiles-blue-10 – Tile blue glazed 10×10 | 4×4 / 400 mm, glazed | Tile.Square.Blue/Blue.1 |
| tiles-diagonal – Floor tile diagonal | pattern "Diagonal" | Tile.Diamond.Red, VCT.Diamonds |
| tiles-mosaic-blue – Mosaic blue | 25 mm, 12×12 / 300 mm, colour mixing of two blues | Ceramic.Mosaic.Blue/Grey/Yellow-Grid, Circular Mosaic |
| tiles-checker – Chequerboard black/white | Checker node → tile colour (same division) | Vinyl.Checker.Black-White, Ceramic.Checker |
| terrazzo-white / -black / -red | two Speckle nodes in series, polished (clearcoat) | Terrazzo.White/White.1/Tan/Brown/Green, Black/Black.1, Black-Red/Tan.1/Brown.1 |
| tiles-vinyl – Vinyl floor tiles | stretched noise (streaks) + elongated speckles, 30×30, waxed | Flooring.VCT.* (Grid, Squares, Dots, Mosaic), Woods&Plastics.Plastics.Vinyl |
| ceiling-acoustic – Acoustic ceiling tile 60×60 | grid 2×2 with chamfered edge, turbulence cracks | Acoustical Tile 2x2/2x4 Fissured + Pebble |
| ceiling-perforated – Perforated metal ceiling | grid + hole pattern (48 holes per 1200 mm), black fleece behind | Acoustical Tile.Perforated.2x2, Ceilings.Linear (similar) |

### Left out
- Printed motifs: Ceramic.Mosaic.Floral.Rose & Green, VCT.Diamond.Rosette (rosette pattern) – not sensible procedurally.
- Duplicate/similar variants combined (see tables): several greys of fair-faced concrete, stucco colours (colour freely changeable in the material), terrazzo colour variants, tile colours.
- Concrete_Asphalt (outdoor area), Concrete_Blue/Brown_Stucco (colour variants of plaster), Control Joints.Black (only black paint), Concrete_Tiles (paving slabs → outdoor area), lacquer/wax finishes (Painting.HighGloss/Lacquer, Wax.*: simple clearcoat parameters, category Paint), metal stud framing (Furring/Stud – geometry), rubber flooring with studs (plastic, `rubber-studded`).
- Wood floors/parquet and natural stone slabs belong to wood or natural stone respectively.

## Library materials: metal (presets/metal.js)

Complements the plain parameter metals (chrome, aluminium, steel, gold, copper, brass, titanium …) with structured
variants with a node graph. Rule: colours a/b close together – the shading comes from normals and roughness.

| Preset | Structure | MAX templates (only a guide) |
|---|---|---|
| Stainless steel brushed | stretched noise (fine grinding marks) → colour, height, roughness | Ornamental Metals Stainless (Satin, Patterned), Chrome Satin, Stainless Curtain Wall, Metal_Brushed |
| Stainless steel, used | grinding marks × duller patches × areas rubbed shiny, single scratches (Scratches node) on top → roughness; the masks are the noises' thresholds ("rubbed": how much is polished) | (extension; no direct model) |
| Aluminium brushed, grain lines | as above, lighter, coarser | Aluminum Brushed (also Random, Blue-Silver), RayTraced BrushedMetal |
| Brass brushed | as above, brass tones | Brass Satin, Gold Satin, Metal_Dark_Gold |
| Bronze satin | fine non-directional grain + clouds → colour, roughness | Bronze Satin, Pewter |
| Aluminium anodised dark bronze | brushed, dark | Anodized Dark Bronze (+ Satin), Doors&Windows Aluminum Frame Anodized |
| Steel hot-dip galvanised | Cellular "chips" = zinc spangles, roughness per cell | Galvanized (Ornamental, Doors&Windows, Metal Stairs), Metal_Galvanized |
| Copper with patina | noise mask mixes copper/verdigris, patina non-metallic + rough | Copper Patina (Standing Seam, Roofing), Metal_PlateOX |
| Steel rusty | noise mask rust/steel, pitting (Dent) only in the rust, metalness/roughness mixed | Rust 1–3, Weathered, Metal_Rust |
| Weathering steel | completely rusted, stable brown, non-metallic | Weathered, Muddy, Sandy |
| Metal old, greasy | stains with varying roughness, light grinding | Greasy, Dusty, Metal_OldMetal, Metal_Black_Plain/Grey_Plain |
| Metal hammered / Copper hammered | Dent (facets) → height, roughness | (extension; no direct model) |
| Gold leaf | Tiles (leaves with offset, irregular edges) × crease noise | Leaf Gold (silver/copper leaf = same structure, different hue → left out) |
| Perforated sheet round holes / square holes / slotted holes | Dots → alpha cut-out + height | Plate Perforated (+ .1), Acoustical Tile Perforated |
| Expanded metal | Dots "expanded" → alpha + twisted webs | Plate Mesh (.1, .2) |
| Tread plate aluminium | Dots "bars" (5-bar treads, alternating by 90°) → height | Checker Plate Parquet, Metal_Plate |
| Diamond plate steel | Dots "tread" (teardrops, staggered) → height | Checker Plate 45deg |
| Corrugated sheet galvanised | sine waves → height, noise tone → colour/roughness | Corrugated Steel |
| Trapezoidal sheet anthracite | trapezoid waves → height; coil-coated = paint (metalness 0) | Metal Ribbed, Metal_Wall |
| Standing seam roof copper | Waves "seam" → height, noise tone | Standing Seam Copper (.3), Corrugated StandingSeam Zinc/Aluminum Coated |
| Steel plate riveted | Dots "dots" (domed rivets) + noise scale | Plate Riveted (Flat Grey, .2) |

**Brushing direction:** the brushed presets have anisotropy 0.35–0.45 at 90° (the lines run along u, the highlight stretches
across them): a turned cylinder shows its bright line along the axis, raster and HQ alike; box-mapped parts and the seam of a
cylinder show no break in it. Rejected: 0.6 – a flat panel seen from the front loses its lines in the raster (three.js bends the
environment's direction, the relief hardly shows; at 0.45 weaker than in HQ, too). From afar the marks fade without shimmering
(small orbit steps: pixels jump by less than one of 255 levels, near as far).

**Left out:** chrome/chrome variants of the raytrace libraries (coloured chromes, Reflection_*: the existing chrome
is enough, coloured chrome = parameter), tin/silver/titanium/Tin plain (parameter metals, similar to existing ones),
silver/copper leaf (like gold leaf), white painted doors/railings (= paint, no metal structure), metal studs/
profiles (Furring, Stud, Joists, Structural Framing: single-colour), Tinfoil (crumpled foil – no suitable node),
chain-link fence (geometry), Stainless Patterned (embossed motifs from images).

## Fabric & carpet / plastic presets (`src/scripts/presets/fabric.js`)

29 presets, all procedural (Weave, Waves, Cellular, Speckle, Dents, Hole pattern, Noise). Real sizes (mm per tile).

### Pitfall: Weave node (`nodes/weave.js`)
`imod` must not add an extra ½ (`wrap` already rounds at the cell centre), otherwise `imod(1, 2)` = −1 instead of 1:
plain weave shows only warp threads, denim (3/1) only warp, twill is 3/1 instead of 2/2, satin 3/5. Correct: `const imod = (i, period) => wrap(i, period);`
(checked with a red/blue test image: plain weave, twill, herringbone correct). The presets are tuned to this calculation.

### Fabric & carpet (`fabric`)
| ID | Structure | MAX templates (only a guide) |
|---|---|---|
| fabric-linen | plain weave, slubs, fibres | Fabrics.Linen.Beige/White |
| fabric-canvas | dense plain weave, uniform grey | Fabrics.Canvas.Gray/Tan/White, Bandage |
| fabric-denim | twill 3/1, indigo/white | Fabrics.Denim.Blue/Black |
| fabric-wool-twill | twill 2/2, sheen | wool fabrics in general |
| fabric-herringbone | herringbone | Carpet.Saxony.Herringbone (pattern) |
| fabric-tweed | twill, warp of two Speckle nodes (orange/teal) | Fabrics.Linen.Tweed |
| fabric-satin | satin, smooth, low roughness | – |
| fabric-velvet | fine cut pile + sheen | Fabrics.Velvet.Red/Black, Velour.Black/Blue |
| fabric-corduroy | waves (ribs) × cut pile, dark grooves, sheen | Fabrics.Corduroy.Black/Blue |
| fabric-chenille | coarse, very fluffy plain weave + sheen | Fabrics.Chenille.Blue/Red |
| fabric-burlap | open plain weave, irregular yarn | Fabrics.Burlap |
| fabric-plaid | warp/weft each from 3 chained waves (blocks, red line, yellow line), twill | Fabrics.Plaid, Plaid.1/3/4 |
| fabric-stripes | warp of square waves (blue/white), white weft | Fabrics.Stripes.1–7, Wall Covering.Stripes.* |
| fabric-netting | staggered hole pattern → alpha (netting) | Fabrics.Mesh, Netting, Lace |
| fabric-cane | open plain weave, openings via max(wave u, wave v) → alpha | Fabrics.Caning.Tan |
| leather-smooth | fine cells (grain), noise mottling, roughness from height | Leather.Black/Brown/Tan |
| leather-pebbled | coarse cells, fractal 2 | Leather.Pebble.Light Brown/Mauve, Leather.Black.1 |
| leather-patent | clearcoat, slight waviness | – |
| carpet-berber | loop pile | Carpet.Berber.Pattern.1–3, Loop.1–7, Fabric_Tan_Carpet |
| carpet-velour | cut pile + sheen | Carpet.Saxony.*, Fabric_Blue/Grey_Carpet |
| carpet-needle-punch | turbulence noise + stretched speckles | Carpet.NeedlePunch.Black/Tan/White, Carpet.Pad.Foam |
| carpet-sisal | basket weave 2×2, natural fibre | Carpet.Sisal.Pattern.1–3 |

### Plastic (`plastic`)
| ID | Structure | MAX templates |
|---|---|---|
| plastic-carbon | twill 2/2, different roughness for warp/weft, clearcoat | Laminate.CarbonFiber |
| plastic-grained | fine cell graining (dashboard, housing) | Plastics.Vinyl (structure) |
| plastic-laminate | two-colour speckle, slight orange peel | Plastic Laminates.* (6 colours → one) |
| rubber-neoprene | fine pores (dents), matt | porous rubber, Rubber.Black.Textured1 |
| rubber-studded | studs on a grid | RubberBlack (Raytrace) |
| foam-polystyrene | fused beads (cells) | Plastics.PolyStyrene, Rigid Insulation |
| foam-rubber | dense open pores (dents) | Plastics.Foam.Rubber, Carpet.Pad.Waffled |

### Merged / left out
- Duplicates: PVC white (= existing "Plastic white glossy"), latex (= "Plastic black glossy"/"Rubber black"), Rubber.Black/Pink
  (= "Rubber black"), velour vs. velvet (one velvet), linen white/beige (one), laminate colours (one).
- Not sensible procedurally: printed motifs (Carpet.Floral, Saxony.FlowerPattern.*, Saxony.Squares, Wall Covering.Floral/Pattern1–5/Tan),
  lace with a motif (only as netting), tyre treads (TireTread.* – geometry), film/acrylic/polyethylene (Glass category: plastic-clear).
- Cane webbing without diagonal strands (octagonal openings would need rotated patterns) – square openings.

## Outdoor presets (`src/scripts/presets/outdoor.js`)

25 presets, category `outdoor`, all procedural (node graph, baked). Sizes from real dimensions (`size` = mm per tile).

| Preset | Structure | Covers from the MAX libraries |
|---|---|---|
| `outdoor-asphalt-fine` | 2× speckle (binder + light chipping grains), 300 mm | Paving Asphalt / Asphalt.1, Concrete_Asphalt |
| `outdoor-asphalt-coarse` | as above, coarser, worn lighter, 400 mm | Asphalt (light variant) |
| `outdoor-gravel-round` | Cellular "Pebbles", fractal 3, 500 mm | Gravel.Loose, Gravel.Mixed |
| `outdoor-gravel-crushed` | speckle, angular chips in 3 grain sizes, 400 mm | Gravel.Crushed |
| `outdoor-gravel-path` | noise (sand) + fine speckles, 400 mm | Gravel.Compact |
| `outdoor-sand` | speckle grain + wind ripples (waves, distorted) as relief | Planting.Sand, Ground_Sand/SandShore |
| `outdoor-soil` | dents (clods) + speckles | Planting.Soil, Ground_Grey_Dirt |
| `outdoor-mud` | noise, puddle mask → clearcoat + smooth roughness, dents only where dry | (new) |
| `outdoor-leaves` | 3× speckle (stretched leaves, brown tones) | Ground_Leaves, Ground_Foliage |
| `outdoor-lawn-texture` | noise + fine stretched speckles (blades), sheen | Grass.Bermuda/Bluegrass/StAugustine/Short/Thick, Ground_Grass (flat texture, separate from the grass material with real geometry) |
| `outdoor-pavers-square` | tiles grid 200×200, chamfer, grain | Pavers.1/.4/.Square |
| `outdoor-pavers-running` | tiles stretcher bond 200×100 anthracite | Pavers.2/.3 |
| `outdoor-pavers-herringbone` | tiles herringbone 200×100 red-brown | Pavers.Interlocking, Cobble Stone.Heringbone, Cobble Stone.Glazed.Multi-color |
| `outdoor-setts-granite` | tiles "planks" (random lengths) ~100 mm, granite speckle, broken-off edges | Cobble Stone.1 |
| `outdoor-riverstone-mortared` | Cellular "Pebbles" in light mortar | Riverstone, Riverstone.Mortared |
| `outdoor-flagstone` | Cellular "Chips" (crazy paving), 1500 mm | Stones / rubble paving |
| `outdoor-terracotta-pavers` | tiles grid 300×300, colour mixing | Pavers.Terra Cotta |
| `outdoor-roof-barrel` | sine waves (barrel tiles) + sawtooth (row overlap), tile colour per piece, AO | Roof Tiles.Spanish.Red/.Red.1/.Red.2 (blue variants left out) |
| `outdoor-roof-flat-tiles` | tiles stretcher bond + sawtooth overlap, AO | Shingles.Even/Uneven (clay), Wood_Shingle grid |
| `outdoor-shingles-asphalt` | tiles stretcher bond (3-tabs) with granule speckle + sawtooth | Shingles.Asphalt Roofing, 3-Tab Black/Grey, Deep Shadow |
| `outdoor-shakes-wood` | tiles "planks" (random widths) + fine longitudinal fibres (waves via `uv`) + row overlap | Shakes.Weathered, Wood_Shingle |
| `outdoor-siding-lap` | sawtooth waves (lap cladding) + wood per board via `uv`, AO | Siding.Bevel/ShipLap/Tongue & Groove, Wood.Horizontal(.Cedar) |
| `outdoor-siding-board-batten` | square waves (battens) + fine vertical grain under red paint | Siding.Board & Batten, Wood Batten.New, Wood.Vertical.White |
| `outdoor-decking` | tiles "planks" + wood per plank + ribbing (waves) | (decking boards, new) |
| `outdoor-water` | waves "water rings", smooth, IOR 1.33 | Ground_Water |

### Left out
- Fences, chain-link, screening (Fences & Gates) and woven baskets (Basket.Woven) – geometry or another category.
- Metal roof/facade panels (standing seam, corrugated sheet, copper/patina), Composite Panels – belong to metal.
- Blue "Spanish" tiles – only a colour variant; colour adjustable in the preset.
- Split-log facade – round-timber geometry.
- Asphalt Shingles "Deep Shadow" as a variant of its own – too similar to the 3-tabs.
- Evergreen/Mulch/Seafloor images – pictorial motifs, not sensible procedurally.

### Notes
- Wood in the Wood node always runs along u; vertical boards/shingles therefore get their grain from a fine Waves node (axis u, distortion) instead of from the Wood node.
- The preview sphere looks lighter than the albedo because of the colourful environment; colour values deliberately chosen rather dark.

## Nature (`src/scripts/presets/nature.js`, category `nature`)

Category "Nature" for fruit, vegetables and the like.

| Preset | Structure |
|---|---|
| Pumpkin (`nature-pumpkin`) | tile 300 mm. Deep orange with broad, faint stripes along v (noise, stretch 6, rotated by 90° – vertical on the sides of the box UVs, i.e. along the ribs of an upright pumpkin), soft lighter blotches towards yellow (second noise via `mix`), a few small light pores (speckle); waxy semi-gloss (roughness 0.40–0.62, matter in light blotches and pores, clearcoat 0.2 / 0.35). The ribs come from the geometry. |

Rejected: fine stripes (stretch 16), strong contrast and relief – looks like brushed wood, raised pores like water drops; hence broad, low-contrast, rich, pores flat. No relief: the normal map shows the box UV seams on the round body as steps. With the per-triangle box projection (notes/step-import.md) only a slight colour step remains at straight seams. No sheen (makes the colour pastel). Checked on a generated test pumpkin (STL, 10 ribs) in Default and HQ.


## Liquids (`src/scripts/presets/liquids.js`, category `liquid`)

Juices, dairy products, honey, jams, drinks and oil. Clear and cloudy liquids = glass with OpenPBR medium (tint over its depth, haze = `transmission_scatter`, in HQ random walk), opaque ones (milk, yoghurt, creamy rapeseed honey) SSS, chocolate and ketchup plain glossy (as SSS the raster approximation turned them beige or pink). Pieces (pulp, jam pieces, strawberry seeds) as speckle in the colour map – it tints the light at the surface, the medium itself is uniform.

| Preset | Structure |
|---|---|
| Water (`liquid-water`) | IOR 1.333, slightly blue-green over 100 mm |
| Orange juice (`liquid-orange-juice`), with pulp (`-pulp`) | colour only from the haze (tint white) over 3 or 2 mm; with pulp elongated light speckles |
| Apple juice clear / cloudy (`liquid-apple-juice`, `-cloudy`) | clear: tint over 60 mm; cloudy: haze over 12 mm |
| Milk, yoghurt (`liquid-milk`, `liquid-yoghurt`) | SSS, yoghurt matter |
| Honey, creamy rapeseed honey (`liquid-honey`, `-rapeseed`) | honey clear amber over 25 mm, hardly any haze; rapeseed honey light SSS |
| Maple syrup (`liquid-maple-syrup`) | tint over 25 mm |
| Strawberry, cherry, quince jam (`liquid-jam-*`) | dense, semi-gloss; strawberry with pieces + seeds, cherry with pieces, quince colour from the haze |
| Red wine, white wine, lager beer, coffee, tea, olive oil | tint over 15–120 mm (beer golden over 90 mm) |
| Wheat beer with a head (`liquid-wheat-beer`) | Target look from a reference photo (not in the repo): strong golden orange, translucent, white head with very fine bubbles and a hard edge. Strong yeast haze (μs 0.2/mm: haze white over 5 mm), the absorption computed backwards from the target colour of the photo (scattering albedo per channel by van de Hulst: red ~0.995, green ~0.835, blue almost 0 → tint `#a39508` over 5 mm) – thin walls yellow-cloudy, thick ones golden orange; cylinder centre G/R 0.62 (photo 0.70, so somewhat more orange). Head: gradient "Object (once)" along V with a hard edge at 78.5–79 % of the height, almost white, transmission 0, rough, very fine cells as relief. Rejected: clear lager with a head (looks watery under the foam); slight haze with colour from the absorption over 30 mm (on the cylinder like in the photo, almost clear on small models with 1–2 mm walls; more absorption alone makes thick areas red-brown, thin ones no more opaque); rising bubbles under the head |
| Melted chocolate, ketchup | glossy, opaque |

Pitfalls: a strongly saturated tint colours thick bodies red (over long paths only red remains) – juices therefore get their colour from the haze (tint white; OpenPBR absorbs what the haze colour lacks; scattering albedo computed from the desired colour with the van de Hulst formula). Clear liquids are dark in the raster like glass in front of a dark background. Head of foam: needs UVs whose V runs upwards on the model (box UVs of the sides, per-object mapping "Cylinder"); the top has flat projected UVs and stays clear. Checked on a sphere and slabs (HQ and raster) and on a cylinder with box and cylinder mapping (HQ).

## Old library → RINDR materials (`tools/matlib/` – local only, not in git)

Own material library, rebuilt from an earlier online library (`tests/alte_Materials/`, outside git): 2,517 folders with 2,562 `.mat` files (MAX material libraries; 90 % materials of a render plugin, plus Standard, Blend, Multi/Sub, light and SSS materials; bitmaps in 2/3 of the files, procedural maps: Falloff, Mix, Noise, Cellular, Tiles, Speckle, Gradient, Checker, Dent …), per folder usually an old preview image (demo sphere ~20 cm). All folders are converted (~2,200 materials).

**Requirements:** one material per folder, stored **in the folder itself** (folders without `.mat`/`.max` ignored); rebuilt only with the **existing** parameters and nodes; textures **never taken over**, only read for analysis (colours, contrast, direction) and reproduced procedurally; **neutral names** de/en; combine nearly identical ones. Storage: only `<name>.rindr.json` (parameters + node graph – complete without textures, importable as a single file, notes/material-format.md) + `<name>_preview.png` – both small; a MaterialX package is created in RINDR when needed (material panel → export MaterialX).

**MAX reader** (`max-parse.js`, extended for the library, also benefits the MAX import): stream `MatLib` instead of `Scene` (same object list; library materials = material objects that no other one references → `described.library`, plus every bitmap file resolved), parameter block entries `0x000a` with an 11-byte header (older files), colours type 2, `FileAssetMetaData2` (GUID, type, path – without a second path), gzip streams. Material of the render plugin (class 37bf3f2f:7034695c/c00) – parameter block in slot 1: 0x01 diffuse colour, 0x02 reflection colour, 0x03 reflection glossiness, 0x3e highlight glossiness, 0x08 Fresnel, 0x3f Fresnel IOR, 0x40/0x41 couplings, 0x05 refraction colour, 0x06 refraction glossiness, 0x09 refraction IOR, 0x17/0x18 fog colour/strength, 0x42 fog bias, 0x19 translucency type, 0x1a thickness, 0x25 translucency colour; slot 2: 0x0a BRDF, 0x36/0x3a anisotropy/rotation; maps as separate references on the material in **slot 7 + index** (diffuse, reflection, refraction, bump, reflection glossiness, refraction glossiness, refraction IOR, displacement, translucency, environment, highlight glossiness, reflection IOR, opacity …), in the map block (slot 4) per map 0x64 + index map, 0x96 + index on/off, 0xc8 + index strength (bump preset to 30). Derived from the comparison aluminium ↔ glass ↔ concrete wall (colour, normal, glossiness map).

**Workflow** (steps, calls and working folder `MATLIB_WORK`: `tools/matlib/README.md`): classes per file → next open folders → `extract.mjs` (source description: material tree, decoded values, maps, texture files, preview image = image that no bitmap references) → texture statistics → `derive.mjs` (profile + first translation into RINDR parameters) → `library.mjs` before each stage (presets with parameters + what has already been rebuilt as `old:<folder>` – duplicates also against the existing library, `duplicateOf` = preset id or `old:<folder>`) → agents of ~10 folders each following `AGENT.md` (alphabetically, so that similar variants end up with the same agent; check with `validate.js`: graph against NODE_TYPES, material in the viewer, sphere preview for comparison with the old render) → `export.js` (into the folders + comparison page `<Bibliothek>/_review.html`). Node catalogue `catalog.js` from the built viewer (`__viewer.materialGraph()`, only with `?debug`). Agents with a cheaper model, in stages in a session of their own.

**Overall check** after each run: `node tools/matlib/check.mjs [--fix] [Ordner …]` – folder = file name, missing files/previews (catch up with validate.js), no image nodes, category valid, (`old:` pointing to a duplicate) set to the final target, leftovers in the working folder; plus spot checks of similar materials (same category, colour/roughness close) against presets.

**Effort:** ~8,000–9,000 agent tokens per material, ~3–4 min per agent for 10 folders; about 8 % of the folders are duplicates.

Result: close are bricks, slate, parquet, leather, camouflage patterns, paint, mayonnaise; weaker are free motifs (golden tendrils, irregular rings, intertwined cords, eyes, glass cracks). About half of all folders have no old preview image – there only by the numbers. Ornaments stay coarse (arabesque, star relief, figure relief, wallpaper pattern).

**Pitfalls / rules for the agents:**
- Sizes in **real dimensions** (brick ~25 × 8 cm, parquet strip ~7 cm). File UVs put an object on 0..1, RINDR takes one UV unit as 100 mm (sphere of the sample scene: 340 mm → 3.4× too large) → option **"Real scale"** in the object mapping (notes/materials.md); the sphere preview does not show the scale (one tile once around).
- Main material: some library files contain secondary materials of the old demo scene (logo, inner sphere) – `extract.mjs` takes the first library material; detect better (open).
- Glass/liquids: the raster preview hardly shows the tint – by the numbers or an HQ preview (open).
- Loose `.mat` directly in the library folder (without a folder) are skipped.
- Individual files yield no material classes (e.g. a wood folder whose class directory is built differently – `classes.json` with an empty list, source `?`): look into it if they occur in larger numbers.
- Weakness of `extract.mjs`: the "old preview image" is an image that no map references – sometimes just an unused texture (photo, scratches); the agents usually notice and go by the numbers.
- View every preview with the old render (AGENT.md) – otherwise agents only look at 2–3 out of 10.
- "render" in the folder name = plaster, not plastic.
- Two-colour tile mosaic ("each cell one of two colours"): step from `random` → `math` (sub/mul/mul/add) → `ramp` (clamps to 0..1).
- **Concurrency:** more than ~10 agents at once or parallel/background validate runs per agent make the shared test Chrome so slow (at times 5 min per file) that check runs abort (already at 10 occasional timeouts of validate.js, which pass on the second run). AGENT.md requires one check run after the other; validate.js/export.js close their tab even on abort (otherwise open tabs keep rendering). Do not run the export next to running agents (there ~1 material/min, alone ~1/s). Agents that "wait for background work" after their report still occupy a slot – end them.
- **Brands/trade names:** agents take over trade names of materials as generic terms (microfibre velour, polystyrene rigid foam, acrylic glass, hook-and-loop tape …) – rule in AGENT.md, named in the task per group if the folder name contains a brand/company/person/film; `check.mjs` searches names and notes for brand and folder-name words.
- **Duplicates:** agents mark too generously (different colour/surface as "nearly identical") – AGENT.md: duplicate = interchangeable, in case of doubt none. Use RINDR's special materials (soap bubble, glowing marble …) as a target.
- **Smooth metals** look dark in the raster preview – do not "compensate" with less metallic (AGENT.md).
- `export.js` overwrites `_review.html` with the exported folders – back it up before re-exports.

**Flake paints:** do not build flakes as speckle → height (relief) – that gives dark rings around highlights. The 9 metallic/flake paints (folder list `_work/flake-paints.list` – folder names contain brands, therefore not here; for the graphite paint base/flake colour swapped, flakes green) use the flake-normal output (+ metal/roughness per flake, resolution 2048); the other 13 materials with speckle relief under lacquer (granite, terrazzo, asphalt, strawberry …) keep their relief – there they are real elevations.

**Glitter instead of blotches** – recipe "K" for the 9 flake paints (target: like glitter under the clearcoat, model the example images of `flake_paints_1915`): base = paint colour, metallic 0.6, roughness 0.4; speckle as fine chips (`scale` 200, `size` 0.75, `density` 0.8, `layers` 1, `roundness` 0, `softness` 0, `tone` 0.6–0.8, flake tilt 0.3–0.45), flake colour = lightened paint colour (factor ≤ 2 up to max. 230, so that light paints do not get garish), in the flake metal 1 / roughness 0.12; flake size via the tile (fine ~0.12 mm, medium ~0.19 mm, coarse ~0.35 mm). Single bright flakes on a rough base look like "snow" (each one reflects a window somewhere) – the shimmer has to arise from the many flakes themselves, then it sparkles only towards the light. Open: further metallic car paints (speckle → metal, without flake normal) could get the recipe too.

**Variants "… with swirl marks":** for 39 glossy car paints (clearcoat ≥ 0.8, without matt/satin/stripes/mud/rims) – Scratches node in the clearcoat with the recipe of the preset `paint-car-swirl-black` (notes/materials.md): scratches ~3.2 mm independent of the tile (grid = tile mm × 50 / 32, at most 200 – above that the length compensates: 3.2 × grid / tile mm), 8 per cell, anisotropy full (coverage × 4), across roughness 0.5, resolution 4096. As a second `.rindr.json` in the folder of the original; working file `out/<ordner>__swirl.json` with `variantOf: "old:<ordner>"`; `export.js` takes variants via the file name (`node export.js <ordner>__swirl`), `validate.js` names the preview after the file name, `check.mjs` accepts `__` variants. List: `_work/swirl-variants.list`.

**In RINDR's library:** `presets/car-paint.js` – `paint-car-swirl-black` "Black car paint with swirl marks" and `paint-car-flakes-blue` "Deep blue metallic car paint with flakes" (glitter recipe K).

## Displacement of the presets

Presets that look better with real displacement (e.g. bricks) carry the value directly on the preset (`displacement: <cm>` – object presets as a property, `P(…)`/`m(…)` in outdoor.js/metal.js as the 4th argument `{ displacement }`; no separate collection file), `loadLibraryPresets` (material-presets.js) writes it to the output node (slider 0–5 cm). 40 presets: bricks, masonry blocks, ashlars, rustication, dry stone wall, rubble, river stones, pavers, setts, crazy paving, gravel, soil, roof tiles, shingles, wood shakes, lap/batten cladding, decking boards, corrugated/trapezoidal sheet, standing seam, ribbed/precast/exposed-aggregate concrete, tie holes. Values from the real depth and the baked height per preset (percentiles): cm = depth ÷ (p99 − p1) ÷ 10 (e.g. brick 0.85, dry stone wall 4.48, barrel tiles 4.75); the midpoint is everywhere the default 0.5. Nothing grows over convex edges because the displacement is faded out at hard edges (displace.js – checked in HQ on a wall piece 1000 × 600 × 200 mm with box UVs: river stones, barrel tiles, brick, standing seam clean); rejected: midpoint at p95 for solid bodies (walls keep their dimension – only needed without this fade-out). Real depths (mm): brick 8 (glazed 5), masonry blocks 10–20, ashlar 15, rustication 30, dry stone wall 40, rubble/river stones 30, pavers 10, setts/crazy paving 15, terracotta pavers 6, gravel 8–20, soil 15, barrel tiles 50, flat tiles 15, shingles 6, wood shakes 12, cladding 18–20, decking 10, corrugated sheet 18, trapezoidal sheet 35, standing seam 25, ribbed concrete 20, precast joints 15, tie holes 15, exposed aggregate concrete 6. Below ~5 mm left out (tread/diamond plate, rivets, studs, plasters, board-formed concrete, tiles): at normal distance the relief shading looks the same, the geometry costs millions of triangles. Preview images of the library stay without it (preview materials displace nothing); scenes with presets already taken over keep their stored graph.
