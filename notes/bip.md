# BIP Import

.bip files: scene format DAL 012, recognised by the first line (`:dal:<version>`, the name before it is not checked). Text-based key–value format with embedded binary arrays for geometry.

## Files

- `bip-parse.js` — structure and triangle meshes: `scanBip(source)` (tree, lists only as `{ type, count, at, size }`), `readLists`, `decodeBody`; `parseBip` = the whole file at once (tests, tools)
- `bip-surface.js` — NURBS: constants of the lists, trims, triangles through the STEP kernel, surfaces facing outwards
- `bip-xor.js` — key and decoding
- `bip-bodies.js` — what is hidden, and which objects form one body (`planBodies`)
- `bip-stream.js` — the import of the app: `importBip` on all workers; `bip-jobs.js` — its jobs in the worker (`bip:scan`, `bip:build`, `bip:source`, dispatched by `step/worker.js`)
- `bip-simplify.js` — meshes beyond the device's budget
- `bip-source.js` — geometry from the .fbx the file names
- `bip-build.js` — materials, cameras, three.js scene; `bip-preview.js` — colours estimated from the preview picture
- `bip-import.js`, `bip-read.js` — `loadBip()` without workers (tests, tools)

## Geometry encoding

Binary arrays in the geometry blocks use XOR encoding. Encoded types: `D` (float32), `G` (float32 UVs), `J` (uint32 indices), `T` (float64, NURBS data). Plain types: `i` (uint32), `b` (uint8).

### Encoding model

```
First 8192 bytes:   encoded[i] = plain[i] XOR ENCODE_KEY[i % 256] XOR constant
Beyond 8192 bytes:  stored as plain (no XOR)
```

- **ENCODE_KEY**: 256 bytes, hardcoded in the parser, verified byte-exact against FBX reference data.
- **Per-array constant**: single byte (0–255), different for each binary array. Found by brute-force over 256 values using type-specific validation.

### Constant detection

Each array type has its own validator:

- **Normals (D)**: `findNormalConstant` — first pass filters constants where ≥90% of decoded floats have |f| ≤ 1.001, second pass scores by unit-length check (x²+y²+z² ≈ 1). Very reliable.
- **Indices (J)**: `findIndexConstant` — all decoded uint32 values must be < maxIdx (vertex/normal/UV count). Very reliable.
- **Vertices (D)**: lists over 8192 bytes: `nearPlain` – the vertices behind byte 8192 are plain, the right constant puts the coded ones next to the plain ones they share triangles with. Shorter ones: `findVertexConstant` – face normals against the stored corner normals over all triangles; ties: the constant whose edge lengths fit the UVs best, then the usual size. Rejected: the normals alone – parts came out 70 times too large with normals that fitted just as well.
- **UVs (G)**: `findUvConstant` – the spread of edge length in space to edge length in the UVs. None fits: the part comes without UVs.

### Decoding order in `decodeGeometry`

The order matters because cross-validation needs normals and indices before vertices:

1. Normals (unit-length validation)
2. Index arrays (range validation, needs vertex/normal counts)
3. Vertices (face-normal cross-validation against decoded normals and indices)
4. UVs (magnitude validation)

### `meshPart` flow

When a geometry block has any encoded arrays (types D/G/J), raw assembly is skipped and `decodeGeometry` is called. This prevents XOR-garbled floats from being interpreted as valid (finite) coordinates.

## NURBS geometry

Files from CAD hold NURBS surfaces (`geometry "nurbs"`), several per object possible. Lists of type `T` (float64): knots, control points `Pw` (x·w, y·w, z·w, w; rows of u), trims.

**Constants** (`decodeSurface`): each list with all 256 constants, kept is the one with which the lists agree with each other: knots rise and begin and end at the range, counts add up (edges per loop, knots per edge, control points), weights near 1, trims inside the range. Ties go to the less `unusual()` numbers. Rejected: each list on its own by "finite and not too large" – it gave control points of size zero, and nearly every part was invisible without an error.

**Trims:** `trim_nedges` J (edges per loop), `trim_inside` (1 outer bound, 0 hole), `edge_order`/`edge_nknots` J, `edge_min`/`edge_max`, `edge_knot`, `edge_uvw` T (u·w, v·w, w).

**Triangles:** the STEP kernel's `fillRings` (`step/tessellate.js`), quality as STEP opens (`TESS_PRESETS.medium`): bounds exact, triangles only where the surface bends. Rejected: a regular grid with triangles left out at the trims (jagged bounds, many triangles on flat faces).

**One body:** objects with surfaces in the same group with the same name and material are one body (a CAD part is written as one object per surface) – 20,671 surfaces of the test file become 139 bodies.

**Outwards:** the surfaces are written either way round, triangle meshes too. Per patch (`patchesOf`: connected by common vertices or across edges that agree) the five largest triangles vote with rays: an even number of hits outside = outwards. Rejected: turning the whole body when its volume is negative (wrong for open bodies).

## Hidden parts and model sets

- `flags & 0x4000` of a node: hidden with everything below. They come in hidden (`hidden` of the mesh → `hideFromFile`), the Scene Graph shows them.
- **Model sets** (`attribute "model set"`, top level) are variants in the same place; the same flag on one = switched off. Several can be on. All off (the file was saved that way): the first that holds something to show. Notice `bip-sets`.
- A file with every part hidden is shown whole.
- The preview picture is the `icon` at the top of the file; sets have pictures of their own, which are not it.

## Scene structure

The parser reads the text structure into nodes (transforms), meshes (geometry + material references), cameras, materials, shaders, and an environment. Node transforms are stored as 4×4 matrices; `unitMm` comes from `meter_scale` in the options block.

Meshes without decodable geometry come from the linked .fbx (`bip-source.js`); without it they are skipped with a warning.

## In the viewer

`importBipFile` in `mesh-importer.js` → `importBip` on the STEP worker pool:

1. One worker reads the structure and skips the lists (2.4 GB: about 1.5 s); every worker reads only its own bytes. Never the whole file: Chrome refuses more than 2 GB at once (NotReadableError "… permission problems …"), and a tab ends at about 11 GB.
2. Nodes go to the viewer, then the jobs: visible bodies first, large before small, small ones in batches of 4 MB; `MemoryGate` keeps the running ones within 60 % of the memory budget. Finished bodies show at once (`onSolid`).
3. **More triangles than the device's budget** (`IMPORT.triangleBudget`): meshes are simplified while they are read – the hidden ones first, visible ones only if they do not fit alone. Notice `bip-simplified`. Meshes with three vertices of their own per triangle are welded first and get normals with hard edges *before* simplifying (afterwards the needles it leaves would turn them). The question about the size comes only if the result is still over the limit.
4. Colours from the preview picture need the whole scene: only up to `PREVIEW_LIMITS`, those scenes show at the end.

- `mesh-formats.js`: `bip` in `MESH_EXTENSIONS`, before `fbx` (`modelFromFiles` takes the first extension of the list as the main file).
- Cameras: saved views; the view after loading stays RINDR's own fit.
- **Companion .fbx:** dropped together with a .bip it belongs to the .bip (`modelsFromFiles`) and is not a model of its own. Missing: `MissingFilesError` → asset window; dropping just that .fbx afterwards links it (`openFiles` compares with the missing files, `resolveModelSource` passes .fbx files on for a .bip).
- Parts without any source of geometry (warning `no-source`) → notice `import.bip.skipped`; the other warnings (approximated materials, different triangle count) only with `?debug`.

Checked with the 2.4 GB file (71.5 M triangles, 745 parts, 7 model sets) in the built app on a graphics card: about 38 s, 8.7 M triangles, no part failed, lettering on the parts sharp and the right way round.

## Testing

- `node --test src/scripts/bip/bip.test.mjs`: synthetic files (structure, errors, NURBS, surfaces outwards, hidden parts and sets, simplifying) and, if present, `tests/test4.bip` against the sizes in its .fbx.
- `scripts/test/formats.test.mjs` (built app): a small .bip dropped into the window – parts, size, colour, camera; one that names an .fbx – asked for, not opened as a model.
