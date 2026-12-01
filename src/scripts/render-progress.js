// Progress of a rendered image in stages – shared by the engine (render jobs, distributed passes) and the status display
// (ui/hq-status.js). A job with several passes (transparent PNG: in front of black, then grey) reports
// pass = { pass: index, total, stage: 'render' | 'denoise' | 'done', p }.

export const PASS_STAGES = ['render', 'denoise', 'done'];

// stage of the path tracer's picture for the pass segments: rendering (samples), denoising, done
export const imageStage = st => (st.phase === 'done' ? { stage: 'done', p: 1 }
    : st.phase === 'denoising' ? { stage: 'denoise', p: st.progress }
    : st.phase === 'denoise-loading' ? { stage: 'denoise', p: 0 }
    : { stage: 'render', p: st.progress });

// order within a pass (progress only forward) and share of the whole job (rendering 90 % of a pass, denoising the rest)
export const passRank = pass => PASS_STAGES.indexOf(pass.stage) + Math.min(pass.p, 1);
export const passOverall = pass => (pass.pass + (pass.stage === 'done' ? 1 : pass.stage === 'denoise' ? 0.9 + 0.1 * pass.p : 0.9 * pass.p)) / pass.total;
