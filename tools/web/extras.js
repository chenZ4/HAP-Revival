/* Native queue and optional music views. No timers send transport commands. */
let lastTint="";
function tintPlayer(cover) {
  if(lastTint===cover) return;
  lastTint=cover;
  const full=$("full");
  full.style.removeProperty("--wash");
  if(!cover) return;
  const img=new Image();
  img.onload=()=>{
    if(cover!==lastTint) return;
    const ctx=document.createElement("canvas").getContext("2d");
    ctx.drawImage(img,0,0,12,12);
    const swatches=[0,4,8].map(x=>{
      const data=ctx.getImageData(x,0,4,12).data;
      const rgb=[0,0,0];
      for(let i=0;i<data.length;i+=4) for(let j=0;j<3;j++) rgb[j]+=data[i+j];
      return "rgb("+rgb.map(v=>Math.round(12+v/110)).join(",")+")";
    });
    full.style.setProperty("--wash","linear-gradient(125deg,"+swatches.join(",")+")");
    if(!matchMedia("(prefers-reduced-motion: reduce)").matches)
      full.querySelector(".bgimg").animate([{opacity:.1},{opacity:.56}],{duration:1500});
  };
  img.src=cover;
}
const extraText = (zh, en) => LANG === "zh" ? zh : en;
const pref = key => localStorage.getItem("hap-revival." + key) === "1";
function savePref(key, enabled) {
  localStorage.setItem("hap-revival." + key, enabled ? "1" : "0");
  musicLinks();
}
function musicLinks() {
  const folders = extraText("文件夹", "Folders");
  const classics = extraText("古典音乐", "Classical");
  const link = (path, label, icon) => '<a href="#/'+path+'" data-nav="'+path+'">'+ic(icon)+esc(label)+'</a>';
  $("pinned").innerHTML = (pref("pin") ? link("folders", folders, "library") : "") +
    (pref("classical") ? link("classical", classics, "sparkle") : "");
  $("folder-link").hidden = pref("pin");
  $("folder-link").textContent = folders;
  $("quality-link").innerHTML = ic("sparkle")+extraText("音质检测与索引","Audio quality & index");
  $("stats-link").innerHTML = ic("trend")+extraText("统计与重复曲目","Statistics & duplicates");
  $("layout-toggle").title = extraText("切换经典与沉浸布局","Switch player layout");
}
function musicSettings() {
  const option = (key, label) => '<label class="set-row"><span class="tx">'+label+
    '</span><input type="checkbox" '+(pref(key)?"checked":"")+' onchange="savePref(\''+key+'\',this.checked)"></label>';
  return option("pin",extraText("固定文件夹入口","Pin folders")) +
    option("classical",extraText("古典音乐专区","Classical section")) +
    '<a class="set-row" href="#/quality">'+extraText("音质检测与文件索引","Audio quality & file index")+'</a>'+
    '<a class="set-row" href="#/stats">'+extraText("统计与重复曲目","Statistics & duplicates")+'</a>';
}
async function extraPost(params) {
  const ctrl = new AbortController(), timer = setTimeout(()=>ctrl.abort(), 95000);
  try {
    const r = await fetch("/api/extra", {method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(params),signal:ctrl.signal});
    const d = await r.json();
    if (!r.ok) throw Error(d.error || r.status);
    return d;
  } finally { clearTimeout(timer); }
}
async function extraRead(kind, q="") {
  const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),30000);
  try { return await api("/api/extra?view="+kind+"&q="+encodeURIComponent(q),ctrl.signal); }
  finally { clearTimeout(timer); }
}
let nativeQueue=null, qSerial=0, qBusy=false, queueTimer, dragIndex=-1;
function layout(immersive) {
  $("full").classList.toggle("immersive",immersive);
  $("layout-toggle").setAttribute("aria-pressed",String(immersive));
  if (immersive) {
    drawQueue();
    if (!queueLoading) readQueue();
  }
}
function switchPlayer() {
  const on = !$("full").classList.contains("immersive");
  savePref("immersive", on);
  layout(on);
}
function queueMatches(q) {
  const np = S.np || {};
  return !!q && q.pos === np.list_index && (!np.list_count || q.tracks.length === np.list_count) &&
    q.tracks[q.pos]?.trackid === npTrackId(np);
}
function queueVisible() {
  return $("full").matches(".open.immersive") || getComputedStyle($("rail")).display !== "none";
}
let queueLoading=false, queueError=false;
function syncQueue(changed=false) {
  if (changed) {
    const box=$("native-queue");
    if (nativeQueue && queueMatches(nativeQueue)) {
      box.dataset.keepScroll=box.scrollTop;
    } else {
      delete box.dataset.keepScroll;
      queuePage=null;
    }
    ++qSerial;
    dragIndex=-1;
    nativeQueue=null;
    queueError=queueLoading=false;
    clearTimeout(queueTimer);
    queueTimer=null;
    drawQueue();
  }
  if (!document.hidden && queueVisible() && !queueLoading && !queueTimer && npTrackId(S.np || {})) readQueue();
}
async function readQueue() {
  clearTimeout(queueTimer);
  queueTimer=null;
  if (!queueVisible() || !npTrackId(S.np || {})) return;
  const serial = ++qSerial;
  queueLoading=true;
  try {
    const result = await extraRead("queue");
    if (serial !== qSerial) return;
    if (dragIndex < 0) {
      nativeQueue=result;
      queueError=!queueMatches(result);
    }
  } catch (e) {
    if (serial !== qSerial) return;
    nativeQueue=null;
    queueError=true;
  }
  queueLoading=false;
  if (dragIndex < 0) drawQueue();
  const fast=$("full").matches(".open.immersive") || queueError;
  queueTimer=setTimeout(()=>{
    queueTimer=null;
    if (!document.hidden) readQueue();
  },fast ? 5000 : 30000);
}
function openQueue() {
  if (!$("full").classList.contains("open")) openFull();
  if (!$("full").classList.contains("immersive")) layout(true);
}
let queuePage=null;
const queuePageSize=100;
function showPage(page) {
  if (page===null) {
    delete $("native-queue").dataset.snapshot;
    delete $("native-queue").dataset.page;
  }
  queuePage=page;
  drawQueue();
}
function jumpQueue(pos) {
  const q=nativeQueue;
  if (queueMatches(q) && q.tracks[pos] && !q.shuffle && pos!==q.pos)
    writeQueue({op:"jump",to:pos,track:q.tracks[pos].trackid},q);
}
function removeQueue(pos) {
  const q=nativeQueue;
  if (!queueMatches(q) || pos<=q.pos || !q.tracks[pos]) return;
  if (confirm(t("web.queue.remove")+"\n"+q.tracks[pos].name))
    writeQueue({op:"remove",from:pos,track:q.tracks[pos].trackid},q);
}
// Order and repeat are player settings, shared by every view and remote.
let modes={}, modeBusy=false, modesRequest=0;
function modeChoices(field) {
  return field==="shuffle_type" ?
    {off:t("web.queue.ordered"),track:t("web.queue.shuffle_type"),album:t("web.queue.albums"),folder:t("web.queue.folders")} :
    {off:t("web.queue.no_repeat"),one:t("web.queue.one"),all:t("web.queue.all")};
}
function orderButton() {
  return '<button class="chip order-btn" aria-haspopup="dialog" onclick="openSheet(\'order\')"></button>';
}
function mountOrderButton(view,name) {
  if (!["home","library","search","album","artist","playlist","list","folders","classical","panel"].includes(name)) return;
  const actions=view.querySelector(".actions");
  if (actions) {
    const button=actions.querySelector(".pbtn");
    if (button) button.insertAdjacentHTML("afterend",orderButton());
    else actions.insertAdjacentHTML("afterbegin",orderButton());
  } else view.querySelector(".topbar")?.insertAdjacentHTML("beforeend",orderButton());
  paintModes();
}
function syncModes(np) {
  if (!modeBusy && isHdd(np) && np.shuffle_type) {
    const repeat=np.repeat_type || modes.repeat_type || "off";
    if (modes.shuffle_type!==np.shuffle_type || modes.repeat_type!==repeat) {
      modes={shuffle_type:np.shuffle_type,repeat_type:repeat};
      ++modesRequest;
    }
  }
  paintModes();
}
function paintModes() {
  const shuffled=modes.shuffle_type && modes.shuffle_type!=="off";
  const repeated=modes.repeat_type && modes.repeat_type!=="off";
  const label=modeChoices("shuffle_type")[modes.shuffle_type] || t("web.queue.mode");
  const repeat=modeChoices("repeat_type")[modes.repeat_type];
  const title=[t("web.queue.mode"),label,repeat].filter(Boolean).join(" · ");
  const html=ic(shuffled?"shuffle":repeated?"repeat":"ordered")+
    (modes.repeat_type==="one"?'<sup>1</sup>':"")+
    '<span>'+esc([label,repeated && repeat].filter(Boolean).join(" · "))+'</span>';
  document.querySelectorAll(".order-btn").forEach(b=>{
    if (b.title!==title) {
      b.title=title;
      b.setAttribute("aria-label",title);
      b.innerHTML=html;
      b.classList.toggle("on",!!(shuffled || repeated));
    }
    b.disabled=modeBusy;
  });
  if (sheetOpen==="order") renderModes();
}
function renderModes() {
  const box=$("order-options");
  const key=[LANG,modes.shuffle_type,modes.repeat_type].join("/");
  if (box.dataset.key!==key) {
    box.dataset.key=key;
    box.innerHTML=["shuffle_type","repeat_type"].map(field=>
      (field==="repeat_type" ? '<h3>'+esc(t("web.queue.repeat_type"))+'</h3>' : "")+
      Object.entries(modeChoices(field)).map(([value,label])=>
        '<button class="opt" data-field="'+field+'" data-mode="'+value+'">'+esc(label)+'</button>').join("")
    ).join("");
    box.onclick=e=>{
      const b=e.target.closest("[data-mode]");
      if(b) changeMode(b.dataset.field,b.dataset.mode,modes[b.dataset.field]);
    };
  }
  box.querySelectorAll("[data-mode]").forEach(b=>{
    const active=modes[b.dataset.field]===b.dataset.mode;
    b.disabled=modeBusy || !modes[b.dataset.field];
    b.classList.toggle("on",active);
    b.setAttribute("aria-pressed",String(active));
  });
}
async function loadModes() {
  const serial=++modesRequest;
  paintModes();
  try {
    const result=await extraRead("modes");
    if (serial===modesRequest && !modeBusy) { modes=result; paintModes(); }
  } catch(e) {
    if (serial===modesRequest && sheetOpen==="order")
      toast(t("web.err.action",{msg:e.message}),true);
  }
}
async function changeMode(field,mode,previous) {
  if (modeBusy || qBusy || mode===previous || !previous) return;
  ++modesRequest;
  modeBusy=true;
  paintModes();
  try {
    modes=await extraPost({op:"mode",field,mode,previous});
    await confirmState();
    if (queueVisible() && !queueLoading) await readQueue();
  } catch(e) {
    toast(extraText("播放模式已变化或设置失败，正在重新读取","Playback mode changed or unavailable. Refreshing…"),true);
    modeBusy=false;
    await loadModes();
  } finally {
    modeBusy=false;
    paintModes();
  }
}
function queueMode(select) {
  const field=select.name, mode=select.value, q=nativeQueue;
  if (!queueMatches(q)) return;
  select.value=q[field];
  changeMode(field,mode,q[field]);
}
function modeOptions(q,field,choices) {
  return '<select name="'+field+'" class="chip" aria-label="'+esc(t("web.queue."+field))+'" onchange="queueMode(this)">'+
    Object.entries(choices).map(([key,label])=>'<option value="'+key+'" '+(q[field]===key?"selected":"")+'>'+esc(label)+'</option>').join("")+'</select>';
}
function queueControls(q) {
  return '<div class="q-controls">'+
    modeOptions(q,"shuffle_type",modeChoices("shuffle_type"))+
    modeOptions(q,"repeat_type",modeChoices("repeat_type"))+
    '<button class="chip" onclick="saveQueue()">'+extraText("另存为歌单","Save playlist")+'</button></div>'+
    (q.shuffle ? '<p class="note">'+esc(t("web.queue.hint"))+'</p>' : "");
}
function queuePages(q,page) {
  const total=Math.ceil(q.tracks.length/queuePageSize);
  if(total<=1) return "";
  return '<div class="q-controls"><button class="chip" onclick="showPage('+(page-1)+')" '+(!page?"disabled":"")+'>‹</button>'+
    (page+1)+" / "+total+'<button class="chip" onclick="showPage('+(page+1)+')" '+(page+1>=total?"disabled":"")+'>›</button>'+
    '<button class="chip" onclick="showPage(null)">'+extraText("当前曲目","Current track")+'</button></div>';
}
function drawQueue() {
  const box=$("native-queue"), rail=$("rail-next"), q=nativeQueue;
  if (!queueMatches(q)) {
    box.textContent=!npTrackId(S.np || {}) ? extraText("暂无播放队列","No queue") :
      queueError ? extraText("队列暂不可用，正在重试","Queue unavailable. Retrying…") :
      extraText("正在读取播放队列…","Loading queue…");
    if (rail) rail.textContent=queueError ? box.textContent : "";
    return;
  }
  const title=esc(t("web.queue.title"));
  const track=(tr,pos,body)=>!q.shuffle && pos!==q.pos ?
    '<button class="q-jump" onclick="jumpQueue('+pos+')">'+body+'</button>' : '<div class="q-jump">'+body+'</div>';
  if (rail) {
    rail.innerHTML='<div class="upnext"><h4><button onclick="openQueue()">'+title+' · '+
      esc(t(q.shuffle ? "web.queue.shuffle_type":"web.queue.ordered"))+' ›</button></h4>'+
      q.tracks.slice(q.pos+1,q.pos+9).map((tr,i)=>{
        const pos=i+q.pos+1;
        return '<div class="tr"><div class="no">'+(pos+1)+'</div>'+
          track(tr,pos,esc(tr.name))+'<div class="du">'+(tr.duration ? fmt(tr.duration) : "")+'</div></div>';
      }).join("")+'</div>';
  }
  if (!$("full").matches(".open.immersive")) return;
  const page=Math.min(queuePage ?? Math.floor(q.pos/queuePageSize),Math.floor((q.tracks.length-1)/queuePageSize));
  const key=[q.id,q.version,q.pos,q.shuffle_type,q.repeat_type,page,LANG].join("/");
  if (box.dataset.snapshot===key && box.querySelector(".q-item")) return;
  const start=page*queuePageSize, rows=q.tracks.slice(start,start+queuePageSize);
  const top=Number(box.dataset.keepScroll ?? box.scrollTop);
  delete box.dataset.keepScroll;
  const samePage=box.dataset.page===String(page) && box.dataset.pos===String(q.pos);
  box.dataset.snapshot=key;
  box.dataset.page=page;
  box.dataset.pos=q.pos;
  const action=(label,cmd,icon)=>'<button class="icon-btn" title="'+esc(label)+'" aria-label="'+esc(label)+'" onclick="'+cmd+'">'+ic(icon)+'</button>';
  box.innerHTML='<div class="q-heading"><h3>'+title+' · '+q.tracks.length+'</h3>'+queuePages(q,page)+'</div>'+
    queueControls(q)+rows.map((tr,i)=>{
      const pos=start+i, movable=!q.shuffle && pos>q.pos;
      return '<div class="q-item" '+(movable?'draggable="true" ':'')+(pos===q.pos?'aria-current="true" ':'')+'data-pos="'+pos+'">'+
        '<small>'+(pos+1)+'</small>'+cv(tr.album,"","","",true)+
        track(tr,pos,'<b>'+esc(tr.name)+'</b><small>'+esc(artistName(tr.artist))+'</small>')+
        (movable && pos>q.pos+1 ? action(t("web.queue.up"),"moveQueue("+pos+","+(pos-1)+")","up") : "")+
        (movable && pos+1<q.tracks.length ? action(t("web.queue.down"),"moveQueue("+pos+","+(pos+1)+")","down") : "")+
        (movable ? action(t("web.queue.remove"),"removeQueue("+pos+")","close") : "")+'</div>';
    }).join("")+queuePages(q,page);
  const current=box.querySelector('[aria-current="true"]');
  box.scrollTop=samePage ? top : 0;
  if (!samePage && current && current.getBoundingClientRect().bottom>box.getBoundingClientRect().bottom)
    box.scrollTop=current.getBoundingClientRect().top-box.getBoundingClientRect().top-30;
}
function moveQueue(from,to) {
  if (from===to || from<0 || !nativeQueue?.tracks[from]) return;
  writeQueue({op:"move",from,to,track:nativeQueue.tracks[from].trackid},nativeQueue);
}
function saveQueue() {
  const name=prompt(extraText("新歌单名称","New playlist name"));
  if (name?.trim()) writeQueue({op:"save",name},nativeQueue);
}
async function writeQueue(params, snapshot) {
  if (qBusy) return;
  qBusy=true;
  try {
    $("native-queue").setAttribute("aria-busy","true");
    const q=snapshot || await extraRead("queue");
    await extraPost({...params,id:q.id,version:q.version,pos:q.pos});
    toast(extraText("已同步到 HAP","Synced to HAP"));
    if (params.op==="save") { S.playlists=null; loadPlaylists(); }
  } catch(e) {
    toast(extraText("队列已变化或操作未确认，请核对后再试","Queue changed or unconfirmed. Check before retrying."),true);
  } finally {
    try {
      await confirmState();
      if (!queueLoading) await readQueue();
    } finally {
      qBusy=false;
      $("native-queue").removeAttribute("aria-busy");
    }
  }
}
function trackMenu(event,id) {
  event.stopPropagation();
  const menu=$("track-menu");
  menu.innerHTML=["next","append","cancel"].map((op,i)=>'<button class="set-row" data-op="'+op+'">'+
    [extraText("下一首播放","Play next"),extraText("加入队尾","Add to queue"),extraText("取消","Cancel")][i]+'</button>').join("");
  menu.onclick=e=>{
    const op=e.target.dataset.op;
    menu.hidden=true;
    if(op && op!=="cancel") writeQueue({op,track:id});
  };
  menu.hidden=false;
  menu.querySelector("button").focus();
}
function initMusic() {
  musicLinks();
  paintModes();
  const wide=matchMedia("(min-width:1280px)");
  wide.addEventListener("change",()=>{
    if (wide.matches && S.np) { railFor=null; renderRail(); syncQueue(); }
  });
  const box=$("native-queue");
  box.ondragstart=e=>{const row=e.target.closest(".q-item[draggable]"); if (!row) return e.preventDefault(); dragIndex=Number(row.dataset.pos); e.dataTransfer.setData("text/plain",String(dragIndex));};
  box.ondragover=e=>e.preventDefault();
  box.ondragend=()=>{dragIndex=-1;};
  box.ondrop=e=>{
    e.preventDefault();
    const target=e.target.closest(".q-item");
    if(target?.draggable) moveQueue(dragIndex, Number(target.dataset.pos));
    dragIndex=-1;
  };
  document.addEventListener("keydown",e=>{if(e.key==="Escape") $("track-menu").hidden=true;});
}
let extraTimer, extraRows=[], extraPlaying=false;
async function playSelection(index) {
  if(extraPlaying) return;
  extraPlaying=true;
  try {
    const tracks=extraRows.filter(x=>x.trackid);
    await playSequence(tracks,extraRows[index]);
  } catch(e){toast(e.message,true);}
  finally {extraPlaying=false;}
}
function trackButtons(rows) {
  extraRows=rows;
  return rows.map((r,i)=>'<div class="x-row"><button '+(r.trackid?'onclick="playSelection('+i+')"':'disabled')+'>'+
    esc(r.name)+'<small>'+esc([r.disc ? "CD "+r.disc : "",r.num,r.artist,r.size ? (r.size/1048576).toFixed(1)+" MB" : ""].filter(Boolean).join(" · "))+
    '</small></button>'+(r.trackid?'<button class="icon-btn" onclick="trackMenu(event,'+Number(r.trackid)+')">•••</button>':'')+
    (r.size && /\.(flac|wav|alac|m4a|aiff?)$/i.test(r.name)?'<button class="chip" onclick="scanFile('+i+')">'+extraText("检测","Check")+'</button>':'')+'</div>').join("");
}
const folderHref = path => "#/folders/"+encodeURIComponent(path);
function folderView(d,path) {
  const up=path.split("/").slice(0,-1).join("/");
  return '<p class="note">'+esc(path || extraText("共享目录快照","Share snapshot"))+'</p>'+
    (path ? '<a class="chip" href="'+folderHref(up)+'">↰ '+extraText("上一级","Parent")+'</a> ' : "")+
    '<a class="chip" href="#/quality">'+extraText("管理索引","Manage index")+'</a> '+
    (path?'<button class="chip" onclick="scanFile(-1)">'+extraText("检测此目录","Scan folder")+'</button>':"")+
    (!d.indexed?'<p class="msg">'+extraText("尚无文件索引，请在本机建立索引。","Build an index on the host first.")+'</p>':
      '<p class="note">'+new Date(d.indexed*1000).toLocaleString()+' · '+extraText("只读快照，不代表当前在线状态","Snapshot, not live availability")+'</p>')+
    (!path && !d.dirs.includes("HAP_External")?'<p class="note">'+extraText("外接盘未索引、离线或为空","External disk unavailable or empty")+'</p>':"")+
    d.dirs.map(n=>'<a class="set-row" href="'+folderHref((path?path+"/":"")+n)+'">'+ic("library")+esc(n)+'</a>').join("")+trackButtons(d.files);
}
function scanFile(i) {
  const folder=CURRENT.parts[1] || "";
  jobAction("scan",folder,i<0?"":extraRows[i].name);
}
let works=[], workSource=[];
function workList(page=0) {
  $("works").innerHTML=works.slice(page*60,page*60+60).map((w,i)=>
    '<button class="set-row" onclick="recordings('+(page*60+i)+')"><div class="tx"><b>'+esc(w.work||"—")+
    '</b><span>'+esc(w.composer||extraText("作曲家未知","Unknown composer"))+' · '+new Set(w.tracks.map(r=>r.aid)).size+
    extraText(" 个版本"," editions")+'</span></div></button>').join("")+
    (page?'<button class="chip" onclick="workList('+(page-1)+')">←</button>':"")+
    (works.length>(page+1)*60?'<button class="chip" onclick="workList('+(page+1)+')">→</button>':"")+
    (!works.length?extraText("没有匹配作品，请检查标签或同步曲库","No works. Check tags or sync library."):"");
  $("scroller").scrollTop=0;
}
function recordings(i) {
  const w=works[i], albums=new Map();
  w.tracks.forEach(r=>{if(!albums.has(r.aid)) albums.set(r.aid,[]); albums.get(r.aid).push(r);});
  $("works").innerHTML='<button class="chip" onclick="workList('+Math.floor(i/60)+')">← '+esc(w.work||"—")+'</button>'+
    [...albums.values()].map((rows,k)=>'<button class="set-row" data-album="'+k+'"><div class="tx"><b>'+
    esc(rows[0].album||"—")+'</b><span>'+esc([rows[0].artist,rows[0].year].filter(Boolean).join(" · "))+'</span></div></button>').join("")+'<div id="movements"></div>';
  $("works").querySelectorAll("[data-album]").forEach(b=>b.onclick=()=>{
    $("movements").innerHTML=trackButtons([...albums.values()][Number(b.dataset.album)]);
  });
  $("works").querySelector("[data-album]")?.click();
  $("scroller").scrollTop=0;
}
async function jobAction(op,folder="",name="") {
  if(op==="clear-quality" && !confirm(extraText("清除这台播放器在本机的全部检测结果和频谱？音乐和文件索引会保留。","Clear this player’s analysis and charts on this computer? Music and the file index are kept."))) return;
  if(op==="scan" && !name && !confirm(extraText("将逐首读取完整音频。大型曲库可能需要数天，建议先抽样。继续？","Read full tracks? Large libraries can take days. Try a sample first."))) return;
  try {
    await extraPost({op:op==="pilot"?"scan":op,pilot:op==="pilot",folder,name});
    go("#/quality");
  } catch(e){toast(extraText("请在本机操作，并检查当前任务。","Use the host browser and check active jobs."),true);}
}
function jobSummary(d) {
  const states={running:"运行中",paused:"已暂停",done:"已完成",idle:"空闲",error:"失败，请检查共享连接或索引",stopping:"正在停止",cancelled:"已取消"};
  const state=extraText(states[d.state],d.state);
  const files=Number(d.files||0).toLocaleString(LANG)+extraText(" 个文件"," files");
  if(d.op==="index") {
    if(d.state==="done") {
      const summary=Object.entries(d.counts||{}).map(([name,n])=>
        name+" "+(d.unavailable?.includes(name)?extraText("未连接","unavailable"):n.toLocaleString(LANG)));
      return [extraText("索引已保存","Index saved"),files,...summary].join(" · ");
    }
    if(["error","cancelled"].includes(d.state)) return state+extraText(" · 原索引未更改"," · Index unchanged");
    const phases={connecting:extraText("连接共享目录","Connecting"),listing:extraText("读取目录","Listing folders"),
      walking:extraText("文件夹","Folders")+" "+d.done+" / "+d.total,saving:extraText("保存索引","Saving index")};
    return [state,d.name,phases[d.phase],files].filter(Boolean).join(" · ");
  }
  return [state,d.total ? d.done+" / "+d.total : "",d.name].filter(Boolean).join(" · ");
}
function renderQuality(body,d,token) {
  const chart=$("chart");
  body.innerHTML=qualityView(d);
  body.querySelectorAll("button.set-row").forEach((btn,i)=>{
    const r=d.rows[d.rows.length-1-i];
    if(btn.hasAttribute("data-chart")) btn.onclick=()=>spectrum(r.key,d);
  });
  if(chart?.childElementCount) $("chart").replaceWith(chart);
  if(!["running","paused","stopping"].includes(d.state)) return;
  extraTimer=setTimeout(async()=>{
    if(token!==navToken) return;
    try {
      const next=await extraRead("quality",(d.page||0)+":"+(d.category||"all"));
      if(token===navToken) renderQuality(body,next,token);
    } catch(e) {
      if(token!==navToken) return;
      renderQuality(body,d,token);
      $("job-status").textContent=extraText("暂时无法获取进度，正在重试…","Progress unavailable. Retrying…");
    }
  },2000);
}
function qualityLabel(result) {
  const labels={
    unknown:["有效帧不足","Too few active frames"],
    clear:["未检出稳定截止","No stable cutoff detected"],
    limited:["稳定带宽边界，需复核","Stable band edge · review"],
    upsample:["疑似升采样，需复核","Possible upsampling · review"],
    unsupported:["暂不支持此音频","Unsupported audio"],
    error:["读取或解码失败","Read or decode failed"]
  };
  return extraText(...(labels[result] || ["无法判断","Inconclusive"]));
}
const screeningTypes={
  all:["全部","All"],review:["需复核","Review"],dynamics:["动态","Dynamics"],
  spec:["规格","Format"],source:["音源","Source"],errors:["未完整检测","Incomplete"]
};
const findings={
  clipping:["疑似平顶削波","Possible clipping"],impulse:["孤立尖峰","Isolated impulses"],
  over:["真实峰值超 0 dBTP","True peak above 0 dBTP"],
  compressed:["疑似重度动态压缩","Possible heavy compression"],lowPlr:["动态余量偏小","Low peak-to-loudness ratio"],
  extension:["扩展名与内容不符","Extension mismatch"],codec:["曲库编码不符","Codec mismatch"],
  bits:["曲库位深不符","Bit depth mismatch"],rate:["曲库采样率不符","Rate mismatch"],
  padding:["低位持续为零","Zero-padded low bits"],resampled:["疑似升采样","Possible upsampling"],
  lossyCodec:["文件编码为有损","Lossy file codec"],edge:["稳定带宽边界","Stable band edge"],
  lowpass:["明显低通","Low bandwidth"],gaps:["频带空洞","Spectral gaps"],
  mp3Grid:["MP3 滤波器组痕迹","MP3 filter-bank pattern"],
  sineGrid:["正弦窗 MDCT 痕迹","Sine MDCT pattern"],kbdGrid:["KBD 窗 MDCT 痕迹","KBD MDCT pattern"],
  transcode:["疑似有损转码","Possible lossy transcode"]
};
function findingText(keys) {
  return (keys||[]).filter(k=>Object.hasOwnProperty.call(findings,k)).map(k=>extraText(...findings[k])).join(" · ");
}
function qualityView(d) {
  const button=(op,label)=>'<button class="chip" onclick="jobAction(\''+op+'\')">'+label+'</button> ';
  const active=["paused","running","stopping"].includes(d.state);
  const category=d.category||"all", counts=d.countsByType||{};
  const link=(page,type)=>'#/quality/'+page+':'+type;
  const row=r=>{
    const redraw=!r.chart && r.key && r.result!=="unsupported" && d.local && !active && d.available;
    const flags=["dynamics","spec","source"].flatMap(k=>(r[k]||[]).slice(0,1));
    return '<button class="set-row" '+(r.key?'data-chart':'disabled')+'><div class="tx"><b>'+
      esc(r.name)+'</b><span>'+esc(r.folder)+'</span><span class="'+(flags.length?"qa-alert":"")+'">'+
      (findingText(flags)||qualityLabel(r.result))+
      (redraw?extraText(" · 可重新生成频谱"," · Chart can be regenerated"):"")+'</span></div></button>';
  };
  return '<p class="note">'+extraText("分别检查动态、文件规格和有损转码痕迹。检测仅供复核，不会改动音乐。","Screen dynamics, file format and transcoding clues independently. Read-only results for review.")+'</p>'+
    (d.state==="stopping" || d.phase==="saving" ? "" : d.local ? (active ? button(d.state==="paused"?"resume":"pause",d.state==="paused"?extraText("继续","Resume"):extraText("暂停","Pause"))+button("cancel",extraText("停止","Stop")) :
      button("index",extraText("更新文件索引","Refresh index"))+(d.available?button("pilot",extraText("抽样至多 100 首","Sample up to 100"))+button("scan",extraText("检测全库","Scan library")):"")+
      button("clear-quality",extraText("清除检测记录","Clear results"))):
      extraText("请在 Mac 本机启动任务","Start jobs on the Mac"))+
    '<p class="note" role="status" id="job-status">'+esc(jobSummary(d))+'</p>'+
    (d.op==="index" && d.state==="done" ? '<a class="chip" href="#/folders">'+extraText("浏览文件夹","Browse folders")+'</a>' : "")+
    '<div id="chart" aria-live="polite"></div>'+
    '<h3>'+extraText("检测记录","Results")+'</h3><div class="qa-nav">'+
    Object.entries(screeningTypes).map(([key,label])=>'<a class="chip" href="'+link(0,key)+'"'+
      (category===key?' aria-current="page"':"")+'>'+extraText(...label)+' '+(counts[key]||0)+'</a>').join("")+'</div>'+
    (d.rows.length?'<p class="note">'+extraText("一首歌可有多项提示。最近 100 张图保留在本机。","Flags can overlap. The latest 100 plots are kept locally.")+'</p>':
      '<p class="note">'+extraText("暂无符合条件的记录。","No matching results.")+'</p>')+
    (d.page?'<a class="chip" href="'+link(d.page-1,category)+'">'+extraText("上一页","Previous")+'</a> ':"")+
    (d.more?'<a class="chip" href="'+link(d.page+1,category)+'">'+extraText("下一页","Next")+'</a>':"")+
    d.rows.slice().reverse().map(row).join("");
}

// One sequential palette for the image and its relative-power scale.
const spectrumPalette=Array.from({length:256},(_,v)=>{
  const stops=[[10,7,24],[48,22,84],[108,36,113],[175,53,104],[231,93,77],[252,173,93],[255,247,189]];
  const n=v*(stops.length-1)/255, i=Math.min(stops.length-2,Math.floor(n));
  return "rgb("+stops[i].map((c,j)=>Math.round(c+(stops[i+1][j]-c)*(n-i))).join(",")+")";
});
function spectrumSummary(d) {
  const step=d.rate/(2*(d.analysisBands||d.bands));
  const parts=[qualityLabel(d.result),d.rate/1000+" kHz · "+d.channels+" ch",fmt(d.seconds),
    extraText("有效帧 ","Active frames ")+d.frames+"/"+d.totalFrames,
    extraText("候选命中 ","Matching frames ")+d.hits+"/"+d.frames,
    "Hann "+d.fft+" · "+extraText("步长 ","Hop ")+d.hop,
    d.image.length+" × "+d.bands+" · "+extraText("检测步长 ","Detection step ")+step.toFixed(1)+" Hz/"+extraText("带","band"),
    extraText("搜索范围 ","Search range ")+(d.minBand*step/1000).toFixed(2)+"–"+(d.maxBand*step/1000).toFixed(2)+" kHz"];
  if(d.hz && d.hits) parts.push((["limited","upsample"].includes(d.result)?
    extraText("稳定边界约 ","Stable edge near "):extraText("弱候选约 ","Weak candidate near "))+
    (d.hz/1000).toFixed(2)+" kHz (±1 "+extraText("频带","band")+")");
  parts.push(extraText("各声道功率相加，按时间格保留峰值。0 dB 取全曲最强频带，颜色不能跨曲比较。",
    "Peak per time bucket, summed across channels. 0 dB is this track’s strongest band. Colours are track-relative."));
  return parts.join(" · ");
}
function drawSpectrum(canvas,d) {
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w || !h) return;
  const ratio=Math.min(3,window.devicePixelRatio||1);
  canvas.width=Math.round(w*ratio); canvas.height=Math.round(h*ratio);
  const c=canvas.getContext("2d"), x=48,y=25,dx=w-x-24,dy=h-y-87;
  c.scale(ratio,ratio);
  const tile=document.createElement("canvas");
  tile.width=d.image.length; tile.height=d.bands;
  const pixels=tile.getContext("2d");
  d.image.forEach((col,i)=>{
    for(let j=0;j<d.bands;j++){
      pixels.fillStyle=spectrumPalette[parseInt(col.slice(2*j,2*j+2),16)];
      pixels.fillRect(i,d.bands-1-j,1,1);
    }
  });
  c.imageSmoothingEnabled=false;
  c.drawImage(tile,x,y,dx,dy);
  c.fillStyle="#e4e2ec"; c.font="12px system-ui";
  c.strokeStyle="rgba(255,255,255,.23)";
  const line=(a,b,u,v)=>{c.beginPath();c.moveTo(a,b);c.lineTo(u,v);c.stroke();};
  c.fillText("kHz",5,15);
  c.textAlign="right";
  for(let i=0;i<=5;i++){
    const sy=y+dy*(1-i/5);
    line(x,sy,x+dx,sy);
    c.fillText(String(+(d.rate*i/10000).toFixed(2)),x-6,sy+4);
  }
  if(d.hz && ["limited","upsample"].includes(d.result)){
    const sy=y+dy*(1-2*d.hz/d.rate);
    c.setLineDash([5,4]); c.strokeStyle="#fff"; line(x,sy,x+dx,sy);
    c.setLineDash([]); c.strokeStyle="rgba(255,255,255,.23)";
  }
  const nt=Math.max(1,Math.min(8,Math.floor(dx/75),Math.floor(d.seconds)));
  for(let i=0;i<=nt;i++){
    const sx=x+dx*i/nt, secs=d.seconds*i/nt;
    line(sx,y,sx,y+dy);
    c.textAlign=i===0?"left":i===nt?"right":"center";
    c.fillText(d.seconds<10?secs.toFixed(2)+" s":fmt(secs),sx,y+dy+17);
  }
  c.textAlign="center";
  c.fillText(extraText("时间","Time"),x+dx/2,y+dy+34);
  c.textAlign="left"; c.fillText("dB",10,h-24);
  for(let i=0;i<256;i++){
    c.fillStyle=spectrumPalette[i];
    c.fillRect(x+i*dx/256,h-34,dx/256+0.5,10);
  }
  c.fillStyle="#e4e2ec"; c.textAlign="center";
  const ticks=dx<240?2:5;
  for(let i=0;i<=ticks;i++) c.fillText(String(d.floorDb+(d.ceilingDb-d.floorDb)*i/ticks),x+dx*i/ticks,h-7);
}
function drawWave(canvas,d) {
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w || !h) return;
  const ratio=Math.min(3,window.devicePixelRatio||1);
  canvas.width=Math.round(w*ratio); canvas.height=Math.round(h*ratio);
  const c=canvas.getContext("2d"), left=44, width=w-64, mid=h*.29, top=h*.59, height=h-top-32;
  c.scale(ratio,ratio);
  c.font="11px system-ui"; c.fillStyle="#ddd9e8";
  c.fillText("PCM",5,mid); c.fillText("0 dB",5,top); c.fillText("−60",5,top+height);
  c.fillText("0:00",left,h-9); c.textAlign="right";c.fillText(fmt(d.seconds),w-18,h-9);
  c.fillStyle="#ffffff28";
  for(const y of [mid,top,top+height/2,top+height]) c.fillRect(left,y,width,1);
  c.fillStyle="#ffac69"; c.strokeStyle="#d3b3ff";c.lineWidth=1.6;
  const step=width/d.wave.length;
  c.beginPath();
  d.wave.forEach(([lo,hi,db],i)=>{
    const x=left+i*step, peak=Math.min(1,hi), trough=Math.max(-1,lo);
    c.fillRect(x,mid-peak*mid*.86,step+.3,Math.max(1,(peak-trough)*mid*.86));
    const y=top+height*Math.min(1,Math.max(0,-(db??-60)/60));
    c.lineTo(x+step/2,y);
  });
  c.stroke();
  c.fillStyle="#ff646f";
  for(const t of [d.firstClip,d.firstSpike]) {
    if(Number.isFinite(t)) c.fillRect(left+t/d.seconds*width,10,2,top+height-10);
  }
}
function qualityEvidence(d) {
  const empty=extraText("证据不足","Inconclusive"), quiet=extraText("未见明显异常","No flag");
  const metric=(n,unit,places=1)=>Number.isFinite(n)?n.toFixed(places)+" "+unit:"—";
  const rate=n=>n?Number((n/1000).toFixed(3))+" kHz":"";
  const spec=(codec,bits,hz)=>[codec?.toUpperCase(),bits?bits+" bit":"",rate(hz)].filter(Boolean).join(" · ");
  const items=(pairs)=>'<dl class="qa-metrics">'+pairs.map(([k,v])=>'<div><dt>'+esc(k)+'</dt><dd>'+esc(String(v))+'</dd></div>').join("")+'</dl>';
  const sections=["dynamics","spec","source"].map(key=>{
    let fallback=quiet;
    if(d.dop || d.result==="unsupported" || (key==="dynamics" && (d.blocks<10 || d.lufs==null)) ||
       (key==="source" && ![d.mp3Grid,d.sineGrid,d.kbdGrid].some(Boolean))) fallback=empty;
    return [extraText(...screeningTypes[key]),findingText(d[key])||fallback];
  });
  let output=items(sections)+'<p class="note">'+esc(spec(d.codec,d.bits,d.rate))+(d.float?" · Float":"")+
      (d.dop?" · DoP":"")+" · "+fmt(d.seconds)+'</p>';
  const e=d.expected||{};
  if(Object.keys(e).length) output+='<p class="note">'+extraText("HAP 曲库 · ","HAP catalog · ")+esc(spec(e.codec,e.bits,e.rate))+'</p>';
  if(d.result==="unsupported") return output+'<p class="note">'+extraText("当前仅分析单声道、双声道 PCM、FLAC 和 ALAC，不分析 DoP。","Only mono/stereo PCM, FLAC and ALAC are analysed. DoP is excluded.")+'</p>';
  const at=t=>Number.isFinite(t)?" · "+metric(t,"s",3):"";
  const grid=g=>g?g.ratio.toFixed(2)+" / "+g.repeat.toFixed(2):"—";
  output+='<details class="qa-evidence"><summary>'+extraText("查看检测依据","Measurement details")+'</summary>'+
    items([
      [extraText("综合响度","Integrated"),metric(d.lufs,"LUFS")],["True Peak",metric(d.truePeak,"dBTP")],
      ["PLR",metric(d.plr,"dB")],["LRA",metric(d.lra,"LU")],["RMS",metric(d.rms,"dBFS")],
      ["Crest factor",metric(d.crest,"dB")],[extraText("采样峰值","Sample peak"),metric(d.samplePeak,"dBFS")],
      [extraText("平顶段 / 首次","Flat runs / first"),d.clips+at(d.firstClip)],
      [extraText("孤立尖峰 / 首次","Impulses / first"),d.spikes+at(d.firstSpike)],
      [extraText("低峰均比片段","Low crest blocks"),d.denseBlocks+" / "+d.blocks],
      [extraText("接近满幅片段","Near-rail blocks"),d.peakBlocks+" / "+d.blocks],
      [extraText("样本占用位数","Occupied bits"),metric(d.occupiedBits,"bit",0)],
      [extraText("可能的原采样率","Possible source rate"),rate(d.sourceRate)||"—"],
      [extraText("候选截止","Candidate edge"),d.hz?rate(d.hz):"—"],
      [extraText("边界平均下降","Mean edge drop"),metric(d.dropDb,"dB")],
      [extraText("边界下降斜率","Edge slope"),metric(d.slopeDbPerKHz,"dB/kHz")],
      [extraText("频带空洞帧","Gap frames"),d.gapFrames+" / "+d.richFrames],
      ["MP3",grid(d.mp3Grid)],["MDCT · Sine",grid(d.sineGrid)],["MDCT · KBD",grid(d.kbdGrid)]
    ])+'<p class="note">'+extraText("动态片段每段 400 毫秒。编码痕迹显示对齐峰值与背景的比值及两组中较弱的比值，不代表概率。低通、低位补零和动态压缩均不能单独证明有损转码。— 表示未取得可靠读数。",
    "Dynamics use 400 ms blocks. Grid values show alignment peak/background and the weaker split ratio, not probabilities. Band limits, padding and compression alone cannot establish transcoding. — means no reliable reading.")+'</p></details>';
  return output;
}
let chartRequest=0, chartObserver;
async function spectrum(key,state) {
  const chart=$("chart"), request=++chartRequest;
  chartObserver?.disconnect();
  chart.innerHTML='<p class="note">…</p>';
  try {
    const d=await extraRead("spectrum",key);
    if(!chart.isConnected || request!==chartRequest) return;
    if(d.schema!==3) throw Error();
    chart.innerHTML='<h3></h3>'+qualityEvidence(d);
    chart.querySelector("h3").textContent=d.name;
    if(d.image?.length && d.wave?.length && d.reference==="peak-band-power") {
      chart.insertAdjacentHTML("beforeend",'<div class="qa-nav"><button class="chip" aria-pressed="true">'+
        extraText("频谱","Spectrum")+'</button><button class="chip" aria-pressed="false">'+extraText("波形与动态","Waveform & dynamics")+
        '</button></div><canvas role="img" aria-describedby="chart-summary"></canvas><p class="note" id="chart-summary"></p>');
      const canvas=chart.querySelector("canvas"), tabs=[...chart.querySelectorAll("button")];
      let selected=0;
      const paint=()=>selected?drawWave(canvas,d):drawSpectrum(canvas,d);
      const select=i=>{
        selected=i;
        tabs.forEach((tab,j)=>tab.setAttribute("aria-pressed",String(j===i)));
        canvas.setAttribute("aria-label",tabs[i].textContent);
        $("chart-summary").textContent=i?
          extraText("橙色为采样波形，紫色为分段 RMS（dBFS）。红线标出首次平顶或孤立尖峰。","Orange shows sample range, violet shows RMS per bucket (dBFS). Red marks the first flat run or impulse.")+
            " · PLR "+(d.plr?.toFixed(1)??"—")+" dB":spectrumSummary(d);
        paint();
      };
      tabs.forEach((tab,i)=>tab.onclick=()=>select(i));
      select(0);
      if(window.ResizeObserver) {
        chartObserver=new ResizeObserver((entries,observer)=>{
          if(canvas.isConnected) paint(); else observer.disconnect();
        });
        chartObserver.observe(canvas);
      }
    } else if(d.result!=="unsupported" && state.local && state.available &&
              !["running","paused","stopping"].includes(state.state)) {
      const redraw=document.createElement("button");
      redraw.className="chip";
      redraw.textContent=extraText("重新读取并生成图表","Read again to regenerate plots");
      redraw.onclick=()=>jobAction("scan",d.folder,d.name);
      chart.append(redraw);
    }
  } catch(e) {
    if(request!==chartRequest || !chart.isConnected) return;
    chart.textContent=extraText("记录不可用，请刷新或重新检测。","Results unavailable. Refresh or scan again.");
  }
  chart.scrollIntoView({block:"center"});
}
async function viewExtra(view,args,token) {
  const kind=CURRENT.name, q=args[0]||"";
  if(kind==="classical" && !pref("classical")) {go("#/library");return;}
  const title={classical:extraText("古典音乐","Classical"),folders:extraText("文件夹","Folders"),
    quality:extraText("音质检测与索引","Audio quality & index"),stats:extraText("统计与重复曲目","Statistics & duplicates")}[kind];
  view.innerHTML=topbar(title,true)+'<div class="wrap"><h1>'+title+'</h1><div id="extra-body"></div></div>';
  const d=await extraRead(kind,q);
  if(token!==navToken) return;
  const body=$("extra-body");
  if(kind==="folders") body.innerHTML=folderView(d,q);
  if(kind==="classical") {
    works=workSource=d.works;
    body.innerHTML='<form id="music-query"><input class="sel" value="'+esc(q)+'" placeholder="'+extraText("作品、作曲家、艺术家、专辑","Work, composer, artist, album")+'"><button class="chip">'+t("web.nav.search")+'</button></form><div id="works"></div>';
    $("music-query").onsubmit=e=>{e.preventDefault(); go("#/classical/"+encodeURIComponent(e.target.elements[0].value));};
    const filters=document.createElement("div");
    filters.className="chips";
    for(const [field,label] of [["composer",extraText("作曲家","Composer")],["artist",extraText("演奏者","Artist")],["genre",extraText("体裁","Genre")]]) {
      const select=document.createElement("select");
      select.className="sel";
      select.add(new Option(label,""));
      const values=new Set(workSource.flatMap(w=>w.tracks.map(t=>t[field])).filter(Boolean));
      for (const v of Array.from(values).sort()) select.add(new Option(v,v));
      select.dataset.field=field;
      select.onchange=()=>{
        const chosen=[...filters.children].filter(s=>s.value);
        works=workSource.map(w=>({...w,tracks:w.tracks.filter(r=>chosen.every(s=>r[s.dataset.field]===s.value))})).filter(w=>w.tracks.length);
        workList();
      };
      if(values.size) filters.append(select);
    }
    $("works").before(filters);
    workList();
  }
  if(kind==="stats") body.innerHTML='<p class="note">'+d.tracks+extraText(" 首曲目 · "," tracks · ")+d.albums+extraText(" 张专辑 · "," albums · ")+d.folders+extraText(" 个文件夹"," folders")+'</p>'+
    '<h3>'+extraText("同专辑、同名、同时长的候选组","Same album, title and duration")+' · '+d.duplicates.length+'</h3>'+
    d.duplicates.map(g=>'<details class="set-card"><summary>'+esc(g[0].name)+'</summary>'+g.map(r=>'<p class="note">'+esc([r.album,r.folder,r.file,r.trackid].join(" / "))+'</p>').join("")+'</details>').join("");
  if(kind==="quality") renderQuality(body,d,token);
}
