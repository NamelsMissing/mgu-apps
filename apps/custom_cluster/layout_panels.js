'use strict';
/*
 * Bounded side-instrument artwork for stationary tests. These are original
 * recreations, not BMW resources or native KOMBI palette edits.
 *
 * 0.7.0: dials drawn 384 px (was 320) from 320 px textures (was 256) so
 * they fill the side area like the OEM instruments and stay sharp; artwork is
 * still designed in 256 "design units" (U) and scaled when painted. The
 * progress band moves smoothly (gauge_motion.js) and sweeps at start-up; the
 * cover plate carries an accent light edge that frames the map window.
 *
 * Per side:
 *   1. optional opaque cover plate over the original BMW dial area
 *      (x 8..412 / 1508..1912, y 48..596; centre map aperture and bottom
 *      strip stay free),
 *   2. one static 256-square face texture,
 *   3. one small changing readout texture (value, unit, gear or temperatures),
 *   4. one GPU progress effect lighting the scale up to the live value
 *      (not for Minimal).
 * At most eight layers in total. Only changed values are uploaded.
 */
const U=256, SIZE=320, DRAW=384, READ_W=200, READ_H=120, READ_S=READ_W/160;
// Inside the scale contour, above its start (design y 78..160, x 60..196).
const READ_BOX={dx:90,dy:118,w:204,h:122};
// Centred in the cover plates (x 8..412 / 1508..1912, y 48..596).
const SIDES=[{key:'speed',x:18,y:130,max:260,unit:'km/h'},
    {key:'rpm',x:1518,y:130,max:6000,red:4500,unit:'1/min x1000'}];
/** 0.9.0: the sides with the rev-counter scale for this engine ({max, red} from rpm_scale.js). */
function sidesFor(rpm){
    return SIDES.map(s=>s.key==='rpm'&&rpm&&rpm.max>0?Object.assign({},s,{max:rpm.max,red:rpm.red||Math.round(rpm.max*0.75)}):s);
}
/** Draw on a canvas in design units (U) while it is SIZE pixels large. */
// Works on a pixel Canvas and on the HMI Recorder alike (only vector calls),
// so the centre-screen page draws the same artwork without pixel images.
function scaled(cv,k,ox,oy){
    ox=ox||0; oy=oy||0;
    return {d:cv.d,labels:cv.labels,
        circle:(x,y,r,c)=>cv.circle(ox+x*k,oy+y*k,r*k,c),
        arc:(x,y,r0,r1,a0,a1,c,o)=>cv.arc(ox+x*k,oy+y*k,r0*k,r1*k,a0,a1,c,o),
        line:(xa,ya,xb,yb,w,c)=>cv.line(ox+xa*k,oy+ya*k,ox+xb*k,oy+yb*k,w*k,c),
        fillRect:(x,y,w,h,c)=>cv.fillRect(ox+x*k,oy+y*k,w*k,h*k,c),
        text:(t,x,y,z,c,o)=>cv.text(t,ox+x*k,oy+y*k,z*k,c,o)};
}
// Cover plates: as large as possible without entering the nominal centre
// map aperture (x 416..1504), the top telltale row (y < 48) or the bottom
// strip (y >= 600). The real OEM telltale positions remain unverified.
const COVERS=[{x:8,y:48,w:404,h:548,inner:'right'},{x:1508,y:48,w:404,h:548,inner:'left'}];
const COVER_RGB=[0.039,0.063,0.094];
const NAMES={cockpit:'LIVE COCKPIT',oem:'G21 RECREATION',g80:'G80 INSPIRED',sport:'M SPORT',classic:'CLASSIC',minimal:'MINIMAL'};
const DOT_FS=`#version 100
precision mediump float;
varying vec2 v_uv;
uniform vec4 u_color;
void main(){
  float a=1.0-smoothstep(0.36,0.48,length(v_uv-vec2(0.5)));
  gl_FragColor=vec4(u_color.rgb,a);
}`;
// 0.8.1: one black backdrop over the whole KOMBI instead of two side plates.
// On the car (03.12.2026) BMW's SPORT view draws its speed/RPM scales at the
// top centre and the digital speed beside the map: the side plates left them
// visible. The backdrop ends at y 600, above BMW's bottom strip (speed limit
// sign, range, time, gear, Check Control line). Warning lights are drawn by
// the KOMBI above the panel slot (seen on the photos: (P) and the light
// symbols stayed on top). Optional centre window for Waze / BMW map, kept
// clear of BMW's own digital speed (x < 720) and its top scales (y < 110).
const BACKDROP={x:0,y:0,w:1920,h:600};
const MAP_WINDOW={x:740,y:110,w:440,h:476,r:40};
function backdropShader(){
    const c=[(MAP_WINDOW.x+MAP_WINDOW.w/2)/100,(MAP_WINDOW.y+MAP_WINDOW.h/2)/100];
    const hs=[MAP_WINDOW.w/200-MAP_WINDOW.r/100,MAP_WINDOW.h/200-MAP_WINDOW.r/100];
    return `#version 100
precision mediump float;
varying vec2 v_uv;
uniform vec4 u_color;
uniform vec4 u_accent;
uniform float u_window;
void main(){
  vec2 p=v_uv*vec2(${glsl(BACKDROP.w/100)},${glsl(BACKDROP.h/100)});
  vec2 q=abs(p-vec2(${glsl(c[0])},${glsl(c[1])}))-vec2(${glsl(hs[0])},${glsl(hs[1])});
  float d=length(max(q,0.0))+min(max(q.x,q.y),0.0)-${glsl(MAP_WINDOW.r/100)};
  float hole=(1.0-smoothstep(-0.08,0.0,d))*u_window;
  float ring=u_window*u_accent.a*exp(-abs(d)*14.0);
  vec3 col=mix(u_color.rgb,u_accent.rgb,clamp(ring,0.0,1.0));
  gl_FragColor=vec4(col,max(u_color.a*(1.0-hole),clamp(ring,0.0,1.0)*0.85));
}`;
}
// Opaque plate with rounded corners (until 0.8.0; kept for the 6WB preview). The edge facing the map fades out over
// 28 px so the map window is not framed by a hard black line.
// All shader maths stays in normalised units: KOMBI GPUs may implement
// mediump as fp16, where squared pixel distances would overflow.
// u_accent (optional, alpha 0 = off) adds a soft light edge on the side
// facing the map, so Waze / the BMW map / lyrics sit in a framed window.
function coverShader(inner){
    const fade=inner==='right'?'1.0-smoothstep(3.76,4.04,p.x)':'smoothstep(0.0,0.28,p.x)';
    const edge=inner==='right'?'3.86':'0.18';
    return `#version 100
precision mediump float;
varying vec2 v_uv;
uniform vec4 u_color;
uniform vec4 u_accent;
void main(){
  vec2 p=v_uv*vec2(4.04,5.48);
  vec2 q=abs(p-vec2(2.02,2.74))-vec2(1.76,2.48);
  float d=length(max(q,0.0))-0.26;
  float a=(1.0-smoothstep(-0.02,0.0,d))*(${fade});
  float shade=0.82+0.18*(1.0-v_uv.y);
  float lit=u_accent.a*exp(-abs(p.x-${edge})*22.0)*smoothstep(0.35,1.3,p.y)*(1.0-smoothstep(4.2,5.15,p.y));
  vec3 c=mix(u_color.rgb*shade,u_accent.rgb,clamp(lit,0.0,1.0));
  gl_FragColor=vec4(c,max(a*u_color.a,clamp(lit,0.0,1.0)*0.9));
}`;
}
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const valid=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const valueOf=(side,data)=>valid(data[side.key])?data[side.key]:null;
const radial=(f,r)=>{const a=(-145+290*f)*Math.PI/180;r=r||98;return [128+Math.sin(a)*r,128-Math.cos(a)*r];};
// Live Cockpit (0.8.0, after the owner's reference video): the G2x angular
// dial outline, open towards the map. Control points (speed side, design
// units), rounded by Chaikin and resampled to equal-length segments so the
// segment-index parameter of progressShader()/point() follows the arc length.
const COCKPIT_CTRL=[[150,226],[72,224],[36,198],[19,152],[19,108],[36,66],[82,38],[158,29],[242,29]];
function chaikin(ps,n){
    for(let k=0;k<n;k++){
        const out=[ps[0]];
        for(let i=0;i<ps.length-1;i++){const a=ps[i],b=ps[i+1];
            out.push([a[0]*.75+b[0]*.25,a[1]*.75+b[1]*.25],[a[0]*.25+b[0]*.75,a[1]*.25+b[1]*.75]);}
        out.push(ps[ps.length-1]); ps=out;
    }
    return ps;
}
function resample(ps,n){
    const len=[0];for(let i=1;i<ps.length;i++)len.push(len[i-1]+Math.hypot(ps[i][0]-ps[i-1][0],ps[i][1]-ps[i-1][1]));
    const L=len[len.length-1],out=[];let j=1;
    for(let k=0;k<=n;k++){const d=L*k/n;while(j<ps.length-1&&len[j]<d)j++;
        const t=(d-len[j-1])/((len[j]-len[j-1])||1);out.push([+(ps[j-1][0]+(ps[j][0]-ps[j-1][0])*t).toFixed(2),+(ps[j-1][1]+(ps[j][1]-ps[j-1][1])*t).toFixed(2)]);}
    return out;
}
const PATHS={
 cockpit:resample(chaikin(COCKPIT_CTRL,3),24),
 oem:[[182,220],[91,202],[42,161],[28,105],[67,55],[132,23],[225,13]],
 g80:[[182,218],[87,211],[37,149],[28,74],[84,29],[205,29]],
 sport:[[28,68],[228,68]]
};
// Progress band geometry (texture pixels) per layout.
const BAND={cockpit:3.2,oem:4.2,g80:5.6,sport:8.5,classic:2.6};
const CLASSIC_STEPS=24;
function mirror(p,side){return side.key==='rpm'?[U-p[0],p[1]]:p.slice();}
function path(layout,side){
    if(layout==='classic'){
        const ps=[];for(let i=0;i<=CLASSIC_STEPS;i++)ps.push(radial(i/CLASSIC_STEPS,113.5));
        return ps;
    }
    return PATHS[layout]?PATHS[layout].map(p=>mirror(p,side)):null;
}
function point(layout,side,f) {
    f=clamp(f,0,1);
    if(layout==='classic') return radial(f);
    const ps=PATHS[layout];
    if(!ps)return null;
    const t=f*(ps.length-1),i=Math.min(ps.length-2,Math.floor(t)),a=ps[i],b=ps[i+1],k=t-i;
    return mirror([a[0]+(b[0]-a[0])*k,a[1]+(b[1]-a[1])*k],side);
}
function label(side,n){return side.key==='speed'?String(Math.round(n)):String(Math.round(n/1000));}
function ticks(layout,side){
    if(layout==='cockpit'){const st=side.key==='rpm'?1000:20,a=[];for(let v=0;v<=side.max;v+=st)a.push(v);return a;}
    if(side.key==='rpm'){const a=[];for(let v=0;v<=side.max;v+=1000)a.push(v);return a;}
    if(layout==='oem')return [0,20,40,60,100,140,200,260];
    return [0,40,80,120,160,200,240,260];
}
// Approximate positions of the G21 labels as seen on the supplied photo.
// Piecewise interpolation keeps the marker consistent with our own labels.
function fraction(layout,side,v){
    if(layout!=='oem'||side.key!=='speed')return clamp(v/side.max,0,1);
    const a=ticks(layout,side);
    v=clamp(v,0,side.max);
    let i=0;while(i<a.length-2&&v>a[i+1])i++;
    return (i+(v-a[i])/(a[i+1]-a[i]))/(a.length-1);
}
const glsl=n=>{const s=(Math.round(n*100000)/100000).toString();return s.indexOf('.')<0&&s.indexOf('e')<0?s+'.0':s;};
// GPU progress: lights the scale path from 0 up to u_fraction. The path is
// parameterised by segment index, exactly like point(), so labels, preview
// and the KOMBI layer agree. A short white head marks the current value.
function progressShader(layout,side){
    const ps=path(layout,side);
    if(!ps)return null;
    const n=ps.length-1, w=BAND[layout]||4;
    const calls=[];
    for(let i=0;i<n;i++)
        calls.push('  seg(p,vec2('+glsl(ps[i][0]/U)+','+glsl(ps[i][1]/U)+'),vec2('+
            glsl(ps[i+1][0]/U)+','+glsl(ps[i+1][1]/U)+'),'+glsl(i)+');');
    return `#version 100
precision mediump float;
varying vec2 v_uv;
uniform float u_fraction;
uniform vec4 u_color;
float bestD;
float bestT;
void seg(vec2 p,vec2 a,vec2 b,float i){
  vec2 ab=b-a;
  float k=clamp(dot(p-a,ab)/dot(ab,ab),0.0,1.0);
  float d=length(p-(a+ab*k));
  if(d<bestD){bestD=d;bestT=(i+k)/${glsl(n)};}
}
void main(){
  vec2 p=v_uv;
  bestD=99.0;
  bestT=0.0;
${calls.join('\n')}
  float band=1.0-smoothstep(${glsl((w-1)/U)},${glsl((w+0.8)/U)},bestD);
  float f=clamp(u_fraction,0.0,1.0);
  float lit=step(bestT,f)*step(0.002,f);
  float head=lit*(1.0-smoothstep(0.0,0.035,f-bestT));
  gl_FragColor=vec4(mix(u_color.rgb,vec3(0.97),head*0.85),band*lit*u_color.a);
}`;
}
function face(layout,side,accent,Canvas){
    if(!NAMES[layout])throw Error('Unsupported layout '+layout);
    const out=new Canvas(SIZE,SIZE).clear([0,0,0,0]);
    paintFace(scaled(out,SIZE/U),layout,side,accent);
    return out;
}
/** Face artwork in design units (256) on any surface (see scaled()). */
function paintFace(cv,layout,side,accent){
    const white='#e7edf5',dim='#8696a7',bg=layout==='classic'?'#141510':'#0a1018';
    const track='#2b3846',trackHi='#3c4b5c';
    if(layout==='classic'){
        cv.circle(128,128,122,bg);
        cv.arc(128,128,117,121,-145,145,'#49505a');
        // Unlit scale track; the live progress effect lights it in accent.
        cv.arc(128,128,112,115,-145,145,track);
        cv.arc(128,128,76,78,-145,145,'#343b42');
        for(let i=0;i<=26;i++){
            const a=(-145+290*i/26)*Math.PI/180;
            const major=i%Math.round(side.key==='speed'?4:26/6)===0||i===26;
            const x=Math.sin(a),y=-Math.cos(a);
            cv.line(128+x*(major?98:105),128+y*(major?98:105),128+x*110,128+y*110,major?2:1,major?accent:dim);
        }
        ticks(layout,side).forEach(v=>{
            const a=(-145+290*fraction(layout,side,v))*Math.PI/180;
            cv.text(label(side,v),128+Math.sin(a)*83,128-Math.cos(a)*83+4,14,white,{align:'center',literal:true});
        });
    }else if(layout==='cockpit'){
        paintCockpit(cv,side,accent);
    }else if(layout==='oem'||layout==='g80'){
        cv.fillRect(6,6,244,236,bg);
        const ps=PATHS[layout].map(p=>mirror(p,side));
        for(let i=1;i<ps.length;i++){
            const a=ps[i-1],b=ps[i];
            cv.line(a[0],a[1],b[0],b[1],layout==='oem'?12:17,'#1c2631');
            cv.line(a[0],a[1],b[0],b[1],layout==='oem'?7:10,track);
            cv.line(a[0],a[1]-5,b[0],b[1]-5,1.5,white);
        }
        // Minor graduation between the labelled values (G21 shows a finer
        // scale than its labels). Approximate, never an exact OEM geometry.
        const n=layout==='oem'?(ps.length-1)*4:(ps.length-1)*3;
        for(let i=0;i<=n;i++){
            const p=point(layout,side,i/n);
            cv.line(p[0],p[1]-9,p[0],p[1]-6,1,trackHi);
        }
        // Ticks and labels point towards the dial centre, so labels never
        // sit on the lit progress band, whatever the contour direction.
        const c=mirror([140,128],side);
        ticks(layout,side).forEach(v=>{
            const p=point(layout,side,fraction(layout,side,v));
            const dx=c[0]-p[0],dy=c[1]-p[1],len=Math.hypot(dx,dy)||1,nx=dx/len,ny=dy/len;
            cv.line(p[0]+nx*6,p[1]+ny*6,p[0]+nx*13,p[1]+ny*13,1.8,white);
            cv.text(label(side,v),clamp(p[0]+nx*25,16,240),clamp(p[1]+ny*25+5,18,232),14,white,{align:'center',literal:true});
        });
        // Red zone of the rev counter (diesel from 4500, petrol from 6500 rpm: rpm_scale.js).
        if(side.key==='rpm'){
            const m=24,r0=clamp((side.red||side.max*0.75)/side.max,0,1),span=1-r0;
            for(let i=0;i<m;i++){
                const a=point(layout,side,r0+span*i/m),b=point(layout,side,r0+span*(i+1)/m);
                cv.line(a[0],a[1]+6,b[0],b[1]+6,2,'#c8332b');
            }
        }
    }else if(layout==='sport'){
        cv.fillRect(10,30,236,204,bg);
        for(let i=0;i<12;i++)cv.fillRect(28+i*17,61,13,16,i%3===0?trackHi:track);
        // Readout occupies tex y 78..160; label and rule sit below it.
        cv.line(28,172,228,172,2,accent);
        cv.text(side.key==='rpm'?'RPM':'SPEED',128,198,20,white,{align:'center',literal:true});
    }else{
        cv.fillRect(15,58,226,150,bg);
        cv.line(28,68,228,68,3,accent);
        cv.text(side.key==='rpm'?'ENGINE':'SPEED',128,190,19,dim,{align:'center',literal:true});
    }
}
// Secondary live line: selector/gear on the speed side, oil and coolant
// temperature on the rev-counter side. Missing values are shown as '--'.
// data.gearMode (setting gearDisplay): 'selector' = D only, 'gear' = D1..D10 when the car
// reports the engaged gear (default), 'gear_estimate' = also the gear estimated from rpm/speed.
function gearText(data){
    const s=data.stage;
    if(s==='P'||s==='R'||s==='N')return s;
    if(s==='D'){
        const mode=data.gearMode||'gear',g=data.gear;
        if(mode==='selector'||!(typeof g==='number'&&g>=1&&g<=10))return 'D';
        return !data.gearGuessed||mode==='gear_estimate'?'D'+g:'D';
    }
    return '--';
}
function tempText(v){return typeof v==='number'&&Number.isFinite(v)&&v>-50&&v<200?String(Math.round(v))+'°':'--';}
function infoText(side,data){
    return side.key==='speed'?gearText(data):'OIL '+tempText(data.oil)+'  H2O '+tempText(data.coolant);
}
function readout(side,data,accent,Canvas,layout){
    // Transparent background: the face behind is already dark, and labels
    // near the readout (Classic 120/3) are not cut by an opaque box.
    const out=new Canvas(READ_W,READ_H).clear([0,0,0,0]);
    paintReadout(scaled(out,READ_S),side,data,accent,layout);
    return out;
}
/** Readout in design units (160 x 96) on any surface. */
/** Live Cockpit dial: one colour, neon glow, like the reference video. */
function paintCockpit(cv,side,accent){
    const ps=PATHS.cockpit.map(p=>mirror(p,side));
    const glow=[[11,'38'],[6,'70'],[2.6,'ff']];
    glow.forEach(([w,a])=>{for(let i=1;i<ps.length;i++)cv.line(ps[i-1][0],ps[i-1][1],ps[i][0],ps[i][1],w,accent+a);});
    const c=mirror([132,126],side),minor=side.key==='rpm'?500:10;
    for(let v=0;v<=side.max+0.1;v+=minor){
        const major=v%(side.key==='rpm'?1000:20)===0;
        const p=point('cockpit',side,fraction('cockpit',side,v));
        const dx=c[0]-p[0],dy=c[1]-p[1],l=Math.hypot(dx,dy)||1,nx=dx/l,ny=dy/l;
        cv.line(p[0]+nx*3,p[1]+ny*3,p[0]+nx*(major?11:7),p[1]+ny*(major?11:7),major?3.2:1.6,accent+(major?'ff':'b0'));
        if(major)cv.text(label(side,v),clamp(p[0]+nx*24,14,242),clamp(p[1]+ny*24+5,16,236),side.key==='rpm'?17:14,accent,
            {align:'center',font:'bold',literal:true});
    }
    // The long rule under the digital value (speed / gear), as in BMW's view.
    const a=mirror([34,152],side),b=mirror([200,152],side);
    cv.line(a[0],a[1],b[0],b[1],5,accent+'40');
    cv.line(a[0],a[1],b[0],b[1],2.2,accent);
}
function paintReadout(cv,side,data,accent,layout){
    const v=valueOf(side,data);
    if(layout==='cockpit'){
        // Design box 160 x 96 = texture x 60..196, y 79..160; the rule is at y 152 (box y 87).
        if(side.key==='speed'){
            const str=v===null?'--':String(Math.round(v));
            cv.text(str,128,76,52,accent,{align:'right',font:'num',literal:true});
            cv.text(side.unit,132,76,13,accent,{literal:true});
        }else{
            const g=gearText(data);
            cv.text(g,50,78,54,accent,{align:'center',font:'bold',literal:true});
            cv.text(v===null?'--':(v/1000).toFixed(1),150,76,15,accent+'c0',{align:'right',font:'num',literal:true});
        }
        return;
    }
    const str=v===null?'--':side.key==='speed'?String(Math.round(v)):(v/1000).toFixed(1);
    cv.text(str,80,38,34,'#f1f5fa',{align:'center',font:'num',literal:true});
    cv.text(side.unit,80,55,12,'#aab7c5',{align:'center',literal:true});
    const info=infoText(side,data);
    if(side.key==='speed')cv.text(info,80,82,22,info==='--'?'#6d7b89':accent,{align:'center',font:'bold',literal:true});
    else cv.text(info,80,79,14,'#d3dce6',{align:'center',literal:true});
    cv.fillRect(20,89,120,2,'#394651');
    if(v!==null)cv.fillRect(20,89,Math.round(120*clamp(v/side.max,0,1)),2,accent);
}
function valueKey(side,data){
    const v=valueOf(side,data);if(v===null)throw Error('Invalid live '+side.key);
    return [side.key==='speed'?Math.round(v):Math.round(v/100),Math.round(100*clamp(v/side.max,0,1)),
        infoText(side,data)].join(':');
}
function markerRect(layout,side,v){
    const p=point(layout,side,fraction(layout,side,v));
    return p?{x:side.x+Math.round(p[0]*DRAW/U)-6,
        y:side.y+Math.round(p[1]*DRAW/U)-6,w:12,h:12}:null;
}
// motion (optional GaugeMotion): the progress band then eases and sweeps
// instead of jumping; without it u_fraction is sent directly (as before).
function buildLayout(cr,target,data,options,accent,accentHex,track,CanvasOverride,motion){
    const Canvas=CanvasOverride||require('./kit/canvas').Canvas, layout=options.layout;
    if(!NAMES[layout])throw Error('Unsupported panel layout '+layout);
    const cover=options.coverOriginal!==false;
    const parts=[];
    const backdrop=cover?buildBackdrop(cr,target,options,accent,track):0;
    sidesFor(options.rpm).forEach((side,i)=>{
        const common={target,klass:'overlay',contend:false,guide_hold:false,visible:false};
        const z=1+i*4;
        const img=face(layout,side,accentHex,Canvas);
        const ref=cr.image(Object.assign({},common,{x:side.x,y:side.y,w:DRAW,h:DRAW,z:z+1,iw:SIZE,ih:SIZE,sampling:'bilinear'}));
        if(!ref)throw Error(layout+' face refused');track(ref);
        if(!cr.pixels(ref,null,Buffer.from(img.d)))throw Error(layout+' face pixels refused');
        const v=valueOf(side,data);if(v===null)throw Error('Invalid live '+side.key);
        let progress=0;
        const fs=progressShader(layout,side);
        if(fs){
            progress=cr.effect(Object.assign({},common,{x:side.x,y:side.y,w:DRAW,h:DRAW,z:z+2,fs}));
            if(!progress)throw Error(layout+' progress refused');
            track(progress);
            cr.uniform(progress,'u_color',bandColor(layout,accent));
            cr.uniform(progress,'u_fraction',[fraction(layout,side,v)]);
            if(motion)motion.add(progress,fraction(layout,side,v));
        }
        const read=cr.image(Object.assign({},common,{x:side.x+READ_BOX.dx,y:side.y+READ_BOX.dy,
            w:READ_BOX.w,h:READ_BOX.h,z:z+3,iw:READ_W,ih:READ_H,sampling:'bilinear'}));
        if(!read)throw Error(layout+' readout refused');track(read);
        if(!cr.pixels(read,null,Buffer.from(readout(side,data,accentHex,Canvas,layout).d)))throw Error(layout+' readout pixels refused');
        parts.push({side,layout,face:ref,plate:i===0?backdrop:0,read,progress,motion:motion||null,
            last:valueKey(side,data),lastValue:v,lastColor:accentHex,Canvas});
    });
    return parts;
}
function updateLayout(cr,parts,data,accent,accentHex){
    parts.forEach(p=>{
        const v=valueOf(p.side,data);if(v===null)throw Error('Invalid live '+p.side.key);
        const k=valueKey(p.side,data);
        const recolor=accentHex!==p.lastColor;
        if(k!==p.last||recolor){
            if(!cr.pixels(p.read,null,Buffer.from(readout(p.side,data,accentHex,p.Canvas,p.layout).d)))throw Error('readout update refused');
            p.last=k;
        }
        // Colour follows the driving mode (0.7.0): repaint face + edge in place.
        if(recolor&&p.face&&!cr.pixels(p.face,null,Buffer.from(face(p.layout,p.side,accentHex,p.Canvas).d)))
            throw Error('face update refused');
        if(recolor&&p.plate)cr.uniform(p.plate,'u_accent',edgeColor(accent));
        if(p.progress){
            if(v!==p.lastValue){
                if(p.motion)p.motion.setTarget(p.progress,fraction(p.layout,p.side,v));
                else cr.uniform(p.progress,'u_fraction',[fraction(p.layout,p.side,v)]);
            }
            if(recolor)cr.uniform(p.progress,'u_color',bandColor(p.layout,accent));
        }
        p.lastValue=v;p.lastColor=accentHex;
    });
}
// CPU version of the progress effect for the iDrive preview.
function drawProgress(cv,layout,side,f,x,y,scale,color){
    const ps=path(layout,side);
    if(!ps||!(f>0.002))return;
    const n=ps.length-1,t=clamp(f,0,1)*n,w=Math.max(2,(BAND[layout]||4)*2*scale);
    for(let i=0;i<n&&i<t;i++){
        const a=ps[i],b=ps[i+1],k=Math.min(1,t-i);
        const e=[a[0]+(b[0]-a[0])*k,a[1]+(b[1]-a[1])*k];
        cv.line(x+a[0]*scale,y+a[1]*scale,x+e[0]*scale,y+e[1]*scale,w,color);
    }
    const i=Math.min(n-1,Math.floor(t)),k=t-i,a=ps[i],b=ps[i+1];
    cv.circle(x+(a[0]+(b[0]-a[0])*k)*scale,y+(a[1]+(b[1]-a[1])*k)*scale,w*0.6,'#f4f7fa');
}
// Preview uses the same side artwork and readout, not an independent mockup.
let previewCache=null;
function drawLayoutPreview(cv,box,data,options,accentHex,CanvasOverride){
    const Canvas=CanvasOverride||require('./kit/canvas').Canvas;
    const size=Math.min(box.h-64,box.w*.28), cy=box.y+box.h*.53;
    cv.roundRect(box.x,box.y,box.w,box.h,16,'#0a1018');
    cv.text(NAMES[options.layout]+' / HMI PREVIEW',box.x+25,box.y+34,20,'#c0cbd6',{literal:true});
    const cacheKey=options.layout+'|'+accentHex;
    if(!previewCache||previewCache.key!==cacheKey||previewCache.Canvas!==Canvas)
        previewCache={key:cacheKey,Canvas,faces:SIDES.map(side=>face(options.layout,side,accentHex,Canvas))};
    SIDES.forEach((side,i)=>{
        const cx=box.x+box.w*(i===0?.20:.80),x=Math.round(cx-size/2),y=Math.round(cy-size/2);
        const f=previewCache.faces[i];
        cv.drawImage(f.d,SIZE,SIZE,x,y,size,size);
        const v=valueOf(side,data);
        if(v!==null)drawProgress(cv,options.layout,side,fraction(options.layout,side,v),x,y,size/U,accentHex);
        const r=readout(side,data,accentHex,Canvas);
        cv.drawImage(r.d,READ_W,READ_H,x+size*READ_BOX.dx/DRAW,y+size*READ_BOX.dy/DRAW,
            size*READ_BOX.w/DRAW,size*READ_BOX.h/DRAW);
    });
    const mx=box.x+box.w/2, mw=box.w*.25;
    cv.roundRect(mx-mw/2,cy-size*.40,mw,size*.80,8,'#12263a');
    cv.text('BMW / WAZE',mx,cy,22,'#dce7f0',{align:'center',literal:true});
    cv.text('MAP WINDOW',mx,cy+27,16,'#8cabc5',{align:'center',literal:true});
}
// Lit band colour: on Live Cockpit the outline itself is in the accent, so
// the band from 0 to the value is the accent lifted towards white.
function bandColor(layout,accent){
    if(layout!=='cockpit')return accent;
    return [0,1,2].map(i=>Math.round((accent[i]+(1-accent[i])*0.55)*1000)/1000).concat([accent[3]==null?1:accent[3]]);
}
function bandHex(layout,hex){
    if(layout!=='cockpit')return hex;
    const v=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255);
    return '#'+bandColor(layout,v.concat([1])).slice(0,3).map(x=>('0'+Math.round(x*255).toString(16)).slice(-2)).join('');
}
/** The black backdrop (one layer, z 0). Centre window open unless options.centreView==='closed'. */
function buildBackdrop(cr,target,options,accent,track){
    const ref=cr.effect({target,klass:'overlay',contend:false,guide_hold:false,visible:false,
        x:BACKDROP.x,y:BACKDROP.y,w:BACKDROP.w,h:BACKDROP.h,z:0,fs:backdropShader()});
    if(!ref)throw Error('backdrop refused');
    track(ref);
    cr.uniform(ref,'u_color',[0,0,0,1]);
    cr.uniform(ref,'u_accent',edgeColor(accent));
    // 'closed' and 'animation' (0.9.0: a GIF in the centre) keep BMW's centre covered.
    cr.uniform(ref,'u_window',[options.centreView==='closed'||options.centreView==='animation'?0:1]);
    return ref;
}
// Accent light edge: the instrument colour, dimmed so it frames, not glares.
function edgeColor(accent){const a=accent||[0,0,0,0];return [a[0],a[1],a[2],0.55];}
/** Dial contours in panel pixels, for the start-up intro to draw in. */
function outlines(layout){
    const base=layout==='classic'||layout==='sixwb'?'classic':'oem';
    return SIDES.map(side=>path(base,side).map(p=>[side.x+p[0]*DRAW/U,side.y+p[1]*DRAW/U]));
}
module.exports={sidesFor,BACKDROP,MAP_WINDOW,backdropShader,buildBackdrop,bandColor,bandHex,paintFace,paintReadout,scaled,buildLayout,outlines,edgeColor,U,updateLayout,drawLayoutPreview,drawProgress,face,readout,point,path,markerRect,
    progressShader,coverShader,infoText,gearText,NAMES,SIDES,COVERS,SIZE,DRAW,READ_W,READ_H,ticks,fraction,DOT_FS};
