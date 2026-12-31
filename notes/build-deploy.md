# Build, deployment, isolation, security headers

The commands and environment variables for outsiders are in `docs/development.md`.

## Stack

Astro 7 + Tailwind 4, npm (`npm run build` → `dist/`, DDEV docroot `dist`). A purely static page without server code (AI runs in the browser). three ^0.188 (WebGPU), three-mesh-bvh 0.10.1, three-gpu-pathtracer 0.0.31 (WebGPU; changes in `notes/pathtracer.md`), oidn-webgpu 0.7.1, @pmndrs/upscaler ^0.6 (own adapter `fsr-upscale.js`, notes/pathtracer.md), earcut (lil-gui is still in package.json but no longer used).

`overrides` in package.json: `css-what` ^8.1.0 and `css-select` ^7 (security holes in css-what 7.x and in domutils < 4.1, which css-select 6 pulls in; both come in through astro → svgo, only at build time; svgo 4.1.0 still asks for css-what ^7 and css-select ^6 – remove as soon as svgo can do it itself; checked: build and svgo output on our SVGs identical). Rejected: overriding `domutils` alone – css-select 6 is made for domutils 3.

## Build and paths

- Sub directory on the server: `BASE_PATH=/rindr/ npm run build` (`base` in astro.config.mjs; runtime paths through `import.meta.env.BASE_URL` or relative; open the URL with the slash at the end).
- Absolute social preview links through `SITE_URL` in `.env` (see `.env.example`; astro.config reads `.env` with `loadEnv`).
- Paths in the HTML through `base` (icons/manifest too; manifest icons relative).

## Deployment

GitHub Pages https://schmarante.github.io/rindr/ – `.github/workflows/static.yml` builds on push to `master` (`npm ci` + `npm run build`, `BASE_PATH`/`SITE_URL` from `configure-pages`, the repository variable `SITE_URL` takes precedence) and publishes `dist/`. It runs no tests – those run locally before the push (`notes/testing.md`).

Pitfall: the source in the Pages settings has to be "GitHub Actions" – otherwise GitHub's Jekyll build "pages build and deployment" runs as well and fails with "Invalid YAML front matter in src/pages/index.astro" (the setting can flip back).

## Cross-origin isolation

GitHub Pages sets no COOP/COEP → `public/coi-serviceworker.js` as the first script in the `<head>` of index.astro: one reload on the first visit, isolated after that. It is coi-serviceworker 0.1.7 with additions:
- security headers;
- the page request is repeated once on a network error instead of `undefined` – otherwise "Failed to convert value to 'Response'";
- reload after an update only once the new worker is active.

If the page is already isolated (own server with `.htaccess`, `npm run dev`) it does not register. Messages only with `?debug` (`public/coi-config.js` – a file instead of an inline script because of the CSP). Without isolation (e.g. private mode without service workers) fallbacks apply: STEP workers with copies (number by file size), splats without shared memory.

## Files kept in the browser

`keptFile(url, check)` (`src/scripts/kept-file.js`): for large files of the build that rarely change (the denoiser's weights). Imported with `?url`, so the name carries a hash of the content – a new file has a new name, nobody has to count versions. Stored in the browser's Cache API (`rindr-files`) under the name alone: one download per visitor and site, shared by the app and all player versions; earlier versions of the same file are removed. Needed because GitHub Pages allows only 10 minutes of caching and an embedding site's server often nothing at all; on our server `.htaccess` additionally marks `_astro/` and the player's `assets/` as unchanging for a year. `check` keeps error pages delivered with status 200 out. Without the store (no https, storage blocked or full) and in the dev server (no hash) it is an ordinary fetch.

## Security headers

- Content-Security-Policy as `<meta>` in index.astro (only in the production build – the dev server needs HMR/inline scripts): no inline script, `'wasm-unsafe-eval'` for WebAssembly, `worker-src blob:` for Draco/KTX2, `connect-src https:` (AI service `KI.endpoint` and textures from other servers – these only on a click in the asset window with progress per file, `remote-textures.js`, `notes/mesh-import.md`). Referrer-Policy as `<meta>`.
- Only possible as headers (frame-ancestors, X-Frame-Options, X-Content-Type-Options, Permissions-Policy, HSTS): own server through `public/.htaccess`, GitHub Pages through the service worker (`SECURITY_HEADERS` in `coi-serviceworker.js` – keep in sync with `.htaccess`; takes effect only from the second load on, GitHub sends HSTS itself).
- Permissions-Policy only with features Chrome knows (`bluetooth` causes a console warning).
- Checked headless: all formats + HQ without a CSP violation; server without headers → 2 navigations, isolated, large STEP assembly (294 MB) with 12 workers + SharedArrayBuffer; server with headers → no service worker.
