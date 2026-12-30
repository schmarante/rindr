# Split into interface / rendering / bucket rendering

RINDR runs in three parts that can run in the same browser or on different computers.

| Part | Contents |
|---|---|
| **Interface** | all panels, menus, dialogs, toolbar, Scene Graph, properties, material panel, node/HDRI/IES editors, setup, status/progress, drop area, keys, view cube (CSS) |
| **Rendering (engine)** | scene, import, all view modes (Basic, Standard, UV, wire, HQ) including the raster → HQ handover, camera, picking, gizmo, highlight/outline, explosion, section plane, undo, scene state, preview images (material balls, environment, node preview), image export |
| **Bucket rendering** | `src/scripts/distributed/` – the master distributes buckets, clients render regions (`pathTracing.renderRegion`) |

Operating modes (all from the same code):

1. **Everything local** – interface, engine and HQ in one tab.
2. **Local preview + remote buckets** – interface and engine local, final images (EXR/PSD/PNG) via render clients.
3. **Local interface + remote 3D window** – the engine runs on the render computer (all view modes),
   the 3D window arrives as video, the interface stays local and sharp; no GPU needed on the device.

Principle: the interface **always** talks through an engine interface (commands in, state/events back).
Locally these are direct calls (no serialising, no loss of speed), remotely the same calls over a channel –
no second version of the interface.

## Current state (analysis)

- `viewer.js` `createPlayer` (≈ 5900 lines) is a closure, loading, files, export and camera flights are modules next to it
  (`engine/`, `notes/architecture.md`); interface and engine are separated by the modules below and the
  port `toUi`. Obstacles to the split (resolved in Stages 1–3): the selection and Scene Graph entries held live
  `THREE.Object3D`; `SceneGraph` switched visibility and held locks/deleted; the properties panel changed
  lights, camera, environment … directly on the object; GPU work in interface modules (material balls, library, node
  and environment preview, HDRI editor); the render loop called the interface directly. `history.js`: steps are closures –
  undo stays in the engine, the interface only gets labels.
- **Basis of the protocol:** `player/host-api.js` (parts by path from `part-paths.js`, methods + events),
  `player/frame.js`/`frame-proxy.js` (RPC over postMessage: call/reply/event, whitelist, blobs), `scene-state.js`
  (`captureState`/`applyState` = complete state as JSON), setup bindings (`get`/`set` on `pathTracing.*` by
  name), the API objects `lightApi`, `cameraViewApi`, `morphApi`, `skeletonApi`, `hdriApi`, `uvMapping`, `volumes`,
  `partQuality` (command-shaped), `distributed/protocol.js` (transports: BroadcastChannel, WebRTC data channel with
  binary parts, hub).

## Stages

Each stage in small steps without any change in behaviour, checked with `tools/player-check` (run.js,
multi.js, api.js …) and image comparisons before/after.

**Stage 0 – Extract the engine core (no change in behaviour).** Split `viewer.js` into engine (`engine/…`) and
interface wiring (`ui/…`); one engine object with an explicit interface; inline interface
(status/progress, HQ status, drop overlay, distributed status, key bindings → commands) into modules of their own.

State of Stage 0: interface modules `ui/hq-status.js`, `ui/status-line.js`, `ui/drop.js`, `ui/setup-gui.js`
(path tracer settings by name, `PT_OPTIONS` in viewer.js), `ui/keys.js` (key → command name, `keyCommands`);
engine modules `engine/environment.js` (environment object, reports the status text colour via `onBackdrop`),
`engine/env-preview.js`; port engine → interface `toUi` in viewer.js (view mode, re-read settings,
camera for the view cube).

**Stage 1 – IDs instead of objects.** Entries, lights, cameras via stable IDs (paths/keys as in `part-paths.js`
and scene-state); Scene Graph as a pure view of a tree snapshot (visibility, locking, deleted in the
engine); selection by ID; properties via parameter objects per area (light, camera, environment, section plane, DOF,
lens, explosion, transform).

State of Stage 1: Scene Graph split into `engine/scene-tree.js` (entries with their objects, visibility, locking,
deleted, selection; `rows(expanded)` returns the visible rows as plain data) and `ui/scene-graph-view.js` (draws
the rows, expanding, hover, double click; clicks → commands by key), `scene-graph.js` as a facade with the old
interface. Properties panel via `engine/panel-params.js`: per area `get` (values as plain data) and `set`
(change as a patch) – light by Scene Graph key (`lightByKey` in viewer.js, also for a deleted light that
the undo list still holds), environment (which keys re-apply the whole environment, which only parameters/geometry,
is stated in the module), camera, depth of field, image look, lens including style filter, section plane, explosion, transform
(gizmo), size of a part. Undo stays in the panel (get/set pairs). The panel gets the selected entry
as plain data (`panelItem` in viewer.js: key, kind, name, parts, camera data; `showProperties()`), all other
areas it queries by key or camera ID: light commands (`panelLights`), morph, skeleton, part quality,
UV mapping, instances (`byKey` – interfaces that take an entry, via `panelEntry(key)`: the selection itself
if its key matches – multi-selection, several cameras –, otherwise the Scene Graph), volumes (list `{ name, look }`,
changes by index), locking, hidden, missing models, BIM, splats.
Material panel: gets the material IDs of the selection (`selectionMaterials()` in viewer.js; `setSelection(ids)`, `refresh(ids)`, `hasSelection()`), no 3D object. View cube: view matrix as numbers (`toUi.view`), a click returns the direction as an array. IES editor: works with the light key (`open(key)`, hooks by key via `lightByKey`).
Open: viewer.js itself still accesses the Scene Graph via entries (selection, visibility, locking).

**Stage 2 – Previews into the engine.** Material balls, library preview, node preview, environment preview
are rendered by the engine, which delivers images; the HDRI editor sends pixels instead of textures.

State of Stage 2: material previews – the material panel requests images by description (`engine/material-previews.js`:
library preset or scene material by ID, `request(description)`; which material gets rendered is decided by the
engine), gets URLs via the events of `material-thumbs.js`. Node editor: images from the file as plain data
(`engine/import-maps.js`: per map key texture ID + preview image); node previews already ran via `preview()`
(pixels). Environment preview: the engine delivers the pixels (`environment.preview(w, h)` → ImageData), the panel draws. HDRI editor: sends pixels (`onApply({ half, width, height })`), the engine creates the texture. Material preview keys in `material-thumb-key.js` (small – `material-thumbs.js` still only loads with the material panel).

**Stage 3 – State and events.** Undo/redo (labels, possible?), status/progress, HQ phases,
camera rotation for the view cube as events; the render loop no longer calls any interface.

State of Stage 3: status line – what it shows (message: text, drop hint, hidden; progress: text + fraction;
dark text) including the timers of short messages lives in `engine/status.js`; every change goes with the changed part
via `toUi.status(state, part)` to `ui/status-line.js` (only draws). The engine asks its own state
(`status.progressVisible()`/`progressLabel()` – HQ status, grass/hair progress), no longer the page. `toUi` is created
early (status line) and is extended further down with view mode, settings and camera. All messages from the engine
to the interface go through `toUi` – the list there is the protocol of the remote 3D window (Stage 4): `status`, `hq.*` (path tracing/
distributed status), `tree` (Scene Graph rows anew), `panel` (entry as plain data), `cameraValues`, `focusValues`,
`viewState`, `environmentPreview`, `selectionMaterials`, `openMaterial`, `mode`, `settings`, `view`; windows with
logic of their own (asset window, HDRI/IES/node editor, dialogs/notices) likewise (Stage 4).

**Stage 4 – Remote 3D window (operating mode 3).** Engine side without interface (`?engine`), interface side
connects (pairing as for distributed rendering); commands/state over the data channel, 3D window as video
(WebCodecs H.264 over a data channel, size follows the 3D area of the interface, input back – experience from
`tests/render-server/remote`); upload files, exports back.

State of Stage 4: the remote 3D window works (engine side `?engine=<session>`, interface side `?remote=<session>` –
two tabs of this browser via BroadcastChannel; without a session: pairing of two computers via link + reply code as for
distributed rendering, WebRTC data channel, `remote/pairing-view.js`).
- `remote/link.js`: calls with reply (`call`/`handle`) and messages (`notify`/`on`) over a transport
  (BroadcastChannel or `distributed/rtc.js` `channelTransport` – including binary parts such as video chunks and files).
- `remote/engine-host.js` (engine): forwards everything from `toUi` (also `hq.*`; the view matrix only when changed) and the
  calls of the Scene Graph view (`render`, `prepare`, `expand`, `scrollTo`, `clearHover` – the last preparation
  remembered for an interface that connects later); answers commands by name: `tree` (the commands of the view:
  `rows` with the interface's expanded set, `visible`, `select` …), `key` (key commands), `cube`, `mode`,
  `cancel`, `files` (as dropped), `viewSize` (player element to the CSS size of the interface's 3D area,
  pixel ratio `pixelRatioOverride` in viewer.js); input (`input`: pointer, wheel, double click, context menu, keys
  as fractions of the 3D area) as synthetic events on the canvas – `setPointerCapture` intercepted there
  (no real pointer). `hello` returns status line, view mode, Scene Graph preparation + expanded entries.
- `remote/video.js`: canvas → per drawn frame `new VideoFrame(canvas)` (the player reports it at the end of the frame via
  `toUi.frameDone` → `frame()`, read immediately in the same tick, at most 60 per second) → WebCodecs → interface:
  software decoder → 2D canvas. The engine only draws while something is changing (`notes/player.md` "S5"): every message
  from the interface wakes it (`link.onreceive`); when it goes to sleep its last image goes out once more as a key frame with
  the finest quantisation (`toUi.settled` → `settle()`); a requested key frame makes it draw one more
  frame (`needFrame` → `drawOnce`). Rejected: fetching the image on the next animation tick – after the last frame before
  going to sleep that was a tick without drawing, the WebGPU canvas gave the hardware encoder an invalid image
  ("Encoding error"); read immediately, every frame also arrives one tick earlier (36–44 instead of 28–30 frames/s while orbiting).
  Key frame on a new size/new interface, every 240 frames, after dropped frames. Format by
  video size: if it fits into 1920 × 1080 landscape, H.264 on the hardware encoder; larger (HiDPI, 21:9, 4K) VP9 in software,
  without VP9 H.264 in software. Chrome on Windows offers the hardware encoder only within this frame (width ≤ 1920 and
  height ≤ 1080, H.264 as well as HEVC; not 2560 × 720, not portrait – the card could do more). The interface requests its
  pixel ratio (at most `MAX_VIDEO_PIXELS` = 4K pixel count), the engine renders it; the video is the canvas ×
  factor (the encoders scale themselves). If the software encoder lets too little through (< 24 frames/s with dropped ones),
  the factor drops by 20 % until the hardware takes over at 1920 × 1080, after 30 s without drops back up – not
  while the path tracer is computing (`pathTracingBusy`): it fills the GPU, every encoder then gets few frames (measured
  2400 × 1350 on the real canvas: in HQ VP9 4/s, hardware 14/s; in the raster view VP9 full 60/s 12 ms, hardware
  at 1080p 60/s 9 ms, hardware tiles 2 × 2 57/s 13 ms – tiles rejected: no gain, more effort). Checked
  (`remote-hidpi-test.cjs <port> <dpr> <BxH>`): 1600 × 900 → H.264 hardware; 150 % → 2400 × 1350 VP9; 21:9 2560 × 1080 →
  VP9; 21:9 at 150 % → 3840 × 1620 VP9 – also after 4 s of orbiting at full size.
  Rejected: `canvas.captureStream` – as long as it was tapping the engine's WebGPU canvas, no other page of the same
  browser got a GPU adapter any more (`requestAdapter` never answered; reproduced: engine + interface open, a third page
  asks – with `captureStream` it hangs, with `VideoFrame` it does not). The hardware encoder drops out once or twice at start-up
  ("Encoding error", while the engine is compiling its path tracer): set up again at once, silently (`debugLog`); only from
  the fourth time on a warning and software.
- `remote/ui-client.js` (interface; `rindr-player.js` with `remoteUi` instead of `createPlayer`): status line, HQ status,
  view modes, view cube, Scene Graph (rows asynchronous – `SceneGraphView.render` also accepts a promise), keys,
  file drop, 3D area (video + input, pointer moves merged per frame).
- Engine side without interface: `?engine` starts only with the features that act in the 3D image (`ENGINE_FEATURES` in
  viewer.js: gizmo, explosion, section plane, cameras, animation, open/save/export/render – they control behaviour
  such as selection by click, undo, drop hint), without toolbar; panels, settings, view cube are not loaded.
  The engine host (`headless`) hides the status and panel areas of the template and shows nothing from `toUi` itself
  (notices, menus, status go only to the interface); dialogs without a connected interface stay on the
  engine side. `&panels` keeps the panels (tests compare them with those of the interface: `remote-test.cjs <port> <dir>
  panels`; `headless` compares the interface with this run).
- Windows with logic of their own on the interface side – pattern: the engine reports (`toUi.<window>.*`: open, "has
  changed" with key, list of what exists), the interface decides whether its open window is affected; the
  window fetches its state by key and sends changes as commands (undo in the engine).
  IES editor: `iesHooks` in viewer.js (by light key), `toUi.ies.open/reload/lights`; the interface fetches
  `ies.state` (name, light distribution, shape, templates), computes the distribution from the shape itself while dragging
  (`curveValues`/`planesValues`, smooth) and sends the shape as a preview (`ies.preview`), release = `ies.commit`;
  export as a download on the interface. Checked (remote-test headless): IES light created via the interface's panel,
  editor opened there, symmetry, template, Ctrl+Z take effect in the engine, the editor re-reads.
- Play bar: viewer.js `updatePlaybar` reports the state via `toUi.playbar` ({ visible, playing, time, duration,
  clips, clipIndex } – `showPlaybar` in animation.js displays it), `playbarHooks` (play, drag, clip) are
  engine commands. Checked (`remote-anim-test.cjs`, engine without interface): bar with the clip visible, play,
  pause, drag take effect in the engine, the time comes back.
- Asset window: viewer.js calls it via `toUi.assets(method, …)` (show/render/refresh with the rows of `assetRows()`,
  hide, drag highlight, progress of loading from the server); the interface has its own window on these rows
  (`createRemoteAssets`), files on it = relinking (`files` with `{ relink: true }`), loading from the server as
  engine commands; the button in the toolbar with state (missing files, `toUi.tool('assets')` – `toolSetters` are created
  early, filled where the tools are created). The interface's drop area knows its window, missing files and whether a
  model is loaded (from the rows).
- HDRI editor: `hdriHooks` in viewer.js, `toUi.hdri.open(doc)/close()`. On the interface with a worker of its own for its
  canvas; the scene only gets the description (`hdri.apply` – live at small size while dragging, finished at its resolution; the
  engine renders with its `hdriService` and shows the result – no 16 MB of pixels over the channel). Save, copy,
  delete, import of a .hdri.json and "+ Cube" (light by click into the 3D image – the engine sends the hit back,
  `hdri.lightHit`) as engine commands; the pencil in the panel shows the interface's editor.
- Undo for windows with state of their own (HDRI editor: its description): the callbacks stay on the interface,
  the engine records a step that calls back (`history.record` → `history.run`) – Ctrl+Z on both sides in
  order with the engine's own steps. Checked: new HDRI via the interface's panel, editor there,
  resolution 1024 → the engine's texture follows, Ctrl+Z → 2048.
- Node editor: `nodeHooks` in viewer.js, `toUi.nodes.open/follow`; on the interface it works on the material mirror
  (`setGraph` there; the engine sends the manager's events with their details – `restored`, `linked`, `outside`,
  `layout` –, with which the editor takes over graph and layout on undo). Node previews are rendered by the engine
  (`nodes.preview`) – the interface adds the material ID (the editor's description has none), the engine inserts
  the images from the material's file (the mirror knows them only as keys); images from the file per material
  fetched beforehand (`nodes.importMaps`), relink/replace as commands (files uploaded); Esc closes the open
  editor first. Checked (`remote-nodes-test.cjs`, car.glb): editor from the interface's material panel, previews as
  local (same brightness), node moved → graph of the engine, Ctrl+Z → back on both sides.
- Two computers (WebRTC): three data channels of one connection – commands (`rindr-render`), video, files (`files`). Calls
  with files (models, images for relinking …) go over the file channel (`link.call` in ui-client.js recognises the
  file, `callWith(…, { onProgress })`; the engine answers them with the handlers of the command channel – `createLink(…, {
  fallback })`), progress "Sending: <name>" in the status line, then the engine's status again. The
  file channel holds at most 1 MB in the buffer (`channelTransport(…, { buffer })`): the channels share the route, what waits in
  one goes ahead of the messages of the others – with 8 MB a click during the upload waited 3.4 s, with 1 MB
  0.5 s. Pitfall: the HQ status went to the interface every frame (without frame-rate limit ~3000 messages/s, ~1 MB/s)
  – the file in the opposite direction hardly got through (2 MB in 40 s). So only on change, a new phase immediately, progress
  at most every 100 ms (`THROTTLED` in engine-host.js; a new `hello` gets it anyway). Without `how` (file dialog)
  `null` arrives over the channel – `openFiles(files, how ?? undefined)`. Checked (`remote-upload-test.cjs`: paired like
  two computers, bytes per channel counted on both sides): 19 MB transferred in ~2 s, IFC loaded.
- Dragging a material on the interface: onto the 3D image as replayed drag events (`dragover` only when the
  position changes, `drop` with the data – the engine finds the part, highlights it and assigns as in the app); onto a
  Scene Graph row by key (`materialDrop.over/drop`). A material from the interface's panel is one of the
  engine's (mirror) – it goes across with its ID, not as a copy from a foreign tab (`materialDropData`). The
  interface's drop area recognises material drags (otherwise it took them for files). Checked in the same test: dragged onto the largest
  part → 40 faces, one undo step; onto the model row → all 154.
- Gizmos on the interface (controls, not parts of the image): the transform gizmo of the selection and the joint gizmo of the
  skeleton view. The engine keeps the maths (`remote-gizmo.js`: `RemoteGizmo` per owner – transform.js,
  skeleton-view.js –, `use()` hides the own gizmo and takes its input away; dragging arrives as start /
  world matrix of the handle / end, the same steps as with its own – undo, multi-selection, Shift copy
  unchanged). Per source (`object`, `joint`) it reports mode, space, size and pose (`gizmo`, only on change – the
  skeleton view sets its handle every frame) and, while one is attached, the camera (`gizmoCamera`: world matrix,
  projection, field of view). The interface draws three's `TransformControls` on proxies in a transparent
  canvas above the video (its own `WebGPURenderer`, only loaded with the first gizmo); hover and dragging respond
  immediately, the part in the video follows with the video's delay. Pointers on the gizmo do not go to the engine (no rotating of the
  view, no selection). Checked: `remote-gizmo-test.cjs` (part picked by click, gizmo only on the interface,
  moved → engine position, one undo step, camera unchanged; Ctrl+Z; key E → rotate gizmo; Esc → gone),
  `remote-joint-test.cjs` (joint rotated, step "Joint …", Ctrl+Z).
- Depth of field checked from the interface (`remote-dof-test.cjs`): camera in the interface's Scene Graph, DOF on, aperture,
  autofocus off, focus by click into the model, pivot, sharpness slider, 0 typed → 1 mm; HQ image with blur.
- Library: a page only loads the categories on the first look into the library (`loadLibraryPresets`) – only the
  interface shows the library. If the engine lacks a preset (preview, apply by double click), it loads the
  categories itself (`engine/material-previews.js` `source`, engine-host `fromLibrary`) – otherwise only a CSS substitute instead of
  a preview and nothing created; the material commands therefore run one after another (a command right after applying
  applies to this material). Checked (`remote-library-test.cjs`): wood 13/13 visible tiles with image, glass 13/13,
  "Oak oiled" created with graph by double click.
- Sliders on the interface (`remotePanelCtx` in ui-client.js): at most one write in flight per field, a new value
  replaces the waiting one (key: path + fields of the patch – a different field is a write of its own); after that
  at most one round of re-reading at a time, another one if something was written meanwhile. Reason: when every
  slider step went out individually and all values again after each, the interface showed the HDRI rotation seconds
  behind the engine. Measured (`remote-lag-test.cjs`, HDRI rotation 3 s via the panel, paired like two
  computers; measures per frame encoding → interface decoder → decoded, and the engine's rotation value with time): every
  step on the engine ≈ 30 ms after sending, the last one 24 ms after the last; frame in transit 11 ms (raster) or
  30 ms (HQ while dragging – motion preview), decoding 1–2 ms. What the interface still sees as image
  changes after release is the image maturing (soft shadows, HQ samples), not lag. Pitfalls of the measurement:
  `drawImage`/`VideoFrame` of the WebGPU canvas outside the animation tick always returns the same image; slider values
  outside its range stay at the limit.
- Image quality of the video: (1) Colour space – the interface gets the decoder configuration as the encoder reports it
  (`meta.decoderConfig` with the first packet: colour space matrix, value range; again only on change); with only format
  and size the decoder converts YUV back with other assumptions, the image gets brighter and paler (looks "heavily
  compressed"). Measured on the same image (encoder input ↔ decoder output, `remote-orbit-test.cjs`, while orbiting in HQ):
  41.8 dB instead of 26.3 dB. (2) Rate control – with its own control the hardware H.264 encoder only uses a fraction
  of the rate (orbiting: 1.4–9 of 26 Mbit/s); therefore a fixed quantisation per frame (`bitrateMode: 'quantizer'`, `avc.quantizer`),
  controlled here: target rate = base × factor (0.25–3, starts at 1.5; full channel −30 %, otherwise +10 %/s), QP 18–44
  (coarser above the target or with a full channel, immediately +2 for a frame above twice its share – motion after
  a still image –, finer only when frames are flowing and are small). 41.8 dB at ≈ 19–36 Mbit/s versus 38.9 dB at 8.7 Mbit/s
  with the encoder's control (test switch `globalThis.__rindrVideoRateControl`). VP9 keeps its control (it uses
  the rate; Standard view 35.7 dB, 30/s). The data rate of a running encoder can be changed without a key frame
  (measured); a frame that is not encoded needs no key frame afterwards (the encoder's chain stays). What looks
  coarse while orbiting in HQ is the draft preview itself (35 % resolution, 1–2 samples, Kuwahara filter) – the video
  reproduces it. With `?remote&debug` the interface shows bottom left size, format, frames/s (encoded → shown),
  rate (sent/target), dropped ones (channel/encoder), factor, QP (`videoStats` of the engine).
- Video on a full line (two computers): `channelTransport.backlog` (waiting messages + bytes in the buffer, video channel
  with 512 KB buffer); if more than the frame in transit is waiting, the engine skips frames and then sends a
  key frame (`congested` in `startVideoSender`) – otherwise it queued every frame and the interface saw an ever
  older one. The interface's decoder discards delta frames when more than 3 are waiting, and fetches a key frame
  (`onBehind` → `video.keyFrame`). The measurement with a throttled channel in the test browser is no good (engine and interface
  share a renderer process there, the throttle slows both).
- Mouse pointer: the engine reports the pointer of its canvas (`cursor`, e.g. crosshair for focus/light by click), the
  interface's video adopts it (`remote-hidpi-test.cjs`).
- HiDPI (pixel ratio and format see `remote/video.js` above): encoding measured (changing image) – 1080p
  hardware 20 ms per frame, software 1080p 38 ms, 1440p 68 ms, 4K 145 ms; hence the factor drops when the
  software encoder cannot keep up. Open: sharp still image at full resolution when the camera rests (single
  key frame).
- Open (browser): next to an engine page in the same browser process, no asynchronous compilation finishes any more on
  other pages (a fresh page: adapter and device yes, `createComputePipelineAsync` never – even without interface and video;
  not next to an app page). A render client tab next to the engine therefore hung while loading the scene (baking
  node graphs). Cause not narrowed down further (scene state identical, idle state the same). Hence: no "Open client tab"
  on the interface; render slaves run in a browser process of their own (`clients/`: own profile) or on
  another computer – checked with `remote-slave-test.cjs` (slave in a second Chrome instance): pairing via
  the interface's settings, 77/77 buckets from the slave, PNG on the interface.
- Pitfall: the engine page must be visible – a background tab (or minimised window) draws no frames,
  no video arrives (in the test: engine in a window of its own, `Target.createTarget` with `newWindow`). For a
  render computer: Chrome with `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding` (as in `clients/`).
- Between two computers the video runs over a data channel of its own (`rtc.js` `createOffer({ extra: ['video'] })` /
  `answerOffer(code, { extra })` → `channels.video`): a large file on the main channel does not hold up the frames.
- Pairing of two computers checked with `tests/render-split/remote-pair-test.cjs` (interface `?remote` shows the link, the
  engine page turns it into the reply code, which goes into the interface – WebRTC data channel instead of BroadcastChannel: video,
  Scene Graph, commands, orbiting). Elements of the pairing window with `data-pair-*` (the settings window also has
  read-only fields).
- How to check: `tests/render-split/remote-test.cjs` (engine + interface in two windows: video arrives, Scene Graph
  mirrored, row click selects in the engine, dragging orbits, wheel zooms, keys 2/3, click into the model selects).
- Properties panel on the interface side: the same `properties.js`. Undo is recorded by the engine
  (`panel-params.js` `set(…, { undo })`, special cases as engine commands). The engine needs no panel: viewer.js
  `panelCtx` (what the panel works with – present even without a panel) answers reads and commands. The interface's panel
  gets a ctx shaped like it (`panelShape`); which calls read: `PANEL_READS`. Reading: from fetched values –
  `render(fn)` builds the panel, fetches what was read and missing (`panel.read`, one call for all) and builds again until
  nothing is missing any more (few rounds – what a panel reads depends on what it has already read); a new selection (`toUi.panel`)
  clears the cache. Commands: `panel.write`, then all read values anew. Values that change in the engine
  are fetched again selectively by the messages (`cameraValues` → `params.camera`, `focusValues` → `params.dof`,
  gizmo `panelRefresh` → `params.transform`/`params.partSize`, `environmentPreview` – one request per kind at a time,
  otherwise a backlog while rotating). Rebuild = `panel.reshow` (the engine reports the selection anew), environment preview as
  pixels (`panel.preview`), BIM properties on demand (`panel.bim`). Material panel likewise via `materialHooks`
  (viewer.js, present without a panel), previews via `material-thumbs.js` as an engine module of its own. Checked: both
  panels identical (environment, light, model, camera, section plane, lights folder), sliders and undo take effect in the
  engine. Limits: windows that a panel button opens (HDRI/IES editor, file picker for .ies) appear on the
  engine side; "Save pose" does not immediately offer the new pose for renaming.
- Material panel on the interface side: the same `material-panel.js` on a mirror of the material manager
  (`remote/materials-mirror.js`): on every change of the manager (once per task) the engine sends the
  descriptions without texture objects (`render.maps` only as keys) and the usage counts; same-named ones and the
  JSON export are produced in the mirror. Commands go to the engine (`materials.call`), what the panel shows immediately (name,
  parameters, a new material) already applies in the mirror beforehand; the ID of a new material (new, copy, from the
  library) is assigned by the interface (the panel opens it immediately – `fromLibrary(…, { id })` in the manager). Hooks of the
  panel (assign, select objects, merge duplicates …) as engine commands (`materials.hook`). Previews:
  descriptions with `engine/material-previews.js` on the mirror, rendered by the engine (`previews.request` – an
  already finished image it sends immediately), images as bytes → object URLs. Pitfall: getters copied with `Object.assign`
  only take their value (`list` stayed empty) – `Object.defineProperty`. Limit: MaterialX export/import
  open on the engine side.
- Settings on the interface side: the same `setup-menu.js` + `ui/setup-gui.js`, gear in the toolbar; the
  render settings by name from the engine (`setup.state`, `setup.option`, `setup.hq`, `setup.tessellation`, re-read after
  `toUi.settings`); AI and BIM settings belong to the interface's browser (as in the app).
  The render clients belong to the engine (it is the master): "Distributed Rendering" is the same
  `buildDistributedSection` on a copy of its state (`dist.state`, re-read after `toUi.dist`), switches as
  commands (`dist.setRenderLocal`, `dist.setBucket`, `dist.cancel`). "Pair computer" runs via the engine – its
  offer, its connection carries the client (`dist.offer`/`dist.accept`, in settings.js via `api.pair`); "Open client
  tab" only if the engine runs in the same browser (`?remote=<session>` – a tab only reaches a master there).
- Notices and dialogs: `showNotice`/`confirmDialog`/`choiceDialog` in viewer.js go via `toUi.notice/confirm/choice`.
  With a connected interface the engine side still shows the notice itself and sends it along (buttons as labels,
  their callbacks stay on the engine and are triggered by index – `notice.action`; `close` closes both); dialogs
  are then answered by the interface (the engine's call `dialog` to the interface returns the answer). Checked: a
  broken file dragged onto the interface → the engine's error notice on both sides.
- Toolbar of the interface side: undo/redo/reset and explosion as engine commands (`command`), their state
  via `toUi.tool(name, …)` (viewer.js `toolSetters`); render = export dialog (`image-export.js`) on the interface,
  the engine renders the image (`export.image`, lossless as PNG; not transparent as canvas – PNG/JPG is done by the
  dialog); GLB export and other files of the engine via `toUi.download(file)` (with a connected interface only there);
  hiding the interface and full screen on the interface side itself. Checked: explosion on (button shows the
  engine state), undo, GLB and PNG download on the interface side.
- Right-click menu: viewer.js opens it via `toUi.quadMenu(x, y, panels)`; with a connected interface the latter shows it at
  its pointer (right click in the 3D area or on a Scene Graph row – `treeMenu` by key, viewer.js
  `treeContextMenu`), the callbacks of the entries stay on the engine (`quadMenu.action` by index). Checked: menu in the
  3D area → "Rotate" switches the engine's gizmo; menu on a row → "Hide selection" hides the part.
- Distributed rendering and light passes (EXR/PSD, transparent PNG) from the interface's export dialog: the engine
  renders (`dist.render`, `dist.passes` – as master with its render clients or alone), the file comes back as
  bytes, the interface saves it (`encodeLayered` in engine/picture-export.js returns the file instead of downloading it
  itself – in the app the dialog saves as well). Progress and ✕ via the HQ display as for an image;
  error names go over the channel too (`link.js`: a cancel stays `AbortError`, the dialog does not report it).
  Checked (`remote-export-test.cjs`: engine headless + render client tab + interface): client in the interface's
  list, EXR (`v/1`) and PSD (`8BPS`) as well as a distributed PNG as download on the interface (the client tab
  repeatedly got stuck compiling in the process – takeover of hanging buckets, notes/distributed.md "Master").
- Open: save/load scene (still switched off in the app).

**Stage 5 – Bucket rendering on the engine (operating mode 2).** Render client = engine without interface; keep the scene on the
clients, send only changes.

State of Stage 5: clients keep scene and files between jobs (the master sends only missing files + state –
notes/distributed.md). A render client is the engine with its status page (`?render-client`), the interface is absent there.
Open: prepared scene data instead of original files (notes/distributed.md point 2).

**Stage 6 – Render computer as a program.** Starters for Windows and Linux (RINDR in windows of their
own); hardware ray tracing in Stage 7 (measurement in `tests/render-server`: RayQuery 1.2–12×).

State of Stage 6: render computer starters in `clients/` – Windows `clients/windows/RINDR-Render.exe` (source
`rindr-render.cpp`, built with `build.bat` – looks for Visual Studio and the installed C++ toolset, the WebView2 SDK is fetched once by `clients/windows/webview2/get-webview2.bat`; from WSL always with `clients/windows/build-wsl.sh`: `cmd.exe` does not build in a WSL path, the script builds in the Windows temp folder (`rindr-render-build`) and puts the exe together with `tint.exe`, `dxc.exe`, `dxcompiler.dll`, `dxil.dll` into `clients/windows` – without the tools next to it the exe runs without accelerator; on Linux with `clients/windows/build-linux.sh`, "Building the exe on Linux" below),
Linux `clients/linux/rindr-render.sh` (→ `rindr-render.py`, below); each with a `README.txt` (English). Both take the pairing link (as argument or
pasted) and recognise from it what this computer becomes: `…?engine#pair=…` the engine of a remote 3D window,
`…?render-client#pair=…` a render slave of distributed rendering (link from "Pair computer …" of the master, also on the
interface of a remote 3D window). They open it in Chrome/Edge (Linux: first Chromium browser, `RINDR_BROWSER`, WebGPU
via Vulkan) as an app window of its own with its own profile per kind (engine and slave on one computer: separate processes), high-performance GPU (`--force_high_performance_gpu`,
`--use-webgpu-power-preference=default-high-performance`) and without background throttling
(`--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling` – otherwise
the video stops when the window is covered); lists the GPUs of the session (Remote Desktop hint), browser in a
job object (closing the window ends everything). `--base <address>`: the render page from another address (the
render computer cannot always reach the interface's – the pages only talk over WebRTC); `--print` only shows the
browser command (how to check the link recognition). No Node, no server of its own. Links of foreign addresses (both starters): only addresses
on the accelerator's list (`so.origins` of the exe or `TRUSTED` in rindr-render.py, `:*` = any port; plus `--base` or
the public address) are opened as they are – otherwise the starter only takes the `#pair=` code and opens it on its
own RINDR address. Reason: a planted "pairing link" would otherwise open any page in the program's window
– with access to the accelerator (exe) or to the bridge including token and, without a prompt, into the local network (Linux).
Checked: Linux with `--print`, the exe logic word for word in a g++ test program – also
`rindr.dev.dasachtegebot.local.boese.example`, `localhost.boese.example:80`, `localhost:43x` go to the own address.

**Linux starter** (`clients/linux/rindr-render.py`, started via `rindr-render.sh`; Python 3, standard library only): the same
roles as the exe – without argument the RINDR window, a pairing link, `--node`, `--manager`,
`--farm`, `--base`, `--print`, `--gpus`, `--debug-port`, `--unsafe-webgpu`, `--no-accelerator`, `--service`
(the accelerator is a program of its own: "HQ accelerator for Linux" below). Windows are app windows of a Chromium browser (profile per role
under `~/.local/share/rindr-render/<app|engine|client|node|manager>`). Instead of the WebView2 channel the page talks to the
program over a WebSocket on 127.0.0.1 (`?bridge=<port>.<token>`, `src/scripts/native/host.js`: `nativeHost()` returns
`chrome.webview` or the bridge with the same messages as JSON text, `openChannel()` the manager's "relay" channel as a
WebSocket of its own `/rindr-host/relay`); the program only accepts pages with the token (constant-time comparison) and the origin of an
opened window; only windows of trusted RINDR addresses get the token (see above). Residual risk: the token is in
the browser's command line (`ps` – other users of the same computer could operate the bridge: open windows of trusted
addresses, pair nodes; no files, no commands). Network as for the exe (UDP/TCP 39840, WebSocket 39841) – viewers, nodes and managers of both starters find each other.
The app page connects right at start-up (`app.js`): the program ends when no browser process and no page is
there any more (after 30 s of start-up time – an already running browser with the same profile takes over the window, its process ends
immediately). Double click in the file manager: no terminal – output (also the browser's) to `log.txt` or `log-node.txt`/
`log-manager.txt`, errors as a dialog (kdialog/zenity/notify-send); links pasted from a terminal open further
windows. Pitfalls: do not ask for the link via `read` – on a double click without terminal EOF, silent abort;
TCP ports with SO_REUSEADDR (otherwise a restart shortly after a pairing fails on TIME_WAIT – Linux still does not
allow a second listener, a second node already fails at the UDP port); Wayland session → `--ozone-platform=x11`
(XWayland; Chromium 159 uses Vulkan for WebGPU under Linux even without `--enable-features=Vulkan`, with Wayland windows:
empty window, garbage when moved – checked under KDE/Wayland, NVIDIA 620); WebGPU with `--enable-features=Vulkan` without
`--enable-unsafe-webgpu` (which shows a warning bar "unsupported command-line flag" in every window; without both no
adapter) – `--unsafe-webgpu` turns it on again for older browsers; `--disable-features=LocalNetworkAccessChecks`
in its own profile (the https page reaches 127.0.0.1 without a prompt). Checked with a dummy browser
(`RINDR_BROWSER`, remembers the URL) + Python clients as pages – discovery, pairing with/without correct farm password,
wrong token/origin rejected, "open", manager forwarding in both directions (3 MB binary); then Chromium headless
(`--use-angle=vulkan`) against the local page: the viewer pairs the node by itself, a viewer WebSocket on 39841 gets
the manager page's "welcome" including the node list.

Shader cache of WebView2 (windows of the exe): the page also compiles the megakernel itself (~20 s, in parallel with the accelerator, whose kernel comes from `%LOCALAPPDATA%\RINDR-Render\kernels` in ~0.3 s; HQ does not wait for it – below "The exe's megakernel first"). Chromium keeps the WebGPU cache in the GPU process in memory (6 MB; the switch for the size does not reach the GPU process) and fills it at start from the disk cache, newest entries first – if the disk is larger than the memory, the old ones push out the newest: every start compiled the current megakernel anew (~1.1 MB per variant). Therefore the exe starts WebView2 with `--enable-features=AggressiveShaderCacheLimits` (memory 12 MB) and `--gpu-disk-cache-size-kb=3072` (disk 6 MB): the disk evicts the oldest, everything on it fits into memory – the ~4–5 most recently used kernel variants come from the cache after a restart (checked: 7 variants, restart → the newest 4 without compiling, ready after 5–8 s instead of ~21 s). Rejected: only `--gpu-disk-cache-size-kb` large (disk grows, memory stays 6 MB – even more lost), `--gpu-program-cache-size-kb` (applies only to GL programs). In the browser without the exe Chromium's default applies.

**Stage 7 – HQ accelerator (native).** RINDR-Render.exe computes the path tracer's megakernel with hardware ray tracing
(D3D12, DXR 1.1 inline RayQuery). Windows: with WebView2 (runtime present on Windows 10/11; `native/webview.cpp`) the
exe opens RINDR in windows of its own (profile `%LOCALAPPDATA%\RINDR-Render\window`, the same Chromium switches as for Chrome,
`--devtools` for F12, `window.open` also as a window of its own) – the accelerator then via one channel per page instead of the
WebSocket: two rings of 256 MB each in shared memory (`CreateSharedBuffer` → `PostSharedBufferToScript`, header: read position
of the receiver as a double), per message only `{o, n, w}` via `postMessage`/`PostWebMessageAsJson` (`WindowLink` in
`native/window-link.js` – a WebSocket for the rest of the code; in the service a `service::Link` like the WebSocket of a
browser tab). Named channels per window: `{op:'connect', name}` – "accel" (without name, 256 MB per direction) is served by the
accelerator, others (64 MB) by the program via `Options::onChannel`, messages with `c: name` (the render manager: "relay" –
notes/distributed.md "Render manager").
Measured (sample scene, 1578 × 844): scene across 0.5–0.7 s instead of 5–6 s (≈ 480 MB/s instead of 60–75), intermediate image back
54 ms instead of 130–170, 46–47 samples/s; fresh page, 128 samples: first image 4.1–4.3 s (browser only 4.4–4.5), every further one
1.7 s instead of 3.1–3.4. The transfer rate is measured by the accelerator itself (`bytesPerMs`, initial value per channel) – the trade-off
`worthIt` uses it. Without WebView2 or with `--browser`: Chrome/Edge as app windows as before. The WebSocket remains for
browser tabs (`service::listen`). Windows program without console (`/SUBSYSTEM:WINDOWS`, entry `wmain`): start without
argument opens RINDR in the window (`--base`, otherwise the public address) with `?native`; a pairing link as argument
only its window. Further pairing links are pasted into RINDR (Settings > Distributed Rendering > "This computer
as a render computer", only in a window of the exe – `serveBox` in `distributed/settings.js`): the page sends
`{op:'open', url}`, the exe opens the engine/render client window, also with `&native` (origins of the opened
windows are allowed by `service::allowOrigin`), reply `{op:'opened'}`. Output: from a command prompt to it
(`AttachConsole`), redirected (pipe/file – tests) to there, otherwise `%LOCALAPPDATA%\RINDR-Render\log.txt`; what the user
must see (no WebView2/browser, port in use) as a message box (`fail`). Program icon `clients/windows/rindr.ico`
(from `public/favicon.svg`, 16–256 px) via `rindr.rc`: Explorer, taskbar, title bar (`hIconSm`), notification area.
Light/dark as Windows ("app mode", `AppsUseLightTheme`; `native/theme.cpp`): title bar via DWM
(`DWMWA_USE_IMMERSIVE_DARK_MODE` 20, older Windows 10 versions 19), menus (system menu, notification area) via uxtheme
`SetPreferredAppMode` (ordinal 135, undocumented – if missing, only the menus stay light); switching with an open window
via `WM_SETTINGCHANGE` "ImmersiveColorSet", the menu in the notification area reads the setting when opened.
The last closed window ends the program. `--service`: only the accelerator (normal browser tab with the
setting), without window – icon in the notification area with "Quit" (`native/tray.cpp`). With `?native` the page tries to connect for up to 8 s (the exe starts in parallel). Linux:
"HQ accelerator for Linux" below. Expansion stages: (1) local ✓, (2) remote engine uses it (exe with engine link: `&native` ✓, untested on
two computers); open (3) render slave with prepared scene data over the network, (4) Linux (Vulkan).
- Split: the page stays the brain (scene, materials, kernel WGSL, image chain, denoiser); the exe is a
  small remote GPU behind a WebSocket on 127.0.0.1 (ports 39821–39824, `service::PORTS`; 47821 could not be bound on the
  test computer although shown as free – WSAEADDRINUSE) with an origin list (fixed addresses, localhost, the address
  of the link, `--allow-origin`). Protocol `clients/windows/native/service.h`: resources by key, writing,
  copying, kernels (WGSL), dispatch with binding list – several pages at once (app window + pasted links, one
  browser tab): one thread per page, keys with prefix `c<n>:`, own BLAS/TLAS per page, one lock around the GPU,
  compilation outside the lock (once per list as a "set", afterwards only the number), reading
  (`half`: float data as Float16), sync with GPU time.
- Exe (`clients/windows/native/`): `ws.cpp` (WebSocket server, Winsock + bcrypt), `kernel.cpp` (WGSL → `tint.exe` →
  HLSL, names of intrinsics used as local variables renamed, RT patch (`raycastFirstHit` and `raycastShadow` as
  inline RayQuery – below "three-gpu-pathtracer 0.0.30"), → `dxc.exe`
  cs_6_5 – ray query needs 6.5; the D3D12 runtime only knows 6.6 from Windows 11 on (Windows 10 answers `E_INVALIDARG`),
  6.5 Windows 10 from 2004 on. Tint offers 6.4 or 6.6 – the path tracer's HLSL is the same for both (all kernels
  compared), DXC compiles all of them for `cs_6_5`, image pixel-identical; rejected: shipping the D3D12 runtime as a DLL (licence
  with redistribution terms, unnecessary); cache per WGSL in the process), `gpu.cpp` (resources, root signature per kernel from the registers, descriptor rings,
  states, command lists without waiting with three allocators, upload arena per list – one `CreateCommittedResource` per
  uniform write cost ~1 ms per dispatch –, BLAS/TLAS from the scene's BVH buffers, rebuilt when one
  was written; the driver's pipeline outside the GPU lock – `createKernel`, registered with `addKernel`); plus `service.cpp` (protocol on the GPU: pages, lock, channels; `json.h` reads and writes the JSON headers), `webview.cpp` (windows, above), `farm.cpp` (find and pair render nodes), `manager.cpp` (the render manager's WebSocket door for viewers), `theme.cpp` (light/dark), `tray.cpp` (icon in the notification area) – per module a `.h` (`ws.h`, `kernel.h`, `gpu.h`, `service.h`, `webview.h`, `farm.h`, `manager.h`, `theme.h`, `tray.h`) with interface and description in the header comment. `build.bat` copies DXC from the Windows SDK and `tint.exe` (`%TINT_EXE%`, built with
  `clients/windows/tint/build-tint.bat` – Dawn, only WGSL reader + HLSL writer; `shim/atlbase.h` replaces ATL).
- Page (`src/scripts/native/accelerator.js`, loaded by `runtime.js` before the renderer – only if wanted: setting
  "HQ accelerator" per browser, takes effect after reload, or `?native`): hooks on the WebGPU objects (buffers get
  `COPY_SRC`). The megakernel's resources are mirrored – copied once (handover as soon as the exe has the kernel:
  one after another), afterwards CPU writes and copies between mirrored resources are sent along.
  Translating: ordered as soon as the browser creates the megakernel's shader module (in parallel with its own translation);
  the exe keeps compiled results on disk (`%LOCALAPPDATA%\RINDR-Render\kernels`, key SHA-256 over WGSL, RT patch,
  format and size/date of tint.exe/dxc.exe, at most 64) – first start Tint 0.6 s + DXC 7 s, afterwards 0.2 s (pipeline:
  the driver caches itself). Handover of the scene: in packets up to 256 MB (one submit per packet, all staging buffers mapped
  at once – one by one, every `mapAsync` waited behind the browser's samples: 45 MB/s), sent directly from the mapped
  memory in messages ≤ 4 MB (textures by levels/row bands) with time slices (a pause every 8 ms – without it the
  page froze for seconds); effectively ≈ 60–75 MB/s. Whether it pays off for the current image is decided by `worthIt`
  (pathtracer.js): the browser's remaining time (its own rate from the 2nd sample over ≥ 1 s – the library's `samplesPerSecond`
  counts from the restart including compilation, the first samples are slower) against twice the transfer time; buckets
  and endless samples always. If it does not pay off, the browser computes the image alone and the scene only goes across afterwards
  (`prefetch` at phase "done" – not already during the denoiser, which got slower from it); the following images
  (camera, material) then run via the exe, only the outputs are copied over afterwards. During a handover the
  browser keeps computing (its outputs count as newer here and are copied over there before the first dispatch). Megakernel dispatches in the scope (`scope` = only `backend.update()` of the path tracer, without orbit) run only
  there. Every mirror is equal, "dirty" (newer here: copied there anew before the next use) or "exe" (newer
  there: never overwritten from here). Other kernels: if they read/write exe data in the sample step → they run there too
  (adaptive sampler: error map, marking), if they overwrite exe data without reading it → there too, equal afterwards
  (zeroing on restart); otherwise only here. What a kernel writes is stated in the WGSL (assignment, `&name`,
  `textureStore`) – three.js declares buffers read_write even if they are only read; without this the whole scene counted as
  written (9 GB of uploads). Readbacks of the browser (copy from exe data into a read buffer) are filled by `mapAsync` with the
  exe's data (adaptive counters).
- Image: after every round (frame) `endRound`, at most 2 rounds in flight; the intermediate image comes back as Float16 into the
  output texture (every 250 ms, less often if it takes long – at most ~20 % of the time), after the last sample
  exactly, including everything that is newer there (then denoiser as usual). The path tracer learns that the samples are
  complete only from the counts, frames after the last round: `_finishAccelerated` → `bringBack()` then fetches the
  finished picture, the denoiser waits (`busy`) – else it took the last intermediate picture. Caustics: all photons before
  the first sample (`_traceCaustics`) – their table (tens of MB) goes over once instead of with every frame. While rounds/fetching back are running, `render()`
  only shows the image (`pt.pause`) – not while orbiting (there the browser computes itself; waiting showed its still empty
  motion image for one tick: black flash). After a restart the raster view covers the image until the exe's first image is
  back (`accelCover`; the first fetch back immediately after the first round – `soon`); an intermediate image that only arrives after
  orbiting has begun or after a further restart is discarded (`wanted`). Reason: otherwise ~150 ms of black after every
  restart (the cross-fade counts the samples already at submission). How to check: `tests/render-split/flash-watch.cjs`
  (the exe's window with `--debug-port`: brightness of every drawn frame including state – only ticks with drawing count,
  otherwise reading out the WebGPU canvas returns black). Buckets (`renderRegion`, not with light passes): result directly from the exe. Loss of the
  connection or an error there → `lostListeners` → restart of the image in the browser.
- Rejected: forwarding the whole image via video/tiles instead of the WebGPU level (the image chain would then be duplicated);
  "kernels that read exe data run there" without restricting it to the sample step – caught the image chain
  (Kuwahara, cross-fade), whose textures were copied continuously, the browser ran out of memory for read buffers.
- Everyday use (RTX 3080, sample scene 1600 × 900, `tests/render-split/native-done-test.cjs`, fresh page, 128 samples
  until done): first image as without accelerator (5–5.5 s; without `worthIt` 8–12 s), afterwards handover in the background (page stays usable: longest task < 100 ms); second image
  2.8–2.9 s instead of 3.2–3.4 s – little for this small scene, the gain grows with heavy materials, resolution and
  sample count.
- three-gpu-pathtracer 0.0.30 / three-mesh-bvh 0.10 (megakernel rewritten, `notes/pathtracer.md` "The library and RINDR's changes"):
  - Data layout: one packed geometry buffer `bvh_geometry` (per geometry one index and one vertex block, triangle
    and vertex indices relative to it; vertex stride from `attributeLayout`, position first), object records
    `bvh_objects` (matrix, inverse, `visible`, `indexOffset`, `attributesOffset`, `materialIndex`, `visibleToShadowRays`,
    RINDR's words 37/38, colour), materials with RINDR's appended fields (size varies per scene: 1584 bytes in the
    sample scene). The exe reads offsets and sizes from the kernel's WGSL (`kernel::RtLayout`: WGSL layout rules
    for the structs, stride from `bvh_getVertexPosition`) – no fixed layout in C++ any more. Pitfall: `std::regex` over
    the whole kernel (170 KB) took seconds – search by text.
  - BLAS per triangle range of a geometry (instances share it), vertex buffer = vertex block with its stride.
    Wool (`fogVolume` 4) and hair (word 38): boxes = the leaves of the object's own BVH – RINDR's `getBVH` wrapper
    (`pt-shading.js`) has already grown their bounds by fibres or radius; the kernel tests the leaf's triangles
    with its routine. This way the exe needs no knowledge of the fibres of its own. t41: per object the first triangle or where its leaves (offset, count) start.
  - Opaque (the hardware decides alone): side 0/1, not transparent, no alpha test, `fogVolume` 0 (no media,
    clouds, wool, splat box), visible to shadow rays. Everything else: every candidate through the kernel's `intersectRange` or
    `intersectShadowRange` (with RINDR's patches: wool, hair, `CURVE_SKIP`, splat box via `getHitOpacity`,
    alpha). An opaque first hit is written from the hardware's values (distance, barycentrics – like the
    triangle routine) instead of testing the triangle once more: one triangle routine less per call site – glass kernel (4 sites of
    `raycastFirstHit`, 1 `raycastShadow`) DXC 45 → 7.5 s, driver pipeline 38 → 7.6 s; image still within the noise
    (sample scene 0.019 % instead of 0.009 %, glass 0.12 % instead of 0.07 %: the hardware's distance is minimally different, glass paths
    then turn off somewhere else).
  - Shadow rays (`raycastShadow`, a traversal of the library's own) likewise via RayQuery:
    `ACCEPT_FIRST_HIT_AND_END_SEARCH`, both sides (like the library), partial occlusion per candidate exactly once
    (`NO_DUPLICATE_ANYHIT_INVOCATION` on all geometries – otherwise a triangle reported twice counted twice).
    Decided by measurement (sample scene, the exe's window): 65 samples/s versus 39 with shadows via the BVH code
    (test switch `RINDR_RT_SHADOWS=0` as an environment variable of the exe); price: the first translation takes longer (see below).
  - Page: `writesOf` sees the output at the `textureStore` per layer; fetching back and `_readOutput` with layers (output 4 × r32float, each layer one after another, rows
    from the top); the sample counters are counted by a kernel on the GPU (`_measureSampleCounts`, also outside
    `update`) – it runs in the scope, i.e. where the exe has the counters (otherwise it counted the browser's old
    ones: progress/"done" wrong). Kernel cache `rindr-kernel-cache-3`, the text of the RT patch and the
    DXC arguments in the key (a changed patch retranslates).
  - Pitfall (found with the exe, also affects the browser alone): HQ hung after a restart during a long
    compilation of the library (cloud on the pedestal in the exe's window – browser and exe translate at the same time, the
    browser took 20–47 s instead of 4 s). `_renderFirstSample` called the library's `update()` while it was still translating:
    with a render task running `compileKernels` never checks the state again, the stage stays "compiling", nothing gets
    computed. Therefore no `update()` calls of our own (first sample, extra samples, orbiting) while
    `_pathTracer.compiling`.
  - Pipeline outside the GPU lock: the first time the driver needs up to ~40 s for a megakernel with RayQuery
    (afterwards 0.2 s from its cache); inside the lock every page of the exe would be stuck that long. A second page with the same kernel
    takes the finished one.
  - Measured (RTX 3080, the exe's window 1578 × 844, camera at rest, without denoiser/adaptive;
    samples/s browser → exe, image after N samples against the browser – mean relative deviation):
    | Case | Browser | Exe | Factor | Image |
    |---|---|---|---|---|
    | Sample scene | 33.1 | 60.7 | 1.8× | 0.018 % |
    | Edges (metal, `edgeRadius` 4) | 43.1 | 89.2 | 2.1× | 0.007 % |
    | Car (glTF, 16 samples) | 174 | 401 | 2.3× | 0.04 % |
    | Glass, glass shadows transmissive | 1.6 | 12.2 | 7.7× | 0.11 % |
    | Glass, shadows opaque (the library's shadow ray) | 7.3 | 24.5 | 3.4× | 0.06 % |
    | Caustics | 1.5 | 12.3 | 8.0× | 0.12 % |
    | Cloud (`cloud-white` on the pedestal) | 2.2 | 11.6 | 5.3× | 0.04 % |
    | Gaussians (volume) | 21.7 | 27.6 | 1.3× | 0.03 % |
    | Wool (16 samples until done) | 124 s | 88 s | 1.4× | 0.04 % |
    | Hair (`hair-badger`) | 3.5 | 5.1 | 1.5× | 1.2 % |

**Building the exe on Linux** (`clients/windows/build-linux.sh`): a portable cross compiler (LLVM with the free Windows headers),
the WebView2 SDK and DXC's own release, each pinned with its checksum, plus Tint from the same Dawn commit as the Linux
accelerator; everything stays in `~/.cache/rindr-build`, the exe and its tools land in `clients/windows`. The sources are the
same as for `build.bat`; what the free headers lack is in `clients/windows/mingw/`: `wrl/implements.h` (own `Callback`, `Make`,
`RuntimeClass` for `webview.cpp` and the SDK's options), `uuidof.h` (`__uuidof` for interfaces the toolchain does not know),
spellings of header names. Differences from `build.bat`: `WebView2Loader.dll` has to lie next to the exe (the static loader needs
Microsoft's C++ runtime), DXC is newer than the Windows SDK's. CMake must look for libraries only in the toolchain
(`CMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY`), otherwise it links the host's `librt`.
**The exe is in git**, with its tools and their licences (`licenses/`), so that a pull is enough to run it on Windows. Git shows no
difference between a current and an outdated exe: whoever changes the sources in `clients/windows` builds again and commits the
exe in the same change. Tools only when their pinned version changes (35 MB together, every version stays in the history).
`build.bat`/`build-wsl.sh` write into the same files – commit the build of `build-linux.sh` (reproducible, pinned versions).
How to check without Windows: Wine in a prefix of its own with a D3D12-on-Vulkan layer (and its DXGI – Wine's own hides the GPU
from the exe): `--service` with `tools/accel-check/materials.mjs` renders with hardware ray tracing, pictures within 0.2–0.5 %
of the browser (noise); with the WebView2 runtime the own window opens and uses the accelerator over shared memory. This does not
replace a run on Windows: a real D3D12 driver, tray, firewall and render nodes are not covered. Under Wine HQ shows the sample
scene's car paint black instead of blue, with and without the accelerator; on a real Windows (an exe built with `build.bat`) it is
right – judge colours of the exe's window on Windows.

**HQ accelerator for Linux** (`clients/linux/native/`): the same service as in the exe, as a program of its own without a window –
`rindr-accel`, next to it `tint` and `dxc/`; built by `native/build.sh` into `clients/linux/accel/` (not in git). The page side is
unchanged (same protocol over the WebSocket, `accelerator.js`).
- **Shared with Windows** (`clients/windows/native/`): `service.*`, `ws.cpp`, `json.h`, `hash.h`, `kernel.*` with the RT patch and
  `RtLayout`. The platform differences sit behind `#ifdef _WIN32` in the files (process start, folders, sockets, hashes);
  a change there has to build on both systems. `rt-scene.h` reads the BVH buffers (objects, triangle ranges, boxes for
  wool/hair, opaque rule, table `t41`) without a graphics API – used by the Vulkan side only; `gpu.cpp` still has its own copy
  in `Impl::buildRt`, a change belongs in both (open: `gpu.cpp` onto the header, needs a build and a picture comparison on
  Windows).
- **Kernel route:** WGSL → Tint → HLSL → RT patch → DXC with `-spirv` (`RayQuery` → `SPV_KHR_ray_query`) → Vulkan. The field
  `Compiled.dxil` holds SPIR-V here. No register shifts: a WGSL binding number is unique within its group, so binding =
  register number, descriptor set = space; Tint's immediate data (`b0, space1`, the dispatch size) is a small uniform buffer.
  Without `-Gis`, unlike Windows: in SPIR-V it marks every operation `NoContraction`, the browser's own SPIR-V does not –
  wool deviated by 8 % with it, 0.3 % without (raw picture, 8 samples), hair was 0.13 % darker; speed the same.
  Cache `~/.cache/rindr-render/kernels`. Rejected: Tint → SPIR-V directly – WGSL has no ray query, the patch would have to
  work on SPIR-V binaries.
- **`gpu_vk.cpp`** (interface `gpu.h`): Vulkan loader opened at run time; images stay in `GENERAL`; one global memory barrier when
  a command touches what an earlier one in the list wrote (`use`); three lists in flight as on D3D12; robust buffer and image
  access on. Acceleration structures: BLAS in shared buffers of 256 MB and batches with 128 MB scratch, vertices and indices
  directly from the scene's buffer by device address. Graphics card: a dedicated one with ray queries first.
- **Starter:** `rindr-render.py` starts `accel/rindr-accel --parent` before its first window (ends with the starter, however
  that one ends), waits for the line `Browser tabs:`, then opened RINDR pages get `native`; a render node reports `rt`. The program ends
  itself without ray tracing cores (code 3) or without a free port (4): the starter goes on without it. `--no-accelerator`,
  `--service` (only the accelerator, for browser tabs).
- **Measured** (RTX 3070 Ti, sample scene 960 × 540, the material on its objects, picture export with a warm kernel; RMSE against
  the browser's picture):
  | Material | Samples | Browser | Program | Factor | Image |
  |---|---|---|---|---|---|
  | Sample scene as it is | 64 | 1.8 s | 0.6 s | 2.9× | 0.19 % |
  | Car paint | 32 | 1.0 s | 0.4 s | 2.4× | 0.19 % |
  | Glass | 32 | 14.4 s | 1.4 s | 10× | 0.43 % |
  | Jade (scattering) | 32 | 18.8 s | 1.6 s | 12× | 0.71 % |
  | Cloud | 16 | 10.4 s | 1.8 s | 5.7× | 0.21 % |
  | Soap film | 32 | 11.6 s | 1.8 s | 6.3× | 0.39 % |
  | Hair (second export) | 32 | 9.8 s | 4.0 s | 2.4× | 0.95 % |
  | Wool | 8 | 49 s | 24 s | 2.1× | 0.23 % |

  With the denoiser. Raw pictures: mean brightness within 0.01 % of the browser's for every material; the noise starts from one
  of several patterns, two browser runs differ just as much (compare against browser-to-browser, not against zero). The
  small caustics scene (640 × 360) gains nothing (0.4 s both), picture 0.12 %; a render client with the program 0.17 %, all its
  dispatches there.
  First translation of a megakernel: Tint 0.4 s, DXC 3–5 s, pipeline 5–8 s; from the caches 0.1 s.
- **Checked:** Khronos validation layer with synchronisation checks on a whole render – no message (counter-check: without the
  barrier of `use` it reports hazards at once).
- **Limits:** no shared memory with a browser window, the WebSocket brings 60–75 MB/s (scene of 200 MB ≈ 3 s, once per
  scene); the scene lies in graphics memory twice, as with the exe. AMD and Intel untested.
- **Done only with the finished picture** (`_pictureAway` in pathtracer.js, both programs): without the denoiser nothing waited for
  the program's last picture – "done" came with the sample counts, an export took an intermediate one (noise of 2 samples
  instead of 64).
- **How to check:** `tools/accel-check/` (local only): `serve.mjs` (dist/), `materials.mjs` (picture and time per material, browser or
  program), `caustics.mjs` (also a render client), `switch.mjs` / `gpu-crash.mjs` (does the browser's GPU process survive), `orbit.mjs` (GPU times while orbiting).
- **Page side without a program:** a stand-in for the service inside the page (WebSocket replaced, the protocol on a second
  WebGPU device of an iframe, whose prototypes carry no hooks) checks hand-over, forwarded dispatches and read-backs – not Tint,
  DXC and the RT patch.

    (Sample scene, edges, glass, hair with the finished state; the others before `-Gis` – that costs
    5–8 % on simple scenes: sample scene without `-Gis` 65–66, edges 96 samples/s.)
    With three-gpu-pathtracer 0.0.31 (GPU otherwise in use on the side): sample scene
    16.0 → 43.2 samples/s (2.7×, image 0.019 %), glass 1.27 → 8.58 (6.8×, 0.11 %), cloud 1.76 → 8.28 (4.7×, 0.03 %),
    caustics in the exe 5.9 (0.11 %) – deviations as with 0.0.30.
    Light passes (`native-passes-test.cjs`, bucket 256 × 256, 16 samples): 203 → 193 ms, image 0.024 %, passes 0.048 %
    (individually ≤ 0.3 %); EXR job 10.4 → 9.3 s (denoising and encoding in the browser). Wool, hair, Gaussians gain little:
    what counts there is the fibre test or the marching through the splats, not the traversal.
    Deviations: individual pixels whose path turns off differently at the hardware triangle test (glass, hair: many surfaces
    one behind another); means identical, browser against browser bit-identical. Without `-Gis` hair deviates by 3.7 % and is 0.13 %
    brighter – even entirely without hardware ray tracing (test switch `RINDR_RT=0`: the kernel with its own BVH, only translated
    by the exe): DXC then computes with fast floating-point maths, the hair model (many fibres,
    chaotic paths) drifts. With `-Gis` (IEEE-exact, the way the browser translates) 1.2 % at equal brightness; hair
    not slower, simple scenes 5–8 % (decided in favour of the same image as in the browser).
  - First translation of a new kernel (variant per scene/features): Tint 0.5 s, DXC 6–8 s, pipeline 5–8 s; if the
    browser already has its own (shader cache), it computes itself meanwhile, the exe takes over afterwards; from the cache (exe + driver)
    0.2–0.3 s. Pitfall: one page of the exe translates one after another (one thread per page) – its small kernels wait
    behind the megakernel.
  - **The exe's megakernel first** (stand-in pipeline, `_early` in accelerator.js): the library computes nothing
    while its `compileComputeAsync` is running (`compiling`) – in the browser without cache ~18–20 s (glass ~40 s), although the exe has the
    kernel after 0.3 s (cache) or ~8 s (new). The hook on `createComputePipelineAsync` lets whatever is ready first win for the megakernel
    (only with a usable accelerator and a requested kernel): the browser's real pipeline
    or – as soon as the exe reports that it has translated it – a stand-in: an empty compute pipeline
    (`@compute fn main() {}`) with the **same** pipeline layout (three.js creates layouts explicitly, no `'auto'` layouts
    – the bind groups fit both; without `GPUPipelineLayout` no stand-in). three.js and the library take
    it for the kernel, `compiling` ends, the image runs. The real pipeline keeps translating and replaces it as soon as it is
    there (`setPipeline` then sets the real one – needed for orbiting, without exe, `paused`). Dispatches of the stand-in
    go to the exe (scope, scene over there) or are skipped (`_skip`, counted in `skippedHere`) – the
    handover of the scene then immediately (`worthIt` is not asked: the browser cannot compute this image itself).
    pathtracer.js: an image with skipped dispatches counts like one during compilation (raster view,
    `_compiled` → restart: the library counts the samples on the CPU and would otherwise stop too early); as long as
    `waitsHere(scope)` holds (skipped, real pipeline missing, and the exe is not taking it right now: handover running, orbiting,
    exe gone, `paused`), it does not compute at all (`render()` shows the raster as during compilation, `renderRegion` waits).
    Rejected: a hook in the library that skips `compiling` (then three.js lacks the pipeline – `compute()` would create it
    synchronously and block the GPU process for ~20 s, or RINDR skipped all dispatches; plus a patch to
    `_compileState`) – the stand-in stays on the WebGPU level, on which the accelerator sits anyway, without a patch
    to the library or three.js.
    Pitfalls: orbiting while the browser is still translating → raster (only the browser computes the orbit image); therefore
    `render()` checks the end of orbiting (hold time, missed release) before waiting – otherwise HQ hung after release
    until the real pipeline. If the window closes before the real one is finished, it does not end up in the browser's shader cache
    (at the next start the stand-in again, the exe has the kernel in its cache). Discarded variants (material,
    scene change) are translated to the end by the browser in the background – they stay unused, nothing comes back to life (the
    pipeline belongs to the old node). If the exe reports an error while translating, HQ waits for the browser as without exe;
    if conversely the real pipeline fails, there is a `console.error` – without exe the browser then cannot do this kernel.
    Measured (RTX 3080, the exe's window 1578 × 844, sample scene, 2–3 runs each; empty browser cache:
    `native-cold-cache.sh cold`, times `native-early-time.cjs`: image visible / done with denoiser):
    | Case | without stand-in | with stand-in |
    |---|---|---|
    | New page, browser cache empty, exe's kernel cached (from navigation) | 21.5–22.3 s / 25.1–25.5 s | 5.4–5.6 s / 7.9–8.0 s |
    | plus exe's kernel new (Tint + DXC + pipeline ~8 s) | ≈ as above | 11.6–12.2 s / 14.3–15.0 s |
    | Material to glass (new variant, from the change) | 40.8–45.7 s / 47.4–52.8 s | 2.6–2.8 s / 7.2–7.5 s |
    | Browser cache warm (its pipeline first, no stand-in) | 2.6 s / 6.1 s | 2.3 s / 5.3–5.4 s |

    Image (`native-ab-test.cjs sample` with empty browser cache): exe against browser 0.019 % as before, browser against browser
    bit-identical (the browser part only computes with its real pipeline, ~19 s). Bucket job during translation
    (stand-in) equal to the job via the exe afterwards, against the browser 0.02 %. Without exe (Chrome, `pt-smoke.cjs`, also
    with a cold profile) unchanged. Two pages (`native-two-pages-test.cjs` in a cold Chrome profile over the
    WebSocket): both with stand-in, both finished, the first closed before its real pipeline – without errors.
- Deferred: scene data from main memory instead of reading it back from the GPU (and keeping it across loads).
  Measured (sample scene, 542 MB transferred): 334 MB are created on the GPU (material texture atlases 117 + 101 MB,
  outputs), 138 MB via `writeBuffer`/`writeTexture` (HDRI 2 × 67 MB), 70 MB `mappedAtCreation` (BVH buffers) – only a good
  half would do without reading back; with the window channel (≈ 480 MB/s) the whole handover takes ~0.6 s (large scene
  ~3 s, once per scene) – the gain (0.3 or ~1.5 s) does not currently justify intercepting, checksums and a memory with limits
  in the program.
- Light passes (EXR/PSD, transparent PNG): over the window channel the buckets with passes also run via the exe – the
  kernel writes them into the bucket buffer there, `readPasses` reads it via `getArrayBufferAsync`, the reading back is filled by
  `mapAsync` from the exe. Not over the WebSocket (`fastChannel`): the pass sums of every bucket (up to 44 MB) came back
  more slowly than the browser computes them itself (EXR, 16 samples: 17.2 s instead of 11.4 s). Measured in the window
  (sample scene, 16 samples): passes against the browser 0.05 % (the emission pass 4 % – small values, individual
  outliers), EXR job 10.9 s instead of 12.7 s (denoising and encoding of the 14 passes run in the browser).
- Pitfall for tests in the own window: minimised, the page gets no animation ticks (Chromium) – HQ stands still;
  covered, it is no problem. `tests/render-split/restore.ps1 <pid>` brings the exe's windows back without focus
  (`windows.ps1 <pid>`: windows, state).
- Open: the intermediate image without blocking the
  rounds, multi-GPU, expansion stages (3)–(4), check (2) on two computers.

## Measured values and limits from the tests (`tests/render-server`)

- Input → image in the LAN test ≈ 80 ms (WebCodecs H.264, software decoder); WebRTC video track 117–175 ms
  (playout buffer); the hardware H.264 decoder holds back ≈ 4 frames (65 ms).
- Chrome's hardware encoder (WebCodecs) takes at most 1920 × 1080 (portrait 1080 × 1920); bit rate while orbiting
  ≈ 10 Mbit/s, at rest ≈ 0.
- Our own Permissions-Policy forbids `display-capture` – in operating mode 3 the engine captures its canvas directly
  (no tab capture needed, since the interface is local).

## How to check

- A/B with `tools/player-check` (README there): build A = state before the step, B = after, each with a server of its own
  (`server.js`, ports 8401/8402, model links in `tests/render-split/models`), `run.js` (19 scenarios), `compare.js A1 B
  --ref A2`. Plus lint: `eslint --no-eslintrc -c tools/player-check/eslintrc.json` (no-undef over all scripts – catches
  missing variables when moving code) and an independent review per step (old against new behaviour).
- HQ accelerator (RINDR-Render.exe started without link): `native-service-test.cjs <scene> <reference.bin>` (protocol
  without browser: recorded scene from `tests/render-server/scenes`, image bit-identical to the reference), `native-hq-test.cjs`
  (one page, A/B via `getAccelerator().paused`: samples/s, the same N samples compared; `ADAPTIVE=0`),
  `native-rate-test.cjs` (separate loads, steady state), `native-flow-test.cjs` (HQ until done, orbit,
  bucket job – each without/with; deviation 0.0003 or 0.026 – the two noise variants of the sample scene, see below),
  `native-two-pages-test.cjs` (two pages in windows of their own at the same time – a background tab draws nothing),
  `native-app-gpu-test.cjs` (the exe's real app window via `--debug-port`, GPU load per process and engine from the
  Windows counters with `gpu-watch.ps1` – like the Task Manager: window 2501 × 940 at 150 %, HQ via the accelerator:
  Chrome 35–88 % (fetching back, display, the denoiser at the end), exe 10–30 %; done: Chrome ~21 % (render loop), exe 0;
  window closed: 0), `native-passes-test.cjs [query] [samples] [tab|window|attach]` (one bucket with passes browser against exe,
  compared per pass; EXR job both ways), `native-window-test.cjs` (starts the exe with `--debug-port 9555` – its own window via CDP: channel,
  acceleration, samples/s, fetching back), `native-resize-test.cjs` (window size and orbit during HQ: the intermediate image went into an
  output texture that had meanwhile been destroyed – "Destroyed texture used in a submit", path tracer off; `pull` checks after every wait),
  `native-early-time.cjs` / `native-early-edge.cjs` (the exe's megakernel first: times from navigation or material change;
  edge cases `fail` – the exe does not translate, `orbit`, `bucket`, `scene` – change during translation, `passes`; beforehand
  `native-cold-cache.sh cold` – starts its own exe with the window profile's WebGPU cache empty, the real one sits
  next to it meanwhile as `DawnWebGPUCache.keep-early`, `restore` puts it back; only without another running exe),
  `native-ab-test.cjs <name> '<opts>'` (in the window of an already running exe with `--debug-port`, port `PORT`, default 9577:
  scene/material like the A/B scripts of the path tracer update – `lib`, `params`, `target`, `model`, `glass`, `waitFor`,
  `setup` –, samples/s browser against exe, the same image after N samples, images to `OUT`; cases in `native-ab-suite.sh`,
  start/stop the exe with environment variables `native-exe.sh` + `native-exe-env.ps1`). Statistics of the page: `__viewer.getAccelerator().stats` (`byKey`: bytes per resource,
  `dirty`: why copied anew, `kernels`: which kernel why where).
- Targeted A/B tests per area (local, `tests/render-split/`, `NODE_PATH=tools/player-check/node_modules`):
  `sg-test.cjs` (Scene Graph: 29 steps of clicks/keys – rows, check boxes, selection, hidden parts, camera),
  `props-test.cjs` + `props-compare.cjs` (properties panel: 121 steps over the panel's fields – after every
  step all fields and the edited engine state including the undo list; expanded sections are
  set fixed beforehand, asynchronous creation of lights is awaited; with third argument `extra`: 33 steps with models
  of their own – volumes (.vdb), skeleton/poses and UV mapping (glTF with skeleton), multi-selection, part quality (STEP),
  deleting two cameras together; comparison `props-compare.cjs A B props-extra.json`); further suites `mat`
  (material panel: marking, assigning, undo), `cube` (view cube: clicks, dragging), `ies` (IES editor: template,
  symmetry, undo, light deleted), `thumbs` (material previews: hash per image, scene/library/without raster/size),
  `nodes` (node editor with images from the file), `envprev` (environment preview: pixel hash), `hdri` (HDRI editor: new HDRI,
  resolution, mirrored – texture data hash), `status` (status line: every change recorded via MutationObserver –
  sampling missed short states –, numbers normalised; empty, loading STEP/sample scene/HDRI, short messages, light
  background colour). Two runs of the same build are identical (view cube: rotation in the 4th
  place depending on the end of the camera flight). Start tests one after another – the script closes other test tabs at start.
- Pitfall: the HQ image (`*.hq.json`) has exactly two bit-identical variants between two runs of the same build
  (rmse against A1 either 0 or a fixed value, e.g. sample scene 0.01510, "reattach" 0.02559) – pure
  noise pattern, no offset. A deviation only counts if it occurs in none of several A runs.
- `npm i` in the folder `tools/player-check` needs its own `package.json` there – otherwise npm installs into the project
  (changes `package.json`/`package-lock.json`).
