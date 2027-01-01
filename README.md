<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/rindr-white.svg">
    <img width="38" align="top" src="public/rindr.svg" alt="">
  </picture>
  <b>RINDR</b>
</h1>

Your local 3D file viewer – with real-time path tracing, right in the browser.

**.stp/.step · .igs/.iges · .dxf · .dwg · .sat/.sab · .gltf/.glb · .fbx · .max · .c4d · .blend · .bip · .lwo · .xsi · .mb · .3ds · .obj · .3mf · .usd/.usdz · .stl · .ply · .pbrt · .vdb · .ifc · .bcfzip · .sog · .mtlx · .mat · .rindr-lib.zip · .hdr/.exr · .ies**

<a href="https://schmarante.github.io/rindr/"><img src="https://img.shields.io/badge/%E2%96%B6%20Live%20demo-schmarante.github.io%2Frindr-2ea44f?style=for-the-badge" alt="Live demo"></a>

Drop a CAD model, a mesh, a BIM file or a Gaussian splat into the window and get a studio-quality render in seconds. Everything runs locally on your GPU – **no upload, no server, no install.**

## Highlights

- **Path tracing in real time (WebGPU)** – fast preview while you orbit, physically based rendering with AI denoising as soon as the camera stands still.
- **Opens almost anything** – CAD (**.stp/.step**, **.igs/.iges**, **.dxf**, **.dwg**, **.sat/.sab**), meshes and scenes (**.gltf/.glb**, **.fbx**, **.max**, **.c4d**, **.blend**, **.usd**, **.pbrt** …), BIM (**.ifc**), voxel volumes (**.vdb**) and Gaussian splats (**.ply**, **.sog**), most of them through own readers with materials, instances, lights and cameras. What each reader covers: [File formats](docs/file-formats.md).
- **Node-based materials** (three.js TSL) and a material library – drag & drop onto parts in the viewport or the scene graph; UV mapping per object (box, planar, cylinder, sphere).
- **Special materials** – toon and contour styles, subsurface scattering (jelly, wax), glowing marble, a **cloud** as real volume, **wool** with fibres, **grass** with real blades, **hair and bristles** as real fibres (shaving brush, fur), **soap bubbles** with thin-film colours; scattering media for cloudy liquids – juice, milk, honey, beer and more in the library.
- **Studio tools** – scene graph with hover outlines, move/rotate/scale gizmo, quad menu, view cube, animated **exploded view**, section plane, animations with skeleton view.
- **Lighting** – HDRI environments (drop your own .hdr/.exr into the window) with a flattened ground dome, shadow catcher and contact shadows, ground reflections and rain puddles; an **HDRI editor** for your own procedural environments with sun & sky and movable light pins.
- **Camera like a real lens** – depth of field with bokeh blades, fisheye up to 240°, bloom, glare, lens flare and **volumetric god rays**; style filters from pixel art and scanlines to sketch and ASCII.
- **Distributed rendering** – other computers in your local network render along (paired via link and code, peer-to-peer), buckets labelled per computer ([Network rendering](docs/network-rendering.md)).
- **Output** – image export (incl. transparent PNG), **light passes** per light source and light type, caustics and light beams plus helper passes (alpha, depth, normals, albedo, IDs) as layered **EXR** or **PSD**, save/load whole scenes, the scene as **GLB** (models with materials and textures in one glTF file), and **AI rendering**: send the frame plus your material names to an image model for a photoreal take.
- **Embeddable** – as `<rindr-player>` in your own pages: attributes, methods and events, several players per page ([Embedding](docs/player/README.md)).
- English and German UI.

**Browser:** needs WebGPU – current Chrome or Edge recommended. Large models load in parallel with shared memory (cross-origin isolation): via COOP/COEP headers on your own server (`public/.htaccess`), on static hosting like GitHub Pages a small service worker takes care of it.

## Getting started

Open the [live demo](https://schmarante.github.io/rindr/) and drop a file into the window. To run it yourself:

```bash
npm ci
npm run dev
```

In your own page:

```html
<script type="module" src="https://<host>/player/0.1.0/rindr-player.js"></script>

<rindr-player src="/media/0815.glb" style="height:480px"></rindr-player>
```

## Documentation

| | |
|---|---|
| [Using the viewer](docs/usage.md) | navigation, selection, view modes, keyboard shortcuts, rendering an image |
| [File formats](docs/file-formats.md) | what is read from each format, known limits, export |
| [Embedding the player](docs/player/README.md) | `<rindr-player>`: attributes, methods, events, materials, hosting |
| [Network rendering](docs/network-rendering.md) | several computers on one image, render nodes, render manager, remote 3D window, HQ accelerator |
| [Development](docs/development.md) | building, configuration, deployment, repository layout |

## License

Free for **non-commercial use** – private, education, research, non-profit – under the [PolyForm Noncommercial License 1.0.0](LICENSE.md): use, change and share it.

RINDR stands on the shoulders of open-source projects. That's why commercial use needs a license: whatever it brings in goes back to open-source projects.

The open-source libraries below keep their own licenses.

## Built with

<!-- libraries:start – generated by scripts/sync-readme.mjs from src/scripts/libraries.js, do not edit -->
RINDR is built on great open-source projects. Thanks to everyone who contributes to them!

### In the viewer

| Project | Used for | License |
|---|---|---|
| [three.js](https://threejs.org) | 3D engine, WebGPU renderer, .gltf/.fbx/.stl loaders | MIT |
| [three-gpu-pathtracer](https://github.com/gkjohnson/three-gpu-pathtracer) | GPU path tracing (HQ) | MIT |
| [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh) | Acceleration structures for raycasting and path tracing | MIT |
| [Intel Open Image Denoise](https://github.com/RenderKit/oidn) | AI denoising (weights) | Apache-2.0 |
| [oidn-webgpu](https://github.com/pissang/oidn-webgpu) | Open Image Denoise in the browser (WebGPU) | MIT |
| [@pmndrs/upscaler](https://github.com/pmndrs/upscaler) | Upscaling (AMD FSR) | MIT |
| [earcut](https://github.com/mapbox/earcut) | Triangulation of STEP faces | ISC |
| [cdt2d](https://github.com/mikolalysenko/cdt2d) | Delaunay triangulation (fallback) | MIT |
| [polygon-clipping](https://github.com/mfogel/polygon-clipping) | Repair of crossing face boundaries | MIT |
| [robust-predicates](https://github.com/mourner/robust-predicates) | Exact geometric predicates | Unlicense |
| [robust-orientation, robust-in-sphere, binary-search-bounds](https://github.com/mikolalysenko) | Exact geometric predicates for cdt2d | MIT |
| [splaytree](https://github.com/w8r/splay-tree) | Data structure for polygon-clipping | MIT |
| [@petamoriken/float16](https://github.com/petamoriken/float16) | Half-float data for the denoiser | MIT |
| [Draco](https://github.com/google/draco) | Draco mesh decompression (glTF) | Apache-2.0 |
| [Basis Universal](https://github.com/BinomialLLC/basis_universal) | KTX2/Basis textures (glTF) | Apache-2.0 |
| [ktx-parse, zstddec](https://github.com/donmccurdy/KTX-Parse) | KTX2 container and Zstandard (glTF) | MIT |
| [meshoptimizer](https://github.com/zeux/meshoptimizer) | Meshopt compression (glTF) | MIT |
| [fflate](https://github.com/101arrowz/fflate) | Decompression of .fbx data | MIT |
| [web-ifc](https://github.com/ThatOpen/engine_web-ifc) | IFC import (BIM): geometry and properties | MPL-2.0 |
| [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) | Cross-origin isolation on GitHub Pages (fast loading of large files) | MIT |
| [MaterialX, ltc-sheen (fuzz fits)](https://github.com/tizian/ltc-sheen) | Fitted formulas for the OpenPBR fuzz sheen (Zeltner et al. 2022) | Apache-2.0 |
| [Tint (Dawn)](https://dawn.googlesource.com/dawn) | WGSL translator in the HQ accelerator (RINDR-Render) | BSD-3-Clause |
| [DirectX Shader Compiler](https://github.com/microsoft/DirectXShaderCompiler) | Shader compiler in the HQ accelerator (RINDR-Render) | NCSA |
| [WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2) | Windows of the HQ accelerator (RINDR-Render) | BSD-3-Clause |

### HDRI environments

| Project | Used for | License |
|---|---|---|
| [Open HDRI](https://openhdri.org/) | HDRI maps for lighting and background | CC0 |

### For building

| Project | Used for | License |
|---|---|---|
| [Astro](https://astro.build) | Web framework | MIT |
| [Vite](https://vite.dev) | Build tool | MIT |
| [Tailwind CSS](https://tailwindcss.com) | CSS framework | MIT |

---

<p align="center">Designed with ❤️. Powered by Claude.</p>
<!-- libraries:end -->
