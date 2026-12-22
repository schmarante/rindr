// Parameter objects of the properties panel (engine side, notes/render-split.md stage 1): per area the values as plain
// data (get) and changes as plain patches (set) – the panel touches no scene objects. Locally direct calls; a remote engine
// answers the same calls (values mirrored on the UI side). Undo is recorded here: set(…, patch, { undo: { label,
// mergeKey, always } }) – the changed keys before and after (equal: no step unless `always`), undo/redo set them again.
//   light        get(key) / set(key, patch)    a light of the Scene Graph by its key ('light-<n>')
//   environment  get() / set(patch), select(hdri, { undo }) (Promise), preview(width, height) → ImageData | null
//   camera       get() / set({ position, rotation, fov })
//   dof          get() / set(patch)             depth of field (showPlane only draws – no path tracing restart)
//   look         get() / set(patch)             exposure, tone curve, white balance, contrast, saturation
//   lens         get(group) / set(group, patch) bloom, glare, shafts, flare, chromatic; 'style' { mode, settings }
//   slicer       get() / set({ capColor }), flip({ undo })
//   explode      get() / set({ target })
//   transform    get() → { mode, attached, values } / set(values, { merge }), setMode(mode), reset(), onChange(fn) – the
//                gizmo's object (selection, light, section plane)
//   partSize(key)                              size of a part (mm, its own orientation) – { x, y, z } | null
import { Box3, Euler, Matrix4, Vector3, Quaternion } from 'three/webgpu';
import { viewAngle, setViewAngle } from '../fisheye.js';
import { localBox } from '../model-instances.js';
import { DEVELOP_KEYS } from '../develop.js';

const DEG = 180 / Math.PI;
const copy = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
// environment keys that need the whole environment applied again (not only its parameters)
const ENV_FULL = new Set(['on', 'ground', 'background', 'backdrop']);
const ENV_GEOMETRY = new Set(['groundRadius', 'groundSoftness']);
const ENV_KEYS = ['on', 'hdri', 'intensity', 'lightBoost', 'background', 'backdrop', 'mirror', 'ground', 'groundRadius', 'groundSoftness',
    'groundBounce', 'groundEnvShadow', 'groundReflectBackdrop', 'dome', 'domeShift', 'groundHeight', 'domeRadius', 'reflection', 'reflectionStrength', 'reflectionBlur', 'wet',
    'puddles', 'puddleSize'];
const DOF_KEYS = ['enabled', 'fStop', 'focusDistance', 'blades', 'autoFocus', 'showPlane', 'focusSet'];
const LOOK_KEYS = ['temperature', 'tint', 'contrast', 'saturation', ...DEVELOP_KEYS];

/**
 * @param {object} ctx { scene, camera, environment, dof, lens, look, slicer, exploder(), lightByKey(key), entryByKey(key), lights (lightApi),
 *   record(step) – an undo step (history.js), onHdriError(name, err),
 *   onLightChange(), onEnvironmentChange(options), onCameraChange(), onDofChange(), setCameraPose({ position, rotation }),
 *   onSlicerChange(), transformer }
 */
export function createPanelParams(ctx) {
    const { scene, camera, environment: env, dof, lens, look, slicer } = ctx;
    // a change with its undo step (see above): read() → the area's values, write(patch) applies a patch
    const undoable = (read, write, patch, undo) => {
        if (!undo) { write(patch); return; }
        const keys = Object.keys(patch);
        const pick = () => { const values = read(); return Object.fromEntries(keys.map(k => [k, copy(values[k])])); };
        const before = pick();
        write(patch);
        const after = pick();
        if (!undo.always && JSON.stringify(before) === JSON.stringify(after)) return;
        ctx.record({ label: undo.label, mergeKey: undo.mergeKey || undefined, undo: () => write(before), redo: () => write(after) });
    };
    const lightOf = key => {
        const light = ctx.lightByKey(key);
        if (!light) throw new Error(`no light ${key}`);
        return light;
    };

    const light = {
        get(key) {
            const l = lightOf(key), api = ctx.lights;
            const kind = l.userData.rindr?.kind ?? (l.isAmbientLight ? 'ambient' : 'directional');
            const ies = kind === 'ies' ? api.iesOf(l) : null;
            return {
                kind, name: l.name, ambient: !!l.isAmbientLight, spot: !!l.isSpotLight, area: !!l.isRectAreaLight,
                strength: api.strengthOf(l), color: '#' + l.color.getHexString(),
                angle: l.angle * DEG, penumbra: l.penumbra, radius: l.radius || 0, width: l.width, height: l.height,
                shadow: !!l.shadow, castShadow: l.castShadow, opaque: !!l.userData.rindr?.opaque,
                target: l.userData.rindr?.target ? [...l.userData.rindr.target] : null,
                ies: ies && { id: ies.id, name: ies.name, file: !!ies.text, edited: !!(ies.curve || ies.planes) },
            };
        },
        set(key, patch, { undo } = {}) {
            undoable(() => light.get(key), p => light._set(key, p), patch, undo);
        },
        _set(key, patch) {
            const l = lightOf(key), api = ctx.lights;
            for (const [k, v] of Object.entries(patch)) {
                if (k === 'strength') api.setStrength(l, v);
                else if (k === 'color') l.color.set(v);
                else if (k === 'angle') l.angle = v / DEG;
                else if (k === 'penumbra' || k === 'radius') l[k] = v;
                else if (k === 'width' || k === 'height') { l[k] = v; api.setStrength(l, api.strengthOf(l)); }   // same strength, other area
                else if (k === 'castShadow') { l.castShadow = v; api.fitShadow(l); }
                else if (k === 'opaque') l.userData.rindr.opaque = !!v;   // path tracer: hides what lies behind it
                else if (k === 'target') { l.userData.rindr.target = [...v]; api.aim(l); }
                else throw new Error(`light: unknown parameter ${k}`);
            }
            ctx.onLightChange();
        },
    };

    const environment = {
        get() {
            const values = Object.fromEntries(ENV_KEYS.map(k => [k, copy(env[k])]));
            return { ...values, hdris: [...env.hdris], canMirror: !!env.setMirror, rotation: scene.environmentRotation.y * 180 / Math.PI,
                credit: env.texture?.userData?.credit ?? null };
        },
        set(patch, { undo } = {}) {
            undoable(() => environment.get(), p => environment._set(p), patch, undo);
        },
        _set(patch) {
            let apply = false, full = false, geometry = false;
            for (const [k, v] of Object.entries(patch)) {
                if (k === 'mirror') { env.setMirror(v); continue; }   // turns the texture itself (no apply)
                if (k === 'rotation') scene.environmentRotation.y = v * Math.PI / 180;
                else if (ENV_KEYS.includes(k) && k !== 'hdri') env[k] = copy(v);
                else throw new Error(`environment: unknown parameter ${k}`);
                apply = true;
                full ||= ENV_FULL.has(k);
                geometry ||= ENV_GEOMETRY.has(k);
            }
            if (!apply) return;
            ctx.onEnvironmentChange(full ? undefined : geometry ? { geometry: true, params: true } : { params: true });
        },
        // another HDRI ('' = studio): loading/decoding progress in the status line; failing: a message
        select(name, { undo } = {}) {
            const previous = env.hdri;
            const load = n => env.select(n).catch(err => ctx.onHdriError(n, err));
            if (undo) ctx.record({ label: undo.label, undo: () => load(previous), redo: () => load(name) });
            return load(name);
        },
        preview: (width, height) => env.preview?.(width, height) ?? null,
    };

    const cameraParams = {
        get() {
            const e = new Euler().setFromQuaternion(camera.quaternion, 'YXZ');
            return { position: camera.position.toArray(), rotation: [e.x * 180 / Math.PI, e.y * 180 / Math.PI, camera.userData.roll || 0], fov: viewAngle(camera) };
        },
        set(patch, { undo } = {}) {
            undoable(() => cameraParams.get(), ({ position, rotation, fov }) => {
                if (position || rotation) ctx.setCameraPose({ position, rotation });
                if (fov !== undefined) { setViewAngle(camera, fov); ctx.onCameraChange(); }
            }, patch, undo);
        },
    };

    const dofParams = {
        get: () => Object.fromEntries(DOF_KEYS.map(k => [k, dof[k]])),
        set(patch, { undo } = {}) {
            undoable(() => dofParams.get(), p => {
                Object.assign(dof, p);
                // the focus plane drawn over the picture only – no restart of the path tracer
                if (Object.keys(p).some(k => k !== 'showPlane')) ctx.onDofChange();
            }, patch, undo);
        },
    };

    const lookParams = {
        get: () => ({ exposure: look.exposure, toneMapping: look.toneMapping, toneMappings: [...look.toneMappings],
            ...Object.fromEntries(LOOK_KEYS.map(k => [k, lens.look[k]])) }),
        set(patch, { undo } = {}) {
            undoable(() => lookParams.get(), p => lookParams._set(p), patch, undo);
        },
        _set(patch) {
            let lensLook = false;
            for (const [k, v] of Object.entries(patch)) {
                if (k === 'exposure' || k === 'toneMapping') look[k] = v;
                else if (LOOK_KEYS.includes(k)) { lens.look[k] = v; lensLook = true; }
                else throw new Error(`look: unknown parameter ${k}`);
            }
            if (lensLook) lens.apply();
        },
    };

    const lensParams = {
        get(group) {
            if (group === 'style') return { mode: lens.style.mode, settings: copy(lens.style.settings) };
            return copy(lens[group]);
        },
        set(group, patch, { undo } = {}) {
            undoable(() => lensParams.get(group), p => lensParams._set(group, p), patch, undo);
        },
        _set(group, patch) {
            if (group === 'style') {
                if (patch.mode !== undefined) lens.style.mode = patch.mode;
                for (const [mode, values] of Object.entries(patch.settings ?? {})) Object.assign(lens.style.settings[mode], values);
            } else Object.assign(lens[group], patch);
            lens.apply();
        },
    };

    const slicerParams = {
        get: () => ({ enabled: slicer.enabled, capColor: '#' + slicer.capMaterial.color.getHexString() }),
        set(patch, { undo } = {}) {
            undoable(() => slicerParams.get(), ({ capColor }) => { if (capColor !== undefined) slicer.capMaterial.color.set(capColor); }, patch, undo);
        },
        /** the other side of the plane */
        flip({ undo } = {}) {
            const flip = () => { slicer.flip(); ctx.onSlicerChange(); };
            flip();
            if (undo) ctx.record({ label: undo.label, undo: flip, redo: flip });
        },
    };

    const explode = {
        get: () => ({ target: ctx.exploder().target }),
        set({ target }) { ctx.exploder().set(target, { animate: false }); },
    };

    const tf = ctx.transformer;   // (null without the feature 'transform': nothing to move)
    const transform = {
        get: () => ({ mode: tf?.mode ?? null, attached: !!tf?.object, values: tf?.getValues() ?? null }),
        set: (values, options) => tf?.setValues(values, options),
        setMode: mode => tf?.setMode(mode),
        reset: () => tf?.reset(),
        onChange: fn => tf?.addEventListener('change', fn),
    };

    return { light, environment, camera: cameraParams, dof: dofParams, look: lookParams, lens: lensParams, slicer: slicerParams, explode,
        transform, partSize: key => partSize(ctx.entryByKey(key)?.object) };
}

// Size of a part (mm): the box of its meshes in its orientation as imported (rest rotation of the transform, xf.rest)
// with its current scale and its parents' – rotating does not change it, scaling does. Stray objects (outliers.js) only
// when there is nothing else.
const _box = new Box3(), _meshBox = new Box3(), _frame = new Matrix4(), _m = new Matrix4();
const _p = new Vector3(), _q = new Quaternion(), _s = new Vector3(), _origin = new Vector3();
function partSize(object) {
    if (!object) return null;
    object.updateMatrixWorld(true);
    const xf = object.userData.xf;
    (xf?.rest || object.matrix).decompose(_p, _q, _s);
    _frame.compose(_origin, _q, xf?.scale || _s);
    if (object.parent) _frame.premultiply(object.parent.matrixWorld);
    _frame.multiply(_m.copy(object.matrixWorld).invert());   // world → the part's own space → the frame
    _box.makeEmpty();
    for (const all of [false, true]) {
        object.traverse(c => {
            if (c.userData.volumeBox) _box.union(_meshBox.copy(c.userData.volumeBox).applyMatrix4(_m.multiplyMatrices(_frame, c.matrixWorld)));   // grid volumes
            if (!c.isMesh || !c.geometry || (c.userData.stray && !all)) return;
            _box.union(_meshBox.copy(localBox(c)).applyMatrix4(_m.multiplyMatrices(_frame, c.matrixWorld)));
        });
        if (!_box.isEmpty()) break;
    }
    if (_box.isEmpty()) return null;
    const size = _box.getSize(new Vector3());
    return { x: size.x, y: size.y, z: size.z };
}
