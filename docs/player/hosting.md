# Player: hosting

- **From a RINDR deployment:** `npm run build` writes the player to `dist/player/<version>/`; a deployment serves it at
  `<site>/player/<version>/rindr-player.js`. Pages on other origins need CORS (`Access-Control-Allow-Origin: *`) and
  `Cross-Origin-Resource-Policy: cross-origin` – GitHub Pages sends CORS by itself, an own Apache server gets both from
  `public/.htaccess`. Loading the player from another server transfers the visitors' IP address to it (worth a line in the
  embedding site's privacy policy; hosting it yourself avoids that).
- **Self-hosted:** copy the folder `dist/player/<version>/` as it is to your server and load the script from there – all
  paths inside are relative, any folder works. Keep the folders of versions your pages use.
- **Models** are fetched from the URL you give: on another server than the page, that server must allow CORS.

## Content Security Policy

If the page has one: `script-src` for the player's origin and `'wasm-unsafe-eval'`
(WebAssembly), `worker-src blob:` (workers of another origin start through a blob), `connect-src` for the player's and
the models' origins, `img-src blob: data:`.

## Isolated pages

Headers (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`): large STEP
files load faster (shared memory, all CPU cores). Without isolation everything works too, large files just take longer.

## iframe

If a page does not let the player in (strict CSP, framework), it runs in an iframe with the same interface:

```html
<rindr-player frame src="/media/0815.glb" features="materials"></rindr-player>
```

Methods, events, `resolveAsset` and the `--rindr-*` colours travel through `postMessage`. Each frame needs its own GPU
memory and compiles path tracing itself – meant for single players, not for grids of many. Without the player's script
on the page: `<iframe src="https://<host>/player/0.1.0/frame.html#src=<URL>&features=…">` and the protocol described at
the top of `src/scripts/player/frame.js`.

## Render manager

Attribute `render-manager`: a computer in the local network running `RINDR-Render.exe --manager` knows the
render nodes there (`RINDR-Render.exe --node`) and lends the free ones to the player for a render: the player connects
over `ws://<address>:39841`, pairs with the nodes (WebRTC, directly), distributes the picture's buckets itself – the
view shows each node's buckets – and releases the nodes afterwards; when all nodes are busy it starts alone and gets the
next free one. With an animated model the render window also offers "Animation": the job goes to
the manager, its nodes render whole pictures, a zip comes back. Browsers ask their user once whether the page may
access the local network – private IP addresses and `.local` names only. The page's CSP needs `connect-src ws:`; in an
iframe the frame needs `allow="local-network-access"`.
