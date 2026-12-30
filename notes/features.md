# Feature overview

What RINDR can do and what is still planned. `[X]` = done, `[ ]` = open. Users read [`docs/`](../docs/README.md).

### Display mode
[X] Preview mode while orbiting; path tracing starts once the camera stands still

### Scene Graph
[X] All objects of the scene in the Scene Graph, plus lights, HDRI and camera
[X] Every object selectable, can be shown and hidden
[X] Mouse-over in the Scene Graph highlights the object with an outline

### Manipulating objects
[X] Move, rotate, scale (XYZ)
[X] Quad menu (right mouse button with a selection): panel 1 "Show all / Hide unselected / Hide selection", panel 2 "Move / Rotate / Scale"
[X] Exploded view as a toggle: parts fly apart and back together smoothly
[X] View cube bottom right: faces, edges, corners clickable (the camera flies to the view), dragging rotates (`notes/ui.md`)

### Materials and material editor
[X] Materials in three.js TSL, edited with nodes
[X] All materials used in the scene visible and editable; create new ones or load from the library
[X] STEP colours are created as dummy materials and can be replaced by library materials; every material has an ID and can be dragged and dropped onto a model (directly or in the object tree)
[X] The material of the selected object is marked in the material editor
[X] Export/import as JSON, MaterialX
[X] Style materials: toon, "White, black outline", "Black, white outline", neon, jelly/wax/slime (SSS), glowing marble (`notes/materials.md`)
[X] Special materials: cloud, wool, grass, hair & bristles, soap bubble (`notes/materials.md`)
[X] Own libraries: package `.rindr-lib.zip` (from scene materials or from a MAX material library `.mat`), stored in the browser, assigned by name, scenes carry their materials, player attribute `libraries` (`notes/material-library.md`)
[X] UV mapping per object (default/box/planar/cylinder/sphere, axis, rotation, scale; inherited through the Scene Graph; `notes/materials.md`)

### HDRI editor (`notes/hdri-editor.md`)
Load a finished HDRI or create own variants of the procedural HDRIs (template: Studio).
[X] Export of the HDRI; export/import as JSON – lossless between scenes
[X] Light by a click on the model ("+ cube"): highlight exactly at that spot, Shift-click lights it head-on; existing pins can be re-aimed the same way
[X] Background gradient
[X] Sun & sky: movable/interactive, ground colour, sun size; physical sky (atmosphere with multiple scattering, sunset colours, twilight)
[X] Pins (light markers, movable and editable): circle, rectangle with rounded corners, gradient (with gradient editor); no picture pins
[X] Workspace can be undocked

### Glass and metal in Standard (`notes/rendering.md`)
[X] Glass with its real path (refracted twice, colour by thickness), its light and coloured shadow on the ground
[X] Neighbouring parts and the floor reflected in polished metal, also from outside the picture

### Ground
[X] Ground reflection (strength, blur) and rainy weather with procedural puddles – HQ only (`notes/environment.md`)

### Style filters
[X] Looks over the finished image: retro handheld (4 shades of green), pixel/8-bit, LCD, scanlines, sketch, ASCII art, code rain – in all view modes, also export and AI image (`notes/camera-lens.md`)

### Light passes (`notes/pathtracer.md` "Light passes", `notes/export-ai.md`)
[X] Pass per light source (lights, HDRI, background, emission) – the layers add up to the image
[X] Pass per light type (diffuse, reflection, refraction, emission/background direct), shadow pass
[X] Helper passes: alpha, depth, normals, albedo, object/material ID
[X] Export as EXR (multi-layer) and PSD (32 bit, additive layers, opens in image editors), also rendered distributed

### Distributed rendering (`notes/distributed.md`)
[X] Master + render clients (tabs, `?render-client`), buckets from a queue, redistribution on failure, labelled buckets per client, "This computer renders along"
[X] Denoise/export the result, intermediate states per bucket, transparent PNG (transmittance pass)
[X] Computers in the local network via WebRTC (pairing by link + answer code), scene including model files over the channel, transfer display per client
[X] Render nodes in the network find each other (RINDR-Render.exe or Linux rindr-render.sh `--node`, pairing without a link, farm password)
[X] Render manager (RINDR-Render.exe or rindr-render.sh `--manager`): brokers the render nodes to web viewers (app, player attribute `render-manager`) – the viewer distributes the buckets itself and sees all nodes, queue; animations as a job at the manager (nodes render whole images, zip back), overview in the manager
[X] Keep the scene on the clients (only missing files, otherwise the state)
[ ] Transfer prepared scene data

### AI rendering (`notes/export-ai.md`)
[X] AI button next to HQ: sends the current HQ image to an image generation AI, with the names of all materials used in the prompt
[X] Runs in the browser (no server of our own)
