'use strict';
// Original 6WB-inspired dial artwork for the *parked* renderer experiment.
// Two small pre-rendered RGBA faces plus two independent GPU needle effects.
// No full-panel shader, no stock takeover, no synthetic driving values.
const SIZE = 256;
const DRAW_SIZE = 320;
const POSITIONS = [
    { key: 'speed', x: 88, y: 190, max: 260, unit: 'km/h' },
    { key: 'rpm', x: 1512, y: 190, max: 5000, unit: 'x1000 rpm' }
];
const NEEDLE_FS = `#version 100
precision mediump float;
varying vec2 v_uv;
uniform float u_fraction;
uniform vec4 u_color;
void main() {
    vec2 p = v_uv - vec2(0.5);
    float a = radians(-145.0 + 290.0 * clamp(u_fraction,0.0,1.0));
    vec2 axis = vec2(sin(a), -cos(a));
    float along = dot(p, axis);
    float side = abs(p.x*axis.y - p.y*axis.x);
    float needle = (1.0-smoothstep(0.005,0.009,side)) *
        smoothstep(-0.035,-0.02,along) * (1.0-smoothstep(0.32,0.34,along));
    float cap = 1.0-smoothstep(0.023,0.029,length(p));
    gl_FragColor = vec4(mix(u_color.rgb,vec3(0.93),cap),max(needle,cap));
}`;

/** 0.9.0: rev-counter scale for this engine ({max} from rpm_scale.js); the 6WB default stays 5000. */
function positionsFor(rpm) {
    return POSITIONS.map((p) => p.key === 'rpm' && rpm && rpm.max > 0 ? Object.assign({}, p, { max: rpm.max }) : p);
}
function face(pos, accent, theme, Canvas) {
    const cv = new Canvas(SIZE, SIZE).clear([0,0,0,0]);
    paintFace(cv, pos, accent, theme);
    return Buffer.from(cv.d);
}
/** 6WB face in texture units (SIZE) on any vector surface (Canvas or Recorder). */
function paintFace(cv, pos, accent, theme) {
    const c = SIZE/2, r = 123;
    const white = '#edf2f7', dim = '#9ba8b4';
    const bg = theme === 'sport' ? '#180d13' : theme === 'eco' ? '#081824' : '#10161e';
    const track = theme === 'sport' ? '#55242b' : theme === 'eco' ? '#214763' : '#3a4652';
    cv.circle(c,c,r,bg);
    cv.arc(c,c,119,122,-145,145,track);
    cv.arc(c,c,116,118,-145,145,accent);
    cv.arc(c,c,84,85,-145,145,'#34414d');
    const steps = pos.key === 'speed' ? 26 : Math.round(pos.max / 200);   // 200 rpm minor, 1000 rpm major
    for(let i=0;i<=steps;i++) {
        const value = pos.max*i/steps;
        const major = pos.key === 'speed' ? i%4===0 || i===steps : i%5===0;
        const angle = (-145+290*i/steps)*Math.PI/180;
        const sx = Math.sin(angle), sy = -Math.cos(angle);
        const inner=major?101:108;
        cv.line(c+sx*inner,c+sy*inner,c+sx*113,c+sy*113,major?2:1,major?white:dim);
        if(major) {
            const label=pos.key==='speed'?String(Math.round(value)):String(Math.round(value/1000));
            cv.text(label,c+sx*91,c+sy*91+5,15,white,{align:'center',font:'num',literal:true});
        }
    }
    cv.text(pos.unit,c,192,17,dim,{align:'center',literal:true});
}

function fraction(pos,data) {
    const v=data[pos.key];
    if(typeof v!=='number'||!Number.isFinite(v)||v<0) throw Error('Invalid real '+pos.key);
    return Math.max(0,Math.min(1,v/pos.max));
}

// Track each allocated ref immediately so a partial construction is released.
// Pixel upload is once per face; only scalar needle uniforms are updated.
function buildDials(cr,target,data,options,accent,accentHex,track,CanvasOverride,motion) {
    const Canvas=CanvasOverride || require('./kit/canvas').Canvas;
    const needles=[];
    const cover=options.coverOriginal!==false;
    const backdrop=cover?require('./layout_panels.js').buildBackdrop(cr,target,options,accent,track):0;
    positionsFor(options.rpm).forEach((pos,i)=>{
        const theme=require('./cluster_colors.js').sixwbThemeOf(options);
        const pixels=face(pos,accentHex,theme,Canvas);
        const common={target,klass:'overlay',contend:false,guide_hold:false,
            visible:false,x:pos.x,y:pos.y,w:DRAW_SIZE,h:DRAW_SIZE};
        const faceRef=cr.image(Object.assign({},common,{z:1+i*3+1,iw:SIZE,ih:SIZE,sampling:'bilinear'}));
        if(!faceRef) throw Error('6WB '+pos.key+' face refused');
        track(faceRef);
        if(!cr.pixels(faceRef,null,pixels)) throw Error('6WB '+pos.key+' pixels refused');
        const needleRef=cr.effect(Object.assign({},common,{z:1+i*3+2,fs:NEEDLE_FS}));
        if(!needleRef) throw Error('6WB '+pos.key+' needle refused');
        track(needleRef);
        const v=fraction(pos,data);
        cr.uniform(needleRef,'u_fraction',[v]);
        cr.uniform(needleRef,'u_color',accent);
        if(motion) motion.add(needleRef,v);
        needles.push({ref:needleRef,face:faceRef,pos,last:v,theme,color:accentHex,motion:motion||null,Canvas,plate:i===0?backdrop:0});
    });
    return needles;
}
function updateDials(cr,needles,data) {
    needles.forEach(n=>{
        const v=fraction(n.pos,data);
        if(Math.abs(v-n.last)>0.0001){
            if(n.motion) n.motion.setTarget(n.ref,v);
            else cr.uniform(n.ref,'u_fraction',[v]);
            n.last=v;
        }
    });
}
/** Driving-mode colours (0.7.0): repaint faces and needles in place. */
function recolorDials(cr,needles,accent,accentHex,theme) {
    needles.forEach(n=>{
        if(n.color===accentHex&&n.theme===theme) return;
        if(n.face&&!cr.pixels(n.face,null,face(n.pos,accentHex,theme,n.Canvas))) throw Error('6WB face update refused');
        cr.uniform(n.ref,'u_color',accent);
        // 0.9.0: the backdrop's light edge follows the colour as on the other layouts.
        if(n.plate) cr.uniform(n.plate,'u_accent',require('./layout_panels.js').edgeColor(accent));
        n.color=accentHex; n.theme=theme;
    });
}
module.exports={positionsFor,paintFace,buildDials,updateDials,recolorDials,POSITIONS,SIZE,DRAW_SIZE,NEEDLE_FS,face};
