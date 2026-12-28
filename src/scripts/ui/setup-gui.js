// The settings window's sections (setup-menu.js builds the controls): path tracing, orbiting, tessellation, AI rendering,
// BIM, distributed rendering, about. The renderer's settings come by name (options.get/set) – the same names a remote
// engine would take; nothing here touches the engine's objects.
//   buildSetupSections(setup, { hq, options, benchmark, tessellation, ki, bim, distributed, about, accelerator }) –
//   tessellation.built(control) gets the quality control as soon as it exists; accelerator (this browser's HQ accelerator,
//   native/accelerator.js): { get wanted, set(on), status() → text, onChange(fn) }
import { t } from '../i18n.js';

export function buildSetupSections(setup, { hq, options, benchmark, tessellation, ki, bim, distributed, about, accelerator }) {
    const opt = name => [() => options.get(name), v => options.set(name, v)];
    const pt = setup.addSection('pathtracing', t('setup.pathtracing'));
    pt.toggle(hq.supported ? t('setup.active') : t('setup.activeNoWebGpu'), () => hq.on, v => hq.set(v))
        .enable(hq.supported);
    if (hq.supported) {
        // bounces of reflections (diffuse, glossy) and – on top of them – of refractions through glass (pt-motion.js)
        pt.range(t('setup.bouncesReflection'), ...opt('bounces'), 1, 20, 1);
        pt.range(t('setup.bouncesRefraction'), ...opt('refractionBounces'), 0, 20, 1);
        pt.range(t('setup.resolution'), ...opt('renderScale'), 0.25, 1, 0.05);
        // HiDPI screens: by default traced at the CSS pixel size and upscaled (pathtracer.js sizeFactor)
        pt.toggle(t('setup.hidpi'), ...opt('hidpi'));
        pt.range(t('setup.maxSamples'), ...opt('maxSamples'), 1, 4096, 1, { log: true });
        // adaptive sampling (adaptive-sampling.js): pixels stop below the noise threshold – max. samples is the limit then;
        // the noise map shows where the samples went (megakernel only)
        let thresholdControl = null, noiseMapControl = null;
        const adaptiveControl = pt.toggle(t('setup.adaptive'), () => options.get('adaptive.enabled'), v => {
            options.set('adaptive.enabled', v);
            thresholdControl.enable(v);
            noiseMapControl.enable(v);
        });
        thresholdControl = pt.range(t('setup.adaptiveThreshold'), ...opt('adaptive.threshold'), 0.01, 0.3, 0.005);
        noiseMapControl = pt.toggle(t('setup.noiseMap'), ...opt('noiseMap'));
        adaptiveControl.enable(hq.adaptiveSupported);
        thresholdControl.enable(hq.adaptiveSupported && options.get('adaptive.enabled'));
        noiseMapControl.enable(hq.adaptiveSupported && options.get('adaptive.enabled'));
        pt.range(t('setup.glossyFilter'), ...opt('filterGlossyFactor'), 0, 1, 0.01);
        // firefly clamp of indirect light (firefly-clamp.js): from the scene's light, the library's fixed value, or off
        pt.select(t('setup.fireflyClamp'), [
            { label: t('setup.fireflyClampAuto'), value: 'auto' },
            { label: t('setup.fireflyClampFixed'), value: 'fixed' },
            { label: t('setup.fireflyClampOff'), value: 'off' },
        ], ...opt('fireflyClamp'));
        // texture filtering by ray cones (texture-lod.js)
        pt.toggle(t('setup.textureLod'), ...opt('textureLod'));
        // shadows of glass (glass-shadow.js): transparent with an optional colour fringe, opaque, or caustics (caustics.js)
        // with their photons per picture (millions)
        const fringeControls = [];
        let photonControl = null, beamControl = null;
        const glassShadowMode = mode => {
            fringeControls.forEach(c => c.enable(mode === 'transparent'));
            photonControl.enable(mode === 'caustics');
            beamControl.enable(mode === 'caustics');
        };
        pt.select(t('setup.glassShadow'), [
            { label: t('setup.glassShadowTransparent'), value: 'transparent' },
            { label: t('setup.glassShadowOpaque'), value: 'opaque' },
            { label: t('setup.glassShadowCaustics'), value: 'caustics' },
        ], () => options.get('glassShadow.mode'), v => { options.set('glassShadow.mode', v); glassShadowMode(v); });
        fringeControls.push(
            pt.range(t('setup.glassFringe'), ...opt('glassShadow.fringe'), 0, 1, 0.01),
            pt.range(t('setup.glassFringeRange'), ...opt('glassShadow.range'), 0.05, 2, 0.05));
        photonControl = pt.range(t('setup.causticPhotons'), ...opt('glassShadow.photons'), 10, 1000, 10);
        beamControl = pt.range(t('setup.lightBeams'), ...opt('glassShadow.beams'), 0, 1, 0.01);
        glassShadowMode(options.get('glassShadow.mode'));
        // the mode set from elsewhere (a loaded scene, a pbrt import): photons / fringe enabled to match on refresh
        setup.controls.push({ refresh: () => glassShadowMode(options.get('glassShadow.mode')), enable() {} });
        pt.toggle(t('setup.denoise'), ...opt('denoise'));
        pt.toggle(t('setup.upscale'), ...opt('upscale'));
        pt.range(t('setup.fsrSharpness'), ...opt('sharpness'), 0, 2, 0.01);
        // HQ accelerator of this computer (RINDR-Render.exe): the setting and what it does now
        if (accelerator) {
            pt.toggle(t('setup.accelerator'), () => accelerator.wanted, v => { accelerator.set(v); status(); });
            const line = document.createElement('div');
            line.className = 'mt-1 text-white/40';
            pt.append(line);
            const status = () => { line.textContent = accelerator.status(); };
            status();
            accelerator.onChange(status);
            pt.hint(t('setup.acceleratorHint'));
        }
        // ?bench: benchmark of different path tracer variants (samples/s on the real GPU)
        if (benchmark) {
            const benchButton = pt.button(t('viewer.benchmark.start'), async () => {
                benchButton.enable(false);
                try { await benchmark(); } finally { benchButton.enable(true); }
            });
        }

        // keep path tracing at reduced quality while orbiting/zooming (otherwise raster preview)
        const motion = setup.addSection('motion', t('setup.motion'));
        motion.toggle(t('setup.motionEnabled'), ...opt('motion.enabled'));
        motion.range(t('setup.resolution'), ...opt('motion.renderScale'), 0.1, 1, 0.05);
        motion.range(t('setup.bounces'), ...opt('motion.bounces'), 1, 8, 1);
        motion.range(t('setup.samplesPerFrame'), ...opt('motion.samples'), 1, 4, 1);
        // image filter while orbiting and while the image refines: Kuwahara (kuwahara.js, painterly) or edge-aware
        // denoiser (motion-denoise.js), optionally with history over several frames (config.js) and upscaling with history
        // (motion-upscale.js)
        let temporalToggle = null, taauToggle = null;
        motion.select(t('setup.motionFilter'), [
            { label: t('setup.motionFilterOff'), value: 'off' },
            { label: t('setup.kuwahara'), value: 'kuwahara' },
            { label: t('setup.motionDenoise'), value: 'denoise' },
        ], () => options.get('motion.filter'), v => { temporalToggle?.enable(v === 'denoise'); taauToggle?.enable(v === 'denoise'); options.set('motion.filter', v); });
        temporalToggle = motion.toggle(t('setup.motionTemporal'), ...opt('motion.temporal'));
        taauToggle = motion.toggle(t('setup.motionUpscale'), ...opt('motion.taau'));
        temporalToggle.enable(options.get('motion.filter') === 'denoise');
        taauToggle.enable(options.get('motion.filter') === 'denoise');
    }

    // changing the quality -> re-tessellate automatically, path tracing restarts afterwards
    // (STEP only – glTF/.fbx bring their own triangles)
    const tess = setup.addSection('tessellation', t('setup.tessellation'));
    const qualityControl = tess.select(t('setup.quality'), tessellation.presets.map(q => ({ label: t(`tessellation.quality.${q}`), value: q })),
        () => tessellation.get(), q => tessellation.set(q));
    tessellation.built(qualityControl);   // (the window counts as built from here on)

    // AI rendering: own Gemini API key (localStorage, shown masked), model, resolution
    const { settings: kiSettings, config: KI } = ki;
    const kiSection = setup.addSection('ki', t('setup.ki.title'));
    const keyField = kiSection.text(t('setup.ki.apiKey'), () => kiSettings.apiKey, v => { kiSettings.apiKey = v; removeKey.enable(!!v); },
        { placeholder: t('setup.ki.apiKeyPlaceholder'), mask: () => kiSettings.masked });
    const removeKey = kiSection.button(t('setup.ki.removeKey'), () => { kiSettings.apiKey = ''; keyField.refresh(); removeKey.enable(false); });
    removeKey.enable(!!kiSettings.apiKey);
    kiSection.text(t('setup.ki.model'), () => kiSettings.model, v => { kiSettings.model = v || KI.model; }, { placeholder: KI.model });
    kiSection.select(t('setup.ki.size'), KI.sizes.map(v => ({ label: v, value: v })), () => kiSettings.size, v => { kiSettings.size = v; });
    const note = document.createElement('div');
    note.className = 'mt-2 text-white/40';
    note.textContent = t('setup.ki.hint') + ' ';
    const link = document.createElement('a');
    Object.assign(link, { href: KI.keyUrl, target: '_blank', rel: 'noopener', textContent: t('setup.ki.getKey') });
    link.className = 'text-sky-300 hover:underline';
    note.append(link);
    kiSection.append(note);

    // BIM: author of BCF issues/comments
    const bimSection = setup.addSection('bim', t('setup.bim.title'));
    bimSection.text(t('setup.bim.author'), () => bim.author.get(), v => bim.author.set(v.trim()), { placeholder: t('setup.bim.authorPlaceholder') });
    const bimNote = document.createElement('div');
    bimNote.className = 'mt-2 text-white/40';
    bimNote.textContent = t('setup.bim.authorHint');
    bimSection.append(bimNote);

    // distributed rendering: render clients, own computer, start/cancel (notes/distributed.md) – built by its own module
    distributed?.(setup.addSection('distributed', t('setup.distributed.title')));

    setup.addSection('about', t('about.title')).append(about.build({ gpu: about.gpu, onLanguage: about.onLanguage }));

    // save/load scene and undo/redo live in the bar at the bottom
}
