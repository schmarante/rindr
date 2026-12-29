// Measured values of the built app on this computer's graphics card – to compare before and after a change or an update
// of a library (notes/testing.md "Baselines"). Not a test: prints a table, judges nothing.
//   node scripts/test/baseline.mjs [model file]      (without: the sample scene)
//   NATIVE=1: HQ with the accelerator (Linux: clients/linux/accel/rindr-accel is started; its own caches stay warm)
//   RUNS=cold (the first run only)   SAMPLES=64 WIDTH=1280 HEIGHT=720 (of the exported picture)   OUT=<file.png>: the picture of the last run
// Cold: a new browser profile and an empty shader cache of the driver (NVIDIA; other drivers keep theirs) – warm: the
// same page once more in that browser.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TEST_GPU = '1';
const drivers = process.env.__GL_SHADER_DISK_CACHE_PATH = mkdtempSync(join(tmpdir(), 'rindr-baseline-'));
const { launch, serve } = await import('./browser.mjs');
const file = process.argv[2] && resolve(process.argv[2]), native = !!process.env.NATIVE;
const picture = { width: Number(process.env.WIDTH) || 1280, height: Number(process.env.HEIGHT) || 720, samples: Number(process.env.SAMPLES) || 64 };
const server = await serve(file ? { '/model/': dirname(file) } : {});

let accelerator = null;
if (native) {
    accelerator = spawn(fileURLToPath(new URL('../../clients/linux/accel/rindr-accel', import.meta.url)), ['--allow-origin', server.origin], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((up, down) => { accelerator.stdout.on('data', d => { if (/Browser tabs:/.test(d)) up(); }); accelerator.once('exit', code => down(new Error(`the accelerator ended (${code})`))); });
}

/** most memory the browser's page process used so far, in MB (Linux only) */
function peakMemory(pid) {
    try {
        const all = readdirSync('/proc').filter(p => /^\d+$/.test(p)).flatMap(p => { try { const s = readFileSync(`/proc/${p}/status`, 'utf8'); return [{ pid: +p, parent: +/PPid:\s+(\d+)/.exec(s)[1], peak: +(/VmHWM:\s+(\d+)/.exec(s)?.[1] ?? 0) }]; } catch { return []; } });
        const below = p => all.filter(x => x.parent === p).flatMap(x => [x, ...below(x.pid)]);
        return Math.round(Math.max(...below(pid).map(x => x.peak)) / 1024);
    } catch { return null; }
}

const browser = await launch(), rows = {};
let last = null;
try {
    for (const run of (process.env.RUNS || 'cold warm').split(' ')) {
        const page = await browser.page(`${server.origin}${server.base}?debug${native ? '&native' : ''}${file ? '' : '&samplescene'}`);
        await page.until(() => !!globalThis.__viewer?.host);
        await page.send('Page.bringToFront');
        const r = rows[run] = await page.run(async (url, picture) => {
            const { host, pathTracing, camera, controls } = __viewer, wait = ms => new Promise(done => setTimeout(done, ms)), out = {};
            const seconds = async job => { const t0 = performance.now(); await job(); return (performance.now() - t0) / 1000; };
            const load = await seconds(async () => { if (url) await host.load(url); else await host.getParts(); });
            out['import s'] = url ? load : null;
            await host.setMode('default');
            await wait(3000);   // (grouping, shaders)
            out.parts = (await host.getParts()).length;
            // orbiting: time between two frames
            const frames = [], at = camera.position.clone().sub(controls.target);
            let before = 0;
            await new Promise(done => requestAnimationFrame(function turn(now) {
                if (before) frames.push(now - before);
                before = now;
                camera.position.copy(at.applyAxisAngle(camera.up, 0.02)).add(controls.target);
                controls.update();
                if (frames.length < 180) requestAnimationFrame(turn); else done();
            }));
            frames.sort((a, b) => a - b);
            out['frame ms (median)'] = frames[90];
            out['frame ms (95 %)'] = frames[171];
            out['HQ first sample s'] = await seconds(async () => {
                await host.setMode('hq');
                while (!(pathTracing.getStatus().samples > 0)) { if (pathTracing.error) throw new Error(pathTracing.error); await wait(20); }
            });
            let blob;
            const render = () => seconds(async () => { blob = await host.render(picture); });
            out['export s'] = await render();
            // (the accelerator translates its kernel in the background, the browser computes until then: up to a minute)
            const accelerator = __viewer.getAccelerator?.();
            for (let i = 0, share = 0; i < 40 && share < 1; i++) {
                const before = accelerator?.stats.dispatches;
                out['export again s'] = await render();
                share = accelerator ? (accelerator.stats.dispatches - before) / picture.samples : 1;
                if (accelerator) out['by accelerator %'] = share * 100;
                if (share < 1) await wait(1000);
            }
            out.png = await new Promise(done => { const reader = new FileReader(); reader.onload = () => done(reader.result.split(',')[1]); reader.readAsDataURL(blob); });
            return out;
        }, file && `${server.origin}/model/${encodeURIComponent(basename(file))}`, picture);
        last = r.png;
        delete r.png;
        r['page peak MB'] = peakMemory(browser.pid);
        if (page.errors.length) r.errors = page.errors.join(' | ').slice(0, 200);
        page.close();
    }
} finally {
    await browser.close();
    accelerator?.kill();
    server.close();
    rmSync(drivers, { recursive: true, force: true });
}
if (process.env.OUT && last) writeFileSync(process.env.OUT, Buffer.from(last, 'base64'));
for (const key of new Set(Object.values(rows).flatMap(Object.keys))) {
    const values = Object.values(rows).map(r => r[key]);
    if (values.some(v => v != null)) console.log(key.padEnd(20), ...values.map(v => String(typeof v === 'number' ? +v.toFixed(2) : v ?? '–').padStart(12)));
}
process.exit(0);
