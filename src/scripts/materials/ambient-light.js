// Ambient light in the raster view: diffuse only. three.js (r188) also reflects ambient lights as a uniform environment;
// next to the HDRI that brightened the dark parts of metals and lacquers, away from the path traced picture. Registered
// once for the page (imported by runtime.js) – every lit material goes through it.
import { AmbientLight, AmbientLightNode } from 'three/webgpu';

class DiffuseAmbientLightNode extends AmbientLightNode {
    static get type() {
        return 'DiffuseAmbientLightNode';
    }

    setup(builder) {
        const { colorNode } = this;
        builder.context.irradiance.addAssign(colorNode);
        // models that need the ambient share alone (context.irradiance also holds the environment's – toon.js, subsurface)
        builder.context.lightingModel.ambientIrradiance?.(colorNode);
    }
}

AmbientLight.registerNode(DiffuseAmbientLightNode);
