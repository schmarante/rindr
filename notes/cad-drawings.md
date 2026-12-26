# Drawings: DXF, DWG and solids (SAT)

Three stages:
1. DXF
2. Solids (SAT → STEP)
3. DWG

**Decisions:**
- In HQ mode, lines and texts lie **over the image**, like the toon outlines – not as thin solids in the path tracer and not "only in the preview".
- **Model space and layouts can be chosen when opening**, instead of only showing the model space.

## The way through the viewer

**Drawings take the STEP way like IGES** (`notes/step-import.md`):
- `CAD_EXTENSIONS` (viewer.js: `dxf`, `dwg`) is part of `STEP_EXTENSIONS`.
- `readCadContent` translates in the worker (`cad/cad-import.js` `convertCad` → `cad/cad-worker.js`). The DWG reader is only loaded there for a `.dwg` (dynamic import).

**Result of the translation:**
- **STEP text of the solids:** empty without solids; with solids from stage 2. It is `model.content`.
- **`model.extras`:** lines, fills, texts and 3D faces as scene data (`cad/drawing-build.js`).
- **`model.cadSpace`:** the chosen sheet (`'model'` or `'layout:<blockName>'`).

**Viewer helpers:**
- **`tessellateCad`:** replaces the three `tessellateStep` calls (main model, part quality, further models). Without STEP text it delivers an empty result.
- **`mergeCadExtras`:**
  - attaches the nodes of the extras **by their key** (`L:<LAYER>`, `S:SHEET`) to those of the STEP part; new ones are appended;
  - takes in the 3D faces as meshes (BVH via `buildGeometryBVHs`, `countId` per mesh – otherwise the Scene Graph counted them as one solid).
- **`addCadAnnotations`:**
  - puts lines, fills and texts into the layer groups;
  - counts them as parts, because the Scene Graph hides nodes without parts.
- **`cadLoaded`:**
  - layers that are off or frozen in the file are hidden (`setHiddenModel`);
  - a notice lists what is not shown.
- **Without solids:** the quality choice is off (`!!currentPlan`). The file size counts as `model.size`, not the length of the STEP text.

**Pure 2D drawing** (`extras.is2D`: no 3D faces, all points in one horizontal plane):
- Start in the top view, then near-orthographic (`flyToDirection` upwards).
- The floor stays as it is: the annotation pass hides it for the depth, so lines are always on top.

**Scene state:** the model saves `file.space` if it shows a layout. On opening, `withCadSpace` sets it, then there is no question. An already loaded model with another sheet is read again.

## Readers and model (`src/scripts/cad/`)

### `drawing.js`
The common model for DXF and DWG:
- Header: units `$INSUNITS` → `UNIT_MM`, `$LTSCALE`, `$LWDISPLAY`, `$PDMODE`/`$PDSIZE`, `$FILLMODE`.
- **Without a unit** (`$INSUNITS` 0): inches if the drawing is imperial (`$MEASUREMENT` 0, as the CAD program then assumes), otherwise millimetres. Reason: always millimetres turns an imperial floor plan of 480 units into a 48 cm house. Metric ones without a unit stay millimetres – whether mm or m is meant is not stated anywhere (a bed of 2 units is then 2 mm large).
- Tables: layers, linetypes, text styles, dimension styles, blocks, layouts.
- Objects of the model space and the paper spaces as flat records (fields in the header comment).
- The ACI colour table is generated: 24 hues × 5 levels × fully/half saturated, plus grey tones.
- The object coordinate system (OCS) by the arbitrary axis algorithm.

### `dxf-reader.js`
- **Reading pairs:** ASCII from R12 to current, binary DXF with codes of 1 and 2 bytes. The group pairs are read directly from the bytes; only text values are decoded.
- **Encoding:** UTF-8 from 2007, before that the code page from `$DWGCODEPAGE`; plus `\U+XXXX`.
- **Objects:** each object is collected as a list of pairs, then converted per type.
  - Objects with follow-up records: POLYLINE with VERTEX/SEQEND, INSERT with ATTRIB/SEQEND.
  - Layouts from the LAYOUT objects. Their name is group 1 **after** `AcDbLayout`, the first 1 is the name of the page setup.
- **SAT data:**
  - up to 2010: SAT text in groups 1/3, encrypted with 159 − c; after an encoded "A" (0x5E) an additional space follows.
  - from 2013: SAB in the ACDSDATA section, by handle.
- **Trap:** `TextDecoder` takes no views of shared memory. The worker copies the file if it arrives as a SharedArrayBuffer.

### `drawing-build.js`
**Nodes:** one node per layer; the block structure is not mapped, because thousands of inserts would be thousands of draw calls.
- Objects on layer "0" in blocks inherit the layer of the insert.
- BYBLOCK takes colour, lineweight and linetype of the insert.
- An insert on a frozen layer brings its whole content into this node, so that hiding hides everything.

**Annotations** (only in the image pass, not in the path tracer):
- Lines per layer and width, with colour per point.
- Flat fills: hatch solid and as gradient, SOLID/TRACE, polylines with width, WIPEOUT.
- Texts.

**3D faces:** real meshes with colour material (`forStepColor`, like STEP colours). These include:
- 3DFACE, polyface and polygon mesh, MESH
- walls of objects with thickness
- SOLID with thickness as a prism

**Orientation of the 3D faces** (`orientFaces`):
- Drawings keep the winding of the file. One polyface test file has 43 of 67 shells inside out and 10 % inconsistent edges. The preview draws both sides, the path tracer shows wrongly wound faces black.
- Therefore per connected piece:
  1. Make the winding consistent, in breadth-first search over edges with exactly two faces.
  2. Turn outwards:
     - closed (at most 2 % open edges): by the sign of the volume;
     - otherwise by the majority of the original winding.
- **Trap:** the ratio |volume| / sum > 0.5 is no good as a criterion for "closed" – a thin watch strap is far below it and would stay black.
- Then crease normals (30°, `crease-normals.js`) and box UVs.
- **Memory** (`meshGeometry`, `orientFaces`): welding via a hash table on the Float32 bits, edges as half-edges sorted by lower corner (CSR), corners per (point, normal) via the corners per point – all in typed arrays: 1.25 million triangles in 1.1 s. Reason: with text keys and one array per edge they need 3.2 GB and 7.9 s – with the same result (area, volume, numbers of the test files).

**Coordinates:** millimetres, +Y up (the +Z of the drawing), relative to `origin`. Float32 thus keeps its precision even with survey coordinates; the matrix carries the origin.

**Curves** (`curves.js`):
- Arc subdivision by chord error: max(drawing size · 1e-5, r · 4e-4), at least 8 segments per full circle.
- NURBS by de Boor, rational.
- Splines from fit points only as centripetal Catmull-Rom.

**Linetypes:**
- Patterns run continuously across the corners.
- If it repeats more than 2000 times, a solid line is drawn (as in the CAD program).

**Lineweight:** widths only with `$LWDISPLAY`. Up to 0.25 mm it is 1 px, above that mm · 3.78 px, rounded to 0.5 px.

**Hatches** (`hatch.js`):
- Boundaries of polylines with bulge or of edges: line, arc, elliptic arc, spline.
  - DXF stores clockwise arcs with the complementary angles 360 − a.
  - Ellipse edges carry angles, not parameters.
- Islands via the nesting depth, styles normal/outer/ignore.
- Area with earcut.
- Pattern: the pattern lines of the file (already scaled and rotated there), cut even-odd against the boundaries, with dashes.
- Too dense (estimate above the budget): only the outline, counted in the notice.

**Texts** (`text-layout.js`, `text-atlas.js`):
- TEXT/ATTRIB with alignment (left, centre, right, aligned, fit, middle-centre), width factor, oblique angle, mirroring, special characters %%c/%%d/%%p.
- MTEXT with format codes: paragraph, font, height, width, colour (`\c` in BGR), oblique, stacked fractions as a/b. Wrapping at the frame width, reference point 1–9, line spacing 5/3 · height.
- **Font:**
  - The browser font; we ship no font files. SHX fonts are replaced by a sans-serif one.
  - The text height is the height of a capital letter.
- **Glyph atlas:**
  - each character once, via OffscreenCanvas in the worker;
  - as a distance field with its own exact distance transform; mipmaps, so that small texts (scaled-down viewports) do not disappear.

**Blocks:** INSERT/MINSERT up to 16 levels deep, without self-reference. External references are counted in the notice.

**Dimensions:** via their anonymous block, inserted at point "12" (OCS; in DWG additionally scale and rotation of the insert). If a dimension lies inside a block, its geometry is in world coordinates and "12" is minus the insert – without this, such dimensions lie doubly shifted next to the sheet (roof tile drawing, DXF).

**Tables** (ACAD_TABLE): also an anonymous block (`*T…`), but relative to the insertion point – so like an insert (point, rotation from the horizontal direction). Pitfall: treated like a dimension, the table sits at the origin. DWG up to 2007, DXF 2007 and DXF 2018 give the same lines.

**Further objects:**
- LEADER with filled arrowhead (size from the dimension style).
- **MULTILEADER** (multi-leader: lines with arrow, dogleg/landing, plus a text or a block, e.g. a position number in a circle):
  - DXF: the context `300 CONTEXT_DATA{ … 301 }` with the roots `302 LEADER{` (connection point 10, direction 11, landing 40) and their lines `304 LEADER_LINE{` (points from the arrowhead); text 304 in the context (location 12, direction 13, height 41, width 43, alignment 171 = upper anchor points 1–3), block 341/15/16/46; after that the own values (linetype 170, colour 91, weight 171, arrow 342, labels 330/302).
  - Drawn: line arrowhead → points → connection point, landing by the length in dogleg direction, text as MTEXT, block like an insert; spline lines run tangentially into the landing. Arrow shapes by the name of the arrow block (`_NONE`, `_DOT…`, `_OPEN…`, `_ARCHTICK`/`_OBLIQUE`, otherwise filled).
  - Colours "by block" = the colour of the multileader itself. The labels of a block replace the text of its attribute definitions (`ctx.labels`, by handle).
  - Not yet: text frame (292), linetype of the leader line, own arrow blocks are drawn as a filled arrow.
- MLINE via the mitre directions.
- POINT by `$PDMODE`.
- XLINE/RAY: drawn only across the extents of the drawing (header `$EXTMIN/$EXTMAX`, otherwise estimated; Liang-Barsky in plan view, 2 % margin). Like "show all" in the CAD program, which leaves out construction lines – reason: drawn to twice the drawing size, the view becomes four times as wide as the drawing. If the line misses the extents: half the drawing size around its point.

**Layouts:**
- The sheet comes from the limits of the layout (otherwise paper size and margins). It is a white fill that is always drawn first (`renderOrder` −1).
- On paper, colour 7 becomes black.
- **Viewports:** the model space is computed into the view (view direction via the OCS of the direction, target, scale height/view height, rotation, centre) and flattened. Then clipped: lines by Liang-Barsky, triangles and glyphs by Sutherland-Hodgman at the rectangle; the colours are not interpolated in the process. Frozen layers of the viewport are missing.
- 3D faces appear as edges (visible polygon edges); 2D fills stay filled as in the CAD program.
- **Solids** (SAT) appear there as edges too (`SatStep.wire`, computed once per object – several viewports show the same): straight lines, arcs in steps ≤ 5° (direction from the sense of the edge, arcs run counter-clockwise about their normal), intersection curves in 32 pieces of their approximation; edges without a curve (poles, apexes) are missing. No hidden-line image – all edges visible like the wireframe view in the CAD program. Measured: a sheet of a visualisation scene gives 25 000 segments in 0.2 s.

**Limits:**
- Lines, glyphs and triangles from the memory budget (`cadLimits`).
- Above that: cut off, with the notice "Drawing cut short".

**Lights** (LIGHT, DXF and DWG) become scene lights of the viewer – the same way as with glTF/.fbx/… (`notes/mesh-import.md` "Lights from files"): `drawing-build.js` delivers `lights` in the form of `importedLight` (mm, +Y up, absolute), `mergeCadExtras` attaches them to the result, `addImportedLights` creates them and scales them all together to the brightness of the default lights (main and fill light go off).
- Kind: distant → directional, point → point, spot → spot (hotspot/falloff are full cone angles: half angle = falloff/2, edge = 1 − hotspot/falloff), **web light** (kind 10 – photometric with a distribution file, mostly downlights) → wide spot (70°, edge 0.7).
- Intensity: the factor of the file, unit `relative` (the ratios between the lights are kept). The photometric values (candela, colour temperature, distribution file) are in an extension dictionary of the light – not read.
- Colour: the light's own colour (DWG: CMC in the object; DXF: 421/63), not the object colour (that only colours the symbol).
- Switched-off lights and lights on hidden layers are missing; only in model space (not through viewports of a layout).
- DXF angles in degrees, DWG in radians. The sun of a scene (SUN object on the viewport, direction from date, time and place) is not included.
- Checked: two visualisation scenes (10 spots/web lights, 18 point lights, also in blocks), self-generated DXF (spot, directional, switched-off light).

**Not shown** (counted in the notice, for DWG with the object name): IMAGE/underlays, proxy objects, SHAPE, OLE, tolerances (geometric tolerances), section objects.

## Solids: SAT → STEP (`src/scripts/sat/`, stage 2)

**Where the data comes from:**
- 3DSOLID, REGION, BODY and SURFACE of a drawing: `cad/drawing-solids.js` in the CAD worker.
- Single `.sat`/`.sab` files: `SAT_EXTENSIONS` in `STEP_EXTENSIONS`; `readCadContent` → `sat/sat-import.js` → `sat-worker.js`, then like IGES.

### `sat-file.js`
**SAT (text):**
- Three header lines: version, product, mm per unit. **Before version 2.0 only the first** (DWG R14 writes SAT 1.06) – pitfall: skip three and the body record is missing, nothing is translated.
- Records up to `#`; the record starts are indexed once, tokens read only on demand (424 MB, 2.7 million records).
- From 7.0 a record holds an ID and a pattern pointer, except for attributes; strings are `@n text`. Before 7.0 strings are `n text`, without `@`.
- Sub-data in `{ }` is numbered in file order, `ref n` points back to it. Surfaces are shared this way too.

**SAB (binary):**
- Signature "SAT BinaryFile" or that of the kernel fork, then tagged values.
- Everything is mapped to the same tokens as SAT: pointers `$n`, booleans `T`/`F`, vectors as three numbers.
- **Traps:**
  - In SAB, vertex and coedge have an additional number before the next pointer (`nextPtr`).
  - The body transformation is stored as **one string in SAT form**. It is split up; without this the offset is missing, and a cylinder sits inside the cube.
  - **Interval bounds** are a boolean "finite": `T` and the value, `F` alone = infinite. In SAT it is `F value` or `I` – read the SAT way, a SAB `F` shifts all following numbers, every cylinder becomes a cone (sheet metal of a DWG looks crumpled). `Cursor.bound()` distinguishes by `binary`.

**Field sequences:** per the public SAT description 7.0 (cone example: base ellipse, curve interval, sine, cosine, u scale, reversal, surface intervals) and checked on a public sample file.

### `sat-to-step.js`
**Topology:**
- body → lumps.
- Closed shells (every coedge has a partner) → `MANIFOLD_SOLID_BREP`/`BREP_WITH_VOIDS`.
- Open shells per colour into a `SHELL_BASED_SURFACE_MODEL`.
- face → `ADVANCED_FACE`, loop → `FACE_BOUND`/`EDGE_LOOP`, coedge → `ORIENTED_EDGE`, edge → `EDGE_CURVE`. Edges without a curve (poles, apexes) are missing in the loop.

**Surfaces:**
- plane → `PLANE`.
- cone:
  - Sine 0 → `CYLINDRICAL_SURFACE`, otherwise `CONICAL_SURFACE`.
  - The radius grows by sine/cosine along the normal.
  - A negative cosine means: the normal points inwards, the face is reversed.
  - Elliptic cylinders (sine 0, ratio ≠ 1) → `SURFACE_OF_LINEAR_EXTRUSION` of the base ellipse along the axis; its normal (tangent × axis) points away from the axis as with the cylinder. Elliptic cones are counted and left out (no test file).
- sphere, torus: a negative radius means inwards.
- spline → B-spline from the bs3 surface of the sub-data:
  - exact: directly after the name, "full" first;
  - procedural: the first B-spline surface at the top level (nested sub-data – support surfaces, profile curves – do not count). Checked on loft (`skin_spl_sur`), offset (`off_spl_sur`), fillet (`rb_blend_spl_sur`, also with a fillet as support surface), revolution (`rot_spl_sur`), sweep (`sum_spl_sur`).
  - SAT stores the control points **u-fastest** (checked on a file via parameter curves). The end multiplicity there is = degree, in STEP degree + 1.
  - **Weighted splines** (`nurbs`) have, after the degrees, a word for the weighted direction (`both`, `u`, `v`), only then closure and singularity. Without the word everything shifts, the surface counts as unreadable – every weighted surface is missing (one scene: 10 surfaces of revolution). Curves likewise (`skipRationalWord`).
  - **Procedural without approximation** (corner transition `VBL_SURF` in newer files): `fillFace` builds a substitute from the boundary of the face – corners, arcs (8 points) and intersection curves (8 points of their approximation); if it lies in a plane → `PLANE`, otherwise the quadratic height surface over the plane of the boundary (Newell normal of the loop = outside, least squares; a spherical cap is exactly one of these) as a Bézier surface 3 × 3 over the boundary rectangle + 5 %. The mesh keeps the exact edges (the kernel shares their points with the neighbouring faces), only the interior is estimated. If no height surface fits (deviation > ½ height), the face stays missing. Counts as `filled`, not in the notice. Without a substitute the faces are missing, the solids have holes (one scene: 2 caps, 160 open edges).

**Curves:**
- straight → `LINE`, ellipse → `CIRCLE`/`ELLIPSE`.
- intcurve → B-spline of the bs3 curve; accepted if the vertices of the edge lie **on** it (2 % of its size; procedural sub-data also contains other splines). Pitfall: requiring the curve ends to lie on the vertices drops segments of closed curves and approximations that end 0.04–0.15 mm before the corner – 21 edges in two scenes are missing, the faces next to them get cracks.
- Otherwise the parameter curve of the coedge (exppc) as `PCURVE` on the B-spline surface, wrapped in a composite curve as in the IGES way.

**Colours:** `rgb_color`, `colour` (ACI) and `truecolor` attributes of face, lump and body; for drawings the object colour as default.

**Welding open edges:**
- A converter wrote each of the 114 000 faces of a vehicle as its own lump, without a shared edge.
- Equal end points (0.1 µm) and equal curve (type, number of control points, middle control point) give one shared `EDGE_CURVE`; the second face uses it reversed. Vertices are shared by position.
- Result: 167 805 welded edges, STEP 261 → 168 MB, and free of cracks.

**Sides of surface models** (`keepSkins`, step-importer.js):
- The kernel turns open skins so that they point away from the middle of the solid.
- For sheets whose outside faces the middle (rear wall of a truck cab, mudguard) this is wrong: they become invisible from one side (25 214 flipped faces in one test file).
- SAT faces have their own outside. For text from our own converter (header: preprocessor "rindr SAT converter") this rule is dropped. The unification along the edges remains (same test file: 1 264 flipped faces).

**Up axis:**
- Single SAT/SAB decide like STEP via the program in the header, unknown ones are +Y. A converter SAT of a vehicle stood on y 0 … 170 inches; rotated as Z-up it lay upside down.
- Solids in drawings are always +Z up: system name "… +Z UP", `Z_UP_SYSTEMS`.

**Drawings:**
- One product per layer with product ID = node key (`L:<LAYER>`). The STEP kernel passes the product ID on as `key` at the node (`step/structure.js`).
- Above that a root product with the name of the drawing. `mergeCadExtras` hangs layers without solids under this root, then the Scene Graph shows all layers on one level.
- Inserts are computed into the coordinates; the kernel finds copies itself (B-rep copies).

**Common STEP writer:** `step-text.js`, shared with the IGES translator.

**Checks:**
- **Public sample file** (SAT 7.0, cube with spherical recesses, edge fillets): correct in raster and HQ, colours from attributes.
- **Vehicle SAT** (SAT 5.0, 424 MB, 114 040 spline surfaces):
  - Conversion 12 s in Node, 7 s in the browser, loading in total ≈ 21 s, 476 000 triangles ("medium").
  - Dimensions 6 344 × 4 340 × 2 981 mm against .fbx 6 344 × 4 368 × 2 982 mm; the image matches the .fbx.
- **DXF with 3DSOLID:** R2000 (SAT text) and R2018 (SAB in ACDSDATA) give the same 4 solids and 44 faces. Cube, cylinder (with body transformation), block rotated and scaled are placed correctly, next to line and text.
- **DWG examples:** the same drawing in R14 … 2018 (SAT 1.06, SAT 4.0, SAB in the object, SAB in the data store) gives the same 3 solids, 10 faces and points in every version. A 2007 assembly of 58 sheet metal parts (cylinders, tori, an elliptic cylinder) and a surface file (extrusion, loft, revolution, elliptic disc) correct in raster and HQ.
- **Visualisation scenes** (DWG 2010, 50 and 76 solids, check tool `tools/stepcheck` on the translation, level Medium): open edges 0 and 9, flipped normals 78 and 3, folded-over triangles 36, area errors 0; no face left out. Without weighted splines, intersection curve check and substitute faces (above) and without two fixes in the STEP kernel (`notes/step-import.md` "Closed B-spline curves, seam check") it was open edges 814 and 45, flipped normals 3 209 and 13, folded-over triangles 1 806, area errors 3.
- **Not yet checked on real data:** cones with an opening angle, elliptic cones, parameter curves as substitute.
- **STEP kernel** (`step/structure.js`, size of a solid): ellipses count like circles. Pitfall: otherwise a flat disc with only one closed ellipse as boundary has its single vertex as solid size – "larger than its solid", the face is missing. Also affects ordinary STEP files.

## DWG (`src/scripts/cad/dwg/`, stage 3)

Own reader following the public format description of the DWG file. A free comparison tool (GPL) was only used locally to compare the outputs – no code from it. It writes into the same drawing model as the DXF reader; build, annotations and solids are shared.

**`container.js`** – file → sections (details in the header comment):
- R13–R2000: section locator, no compression.
- R2004/2010/2013/2018: obfuscated file header, page and section map, LZ77 variant per page.
- R2007: interleaved Reed-Solomon (error correction skipped, only the data bytes), own LZ77 variant.

**`bits.js`** – bit reader: B, BB, 3B, BS, BL, BLL, BD, DD, RC/RS/RL/RD, MC/MS, H (also relative to the own handle), TV/TU (from 2007 from the string stream), CMC/ENC, BE, BT, OT.

**`dwg-reader.js`:**
- Classes, object map (handle → position), header variables up to the units, then every object.
- Object: MS size, (2010+) size of the handle stream in bits as MC (not included in the size), type (OT), (2000–2007) data size in bits, handle, extended data, common object data, own data; at the data end the handle stream; from 2007 the texts in a string stream, found via the last data bit.
- Tables: LAYER, LTYPE, STYLE, BLOCK_HEADER, LAYOUT; object types as in the DXF reader; solids as SAT (version 1, 159 − c), SAB (version 2) or from 2013 in the data store `AcDb:AcDsPrototype_1b`.
- Memory: after an object is read, bit reader and raw data are dropped, only the result remains. MESH points and faces in typed arrays (flat face list: corner count, indices …) – in the DXF reader too.

**Deviations from the description and traps** (all proven on files):
- **Table entries from 2007 without "xrefindex+1" (BS)**: name, 64-bit, xref dependency – the bits of the layers and block headers of the 2004 and 2007 versions of the same drawing show it (2004: `1 10 0 …`, 2007: `1 0 …`). Read with the BS, everything after it is shifted: layers count as "off", a block header owns "millions" of objects – 3 GB of memory and 4.6 s for reading instead of 0.44 GB and 0.9 s.
- **From 2004 no "nolinks" bit** in the common object data.
- **ENC** (colour of the objects): flags = value & 0xE000, index = value & 0x1FFF – otherwise 256 (BYLAYER) became 0.
- **BLL** in the header from 2013: length in 3 fixed bits.
- **Header from 2007**: the size in bits (RL) is present in every version from 2007, not only from 2010.
- **Layer off**: flag bit 2 (from 2000), R14 a bit of its own; a negative colour index also means off.
- **Block names** are not unique (anonymous ones are all called `*D`, `*U` …): key `Name#HANDLE`.
- **Dimensions**: the block is the last block header among the up to 16 handles at the end (arc and radius dimensions have more handles).
- **SAT version 2** lies in the middle of the bit stream, not on a byte boundary (`bitBytes`) – read from the rounded-down byte, the file is garbage, the solids are missing.
- **Data store** (2013+): the header entries of the records (size, 1, handle, offset) come after the 48-byte segment header, the data directly behind them.
- **Tables** (ACAD_TABLE): the data begins like an insert (point, scale, rotation, extrusion, attributes), the first own handle is the block – from 2010 too (only the cell content moved into an object of its own there). The block `*T…` is drawn; 2007, 2010, 2013 and 2018 of the same drawing are identical and like the DXF.
- **Inserts: number of own objects only with attributes.** The format description always lists the BL from 2004; in fact it is only present when the attribute bit is set. Proven on the table: without the BL the flags read as 0x16 ("has block" + "downwards") and the direction as (1, 0, 0) – as in the DXF. For an insert without attributes nothing else follows (the error does not show there), for MINSERT columns and rows would be shifted. Checked on 61 sample DWGs: all other inserts unchanged.
- **LIGHT**: version (BL), name, kind (BL: 1 distant, 2 point, 3 spot, 10 web), on (B), own colour (CMC), symbol (B), intensity, position, target (BD/3BD), attenuation (BL, B, BD, BD), hotspot and falloff (BD, radians), shadows (B, BL, BS, RC); after that the name once more as UTF-16 in the data stream (length BS, 16 bits per character) – on 17 lights the bit count then came out exactly.
- **Splines** with fit points only: in DXF the CAD program additionally writes computed control points, in DWG not; we draw through the fit points.
- **Class names** are the DXF names: the multi-leader is called "MULTILEADER", not "MLEADER". Under the wrong name it counts as a non-object and is silently missing, without a notice. It also occurs in files in 2000/2004 format (as a class object, same field sequence).
- **MULTILEADER** (description: MLEADER + embedded MLeaderAnnotContext): the context starts directly with the number of roots (no header fields of its own). Break information per line: count, then per entry segment index and point pairs. Up to 2007 a list of arrowheads before the labels. Handle stream: per line (2010+) linetype and arrow, text style or block, then style, linetype, arrow, text style, block, arrowheads, attribute definitions. Checked: the same leader line in 2000/2004/2007/2010/2013/2018 identical, DWG and DXF of the same drawings (two files) identical to the last digit; block content in DWG only by the description (no file with it).
- **Dimensions**: the common dimension data up to point "12" (text midpoint, height, flags, text, rotations, scale and rotation of the block insert, 2000+ alignment and measurement, 2007+ three bits).
- **Measurement system** (`$MEASUREMENT`): in the section `AcDb:Template` – length of the description, description (UTF-16 from 2007, i.e. 2 bytes per character), then the value.

**Test file finding:** a DWG 2004 of the same vehicle as the DWG 2018 showed only parts. Reason: the four largest parts (over 32 767 points each, 241 000 points) are missing in the file – polyface meshes of the old format hold no more; the exporter left them out. No reading error (no invalid references, all 94 meshes complete).

## Drawing (`cad/annotations.js`)

**Layer and exclusions:**
- Lines, fills and texts lie only on layer 28 (`ANNOTATION_LAYER`). Raster camera, shadows, picking, batcher and all other passes leave them out.
- The path tracer leaves them out via `ptHidden`.
- They are also excluded from highlighting (`highlight.js`), surface subgroups in the Scene Graph, section caps, UV mapping (no `userData.key`) and GLB export (warning `drawing`).

**`AnnotationPass`** following the pattern of the outlines, after them in the image, also on the fisheye way:
1. Depth of the visible model meshes into an own target with 4× MSAA, offset slightly to the back. Omitted without meshes.
2. Annotations: fills, then lines (three `LineSegments2`, width in CSS px), then texts.
3. Premultiplied over the image.

**Trap with depth in one plane:**
- If fills and lines write depth in the same plane, lines and texts become dashed, hatches in viewports disappear.
- Therefore annotations write no depth; they only test against the solids, in drawing order.

**Text material:** coverage = smoothstep around 0.5 with `fwidth`.

## Checks

**Test files:**
- Synthetic (generated with a free Python DXF tool, local only): every object type, blocks (rotated, mirrored, nested, MINSERT, attributes), two layouts (one with a rotated viewport). As R2018, R2004, R2000 and binary.
- Large: 3 600 rooms, 26 400 objects.
- Reference images from the same tool.

**Check tool** on the translation of the solids: `tools/stepcheck/check.mjs` (other source tree via `--src`, e.g. an older state via `git archive`).

**Results (Windows Chrome, RTX 3080):**
- **Synthetic file:** congruent with the reference image – position, arcs (also extrusion −Z), ellipses, splines, blocks, hatch with island, pattern with arc edge, linetypes, lineweight, texts including wrapping, ⌀/°/±, rotated text.
- **Formats:** ASCII and binary give the same numbers; R2000 differs only where the format stores objects differently.
- **Layouts:** sheet, frame, viewports with scale and clipping.
- **Polyface file R12** (67 meshes, 113 000 triangles): 1.5 s, raster and HQ correctly lit.
- **Large drawing:** 330 000 segments, 1.1 s, top view by itself, 60 fps.
- **Scene with layout:** reopened, it shows the same sheet, without a question.
- **DWG, public examples** (47 files R13–2018, including R2007): all read and build without errors. The same drawing in seven versions against its DXF: layers, layouts, blocks and objects equal except for splines (see above) and tables from 2010.
- **DWG 2018, surface assembly** (48 MB, 101 MESH, 1.25 million triangles – the same number as the .fbx): reading 0.9 s, building 1.1 s (Node), in the browser 4.8 s to the image, raster and HQ correct.
- **DWG 2004** (23 MB, 94 polyface meshes, 619 000 triangles): 4.6 s in the browser.
- **Further test files** (local under `tests/dwg/`, not in the repo): roof tile drawing as DWG and DXF (2 multileaders, dimensions in blocks), 3D bed of polyface meshes, imperial examples (floor plan, mechanical engineering, tray with 3D faces), visualisation scenes with 15–76 solids: all read in < 0.1 s and open in 1–2 s, without left-out faces and edges, with their lights, and the sheets show the solids as edges. Open: the sun of a scene. A `.dwf` (plot/view format, not DWG) is not read.
- **Multileader test file** (generated with the Python DXF tool, the reference image too): text with landing, two roots with spline lines and dot arrows, position number as block with attribute – congruent except for the rounding of the splines.

**Regression** (`tools/player-check` `run.js`/`compare.js`, old against new state): expected deviations are only the start text (newly named formats, also blurred behind the setup window) and the known noise – section image, splat camera, grass IDs, cloud.
- The section image deviates stably (7.9 % of the pixels, inside of a sphere behind the cut), without a real change: narrowed down to **one line in the GLB export**, a module that is only loaded on export and does not run at all in the scenario. Built into the old state alone, it produces the same deviation: bundle noise as with the cloud (`notes/player.md`).
- Pitfall: a kernel compilation of 7.5 s instead of 0.1 s can come from the new port of the test server – the browser's shader cache is per origin, a new port is a cold cache.
