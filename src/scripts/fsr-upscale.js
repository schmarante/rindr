// FSR 1 (spatial: edge adaptive upscale + sharpening) for the path traced picture – @pmndrs/upscaler, its compute
// pipelines prepared asynchronously. Own adapter: the path tracer library's FSRUpscaler dispatches right after creating
// the upscaler, which the upscaler refuses since 0.5 (UpscalerNotReadyError).
//
// A new instance is ready ~40 ms after the first one of the page was made, later ones within the same task (the
// pipelines are shared per device), a new size at once. Until then the picture passes through as it is and `waiting`
// says so – a picture does not count as done meanwhile (pathtracer.js getStatus), exports wait for it.
const WARM_UP = 8;   // size (px) the pipelines are prepared with – the working textures at the picture's size come with it

export class FsrUpscale {
    /** Upscaler: the class from @pmndrs/upscaler (loaded with the path tracer) */
    constructor({ Upscaler, sharpness = 1 }) {
        this.Upscaler = Upscaler;
        this.sharpness = sharpness;   // 0..1
        this.texture = null;          // the last result
        this.waiting = false;         // the last picture went through without it: not ready yet
        this._upscaler = null;
        this._failed = false;
    }

    /** Create it, or give its working textures back (a new instance – allocated again by the next upscale) */
    init(renderer) {
        this.dispose();
        this.renderer = renderer;
        const upscaler = this._upscaler = new this.Upscaler({ renderer });
        // the picture is already exposed as it should be: no metering (it would also change over time)
        upscaler.settings.autoExposure = false;
        this._configure(WARM_UP, WARM_UP, WARM_UP, WARM_UP);
        upscaler.prepare().catch(error => {
            if (upscaler !== this._upscaler) return;   // disposed meanwhile
            this._failed = true;
            this.waiting = false;
            console.warn('Upscaler not available:', error);
        });
    }

    _configure(displayWidth, displayHeight, renderWidth, renderHeight) {
        // spatial: the temporal paths need motion vectors the path tracer does not produce
        this._upscaler.configure({ displayWidth, displayHeight, renderWidth, renderHeight, path: 'spatial' });
    }

    /** `source` at width × height; the source itself while the upscaler is not ready */
    upscale(source, camera, width, height) {
        const { _upscaler: upscaler } = this;
        if (!upscaler || this._failed) return source;
        this.waiting = !upscaler.isReady;
        if (this.waiting) return source;
        // it reads the raw GPU texture, which exists only once three has initialized it
        this.renderer.initTexture(source);
        if (upscaler.displayWidth !== width || upscaler.displayHeight !== height
            || upscaler.renderWidth !== source.width || upscaler.renderHeight !== source.height) {
            this._configure(width, height, source.width, source.height);
        }
        upscaler.settings.sharpness = this.sharpness;
        upscaler.dispatch({ color: source }, camera);
        return (this.texture = upscaler.outputTexture);
    }

    dispose() {
        this._upscaler?.dispose();
        this._upscaler = null;
        this.texture = null;
        this.waiting = false;
        this._failed = false;
    }
}
