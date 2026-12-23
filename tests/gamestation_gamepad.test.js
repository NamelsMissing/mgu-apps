'use strict';

// Xbox / PlayStation controllers paired with the phone: Gamepad API "standard" layout -> GameStation keys.
const assert = require('assert');
const {padKeys, padAxes} = require('../apps/mgu_gamestation/gamepad_map');
const html = require('../apps/mgu_gamestation/phone_page');

const pad = (pressed, axes) => ({buttons: Array.from({length: 17}, (_, i) => ({pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0})),
    axes: axes || [0, 0, 0, 0]});
const keys = (kind, pressed, axes) => { const p = pad(pressed, axes); return Object.keys(padKeys(kind, p.buttons, p.axes)).sort(); };

// Positional faces: bottom, right, left, top.
assert.deepStrictEqual(keys('gba', [0]), ['b'], 'Xbox A / Cross (bottom) is B on Nintendo systems');
assert.deepStrictEqual(keys('gba', [1]), ['a'], 'Xbox B / Circle (right) is A');
assert.deepStrictEqual(keys('nds', [2, 3]), ['x', 'y']);
assert.deepStrictEqual(keys('ps1', [0, 1, 2, 3]), ['a', 'b', 'x', 'y']);
assert.deepStrictEqual(keys('ps1', [0]), ['a'], 'Cross is GameStation a (PlayStation Cross) on PS1');
assert.deepStrictEqual(keys('genesis', [2, 0, 1]), ['a', 'b', 'c'], 'Mega Drive A B C left to right');
assert.deepStrictEqual([0, 1, 2, 3].map(i => keys('neogeo', [i])[0]), ['a', 'b', 'c', 'x'], 'Neo Geo A B C D as RetroArch lays them out');
assert.deepStrictEqual(keys('megacd', [2, 0, 1]), ['a', 'b', 'c'], 'Mega-CD like the Mega Drive');
assert.deepStrictEqual(keys('a800', [0]), ['a'], 'Atari fire on the bottom button');
assert.deepStrictEqual(keys('pokemini', [2]), ['c'], 'Pokemon mini C on the left button');
// Shoulders, triggers, Back/Share, Start/Options, D-pad.
assert.deepStrictEqual(keys('ps1', [4, 5, 6, 7, 8, 9]), ['l', 'l2', 'r', 'r2', 'select', 'start']);
assert.deepStrictEqual(keys('nes', [12, 15]), ['right', 'up']);
// Sticks: left stick directions, right stick the second D-pad; dead zone 0.5.
assert.deepStrictEqual(keys('nes', [], [-0.9, 0.8, 0, 0]), ['down', 'left']);
assert.deepStrictEqual(keys('nes', [], [0.3, -0.4, 0, 0]), []);
assert.deepStrictEqual(keys('vb', [], [0, 0, 0.9, -0.9]), ['rRight', 'rUp']);
// Analog triggers report value without pressed on some browsers.
assert.deepStrictEqual(Object.keys(padKeys('ps1', [{}, {}, {}, {}, {}, {}, {pressed: false, value: 0.8}], [])), ['l2']);
// N64: bottom A, left B, right/top C down/C up; triggers Z (LT) and R (RT is r2 -> not an N64 key, RB is R).
assert.deepStrictEqual(keys('n64', [0, 2]), ['a', 'b']);
assert.deepStrictEqual(keys('n64', [1, 3]), ['rDown', 'rUp']);
assert.deepStrictEqual(keys('n64', [], [0, 0, -0.9, 0]), ['rLeft'], 'right stick = C buttons');
assert.deepStrictEqual(padAxes([0.123, -1.5, 0.9]), [0.12, -1], 'left stick, clamped, 1/100 steps');
// The phone page inlines the same function and polls navigator.getGamepads().
assert.ok(html.indexOf('var padKeys=function padKeys(kind, buttons, axes)') >= 0);
assert.ok(/ANALOG=\["n64"\]/.test(html) && /m\.axes=pad\.axes/.test(html), 'stick sent for N64');
assert.ok(/navigator\.getGamepads/.test(html) && /type:'gameMenu'/.test(html));
// .chd / .iso fit several consoles: the page asks which one; BIOS files go to /bios.
assert.ok(/"chd":\["ps1","pcecd","neocd","megacd"\]/.test(html) && /id="kind"/.test(html), 'console chooser for disc images');
assert.ok(/id="biosform"/.test(html) && html.indexOf("post('/bios?name='") >= 0 && /syscard3\.pce/.test(html), 'BIOS upload');
// 0.18.3: render() empties #list, which holds both forms; the BIOS list is filled through a kept reference
// (0.18.0 looked #bioslist up while it was detached: "Cannot load the list", forms gone).
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
const renderBody = /function render\(data\)\{[\s\S]*?\nfunction upload\(/.exec(script)[0];
assert.ok(!/\$\('(upload|biosform|bioslist)'\)/.test(renderBody) && /function renderBios\(bios\)\{var b=biosList;/.test(script), 'games list keeps its forms');
assert.ok(/var upForm=\$\('upload'\),biosForm=\$\('biosform'\),biosList=\$\('bioslist'\),/.test(script));
// 0.18.4: large pick areas; the real file input covers them, without an accept filter (iOS opened no picker).
assert.ok(/<label class="pick"><span id="romname">[^<]*<\/span><input type="file" id="rom"><\/label>/.test(html) &&
    /<input type="file" id="biosfile" multiple><\/label>/.test(html) && /\.pick input\{position:absolute;top:0;left:0;width:100%;height:100%/.test(html), 'file pick areas');
// 0.18.5: BIOS files one after another; game uploads report their progress (XHR) and a lost connection plainly.
assert.ok(/post\('\/bios\?name='/.test(script) && /x\.upload\.onprogress/.test(script) && /Connection to the car lost/.test(script));
assert.ok(/files\[i\],null,60000\)/.test(script) && /x\.timeout=wait/.test(script), 'BIOS uploads have a time limit (0.18.6)');
// 0.19.2: a game already on the car is noticed before upload; after the last byte the page says the car is saving;
// success ticks, empties the field and reloads; a lost answer is resolved by the car's list.
assert.ok(/function onCar\(kind,name\)/.test(script) && /is already on the car\. Upload it again and replace it\?/.test(script));
assert.ok(/The car is checking and saving the game/.test(script) && /function uploaded\(file\)/.test(script) && /return load\(\)/.test(script));
assert.ok(/is on the car\. Pick it on the BMW screen/.test(script), 'lost answer checked against the list');
// Bigger pad (0.18.3): face buttons 40 % of the action pad, the pads up to 260 px.
assert.ok(/\.face\{position:absolute;width:40%;height:40%/.test(html) && /#dpad\{[^}]*width:min\(46vw,260px\)/.test(html));
new Function(/<script>([\s\S]*)<\/script>/.exec(html)[1]);
console.log('ok: Xbox / PlayStation controllers via the phone: positional faces, shoulders, triggers, sticks, page script');
