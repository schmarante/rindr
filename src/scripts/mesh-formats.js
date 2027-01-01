// What the viewer needs from the mesh importer without loading it (mesh-importer.js comes with the first mesh file –
// notes/player.md "lean"): the file extensions it opens and the error for missing companion files.

// (.bip before .fbx: an .fbx beside it is its source of geometry, not the main file – engine/open-files.js)
export const MESH_EXTENSIONS = ['glb', 'gltf', 'bip', 'fbx', 'max', 'c4d', 'blend', 'lwo', 'xsi', 'mb', '3ds', 'obj', '3mf', 'usd', 'usda', 'usdc', 'usdz', 'stl', 'pbrt', 'ifc', 'ifczip', 'vdb', 'nvdb'];

/** a model needs files that were not given (glTF buffers/textures) – the asset window offers to link them */
export class MissingFilesError extends Error {
    constructor(files) {
        super('Missing files: ' + files.map(f => f.uri).join(', '));
        this.name = 'MissingFilesError';
        this.files = files;
    }
}
