// Is a .ply on the server a splat file? Only its header may be read (src/scripts/splat/splat-loader.js isSplatSource)
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { isSplatSource } from '../../src/scripts/splat/splat-loader.js';

const SIZE = 64 * 2 ** 20;
const header = names => `ply\nformat binary_little_endian 1.0\nelement vertex 9\n${names.map(n => `property float ${n}\n`).join('')}end_header\n`;
const HEADERS = {
    mesh: header(['x', 'y', 'z']),
    splat: header(['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']),
    broken: 'ply\n',
};
let server, origin, sent = 0, closed;

before(async () => {
    // /<ranges|whole|stalled>/<mesh|splat|broken>.ply
    server = http.createServer((req, res) => {
        const [, how, name] = req.url.split('/');
        const head = HEADERS[name.replace('.ply', '')];
        sent = 0;
        closed = new Promise(resolve => res.once('close', resolve));
        if (!head) { res.writeHead(404); res.end(); return; }
        const send = data => { sent += data.length; return res.write(data); };
        if (how === 'stalled') { res.writeHead(200); send(Buffer.from('ply\n')); return; }
        if (how === 'ranges') { res.writeHead(206, { 'content-range': `bytes 0-65535/${SIZE}` }); send(Buffer.concat([Buffer.from(head), Buffer.alloc(65536 - head.length)])); res.end(); return; }
        res.writeHead(200, { 'content-length': SIZE });
        send(Buffer.from(head));
        const block = Buffer.alloc(65536);
        const more = () => { while (!res.destroyed && sent < SIZE) if (!send(block.subarray(0, Math.min(block.length, SIZE - sent)))) { res.once('drain', more); return; } };
        more();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const source = (how, name) => ({ name: `${name}.ply`, url: `${origin}/${how}/${name}.ply` });

for (const how of ['ranges', 'whole']) for (const name of ['mesh', 'splat', 'broken']) {
    test(`${name} file, server ${how === 'ranges' ? 'with' : 'without'} range requests`, { timeout: 5000 }, async () => {
        assert.equal(await isSplatSource(source(how, name)), name === 'splat');
        await closed;   // the transfer is over …
        assert.ok(sent < SIZE / 4, `${sent} bytes sent`);   // … long before the file's end (network buffers count as sent)
    });
}

test('dropped files', async () => {
    for (const name of ['mesh', 'splat']) assert.equal(await isSplatSource({ name: 'a.ply', file: new Blob([HEADERS[name]]) }), name === 'splat');
    assert.equal(await isSplatSource({ name: 'a.sog' }), true);
    assert.equal(await isSplatSource({ name: 'a.obj' }), false);
});

test('missing file', async () => { assert.equal(await isSplatSource(source('ranges', 'nothing')), false); });

test('cancelled while the server hesitates', { timeout: 5000 }, async () => {
    const abort = new AbortController();
    const answer = isSplatSource(source('stalled', 'mesh'), abort.signal);
    setTimeout(() => abort.abort(), 50);
    assert.equal(await answer, false);
    await closed;
});
