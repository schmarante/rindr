// The built app (dist/) in a headless Chrome, driven through the DevTools protocol – no packages needed. By default the
// browser computes in software (SwiftShader), the same on every computer; TEST_GPU=1 takes the graphics card (in a window
// beside the screen: without one Chrome finds no adapter on Linux).
// CHROME: the browser's path when it is not found.
import { spawn } from 'node:child_process';
import { accessSync, constants, createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const NAMES = ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'chrome'];
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function findBrowser() {
    const usable = file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
    if (process.env.CHROME) return process.env.CHROME;
    return (process.env.PATH || '').split(delimiter).flatMap(dir => NAMES.map(name => join(dir, name))).find(usable) ?? null;
}

export function isBuilt() {
    try { return statSync(join(DIST, 'index.html')).isFile(); } catch { return false; }
}

/** dist/ on a free port of this computer, cross-origin isolated as in production
 *  @param {Record<string, string>} [extra] more folders by URL prefix
 *  @param {Record<string, string>} [pages] HTML pages by path (tests that embed the player) */
export async function serve(extra = {}, pages = {}) {
    // built for a sub directory (BASE_PATH): served there
    const base = /(?:src|href)="(\/[^"]*?)_astro\//.exec(readFileSync(join(DIST, 'index.html'), 'utf8'))?.[1] ?? '/';
    // (test-files/: models only the tests need)
    const roots = { ...extra, [`${base}test-files/`]: fileURLToPath(new URL('./files', import.meta.url)), [base]: DIST };
    const server = http.createServer((req, res) => {
        const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        const isolated = { 'cache-control': 'no-store', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
        if (Object.hasOwn(pages, path)) { res.writeHead(200, { 'content-type': 'text/html', ...isolated }); res.end(pages[path]); return; }
        const prefix = Object.keys(roots).find(p => path.startsWith(p));
        const root = prefix && normalize(roots[prefix] + sep);
        const file = prefix && normalize(join(root, path.slice(prefix.length) || 'index.html'));
        let size;
        try { if (!file?.startsWith(root)) throw new Error('outside'); const s = statSync(file); if (!s.isFile()) throw new Error('no file'); size = s.size; } catch { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'content-length': size, ...isolated });
        if (req.method === 'HEAD') res.end(); else createReadStream(file).pipe(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${server.address().port}`, base, close: () => { server.closeAllConnections(); server.close(); } };
}

/** @returns {Promise<{ page: (url: string) => Promise<Page>, close: () => Promise<void> }>} */
export async function launch() {
    const profile = mkdtempSync(join(tmpdir(), 'rindr-test-'));
    const mode = process.env.TEST_GPU ? ['--window-position=3000,3000', ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : [])]
        : ['--headless=new', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];
    const child = spawn(findBrowser(), [...mode, '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
        '--window-size=640,480', '--lang=en-US', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--password-store=basic', '--ignore-gpu-blocklist', '--disable-dev-shm-usage', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        ...(process.env.CI ? ['--no-sandbox'] : []),
        // started with administrator rights Chrome hands over to a second process without them and ends – with its address
        ...(process.platform === 'win32' ? ['--do-not-de-elevate'] : []), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    const address = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`The browser did not start: ${output.slice(-500)}`)), 20000);
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`The browser ended (${code}): ${output.slice(-500)}`)));
        child.stderr.on('data', data => { output += data; const m = /DevTools listening on (ws:\S+)/.exec(output); if (m) { clearTimeout(timer); resolve(m[1]); } });
    }).catch(err => { child.kill('SIGKILL'); rmSync(profile, { recursive: true, force: true }); throw err; });
    const browser = await connect(address);
    const tabs = `http://${new URL(address).host}/json`;
    return {
        pid: child.pid,
        /** init: code that runs in the page before its own */
        async page(url, init) {
            const target = await (await fetch(`${tabs}/new?about:blank`, { method: 'PUT' })).json();
            const tab = await connect(target.webSocketDebuggerUrl);
            const errors = [];
            tab.on('Runtime.exceptionThrown', e => errors.push(e.exceptionDetails.exception?.description || e.exceptionDetails.text));
            tab.on('Runtime.consoleAPICalled', e => { if (e.type === 'error') errors.push(e.args.map(a => a.value ?? a.description ?? a.type).join(' ')); });
            await tab.send('Runtime.enable');
            await tab.send('Page.enable');
            if (init) await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: init });
            await tab.send('Page.navigate', { url });
            /** run fn(...args) in the page and return its (awaited) result */
            const run = async (fn, ...args) => {
                const r = await tab.send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
                if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
                return r.result.value;
            };
            /** wait until fn(...args) returns something true in the page */
            const until = async (fn, { args = [], ms = process.env.CI ? 80000 : 30000 } = {}) => {   // (the deployment's computer is slow at times)
                for (const end = Date.now() + ms; ;) {
                    const value = await run(fn, ...args).catch(err => { if (err.message === 'The page is gone') throw err; return null; });   // (the page may still be loading)
                    if (value) return value;
                    if (Date.now() > end) throw new Error(`Timeout waiting for ${fn}${errors.length ? `\nErrors in the page: ${errors.join('\n')}` : ''}`);
                    await sleep(100);
                }
            };
            return { run, until, errors, send: tab.send, on: tab.on, close: () => tab.send('Page.close').catch(() => {}) };
        },
        async close() {
            const running = () => child.exitCode === null && child.signalCode === null;
            const ended = running() ? new Promise(resolve => child.once('exit', resolve)) : null;
            browser.send('Browser.close').catch(() => {});
            await Promise.race([ended, sleep(4000)]);
            if (running()) { child.kill('SIGKILL'); await ended; }
            rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        },
    };
}

function connect(url) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url), calls = new Map(), handlers = new Map();
        let id = 0;
        socket.onerror = () => reject(new Error(`No connection to ${url}`));
        socket.onclose = () => { for (const [, no] of calls.values()) no(new Error('The page is gone')); calls.clear(); };
        socket.onopen = () => resolve({
            send: (method, params = {}) => new Promise((ok, no) => {
                // (a closed socket drops messages silently – the test would wait until its time is up)
                if (socket.readyState !== WebSocket.OPEN) { no(new Error('The page is gone')); return; }
                calls.set(++id, [ok, no]);
                socket.send(JSON.stringify({ id, method, params }));
            }),
            on: (event, fn) => handlers.set(event, fn),
        });
        socket.onmessage = ({ data }) => {
            const m = JSON.parse(data);
            if (!m.id) {
                const handler = handlers.get(m.method);
                if (typeof handler === 'function') handler(m.params);
                return;
            }
            const [ok, no] = calls.get(m.id) ?? [];
            calls.delete(m.id);
            if (m.error) no?.(new Error(m.error.message)); else ok?.(m.result);
        };
    });
}
