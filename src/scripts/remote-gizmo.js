// A gizmo drawn and dragged elsewhere – the UI page of a remote 3D window (notes/render-split.md): the owner of a
// TransformControls on a handle (transform.js: objects, skeleton-view.js: joints) keeps its computation; the remote drag
// arrives as the same steps as its own gizmo's – start, the handle's world matrix, end ('dragging-changed',
// 'objectChange'). use() hides the own gizmo (no drawing, no input). 'state' events: what the remote gizmo shows changed.
//   owner: { controls, handle, _dragChanged(active), _fromHandle() } – it calls changed() when attached object, mode or
//   the handle's place change.
import * as THREE from 'three/webgpu';

const _m = new THREE.Matrix4();

export class RemoteGizmo extends EventTarget {
    constructor(owner) {
        super();
        this.owner = owner;
        this.active = false;     // use() called: the gizmo is the remote one
        this.dragging = false;
    }

    use() {
        this.active = true;
        this.owner.controls.enabled = false;
        this.owner.controls.getHelper().removeFromParent();
    }

    begin() {
        if (this.dragging || !this.owner.controls.object) return;
        this.dragging = true;
        this.owner._dragChanged(true);
    }

    /** the remote gizmo's world matrix (16 numbers) */
    move(elements) {
        if (!this.dragging) return;
        const h = this.owner.handle;
        _m.fromArray(elements).decompose(h.position, h.quaternion, h.scale);
        h.updateMatrixWorld(true);
        this.owner._fromHandle();
    }

    end() {
        if (!this.dragging) return;
        this.dragging = false;
        this.owner._dragChanged(false);
        this.changed();   // the gizmo where the drag left the object (multi-selection: uniform scale)
    }

    /** what the remote gizmo shows: { mode, space, size, matrix } or null (nothing attached) */
    get state() {
        const c = this.owner.controls;
        if (!c.object) return null;
        this.owner.handle.updateMatrixWorld(true);
        return { mode: c.mode, space: c.space, size: c.size, matrix: [...this.owner.handle.matrixWorld.elements] };
    }

    changed() {
        if (this.active) this.dispatchEvent(new Event('state'));
    }
}
