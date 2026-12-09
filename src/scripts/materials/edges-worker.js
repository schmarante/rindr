// Worker for the rounded-edge data (edges-build.js): one geometry per message, the result's arrays are transferred.
// A big geometry goes to several workers (edges.js EdgeSystem): each prepares the same edges and floods its part;
// part 0 keeps its work and assembles the block once the main thread hands it the other parts' floods.
import { buildEdgeData, prepareEdges, floodEdges, assembleEdges } from './edges-build.js';

const kept = new Map();   // job id → { ctx, flood } of the assembling part

self.onmessage = ({ data }) => {
    const { id } = data;
    try {
        if (data.assemble) {
            const job = kept.get(id);
            kept.delete(id);
            if (!job) throw new Error('edges: nothing to assemble');
            return reply(id, { result: assembleEdges(job.ctx, [job.flood, ...data.assemble]) });
        }
        if (data.cancel) { kept.delete(id); return; }
        if (!(data.parts > 1)) return reply(id, { result: buildEdgeData(data.input) });
        const ctx = prepareEdges(data.input);
        const flood = ctx.E.length ? floodEdges(ctx, data.part, data.parts) : null;
        if (data.part === 0) {
            kept.set(id, { ctx, flood });
            self.postMessage({ id, ready: true, edges: ctx.E.length });
        } else {
            self.postMessage({ id, flood }, flood ? [flood.t.buffer, flood.e.buffer, flood.d.buffer, flood.limits.buffer] : []);
        }
    } catch (err) {
        kept.delete(id);
        self.postMessage({ id, error: String(err?.message || err) });
    }
};

function reply(id, { result }) {
    const transfer = [result.data?.buffer, result.index?.buffer].filter(Boolean);
    self.postMessage({ id, result }, transfer);
}
