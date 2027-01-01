# File formats

Drop a file into the window to open it. Files that belong together – textures, `.bin`, `.mtl`, referenced layers – are
dropped together, or the whole folder at once; RINDR picks the main file itself. Missing textures can be linked later in the
asset window. Everything is read in the browser, nothing is uploaded.

## CAD

- **.stp/.step** via a custom CAD kernel: assemblies, colours, instancing, adjustable tessellation quality – **.igs/.iges** goes the same way (converted on load)
- **.dxf** drawings via an own reader (ASCII and binary, R12 to current): layers in the scene graph, blocks, line types and weights, hatches, texts, 3D faces and meshes; model space or a layout with its viewports – lines and texts stay sharp over the path-traced image; solid bodies inside go the STEP way
- **.dwg** drawings via an own reader (R13 to current, written from the public format description): the same drawing model as DXF – layers, blocks, layouts, 3D faces, meshes and solids
- Lights of DXF/DWG scenes become scene lights; solids seen through layout viewports are drawn as wireframe
- **.sat/.sab** solids and sheets (analytic and spline surfaces) converted to STEP on load

## Meshes and scenes

- **.gltf/.glb, .fbx, .ply**, **.obj** (own reader for files of hundreds of MB, .mtl materials)
- **.stl** split into its parts on all CPU cores: identical parts instanced, facet colours as materials
- **.max** via an own reader: Editable Mesh/Poly, primitives, text and splines, common modifiers (Extrude, Shell, Bend, FFD, TurboSmooth …), instances, Physical Materials
- **.c4d** via an own reader: polygon objects with UVs and phong smoothing, joints and weights (skinning), keyframe animation, materials with colour and normal maps
- **.blend** via an own reader on the file's self-description: meshes, Principled BSDF materials with packed textures, cameras; of the modifiers only Subdivision Surface is evaluated. Files saved by version 5 or later cannot be read yet
- **.bip** via an own reader: object tree with transforms and instances, triangle meshes and NURBS surfaces with their trims, cameras as saved views; materials approximated (colour, roughness, metal, clearcoat, glass), without textures, labels and lights. Parts hidden in the file and variants (model sets) that are switched off come in hidden – show them in the Scene Graph. Files of several GB open part by part; with more triangles than the device can hold the meshes are simplified while loading, hidden parts first (a notice says so). Parts whose geometry is only in the original .fbx: drop that .fbx along with the file, or later when the asset window asks for it
- **.lwo** via an own reader (LWO2): layers, surfaces as materials with UV-mapped colour and bump pictures, smoothing angle, subdivision patches
- **.mb** via an own reader (binary form): transform hierarchy with pivots, polygon meshes with UVs and point tweaks, materials per shape or face set
- **.3ds** via an own reader: meshes with UVs and smoothing groups, keyframer hierarchy and instances, Phong materials with colour, bump and opacity pictures
- **.xsi** via an own reader (text form): model hierarchy with transforms, polygon meshes with normals and UVs, Phong materials with colour pictures
- **.3mf** via an own reader: assemblies and instances, multi-part slicer projects, colours and textures
- **.usd/.usda/.usdc/.usdz**: multi-file scenes with references, payloads and sublayers, shared geometry for referenced assets; subdivision surfaces (`subdivisionScheme = "catmullClark"`) with smoothed UVs as the file asks (`faceVaryingLinearInterpolation`)
- **.pbrt** scenes (version 4) via an own reader: shapes, object instances, materials and textures (measured materials approximated), area lights as real rectangle/disc lights in absolute units, the scene's environment map and camera with its exposure
- **.vdb/.nvdb** voxel volumes (smoke, clouds, fire) via own readers

## BIM

- **.ifc** incl. properties, **.bcfzip** issues

## Gaussian splats

- **.ply** and **.sog** scans

## Materials

- **.mat** (MAX material library, with its pictures) → an own material library; **.rindr-lib.zip** = RINDR's library package (materials + pictures), kept in the browser until removed
- **.mtlx** with OpenPBR: materials in and out – a material as a package with textures, glTF sphere and preview

## Light

- **.hdr/.exr** as the environment (drop zone "Use as environment")
- **.ies** light profiles

## Known limits

- STEP files made only of CSG solids are not supported.
- .lwo files are read in the LWO2 format.
- .bip files are read in version 012 of the format; an .fbx dropped together with a .bip counts as its source and is not
  opened as a model of its own.
- Very large models are limited by the memory of the device; RINDR asks before it goes beyond what the graphics card and
  the browser can hold, and offers a coarser tessellation for CAD files.

## Saving and exporting

- **Scene** (JSON): camera, environment, lights, materials, transforms and visibility – the model files are referenced, not
  included.
- **GLB**: the visible models with materials and textures in one file. What glTF cannot hold is named in a notice
  ([list](player/api.md#glb-export)).
- **Images**: PNG (also transparent), JPG, layered EXR and PSD with light passes.
- **Materials**: JSON, MaterialX (a package with textures), or a library package `.rindr-lib.zip`.
