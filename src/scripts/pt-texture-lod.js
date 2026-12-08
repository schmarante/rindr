// Texture filtering by ray cones on three-gpu-pathtracer 0.0.29+ (texture-lod.js: the method, its uniforms and the mip
// blit). Loaded with the library (pt-shading.js). Over the library's ways, without source patches of the atlas or the
// kernels:
// - RindrAtlasTexture: the shading model's texture atlas (the IES atlas stays the library's) – each texture's mip
//   levels packed as extra items through the library's packing, the table (a one-row texture: up to
//   maxTextureDimension2D entries) with the mip entries after the textures, the mips drawn after the textures
// - its sampleTexel: with a footprint set (rindrTexLod.z), the texture index of the descriptor swapped for the mip
//   entry of the level, then the library's sampleTexel – wrapping, filtering and sRGB decoding unchanged
// - TEX_LOD_CONE: the cone per path and the footprint of a hit, run by RINDR's getSurfaceRecord before the material
//   is read (pt-shading.js)
// The material's reads give their map's uv scale as the library's `lod` argument (Vite plugin rindr-texture-lod on
// material.wgsl.js – upstream that argument is unused).
import { AtlasTexture } from 'three-gpu-pathtracer/src/webgpu/AtlasTexture.js';
import { rand1 } from 'three-gpu-pathtracer/src/webgpu/nodes/random.wgsl.js';
import { hitRecordStruct } from 'three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js';
import { NoToneMapping, Color } from 'three/webgpu';
import { wgslTagFn, contextProxy, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { TEX_LOD, mipLevels, renderMipTile } from './texture-lod.js';

const _clearColor = new Color();

export class RindrAtlasTexture extends AtlasTexture {
    constructor(options, name = '') {
        super(options, name);
        const sampleTexel = this.sampleTexel, info = this.textureInfoNode;
        // the level: footprint of the hit in uv (rindrTexLod.x) + the map's uv scale (lod) + log2 √texels of the texture
        this.sampleTexel = wgslTagFn/* wgsl */`
            fn rindrSample${ name }Texel( uv: vec2f, packed: i32, lod: f32 ) -> vec4f {

                ${ [TEX_LOD.decl] }
                var descriptor = packed;
                if ( rindrTexLod.z > 0.0 ) {

                    let entry = textureLoad( ${ info }, vec2i( packed & 0x3FFFFF, 0 ), 0 );
                    let levels = entry.w >> 24u;
                    if ( levels > 0u ) {

                        let size = vec2f( vec2u( entry.y & 0xFFFFu, entry.y >> 16u ) );
                        let level = rindrTexLod.x + lod + 0.5 * log2( max( size.x * size.y, 1.0 ) );
                        let k = min( u32( floor( max( level, 0.0 ) + rindrTexLod.y ) ), levels );
                        if ( k > 0u ) {

                            descriptor = ( packed & ~0x3FFFFF ) | i32( ( entry.w & 0xFFFFFFu ) + k - 1u );

                        }

                    }

                }
                return ${ sampleTexel }( uv, descriptor, lod );

            }
        `;
    }

    // the mip levels as items of their own (sizes from the texture's size in the atlas); placements[ i ].mips
    _packTextures(textures, width, height) {
        const sizes = textures.map(t => ({ w: Math.min(t.width, width), h: Math.min(t.height, height) }));
        const maxEntries = this._maxEntries ?? 8192;
        const levels = mipLevels(sizes, maxEntries);
        const mipItems = [];
        sizes.forEach(({ w, h }, i) => {
            for (let k = 1; k <= levels[i]; k++) mipItems.push({ index: i, width: Math.max(1, w >> k), height: Math.max(1, h >> k) });
        });
        const { placements, pageCount } = super._packTextures([...textures, ...mipItems], width, height);
        const result = placements.slice(0, textures.length);
        result.forEach(p => { p.mips = []; });
        mipItems.forEach((item, j) => result[item.index].mips.push(placements[textures.length + j]));
        return { placements: result, pageCount };
    }

    setTextures(renderer, textures) {
        this._maxEntries = renderer.backend.device?.limits.maxTextureDimension2D ?? 8192;
        super.setTextures(renderer, textures);
    }

    // the mip entries after the textures: w of a texture = index of its first one | levels << 24
    _buildTextureInfo(placements) {
        const mips = [], first = [];
        for (const p of placements) {
            first.push(placements.length + mips.length);
            if (p?.mips) mips.push(...p.mips);
        }
        super._buildTextureInfo([...placements, ...mips]);
        const { data } = this.textureInfo.image;
        placements.forEach((p, i) => { data[i * 4 + 3] = p?.mips?.length ? first[i] + p.mips.length * 16777216 : 0; });
    }

    _renderTextures(renderer, textures, placements) {
        super._renderTextures(renderer, textures, placements);
        if (!placements.some(p => p.mips?.length)) return;
        const { renderTarget, width, height } = this;
        const prevTarget = renderer.getRenderTarget(), prevToneMapping = renderer.toneMapping, prevAutoClear = renderer.autoClear;
        const prevScissorTest = renderer.getScissorTest();
        renderer.getClearColor(_clearColor);
        renderer.toneMapping = NoToneMapping;
        renderer.autoClear = false;
        renderer.setScissorTest(true);
        try {
            textures.forEach((texture, i) => {
                const mips = placements[i].mips;
                if (!mips?.length) return;
                // read without the texture's uv transform (the material applies it); a render target's texture directly
                const source = texture.isRenderTargetTexture ? texture : texture.clone();
                const prevAutoUpdate = source.matrixAutoUpdate, prevMatrix = source.matrix.clone();
                source.matrixAutoUpdate = false;
                source.matrix.identity();
                for (const { x, y, w, h, page } of mips) {
                    renderTarget.viewport.set(x, y, w, h);
                    renderTarget.scissor.set(x, y, w, h);
                    renderer.setRenderTarget(renderTarget, page);
                    renderMipTile(renderer, source, w, h);
                }
                if (source === texture) {
                    source.matrixAutoUpdate = prevAutoUpdate;
                    source.matrix.copy(prevMatrix);
                } else {
                    source.dispose();
                }
            });
        } finally {
            renderTarget.viewport.set(0, 0, width, height);
            renderTarget.scissor.set(0, 0, width, height);
            renderer.setScissorTest(prevScissorTest);
            renderer.autoClear = prevAutoClear;
            renderer.setRenderTarget(prevTarget);
            renderer.toneMapping = prevToneMapping;
        }
    }
}

// The cone of the path at a hit and the footprint of the hit in the uv of the material's maps (rindrTexLod). The world
// position is the hit's (vertexData as the kernels pass it). `uvMap`: the descriptor whose uv channel the maps use.
export const TEX_LOD_CONE = wgslTagFn/* wgsl */`
    fn rindrTextureFootprint( hit: ${ hitRecordStruct }, position: vec3f, uvMap: i32 ) -> void {

        ${ [TEX_LOD.decl] }
        rindrTexLod = vec3f( 0.0 );
        if ( ${ TEX_LOD.enabled } == 0u || rindrTexLodOff ) {

            return;

        }
        // width at the hit: from the camera for camera rays (also past alpha-tested surfaces), else from the last hit
        var width = - 1.0;
        if ( hit.bounce == 0u ) {

            width = ${ TEX_LOD.pixelWidth } + ${ TEX_LOD.pixelSpread } * length( position - ${ TEX_LOD.cameraPosition } );

        } else if ( rindrTexConeSet ) {

            width = rindrTexCone.w + ${ TEX_LOD.pixelSpread } * length( position - rindrTexCone.xyz );

        }
        if ( width < 0.0 ) {

            return;   // a bounce without the cone (the wavefront kernels): full resolution

        }
        rindrTexCone = vec4f( position, width );
        rindrTexConeSet = true;
        if ( uvMap == - 1 || width <= 0.0 ) {

            return;

        }
        // texel density of the triangle: √ uv area / world area
        let objectInfo = ${ contextProxy('bvhData.storage.objects') }[ hit.objectIndex ];
        let a0 = ${ contextProxyFn('bvhData.fns.getVertex') }( hit.indices.x, objectInfo.attributesOffset );
        let a1 = ${ contextProxyFn('bvhData.fns.getVertex') }( hit.indices.y, objectInfo.attributesOffset );
        let a2 = ${ contextProxyFn('bvhData.fns.getVertex') }( hit.indices.z, objectInfo.attributesOffset );
        let e1 = ( objectInfo.matrixWorld * vec4f( a1.position.xyz - a0.position.xyz, 0.0 ) ).xyz;
        let e2 = ( objectInfo.matrixWorld * vec4f( a2.position.xyz - a0.position.xyz, 0.0 ) ).xyz;
        let worldArea = length( cross( e1, e2 ) );
        let t0 = ${ contextProxyFn('bvhData.fns.getUvFromChannel') }( a0, uvMap );
        let d1 = ${ contextProxyFn('bvhData.fns.getUvFromChannel') }( a1, uvMap ) - t0;
        let d2 = ${ contextProxyFn('bvhData.fns.getUvFromChannel') }( a2, uvMap ) - t0;
        let uvArea = abs( d1.x * d2.y - d1.y * d2.x );
        if ( worldArea > 0.0 && uvArea > 0.0 ) {

            // the cone's width (the short axis of a slanted footprint – texture-lod.js) in uv units
            let foot = width * sqrt( uvArea / worldArea );
            rindrTexLod = vec3f( log2( foot ) + ${ TEX_LOD.bias }, ${ rand1 }( 196u ), 1.0 );

        }

    }
`;
