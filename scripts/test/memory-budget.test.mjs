// What loaded models hold and what is left for another player of the page (memory-budget.js)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BYTES_PER_TRIANGLE, forgetOwner, holdMemory, memoryBudget, modelBytes, sizeFor } from '../../src/scripts/memory-budget.js';

const geometry = triangles => ({ index: { count: triangles * 3 }, attributes: {} });
const mesh = (g, userData = {}) => ({ isMesh: true, geometry: g, userData });
const root = (...meshes) => ({ traverse(fn) { fn({ userData: {} }); meshes.forEach(fn); } });

test('a geometry shared by many instances counts once', () => {
    const shared = geometry(1_000_000);
    const one = modelBytes([root(mesh(shared))]);
    const thousand = modelBytes([root(...Array.from({ length: 1000 }, () => mesh(shared)))]);
    assert.ok(one >= 1_000_000 * BYTES_PER_TRIANGLE);
    assert.ok(thousand > one && thousand < one * 1.05, `${one} → ${thousand}`);
    assert.equal(modelBytes([root(mesh(shared)), null, root(mesh(shared))]) - one, one - 1_000_000 * BYTES_PER_TRIANGLE);   // (over several models too)
});

test('different geometries add up, the original below an own UV mapping too, geometry without an index', () => {
    const base = modelBytes([root(mesh(geometry(1000)), mesh(geometry(1000)))]);
    assert.ok(base >= 2000 * BYTES_PER_TRIANGLE);
    assert.equal(modelBytes([root(mesh(geometry(1000), { uvBase: geometry(500) }), mesh(geometry(1000)))]) - base, 500 * BYTES_PER_TRIANGLE);
    assert.ok(modelBytes([root(mesh({ index: null, attributes: { position: { count: 3000 } } }))]) >= 1000 * BYTES_PER_TRIANGLE);
});

test("the next player's budget is what the others leave, all of it again once they are gone", () => {
    const first = {}, second = {}, all = memoryBudget();
    holdMemory(first, all / 2);
    sizeFor(first);
    assert.equal(memoryBudget(), all);   // (nothing against itself)
    sizeFor(second);
    assert.equal(memoryBudget(), all / 2);
    holdMemory(first, all * 3);
    assert.equal(memoryBudget(), all / 4);   // (a quarter at least)
    forgetOwner(first);
    assert.equal(memoryBudget(), all);
    forgetOwner(second);
});
