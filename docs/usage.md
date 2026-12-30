# Using the viewer

**Browser:** WebGPU is needed for path tracing – current Chrome or Edge recommended. Without it RINDR falls back to the raster
view.

## Opening files

Drop a file, several files or a whole folder into the window ([supported formats](file-formats.md)). With a model already
loaded, the drop area offers to replace the models or to add the file to the scene. An `.hdr` or `.exr` becomes the
environment.

## Navigation

| | |
|---|---|
| Drag with the left button | orbit |
| Drag with the right button | pan |
| Wheel | zoom |
| Double-click a part | frame it (on Gaussian splats: fly to the point) |
| View cube (bottom right) | click a face, edge or corner to fly to that view; drag to orbit |

While the camera moves you see the fast raster preview. In *High Quality* path tracing starts as soon as the camera stands
still, and the finished image is denoised. With WebGPU the *Standard* view already refracts light through glass, reflects
neighbouring parts in polished metal and shows the light that glass throws on the ground.

## Selecting and changing

- Click a part in the view or in the Scene Graph. Shift-click adds or removes parts.
- The Scene Graph lists all objects, lights, the environment and the cameras. Hovering an entry outlines the object, the eye
  shows or hides it.
- A right-click with a selection opens the quad menu: show, hide, move, rotate, scale.
- Drag a material from the material panel or its library onto a part, in the view or in the Scene Graph.
- Number fields can be dragged sideways: Shift is faster, Alt finer.

## Keyboard shortcuts

| Key | |
|---|---|
| 1 | analysis views: Basic, UV, Wire (again: the next one) |
| 2 / 3 | Standard / High Quality (path tracing) |
| T F B D L R | top, front, back, bottom, left, right view |
| P | perspective of 45°, whole model framed |
| C | next saved camera |
| A / Z | frame the selection / the whole model |
| W / E / S | move / rotate / scale |
| H | hide the selection |
| Del | delete the selection |
| X | exploded view on/off |
| Space | play/pause the animation |
| U | hide or show the interface |
| Ctrl+A | select all visible parts |
| Ctrl+Z / Ctrl+Y | undo / redo (also Ctrl+Shift+Z) |
| Esc | cancel or close |

## Rendering an image

The teapot in the bottom bar opens the render window: size (up to 8192 px on the long edge, less if the graphics card allows
less), samples, format and transparent background. A frame in the view shows what the picture contains.

- **PNG / JPG** – the finished image.
- **EXR / PSD** – one layer per light source, light type and shadow, caustics and light beams in the air as layers of their own, plus helper passes (alpha, depth, normals, albedo, object
  and material ID). The light source layers, caustics and beams add up to the image.
- **Render distributed** – other computers render along, see [Network rendering](network-rendering.md).

## AI rendering

The AI button sends the current image together with the names of the materials in use to an image model. It needs your own
Gemini API key (Settings → AI rendering); the key stays in your browser. This is the only function that sends your image to
an external service, and only when you click it.
