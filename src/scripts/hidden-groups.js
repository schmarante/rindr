// Which nodes of the Scene Graph to hide so that a set of meshes disappears (viewer.js hideMeshes): a node holding
// nothing but hidden meshes as a node (its checkbox off, can be shown again), the other meshes on their own.

/**
 * @param {Iterable<[string, { kind: string, object?: object }]>} entries Scene Graph entries by key
 * @param {Set<object>} hidden meshes
 * @returns {{ keys: string[], single: object[] }}
 */
export function groupsToHide(entries, hidden) {
    const keys = [], groups = new Set();
    for (const [key, e] of entries) {
        if (e.kind !== 'node' || !e.object) continue;
        let any = false, all = true;
        e.object.traverse(o => { if (o.isMesh) { if (hidden.has(o)) any = true; else all = false; } });
        if (any && all) { keys.push(key); groups.add(e.object); }
    }
    // one walk up per mesh (compared with every hidden group it took hundreds of ms at thousands of groups)
    const covered = m => { for (let o = m.parent; o; o = o.parent) if (groups.has(o)) return true; return false; };
    return { keys, single: [...hidden].filter(m => !covered(m)) };
}
