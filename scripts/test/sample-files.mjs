// Small files of several formats, written here – no model files in the repository (formats.test.mjs). Sizes in mm.

/** STEP (AP214): cylinders in one file, each a part of its own; [{ name, radius, height, x }] */
export function stepCylinders(parts) {
    const lines = [], add = text => { lines.push(`#${lines.length + 1}=${text};`); return `#${lines.length}`; };
    const point = (...p) => add(`CARTESIAN_POINT('',(${p.map(v => v.toFixed(3)).join(',')}))`);
    const direction = (...d) => add(`DIRECTION('',(${d.map(v => v.toFixed(1)).join(',')}))`);
    const axes = (at, z = [0, 0, 1]) => add(`AXIS2_PLACEMENT_3D('',${point(...at)},${direction(...z)},${direction(1, 0, 0)})`);
    const length = add('(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.))'), angle = add('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))');
    const solidAngle = add('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())');
    const precision = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),${length},'distance_accuracy_value','')`);
    const context = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${precision})) GLOBAL_UNIT_ASSIGNED_CONTEXT((${length},${angle},${solidAngle})) REPRESENTATION_CONTEXT('',''))`);
    const app = add("APPLICATION_CONTEXT('automotive design')");
    const productContext = add(`PRODUCT_CONTEXT('',${app},'mechanical')`), definitionContext = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${app},'design')`);
    for (const { name, radius: r, height: h, x } of parts) {
        const bottom = add(`VERTEX_POINT('',${point(x + r, 0, 0)})`), top = add(`VERTEX_POINT('',${point(x + r, 0, h)})`);
        const ring = (v, z) => add(`EDGE_CURVE('',${v},${v},${add(`CIRCLE('',${axes([x, 0, z])},${r.toFixed(3)})`)},.T.)`);
        const low = ring(bottom, 0), high = ring(top, h);
        const seam = add(`EDGE_CURVE('',${bottom},${top},${add(`LINE('',${point(x + r, 0, 0)},${add(`VECTOR('',${direction(0, 0, 1)},1.)`)})`)},.T.)`);
        const loop = (...edges) => add(`FACE_OUTER_BOUND('',${add(`EDGE_LOOP('',(${edges.map(([e, same]) => add(`ORIENTED_EDGE('',*,*,${e},${same ? '.T.' : '.F.'})`)).join(',')}))`)},.T.)`);
        const face = (bound, surface, same) => add(`ADVANCED_FACE('',(${bound}),${surface},${same ? '.T.' : '.F.'})`);
        const faces = [
            face(loop([low, true], [seam, true], [high, false], [seam, false]), add(`CYLINDRICAL_SURFACE('',${axes([x, 0, 0])},${r.toFixed(3)})`), true),
            face(loop([high, true]), add(`PLANE('',${axes([x, 0, h])})`), true),
            face(loop([low, false]), add(`PLANE('',${axes([x, 0, 0])})`), false),
        ];
        const solid = add(`MANIFOLD_SOLID_BREP('${name}',${add(`CLOSED_SHELL('',(${faces.join(',')}))`)})`);
        const product = add(`PRODUCT('${name}','${name}','',(${productContext}))`);
        const definition = add(`PRODUCT_DEFINITION('design','',${add(`PRODUCT_DEFINITION_FORMATION('','',${product})`)},${definitionContext})`);
        add(`SHAPE_DEFINITION_REPRESENTATION(${add(`PRODUCT_DEFINITION_SHAPE('','',${definition})`)},${add(`ADVANCED_BREP_SHAPE_REPRESENTATION('${name}',(${axes([0, 0, 0])},${solid}),${context})`)})`);
    }
    return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('','2000-01-01T00:00:00',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n${lines.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`;
}

/** DXF (ASCII): a square of lines on layer OUTLINE, a circle on HOLES, a line on HIDDEN (layer off) */
export function dxfDrawing(size = 100) {
    const layer = (name, color) => [0, 'LAYER', 2, name, 70, 0, 62, color, 6, 'CONTINUOUS'];
    const line = (on, x1, y1, x2, y2) => [0, 'LINE', 8, on, 10, x1, 20, y1, 30, 0, 11, x2, 21, y2, 31, 0];
    return [0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 0, 'ENDSEC',
        0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 70, 3, ...layer('OUTLINE', 7), ...layer('HOLES', 1), ...layer('HIDDEN', -3), 0, 'ENDTAB', 0, 'ENDSEC',
        0, 'SECTION', 2, 'ENTITIES', ...line('OUTLINE', 0, 0, size, 0), ...line('OUTLINE', size, 0, size, size), ...line('OUTLINE', size, size, 0, size), ...line('OUTLINE', 0, size, 0, 0),
        0, 'CIRCLE', 8, 'HOLES', 10, size / 2, 20, size / 2, 30, 0, 40, size / 4, ...line('HIDDEN', 0, 0, size, size), 0, 'ENDSEC', 0, 'EOF', ''].join('\n');
}

/** Gaussian splats (binary .ply): a ball of `count` splats; numbers as an array of bytes */
export function splatBall(count = 2000) {
    const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
    const head = Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${names.map(n => `property float ${n}\n`).join('')}end_header\n`);
    const data = new Float32Array(count * names.length);
    for (let i = 0; i < count; i++) {
        const z = 1 - 2 * (i + 0.5) / count, a = i * 2.399963, r = Math.sqrt(1 - z * z);
        data.set([r * Math.cos(a), r * Math.sin(a), z, 1, 0.2, -0.5, 3, -3.5, -3.5, -3.5, 1, 0, 0, 0], i * names.length);
    }
    return Buffer.concat([head, Buffer.from(data.buffer)]);
}

/** OBJ + MTL: a box; its material names a texture that is not there */
export const boxObj = (size = 100) => `mtllib box.mtl\n${[0, 1, 2, 3, 4, 5, 6, 7].map(i => `v ${i & 1 ? size : 0} ${i & 2 ? size : 0} ${i & 4 ? size : 0}`).join('\n')}
vt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\no box\nusemtl painted\n${['1 3 4 2', '5 6 8 7', '1 2 6 5', '3 7 8 4', '1 5 7 3', '2 4 8 6'].map(f => `f ${f.split(' ').map((v, i) => `${v}/${i + 1}`).join(' ')}`).join('\n')}\n`;
export const boxMtl = 'newmtl painted\nKd 1 1 1\nmap_Kd paint.png\n';

/** IFC4: one wall, 1000 × 200 × 2000 mm */
export const ifcWall = () => `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');
FILE_NAME('wall.ifc','2000-01-01T00:00:00',(''),(''),'','','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCDIRECTION((0.,0.,1.));
#3=IFCDIRECTION((1.,0.,0.));
#4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,$);
#6=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#7=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#8=IFCUNITASSIGNMENT((#6,#7));
#9=IFCPROJECT('0000000000000000000001',$,'Test',$,$,$,$,(#5),#8);
#10=IFCLOCALPLACEMENT($,#4);
#11=IFCSITE('0000000000000000000002',$,'Site',$,$,#10,$,$,.ELEMENT.,$,$,$,$,$);
#12=IFCBUILDING('0000000000000000000003',$,'Building',$,$,#10,$,$,.ELEMENT.,$,$,$);
#13=IFCBUILDINGSTOREY('0000000000000000000004',$,'Floor',$,$,#10,$,$,.ELEMENT.,0.);
#14=IFCRELAGGREGATES('0000000000000000000005',$,$,$,#9,(#11));
#15=IFCRELAGGREGATES('0000000000000000000006',$,$,$,#11,(#12));
#16=IFCRELAGGREGATES('0000000000000000000007',$,$,$,#12,(#13));
#17=IFCCARTESIANPOINT((0.,0.));
#18=IFCDIRECTION((1.,0.));
#19=IFCAXIS2PLACEMENT2D(#17,#18);
#20=IFCRECTANGLEPROFILEDEF(.AREA.,$,#19,1000.,200.);
#21=IFCEXTRUDEDAREASOLID(#20,#4,#2,2000.);
#22=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#21));
#23=IFCPRODUCTDEFINITIONSHAPE($,$,(#22));
#24=IFCWALL('0000000000000000000008',$,'Wall A',$,$,#10,#23,$,$);
#25=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000009',$,$,$,(#24),#13);
ENDSEC;
END-ISO-10303-21;
`;

/** a ball (smooth normals, material "glass") in front of a wall – or over a floor –, its left half red, its right half blue
 *  (metres); materials: lensMtl */
export function lensObj(floor = false) {
    const v = [], n = [], faces = [], ROWS = 32, COLS = 48;
    for (let i = 0; i <= ROWS; i++) for (let j = 0; j <= COLS; j++) {
        const a = i / ROWS * Math.PI, b = -j / COLS * 2 * Math.PI, d = [Math.sin(a) * Math.cos(b), Math.cos(a), Math.sin(a) * Math.sin(b)];
        n.push(d);
        v.push(d.map(x => x * 0.05));
        if (i < ROWS && j < COLS) { const p = i * (COLS + 1) + j + 1, q = p + COLS + 1; faces.push([p, q, p + 1], [p + 1, q, q + 1]); }
    }
    const f = faces.map(t => `f ${t.map(i => `${i}//${i}`).join(' ')}`), wall = [];
    for (const [name, x0, x1] of [['red', -0.2, 0], ['blue', 0, 0.2]]) {
        const at = v.length;
        n.push(floor ? [0, 1, 0] : [0, 0, 1]);
        v.push(...[[x0, -0.15], [x1, -0.15], [x1, 0.15], [x0, 0.15]].map(([x, a]) => (floor ? [x, -0.055, -a] : [x, a, -0.15])));
        wall.push(`o ${name}`, `usemtl ${name}`, `f ${[1, 2, 3, 4].map(i => `${at + i}//${n.length}`).join(' ')}`);
    }
    return ['mtllib lens.mtl', ...v.map(p => `v ${p.join(' ')}`), ...n.map(p => `vn ${p.join(' ')}`), 'o ball', 'usemtl glass', ...f, ...wall].join('\n');
}

export const lensMtl = 'newmtl glass\nKd 1 1 1\nnewmtl red\nKd 0.8 0.02 0.02\nnewmtl blue\nKd 0.02 0.02 0.8\n';

/** .bip (text, metres): two plates 1 m wide, 5 m apart, red metal, and a camera; source: their geometry only in that .fbx */
export const bipPlates = (source = null) => `//---vendor:dal:012---
load {
 meter_scale 1
}
camera "Front" {
 position 3 0 10
 direction 0 0 -1
 up 0 1 0
 fov 45
}
#define shader 1 lux_metal_coated {
 "metalness" 1,
 "color" 1 0 0,
 "roughness" 0.25,
}
#define material "Red" {
 id 13
 surface 1
}
#define object "Plate" {
 id 7
${source ? '' : ` geometry "triangles" {
  "vertices" [ 0 0 0, 1 0 0, 0 1 0, 1 1 0 ],
  "triangles" [ 0 1 2, 1 3 2 ],
  "normals" [ 0 0 1 ],
  "triangles_norm" [ 0 0 0 0 0 0 ],
 }
`}}
group "Pair" {
${source ? ` attribute "source file" "${source}"\n` : ''} object "Left" {
  instance 7
  material 13
 }
 object "Right" {
  instance 7
  material 13
  transform 1 0 0 0 0 1 0 0 0 0 1 0 5 0 0 1
 }
}
`;
