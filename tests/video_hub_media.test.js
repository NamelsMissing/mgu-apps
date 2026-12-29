'use strict';
// Issue #29 (test by DieterGoebel1, adapted): playback stops when the driver picks the radio or USB, MODE pressed
// twice goes on with the last video where it was (after a restart, on the HUD only), and nothing starts by itself.
const assert = require('assert');
const path = require('path');
const Module = require('module');
const base = path.resolve(__dirname,'../apps/mgu_video_hub');
let spec, video, mirror, route, housekeeping;
const fs = require('fs');
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(),'hub-'));
process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));
let visible=false;
const library=[{id:'USB:/film.mp4',path:'/film.mp4',source:'USB',name:'film.mp4',size:50}];
const events = {}, recorded = [], options = {modeShortcut:true, audio:'car'};
const mocks = {
    './kit/mgu':{run(x){spec=x;}},
    './audio_eq':{}, './kit/gauges':{}, './kit/canvas':{},
    './video_bridge':{sweepStale:()=>0,VideoBridge:class {
        constructor(){video=this;this.generation=0;this.stops=0;this.ffmpeg=true;}
        start(source,position){this.source=source;this.position=position;this.playing=true;this.audioOnly=false;this.generation++;}
        stop(){this.stops++;this.generation++;this.ended=this.playing=this.audioOnly=this.resolving=false;}
    }},
    './screen_mirror':{ScreenMirror:class {
        constructor(){mirror=this;}
        prepareHud(){return this.ready;}
        setActive(v){this.active=v;} close(){} configure(){} tick(){}
    }},
    './car_route':{AudioRoute:class {
        constructor(){route=this;this.info={};this.advertised=null;}
        async release(){this.owner=null;}
        async links(){return [];}
    }},
    './media':{scan:()=>library},
    './links':{LinkStore:class {}},
    './picture':{Picture:class {set(){}}},
    './uplink':{StoreUplink:class {start(){} stop(){}}},
    './companion':{Companion:class {start(){} stop(){}}},
    './ui':{makeUi:()=>({}),clock:String,megabytes:String,PAGE:{LIBRARY:0,PLAYER:1}},
    './diagnostics':{Diagnostics:class {add(...args){recorded.push(args);} flush(){}}},
};
const load=Module._load;
Module._load=function(name,parent){
    if (parent && parent.filename===path.join(base,'main.js') && mocks[name]) return mocks[name];
    return load.apply(this,arguments);
};
require(path.join(base,'main.js'));
Module._load=load;
const ctx={
    signals:{watch(i,id,h){Object.assign(events,h);return Promise.resolve({});}},
    settings:{get:k=>options[k],onChange(){}},log:{warn(){},info(){}},dataDir:dir,
    display:{gpu:{ready:true,native:true,info:{video:true}},active:()=>visible},
    requestMain(){},
    ui:{onVisible(fn){events.visible=fn;},onFocus(){},onClick(){},isVisible:name=>visible && name==='MAIN'},
    loop(){},
};
async function run(){
    const timer=global.setInterval;
    global.setInterval=fn=>{housekeeping=fn;return {};};
    await spec.start(ctx);
    assert(!video, 'cold start must not start the player');
    events.visible('MAIN',true);
    global.setInterval=timer;
    const radio={sourceId:'r',playerType:1};
    const stick={sourceId:'u',playerType:8,instanceId:'ExternalDeviceUsbFrontA'};
    events.statusCarSpeed2({speedVehicleCentreOfGravity:0});
    events.activeSourceId('r');
    events.sources([radio,stick]);
    events.visible('MAIN',false);
    video.audioOnly=video.playing=mirror.active=true;
    events.activeSourceId('r');
    events.sources([radio,stick]);
    assert.strictEqual(video.stops,0);
    options.audio='off';
    events.activeSourceId('u');
    events.activeSourceId('r');
    assert.strictEqual(video.stops,0,'no sound of our own: the car\'s source may change beside the picture');
    options.audio='car';
    events.activeSourceId('u');
    assert.strictEqual(video.stops,1);
    assert(!mirror.active);
    video.playing=true;
    events.activeSourceId('r');
    assert.strictEqual(video.stops,2);
    video.resolving=true;
    events.menu({selectedEntryId:1,menuEntries:[{id:1,iconKind:5},{id:2,iconKind:12}]});
    events.menu({selectedEntryId:2,sink:'REAR'});
    assert.strictEqual(video.stops,2);
    events.menu({selectedEntryId:2});
    assert.strictEqual(video.stops,3);
    video.playing=video.audioOnly=true;
    events.activeSourceId('unknown');
    events.menu({selectedEntryId:999});
    route.shared=true;route.info.state='Connected';route.owner={id:1};
    housekeeping();
    await new Promise(resolve=>setImmediate(resolve));
    assert.strictEqual(video.stops,4);
    function double(){
        for(const v of [0,1,0,1,0]) events.statusSpecialFunctionButton({operationPushButtonSpecialFunction:v});
    }
    video.start({type:'local',id:library[0].id},84.75);
    events.activeSourceId('u');
    assert(!video.playing);
    const store=require(path.join(base,'resume'))(dir,ctx.log);
    assert.equal(store.read().seconds,84.75);
    // Cold boot: no autoplay. Wait for MAIN and renderer after the explicit request.
    global.setInterval=fn=>{housekeeping=fn;return {};};
    await spec.start(ctx);
    events.statusCarSpeed2({speedVehicleCentreOfGravity:0});
    double();
    assert(!video.playing);
    visible=true;
    events.visible('MAIN',true);
    global.setInterval=timer;
    ctx.display.gpu.ready=false;
    housekeeping();
    assert(!video.playing);
    ctx.display.gpu.ready=true;
    housekeeping();
    assert(video.playing);
    assert.equal(video.position,84.75);
    assert.equal(video.source.path,'/film.mp4');
    events.sources([radio,stick]);
    events.activeSourceId('u');
    video.position=91.25;
    events.activeSourceId('r');
    assert(!video.playing);
    double(); housekeeping();
    assert(video.playing);
    assert.equal(video.position,91.25);
    events.activeSourceId('u');
    // No MAIN event or GPU. MODE must boot the player on the HUD without an HMI request.
    visible=false;
    ctx.display.gpu.ready=false;
    options.mirror='hud';
    let requests=0;
    ctx.requestMain=()=>{requests++;};
    global.setInterval=fn=>{housekeeping=fn;return {};};
    const oldVideo=video;
    await spec.start(ctx);
    events.statusCarSpeed2({speedVehicleCentreOfGravity:0});
    double();
    global.setInterval=timer;
    assert.notStrictEqual(oldVideo,video);
    housekeeping();
    assert(!video.playing);
    mirror.ready=true;
    housekeeping();
    assert(video.playing && mirror.active);
    assert.equal(video.position,91.25);
    assert.equal(requests,0);
    events.sources([radio,stick]);
    events.activeSourceId('u');
    video.position=123;
    events.activeSourceId('r');
    assert(!video.playing && !mirror.active);
    double(); housekeeping();
    assert(video.playing && mirror.active);
    assert.equal(video.position,123);
    events.activeSourceId('u');
    mirror.ready=false;
    double(); housekeeping();
    events.statusCarSpeed2({speedVehicleCentreOfGravity:1024});
    mirror.ready=true;
    events.statusCarSpeed2({speedVehicleCentreOfGravity:0});
    housekeeping();
    assert(!video.playing && !mirror.active);
    console.log('PASS: hidden HUD cold start, radio stop, repeat resume, cancel on motion');
    library.length=0;
    double(); housekeeping();
    assert(!video.playing);
    console.log('PASS: MODE resume after USB, cold boot, renderer delay, radio and missing file');
    const {AudioRoute} = require(path.join(base,'car_route'));
    const r = new AudioRoute({});
    r.owner={id:1,source:10,sink:20,established:true,radioBefore:[2]};
    r.radioSources=[11];
    const radioLink = {sourceID:11,sinkID:20,connectionState:2,mainConnectionID:2};
    assert(!r.radioReturned([radioLink]));
    assert(!r.radioReturned([{...radioLink,sinkID:21}]));
    assert(r.radioReturned([radioLink]));
    assert(!r.radioReturned([radioLink]));
    assert(!r.radioReturned([{...radioLink,sourceID:12}]));
    console.log('PASS: background USB, radio, menu, same-source audio return');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
