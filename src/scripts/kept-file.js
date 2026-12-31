// Files of the build that never change under their name (`import url from '…?url'` → a hash of the content in the name),
// kept in the browser: fetched once per visitor, also from servers that allow only minutes of caching. Without the
// browser's store (insecure page, private mode, storage full or blocked) an ordinary fetch.

const STORE = 'rindr-files';
const HASHED = /^(.+)\.([\w-]{8,})(\.\w+)$/;   // name.hash.ext

const openStore = async () => { try { return await globalThis.caches?.open(STORE) ?? null; } catch { return null; } };

// by name, not by address: the app and the players of one site share the file
function keyOf(url) {
    const name = new URL(url, location.href).pathname.split('/').pop();
    return HASHED.test(name) ? new URL(`/${STORE}/${name}`, location.origin).href : null;
}

/** The file's content; `check(buffer)` false = not this file (e.g. a server's error page with status 200): never kept.
 *  @returns {Promise<ArrayBuffer>} */
export async function keptFile(url, check = () => true) {
    const key = keyOf(url), store = key && await openStore();   // (no hash in the name, dev server: may change)
    if (store) {
        try {
            const buffer = await (await store.match(key))?.arrayBuffer();
            if (buffer && check(buffer)) return buffer;
        } catch { /* not readable: fetched again */ }
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    if (!check(buffer)) throw new Error(`${url}: not the expected file`);
    if (store) keep(store, key, buffer.slice(0)).catch(() => {});   // (in the background; storage full: next time again)
    return buffer;
}

async function keep(store, key, buffer) {
    await store.put(key, new Response(buffer));
    const [, name, , ext] = HASHED.exec(key);
    for (const { url } of await store.keys()) {   // earlier versions of the same file
        const other = HASHED.exec(url);
        if (url !== key && other?.[1] === name && other[3] === ext) await store.delete(url);
    }
}
