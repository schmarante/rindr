// Files of the build kept in the browser (kept-file.js), with a stand-in for the browser's store.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { keptFile } from '../../src/scripts/kept-file.js';

const text = buffer => new TextDecoder().decode(buffer), settled = () => new Promise(ok => setTimeout(ok, 5));
let files, fetches, entries;
beforeEach(() => {
    entries = new Map(); fetches = []; files = {};
    globalThis.location = new URL('https://example.test/shop/');
    globalThis.fetch = async url => { fetches.push(url); return url in files ? new Response(files[url]) : new Response('', { status: 404 }); };
    globalThis.caches = { open: async () => ({
        match: async key => entries.get(key)?.clone(), put: async (key, r) => { entries.set(key, r); },
        keys: async () => [...entries.keys()].map(url => ({ url })), delete: async key => entries.delete(key),
    }) };
});

test('fetched once, also from another folder; a new version replaces the old one', async () => {
    files = { '/_astro/net.abcd1234.tza': 'one', '/_astro/other.abcd1234.tza': 'other', '/_astro/net.efgh-_78.tza': 'two' };
    assert.equal(text(await keptFile('/_astro/net.abcd1234.tza')), 'one'); await settled();
    await keptFile('/_astro/other.abcd1234.tza'); await settled();
    assert.equal(text(await keptFile('/player/1.0/assets/net.abcd1234.tza')), 'one');
    assert.equal(fetches.length, 2);
    assert.equal(text(await keptFile('/_astro/net.efgh-_78.tza')), 'two'); await settled();
    assert.deepEqual([...entries.keys()].map(k => k.split('/').pop()).sort(), ['net.efgh-_78.tza', 'other.abcd1234.tza']);
});

test('a name without a hash is never kept', async () => {
    files = { '/src/net.tza': 'one' };
    await keptFile('/src/net.tza'); await settled(); await keptFile('/src/net.tza');
    assert.deepEqual([fetches.length, entries.size], [2, 0]);
});

test('a wrong or missing file is an error and not kept, a damaged one in the store is fetched again', async () => {
    const url = '/a/net.abcd1234.tza', check = b => text(b) === 'net';
    await assert.rejects(keptFile(url, check), /HTTP 404/);
    files = { [url]: '<html>' };
    await assert.rejects(keptFile(url, check), /not the expected file/); await settled();
    assert.equal(entries.size, 0);
    files = { [url]: 'net' };
    entries.set('https://example.test/rindr-files/net.abcd1234.tza', new Response('broken'));
    assert.equal(text(await keptFile(url, check)), 'net'); await settled();
    assert.equal(await entries.get('https://example.test/rindr-files/net.abcd1234.tza').clone().text(), 'net');
});

test('without the store, blocked or full it is an ordinary fetch', async () => {
    files = { '/a/net.abcd1234.tza': 'net' };
    for (const store of [undefined, { open: async () => { throw new Error('blocked'); } }, { open: async () => ({ match: async () => undefined, put: async () => { throw new Error('full'); } }) }]) {
        globalThis.caches = store;
        assert.equal(text(await keptFile('/a/net.abcd1234.tza')), 'net'); await settled();
    }
    assert.equal(fetches.length, 3);
});
