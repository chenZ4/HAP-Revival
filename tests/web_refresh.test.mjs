// Run with node --test tests/web_refresh.test.mjs. No network or real timers.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../tools/web/index.html", import.meta.url), "utf8");
function section(start, end) {
  const i = html.indexOf(start), j = html.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return html.slice(i, j);
}
function setup() {
  const pending = [], painted = [], storage = new Map(), timers = new Map();
  const button = {}, messages = [];
  let now = 0, calls = 0;
  const ctx = vm.createContext({
    confirm:()=>true, S: {power: "active"}, AbortController, CURRENT: {}, $: () => button,
    Date: {now: () => now}, toast: m => messages.push(m), t: m => m,
    hapCall: () => { calls++; return new Promise(() => {}); },
    localStorage: {getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v)},
    window: {addEventListener() {}}, document: {addEventListener() {}, hidden: false},
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    api: (_, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(Error("timeout")));
      pending.push({resolve, reject});
    }),
    apply: d => painted.push(d),
  });
  vm.runInContext(section("let powerWatch", "function isHdd") +
    section("let waking =", "/* play an album") +
    section("const refreshKey", "async function eventLoop"), ctx);
  function fire(ms) {
    const fn = [...timers.keys()].find(fn => timers.get(fn) === ms);
    assert.ok(fn);
    timers.delete(fn);
    now += ms;
    fn();
  }
  return {ctx, pending, painted, fire, button, messages, calls: () => calls, timers, now: () => now};
}

test("500 confirmations while reading discard the old result and trigger one follow-up", async () => {
  const {ctx, pending, painted} = setup();
  const done = ctx.refresh();
  for (let i = 0; i < 500; i++) ctx.confirmState();
  assert.equal(pending.length, 1);
  pending[0].resolve("stale");
  await new Promise(setImmediate);
  assert.equal(pending.length, 2);
  pending[1].resolve("current");
  await done;
  assert.deepEqual(painted, ["current"]);
});

test("timeout releases the slot and the next read recovers", async () => {
  const {ctx, pending, painted, fire} = setup();
  const first = ctx.refresh();
  fire(8000);
  await first;
  assert.equal(ctx.S.reachable, false);
  const second = ctx.refresh();
  pending[1].resolve("ok");
  await second;
  assert.deepEqual(painted, ["ok"]);
  assert.equal(ctx.S.reachable, true);
});

test("background takes precedence over manual refresh and corrupt settings fall back", () => {
  const {ctx} = setup();
  assert.equal(ctx.tickSeconds(), 1);
  vm.runInContext("pushActive = true", ctx);
  assert.equal(ctx.tickSeconds(), 2);
  ctx.S.power = "standby";
  assert.equal(ctx.tickSeconds(), 5);
  for (const n of [1, 2, 5, 10]) {
    ctx.setRefresh(String(n));
    assert.equal(ctx.tickSeconds(), n);
  }
  ctx.document.hidden = true;
  assert.equal(ctx.tickSeconds(), 15);
  ctx.document.hidden = false;
  ctx.setRefresh("-1");
  assert.equal(ctx.tickSeconds(), 5);
});

test("wake spam with a hung POST times out at 30s and permits retry", async () => {
  const {ctx, button, fire, messages, calls} = setup();
  ctx.S.power = "standby";
  const first = ctx.wakePlayer();
  for (let i = 0; i < 100; i++) ctx.wakePlayer();
  assert.equal(calls(), 1);
  for (let i = 0; i < 60; i++) { fire(500); await new Promise(setImmediate); }
  await first;
  assert.equal(button.disabled, false);
  assert.equal(messages.at(-1), "web.power.unconfirmed");
  const retry = ctx.wakePlayer();
  assert.equal(calls(), 2);
  ctx.S.power = "active";
  fire(500);
  await retry;
  assert.equal(messages.at(-1), "web.power.active");
});

test("standby locks immediately, tracks the device for five minutes then retires", async () => {
  const {ctx, fire, button, calls, timers, now} = setup();
  let polls=0;
  ctx.api=async path=>{
    if(path==="/api/power") { polls++; return {power:"standby"}; }
    return {};
  };
  for(let i=0;i<100;i++) ctx.powerToggle();
  assert.equal(calls(),1);
  assert.equal(button.disabled,true);
  for(let i=0;i<80 && vm.runInContext("powerWatch !== null",ctx);i++){
    const probe=[...timers].find(([fn])=>fn.name==="probe");
    assert.ok(probe);
    fire(probe[1]);
    await new Promise(setImmediate);
  }
  assert.equal(now(),300000);
  assert.equal(ctx.S.power,"standby");
  assert.equal(button.disabled,false);
  assert.ok(polls>30 && polls<60);
  assert.equal(vm.runInContext("powerWatch",ctx),null);
  ctx.powerToggle();
  assert.equal(calls(),2);
});

test("an old queue URI cannot override the playing track's own album",()=>{
  const ctx=vm.createContext({});
  vm.runInContext(section("function npAlbumId","function npPlace"),ctx);
  assert.equal(ctx.npAlbumId({album_uri:"audio:album?id=123"},{album:{albumid:456}}),456);
  assert.equal(ctx.npAlbumId({album_uri:"audio:playinglist?id=123"},null),null);
});

test("starting another list during queue creation keeps only the latest request",async()=>{
  const actions=[], releases=[];
  const ctx=vm.createContext({hapCall:(_,p)=>new Promise(resolve=>{
    actions.push(p); releases.push(resolve);
  }), syncQueue(){},toast(){},t(){}});
  vm.runInContext(section("let starting =", "async function playAlbum"),ctx);
  const rows=[{trackid:2},{trackid:1},{trackid:2}];
  const first=ctx.playSequence(rows,rows[0]);
  ctx.playSequence(rows,rows[1]);
  ctx.playSequence(rows,rows[2]);
  assert.equal(actions.length,1);
  releases.shift()(true);
  await first;
  assert.deepEqual(actions.map(p=>p.start),[0,2]);
  releases.shift()(true);
});

test("favourite acknowledgement after a skip only changes the original track", async()=>{
  let finish;
  const ctx=vm.createContext({
    S:{np:{uri:"audio:track?id=7",favorite_type:"normal"},trackInfo:{},home:{}},
    CURRENT:{name:"search"},railFor:null,apply(){},toast(){},t(){},
    hapCall(action,params) {
      assert.equal(action,"set-favorite");
      assert.equal(params.trackid,7);
      return new Promise(resolve=>{ finish=resolve; });
    },
  });
  vm.runInContext(section("function isHdd","function npAlbumId")+
    section("const trackReads", "async function learnTrack")+
    section("async function toggleFavorite", "let waking ="),ctx);
  const first=ctx.toggleFavorite();
  assert.equal(ctx.favoriteFor(7,"normal"),"favorite");
  ctx.S.np={uri:"audio:track?id=8",favorite_type:"normal"};
  finish(true);
  await first;
  assert.equal(ctx.favoriteFor(7,"normal"),"favorite");
  assert.equal(ctx.favoriteFor(8,"normal"),"normal");
  assert.equal(ctx.S.np.favorite_type,"normal");
  ctx.S.np={uri:"audio:track?id=7",favorite_type:"favorite"};
  const failed=ctx.toggleFavorite();
  finish(false);
  await failed;
  assert.equal(ctx.favoriteFor(7,"normal"),"favorite");
});

const extras = readFileSync(new URL("../tools/web/extras.js", import.meta.url), "utf8");
function extraSection(start,end) {
  const i=extras.indexOf(start), j=extras.indexOf(end,i);
  assert.ok(i>=0 && j>i);
  return extras.slice(i,j);
}

test("finished index reports saved files, not the last internal folder count",()=>{
  const ctx=vm.createContext({LANG:"zh",extraText:zh=>zh});
  vm.runInContext(extraSection("function jobSummary","function renderQuality"),ctx);
  const status={op:"index",state:"done",done:37,total:37,name:"HAP_Internal",files:12345};
  assert.match(ctx.jobSummary(status),/索引已保存.*12,345/);
  assert.doesNotMatch(ctx.jobSummary(status),/37|HAP_Internal/);
  assert.match(ctx.jobSummary({...status,state:"running",phase:"connecting",name:"HAP_External"}),/HAP_External.*连接/);
  assert.match(ctx.jobSummary({...status,state:"cancelled"}),/原索引未更改/);
});

test("a delayed response cannot replace a newer device queue with the same track",async()=>{
  const pending=[], shown=[], box={dataset:{}};
  const ctx=vm.createContext({
    S:{np:{list_index:0,list_count:2,uri:"audio:track?id=8"}},npTrackId:()=>8,
    document:{hidden:false},$:()=>({...box,matches:()=>true}),
    clearTimeout(){},setTimeout(){return 1;},
    extraRead:()=>new Promise(resolve=>pending.push(resolve)),
  });
  ctx.shown=shown;
  vm.runInContext('let nativeQueue=null,qSerial=0,queueTimer,dragIndex=-1,queuePage=null;'+
    extraSection("function queueMatches","function openQueue")+
    'function drawQueue(){if(queueMatches(nativeQueue))shown.push(nativeQueue.version);}',ctx);
  const first=ctx.readQueue();
  ctx.syncQueue(true);
  const q={pos:0,tracks:[{trackid:8},{trackid:9}]};
  pending[1]({...q,version:7});
  pending[0]({...q,version:6});
  await first;
  assert.deepEqual(shown,[7]);
  assert.equal(ctx.queueMatches({...q,pos:1}),false);
});

test("rapid queue edits only submit the displayed revision once", async()=>{
  const calls=[], q={id:3,version:12,pos:0,tracks:[{trackid:4},{trackid:3},{trackid:4}]};
  let release;
  const ctx=vm.createContext({
    nativeQueue:q,qBusy:false,queueLoading:false,toast(){},extraText:zh=>zh,
    $:()=>({setAttribute(){},removeAttribute(){}}),confirmState(){},readQueue(){},
    extraPost:p=>new Promise(resolve=>{calls.push(p);release=resolve;}),
  });
  vm.runInContext(extraSection("function moveQueue","function trackMenu"),ctx);
  for(let i=0;i<100;i++) ctx.moveQueue(2,1);
  assert.equal(calls.length,1);
  assert.deepEqual({...calls[0]},{op:"move",from:2,to:1,track:4,id:3,version:12,pos:0});
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ctx.qBusy,false);
});

test("mode controls share device state and reject overlapping taps",async()=>{
  let complete;
  const edits=[];
  const ctx=vm.createContext({
    isHdd:()=>true,qBusy:false,queueVisible:()=>false,confirmState(){},
    extraPost:p=>new Promise(resolve=>{edits.push(p);complete=resolve;}),
  });
  vm.runInContext(extraSection("let modes=","function modeChoices")+
    extraSection("function syncModes","function paintModes")+
    extraSection("async function changeMode","function queueMode")+
    'function paintModes(){} function currentModes(){return modes;}',ctx);
  ctx.syncModes({shuffle_type:"track",repeat_type:"all"});
  const pending=ctx.changeMode("shuffle_type","off","track");
  for(let i=0;i<50;i++) ctx.changeMode("shuffle_type","off","track");
  ctx.syncModes({shuffle_type:"track",repeat_type:"off"});
  assert.equal(edits.length,1);
  assert.equal(edits[0].previous,"track");
  complete({shuffle_type:"off",repeat_type:"all"});
  await pending;
  assert.deepEqual({...ctx.currentModes()},{shuffle_type:"off",repeat_type:"all"});
  ctx.syncModes({shuffle_type:"album",repeat_type:"one"});
  assert.deepEqual({...ctx.currentModes()},{shuffle_type:"album",repeat_type:"one"});
});

test("playing a list keeps the original order and does not reset HAP mode",async()=>{
  const requests=[];
  const ctx=vm.createContext({hapCall:async(a,p)=>{requests.push([a,p]);return true;},
    syncQueue(){},toast(){},t(){}});
  vm.runInContext(section("let starting =", "async function playAlbum"),ctx);
  const rows=[{trackid:8},{trackid:2},{trackid:8}];
  await ctx.playSequence(rows,rows[2]);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)),[["extra",{op:"play",ids:[8,2,8],start:2}]]);
});

test("spectrum scale and band range follow the report without claiming provenance",()=>{
  const ctx=vm.createContext({extraText:zh=>zh,fmt:String});
  vm.runInContext(extraSection("function qualityLabel","function drawSpectrum"),ctx);
  const report={bands:128,minBand:25,maxBand:125,rate:192000,frames:40,totalFrames:65,
    result:"clear",hits:4,hz:24000,image:["00"],fft:4096,hop:2048,channels:2,seconds:3};
  const text=ctx.spectrumSummary(report);
  assert.match(text,/未检出稳定截止.*40\/65.*750.0 Hz.*18.75–93.75.*弱候选.*0 dB/);
  assert.doesNotMatch(text,/dBFS|真无损|假无损/);
  assert.match(ctx.spectrumSummary({...report,rate:44100}),/172.3 Hz.*4.31–21.53/);
  const colours=vm.runInContext("spectrumPalette",ctx);
  assert.equal(colours.length,256);
  const luma=c=>c.match(/\d+/g).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
  for(let i=1;i<256;i++) assert.ok(luma(colours[i])>=luma(colours[i-1])-0.1);
});

test("analysis controls restrict cache clearing to an idle local host",()=>{
  const ctx=vm.createContext({extraText:zh=>zh,esc:String,jobSummary:()=>""});
  vm.runInContext(extraSection("function qualityLabel","function drawSpectrum"),ctx);
  const d={rows:[{name:"a",folder:"b",result:"limited",key:"k"}],local:true,available:true,page:1};
  assert.match(ctx.qualityView(d),/clear-quality.*上一页.*重新生成频谱/s);
  assert.doesNotMatch(ctx.qualityView({...d,state:"paused"}),/clear-quality|data-redraw/);
  assert.doesNotMatch(ctx.qualityView({...d,local:false}),/clear-quality|data-redraw/);
});

test("screening filters span the history and keep their page selection",()=>{
  const ctx=vm.createContext({extraText:zh=>zh,esc:String,jobSummary:()=>""});
  vm.runInContext(extraSection("function qualityLabel","function drawSpectrum"),ctx);
  const html=ctx.qualityView({category:"spec",countsByType:{all:310,spec:212},page:1,more:true,
    rows:[{key:"abc",name:"a",folder:"b",spec:["padding"],source:["transcode"],dynamics:["clipping"]}]});
  assert.match(html,/0:spec" aria-current="page">规格 212/);
  assert.match(html,/2:spec.*下一页/);
  assert.match(html,/疑似平顶削波.*低位持续为零.*疑似有损转码/);
});

test("details display missing measurements without inventing zeros or a codec",()=>{
  const ctx=vm.createContext({extraText:zh=>zh,esc:String,fmt:String});
  vm.runInContext(extraSection("function qualityLabel","function drawSpectrum")+
    extraSection("function qualityEvidence","let chartRequest"),ctx);
  const html=ctx.qualityEvidence({result:"unknown",codec:"pcm",rate:48000,bits:24,seconds:1,
    blocks:0,denseBlocks:0,peakBlocks:0,clips:0,spikes:0,richFrames:0,gapFrames:0});
  assert.match(html,/证据不足/);
  assert.match(html,/综合响度<\/dt><dd>—/);
  assert.doesNotMatch(html,/undefined|NaN|疑似有损转码/);
});
