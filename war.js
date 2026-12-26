/* War β: modul terpisah, hanya membaca API Torn. Tidak ada serangan otomatis. */
(()=>{
const box=document.getElementById("war"),esc=s=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
const tr=(id,en)=>S.cfg.lang==="en"?en:id;
let manual="";try{manual=localStorage.getItem("ttWarId")||""}catch(e){}
let on=false,busy=false,own=0,war=null,foe=null,list=[],chain=null,at=0,warAt=0,err="",run=0;
const get=k=>{try{return localStorage.getItem(k)||""}catch(e){return""}},put=(k,v)=>{try{localStorage.setItem(k,v)}catch(e){}};
let ffKey=get("ttWarFFKey"),ffOn=get("ttWarFFOn")==="1",ffBusy=false,ffNext=0,ffMsg="";
const ff={};
// Perkiraan FFScouter disimpan 30 menit; gagal di sini tidak mengganggu data Torn
async function loadFF(){
 if(!ffOn||!ffKey||ffBusy||Date.now()<ffNext)return;
 const ids=list.map(m=>+m.id).filter(i=>!ff[i]||Date.now()-ff[i].t>18e5);
 if(!ids.length)return;
 ffBusy=true;const key=ffKey;
 try{
  for(let i=0;i<ids.length;i+=205){
   const part=ids.slice(i,i+205),r=await fetch(`https://ffscouter.com/api/v1/get-stats?key=${encodeURIComponent(key)}&targets=${part.join(",")}`);
   const d=await r.json();
   if(key!==ffKey)break;
   if(!Array.isArray(d))throw new Error(d.error||"HTTP "+r.status);
   part.forEach(id=>ff[id]={t:Date.now()});
   d.forEach(x=>ff[x.player_id]={t:Date.now(),f:x.fair_fight,b:x.bs_estimate_human});
  }
  ffMsg="";
 }catch(e){ffMsg="FFScouter: "+(e instanceof TypeError?tr("tidak bisa dihubungi (jaringan atau diblokir browser/CORS)","unreachable (network or blocked by browser/CORS)"):e.message);ffNext=Date.now()+6e4}
 ffBusy=false;draw();
}
async function api(path){
 const r=await fetch(`https://api.torn.com/v2/${path}?key=${encodeURIComponent(S.cfg.key)}&comment=TornTracker`,{cache:"no-store"});
 const d=await r.json();
 if(d.error)throw new Error(d.error.error||"API error "+d.error.code);
 return d;
}
async function load(){
 if(busy||!on||document.hidden)return;
 if(!S.cfg.key){err=tr("Isi API key dulu di Setelan.","Add your API key in Settings first.");return draw()}
 busy=true;const my=run,now=Date.now();
 try{
  if(!manual&&(!warAt||now-warAt>6e4)){
   if(!own)own=(await api("faction/basic")).basic.id;
   const w=(await api("faction/wars")).wars?.ranked;
   const live=w&&(!w.end||w.end*1000>now);
   war=live?w:null;warAt=now;
  }
  const id=manual||war?.factions.find(f=>f.id!==own)?.id;
  if(!id){list=[];foe=null}
  else{
   const m=(await api(`faction/${id}/members`)).members;
   if(my===run){list=Array.isArray(m)?m:Object.entries(m||{}).map(([i,v])=>({id:+i,...v}));foe={id,name:war?.factions.find(f=>f.id===+id)?.name}}
  }
  try{const c=(await api("faction/chain")).chain;chain=c&&c.current?{n:c.current,max:c.max,end:c.timeout>1e9?c.timeout*1000:Date.now()+c.timeout*1000}:null}catch(e){chain=null}
  if(my===run){at=Date.now();err=""}
 }catch(e){err=e.message}
 busy=false;
 if(my!==run)load();else{draw();loadFF()}
}
const rank=m=>({Okay:0,Hospital:1,Jail:2,Abroad:3,Traveling:4}[m.status?.state]??5);
const left=t=>{const s=Math.max(0,Math.round((t-Date.now())/1000));return (s>=3600?Math.floor(s/3600)+"j ":"")+Math.floor(s%3600/60)+":"+String(s%60).padStart(2,"0")};
function card(m){
 const st=m.status||{},ok=st.state==="Okay",u=(st.until||0)*1000;
 const col=ok?"ok":st.state==="Hospital"||st.state==="Jail"?"wr":"mut";
 return`<div class="card"><div class="nm">${esc(m.name)} · Lv ${esc(m.level)}</div>
 <div class="row"><b style="color:var(--${col})">${ok?tr("Siap diserang","Ready"):esc(st.description||st.state)}</b>${u>Date.now()?` <b data-end="${u}">${left(u)}</b>`:""}</div>
 ${ffOn&&ff[m.id]?`<div class="row">FF <b>${ff[m.id].f!=null?(+ff[m.id].f).toFixed(2):"?"}</b> · ${tr("stat","stats")} ±<b>${esc(ff[m.id].b||"?")}</b></div>`:""}
 <div class="row">${esc(m.last_action?.status)} · ${esc(m.last_action?.relative)}</div>
 <a class="go" target="_blank" rel="noopener" href="https://www.torn.com/loader.php?sid=attack&user2ID=${+m.id}">Attack</a></div>`;
}
function draw(){
 const body=box.querySelector("#wbody");if(!body)return;
 const s=war?.factions,sorted=[...list].sort((a,b)=>rank(a)-rank(b)||(a.status?.until||0)-(b.status?.until||0)||a.level-b.level);
 const head=[
  err&&`<div class="adv warn">${esc(err)}</div>`,
  ffOn&&ffMsg&&`<div class="adv warn">${esc(ffMsg)}</div>`,
  !manual&&s&&`<div><b>${s.map(f=>`${esc(f.name)} ${+f.score||0}`).join(" — ")}</b> (target ${+war.target||"-"})${war.start*1000>Date.now()?` · ${tr("mulai dalam","starts in")} <b data-end="${war.start*1000}">${left(war.start*1000)}</b>`:""}</div>`,
  foe&&`<div>${tr("Musuh","Enemy")}: <b>${esc(foe.name||"ID "+foe.id)}</b> · ${list.filter(m=>m.status?.state==="Okay").length}/${list.length} ${tr("siap","ready")}</div>`,
  chain&&`<div><i class='i i-link'></i> Chain <b>${+chain.n}/${+chain.max}</b> · <b data-end="${chain.end}" data-chain>${left(chain.end)}</b></div>`,
  `<div>${tr("Diperbarui","Updated")} <b id="wage">${at?Math.round((Date.now()-at)/1000):"-"}</b> ${tr("detik lalu","s ago")}</div>`
 ].filter(Boolean).join("");
 const empty=!list.length&&at&&!err?`<p class="note">${tr("Tidak ada ranked war. Isi ID faksi untuk mode uji.","No ranked war. Enter a faction ID to test.")}</p>`:"";
 body.innerHTML=`<div class="rstat">${head}</div>${empty}<div class="grid">${sorted.map(card).join("")}</div>`;
}
box.innerHTML=`<div class="box" style="margin-bottom:10px"><span class="lbl" style="margin-top:0">${tr("ID faksi manual (kosongkan = otomatis)","Manual faction ID (empty = auto)")}</span><input id="wid" inputmode="numeric" value="${esc(manual)}"></div><div class="box" style="margin-bottom:10px"><label class="row"><input type="checkbox" id="wffon" style="width:auto" ${ffOn?"checked":""}> FFScouter</label><input id="wffkey" type="password" autocomplete="off" placeholder="${tr("Key yang terdaftar di FFScouter","Key registered with FFScouter")}" value="${esc(ffKey)}"><p class="note">${tr("Saat aktif, key ini dan ID anggota musuh dikirim ke ffscouter.com. Key disimpan di browser ini; penyimpanan di sisi FFScouter mengikuti kebijakan data mereka. Daftarkan key di ffscouter.com lebih dulu.","When on, this key and enemy member IDs are sent to ffscouter.com. The key is stored in this browser; FFScouter's own storage follows their data policy. Register the key at ffscouter.com first.")}</p></div><div id="wbody"></div>`;
const ffSet=()=>{ffOn=box.querySelector("#wffon").checked;ffKey=box.querySelector("#wffkey").value.trim();put("ttWarFFOn",ffOn?"1":"");put("ttWarFFKey",ffKey);for(const i in ff)delete ff[i];ffNext=0;ffMsg="";draw();loadFF()};
box.querySelector("#wffon").onchange=ffSet;box.querySelector("#wffkey").onchange=ffSet;
box.querySelector("#wid").onchange=e=>{manual=e.target.value.replace(/\D/g,"");e.target.value=manual;try{localStorage.setItem("ttWarId",manual)}catch(x){}run++;list=[];foe=null;at=0;warAt=0;err="";draw();load()};
setInterval(()=>{
 if(!on||document.hidden)return;
 box.querySelectorAll("[data-end]").forEach(el=>{el.textContent=left(+el.dataset.end);if("chain" in el.dataset)el.style.color=el.dataset.end-Date.now()<6e4?"var(--bad)":""});
 const a=box.querySelector("#wage");if(a&&at)a.textContent=Math.round((Date.now()-at)/1000);
},1000);
setInterval(load,20000);
window.War={set(v){const was=on;on=v;if(v&&!was){draw();load()}}};
})();
