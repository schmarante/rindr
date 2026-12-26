# Development

RINDR is a static site: Astro, Tailwind, three.js (WebGPU) and three-gpu-pathtracer. There is no server code.

## Building

Node.js 24 is what the deployment uses.

```bash
npm ci
npm run dev           # development server
npm run build         # app → dist/, player → dist/player/<version>/
npm run build:player  # only the player
npm run preview       # serve the built app
```

`npm run build` first refreshes the "Built with" section of the README from `src/scripts/libraries.js`.

| Environment variable | |
|---|---|
| `BASE_PATH` | sub directory on the server, with slashes: `BASE_PATH=/rindr/ npm run build`. Open the URL with the slash at the end |
| `SITE_URL` | public address of the site, for absolute links in link previews; also read from `.env` (see `.env.example`) |
| `SOURCEMAP=1` | build with source maps |

## Deployment

**GitHub Pages:** `.github/workflows/static.yml` builds and publishes every push to `master`. In the repository's Pages settings
the source has to be "GitHub Actions". The repository variable `SITE_URL` overrides the address, e.g. for a custom domain.

**Own server:** copy `dist/` to the document root. For Apache, `public/.htaccess` sets everything needed; other servers need the
same headers:

- `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` – shared memory, so large files
  load on all CPU cores. Where the server cannot set headers, a small service worker does it after one reload.
- CORS for `player/`, if other sites embed the player ([Hosting](player/hosting.md)).

## URL parameters

| | |
|---|---|
| `?model=<file>` | load `public/models/<file>` |
| `?hdr=<file>` | environment to start with |
| `?samplescene` | start with the sample scene |
| `?debug` | info messages in the console, statistics in the view, `globalThis.__viewer` |
| `?remote` | interface for a [remote 3D window](network-rendering.md#remote-3d-window) |

## Repository layout

| | |
|---|---|
| `src/scripts/` | viewer, importers, path tracing, player |
| `src/i18n/` | interface texts, English and German |
| `public/` | static files; own models go to `public/models/`, HDRIs to `public/hdr/` (both not in git) |
| `clients/` | render program for Windows and Linux |
| `docs/` | this documentation |
| `notes/` | working notes: how things work inside, decisions, rejected approaches, how to check |

The code, comments, documentation and notes are in English; the interface is multilingual. Rules for working on the project
are in [`CLAUDE.md`](../CLAUDE.md).
