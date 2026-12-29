// Which nodes of the Scene Graph to hide so that meshes disappear (src/scripts/hidden-groups.js)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Group, Mesh } from 'three';
import { groupsToHide } from '../../src/scripts/hidden-groups.js';

const group = (...children) => new Group().add(...children);
const entries = groups => Object.entries(groups).map(([key, object]) => [key, { kind: 'node', object }]);

test('a group of hidden meshes as a group, also nested', () => {
    const a = new Mesh(), b = new Mesh(), inner = group(a), outer = group(inner, b);
    assert.deepEqual(groupsToHide(entries({ outer, inner }), new Set([a, b])), { keys: ['outer', 'inner'], single: [] });
});

test('a partly hidden group: only its meshes', () => {
    const a = new Mesh(), b = new Mesh(), c = new Mesh(), inner = group(a), outer = group(inner, b, c);
    const { keys, single } = groupsToHide(entries({ outer, inner }), new Set([a, b]));
    assert.deepEqual(keys, ['inner']);
    assert.equal(single.length, 1);
    assert.equal(single[0], b);
});

test('empty groups and entries that are no nodes stay out of it', () => {
    const a = new Mesh(), light = group(a);
    const { keys, single } = groupsToHide([['empty', { kind: 'node', object: new Group() }], ['light', { kind: 'light', object: light }], ['bare', { kind: 'node' }]], new Set([a]));
    assert.deepEqual([keys, single.length], [[], 1]);
});

test('thousands of groups: the work grows with their number, not its square', () => {
    let steps = 0;
    const count = 5000, hidden = new Set(), groups = {};
    for (let i = 0; i < count; i++) {
        const mesh = new Mesh(), parent = group(mesh);
        Object.defineProperty(mesh, 'parent', { get() { steps++; return parent; } });
        hidden.add(mesh);
        groups[i] = parent;
    }
    const list = entries(groups);
    steps = 0;
    assert.equal(groupsToHide(list, hidden).keys.length, count);
    assert.ok(steps <= count * 2, `${steps} steps for ${count} groups`);
});
