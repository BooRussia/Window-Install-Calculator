// Local 3D drafts are scoped to the signed-in owner. Pricing stays out of
// verify_jobs.data, which is also used to construct public share responses.
const dbName="anchor-3d-quotes";
function transaction(scope,id,change) {
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(dbName,1);
    req.onupgradeneeded=()=>req.result.createObjectStore("drafts",{keyPath:["scope","id"]});
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{
      const db=req.result, tx=db.transaction("drafts",change?"readwrite":"readonly"),store=tx.objectStore("drafts");
      let value;
      const read=id ? store.get([scope,id]) : store.getAll(IDBKeyRange.bound([scope,""],[scope,"\uffff"]));
      read.onsuccess=()=>{
        value=read.result;
        if(change) {
          value={...value,...change,scope,id};
          store.put(value);
        }
      };
      tx.onabort=()=>{db.close();reject(tx.error || new Error("Storage unavailable."));};
      tx.oncomplete=()=>{db.close();resolve(value);};
    };
  });
}

// Compare the revision read at open with the one still on the server. A
// second phone must never silently replace edits from another device.
export function accountDrafts(client,check) {
  function table() { check(); return client.from("verify_workshop_drafts"); }
  return {
    async read(id) {
      const {data,error}=await table().select("draft,revision,saved_at").eq("verify_id",id).maybeSingle();
      if(error) throw error;
      check();
      return data;
    },
    async write(id,quote,revision) {
      const query=revision ? table().update({draft:quote}).eq("verify_id",id).eq("revision",revision)
        : table().insert({verify_id:id,draft:quote});
      const {data,error}=await query.select("revision,saved_at").maybeSingle();
      if(error?.code==="23505" || (!error&&!data))throw new Error("A newer draft is saved on another device. Reopen the job to load it. Your changes have not replaced it.");
      if(error)throw new Error("Could not save to Anchor. Check the connection and retry.");
      return data;
    }
  };
}

export async function jobLibrary(scope,id,back,extra=()=>({}),cloud=null) {
  const [prior,remote]=await Promise.all([
    transaction(scope,id).catch(e=>{if(!cloud)throw e;return null;}),
    cloud?.read(id).catch(()=>undefined)
  ]);
  let revision=remote?.revision;
  const cache=async(quote,stamp)=>transaction(scope,id,{...extra(),quote,saved:Date.now(),revision:stamp});
  const library={draft:remote?.draft ?? prior?.quote,back,cloud:!!cloud,offline:!!cloud && remote===undefined,
    async save(quote) {
      if(cloud){
        if(!quote)return;
        if(library.offline)throw new Error("Account storage was unavailable at open. Reopen the job when connected before editing.");
        const saved=await cloud.write(id,quote,revision);
        revision=saved.revision;
        library.draft=structuredClone(quote);
        await cache(quote,revision).catch(()=>{});
      } else {
        await cache(quote);
        library.draft=structuredClone(quote);
      }
    }};
  // A device-only draft predating sync can be recovered when the account
  // has none. Never write during a read or auto-replace another device.
  library.localOnly=!!cloud && remote===null && !!prior?.quote;
  return library;
}

export function checkModel(data) {
  const m=data?.model,rows=data?.openings;
  const pair=v=>Array.isArray(v)&&v.length>=2&&v.slice(0,2).every(Number.isFinite);
  const rules=["windowMO","roAdd","doorMOWidth","doorMOHeight","multiSlideMO","windowHeadMO","fieldCheck","fieldOk"];
  if (data?.schema!=="anchor-verify/1" || typeof data.job?.name!=="string" || !data.job.name.trim() ||
      !data.rules || !rules.every(key=>Number.isFinite(data.rules[key])) || !Array.isArray(data.orders) || !pair(m?.center) || !Array.isArray(m.roofs) ||
      !Array.isArray(m.outline) || m.outline.length<3 || !m.outline.every(p=>pair(p)&&m.edgeTypes?.[p[2]]) ||
      !Array.isArray(rows) || !rows.length || rows.length>2000 || new Set(rows.map(o=>o.id)).size!==rows.length ||
      !rows.every(o=>["frame","block"].includes(o.struct) && typeof o.id==="string" && /^[a-z0-9_-]{1,40}$/i.test(o.id) && pair(o.at) && o.style &&
        pair(o.order?.unit||o.plan?.size) && [o.style.n,o.style.gv,o.style.gh].every(n=>n==null||Number.isInteger(n)&&n>=0&&n<100)))
    throw new Error("Choose an Anchor 3D model JSON file with its plan and openings.");
  return data;
}

// Import only the model document. Never include local drafts, results or share settings.
export function accountModel(source) {
  const {schema,job,walk,orders,rules,model,openings}=checkModel(source);
  const slug=typeof job.slug==="string" && /^[a-z0-9-]{1,80}$/.test(job.slug) ? job.slug :
    job.name.toLowerCase().replace(/[^a-z0-9]+/g,"-").slice(0,80).replace(/^-+|-+$/g,"") || "model-"+crypto.randomUUID();
  return {schema,job:{...job,slug},walk,orders,rules,model,openings};
}

async function thumbnail(data) {
  const { mountVerify }=await import("./verify.js");
  const host=document.createElement("div");
  host.style.cssText="position:fixed;left:-2000px;top:0;width:840px;height:460px;visibility:hidden;pointer-events:none";
  document.body.append(host);
  try {return await mountVerify(host,{jobData:data,thumbnail:true,theme:"light"});}
  finally {host.remove();}
}

const dateLabel=ms=>ms ? new Date(ms).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}) : "";
export async function showDashboard(root,{scope,entries=[],workshop,close,theme="dark",onOpen,saveModel}) {
  let app=null,disposed=false,revision=0,selected=null;
  const cache=new Map();
  const $=s=>root.querySelector(s);
  function stop(){revision++;app?.destroy();app=null;}
  function fault(err) {
    const msg=$(".qd-message");
    if(msg){msg.hidden=false;msg.textContent=err.message;}else alert(err.message);
  }
  async function open(item) {
    if(item.remote) return onOpen(item);
    stop();
    const version=revision;
    const [{mountVerify},prior]=await Promise.all([import("./verify.js"),transaction(scope,item.id)]);
    if (disposed || revision!==version) return;
    selected=item;
    const results=prior?.results || structuredClone(item.results || {}), reviews=prior?.reviews || structuredClone(item.reviews || []);
    const library=await jobLibrary(scope,item.id,home,()=>({results,reviews}));
    if (disposed || revision!==version) return;
    // Save job snapshots the current results, even during a typing debounce.
    // Device-only models never use a share or owner transport.
    const store={results,canClear:false,onStatus(){},save(){}};
    const saveReview=async({p_opening:opening_id,p_code:code,p_confirm})=>{
      const i=reviews.findIndex(r=>r.opening_id===opening_id && r.code===code);
      if (p_confirm && i<0) reviews.push({opening_id,code});
      if (!p_confirm && i>=0) reviews.splice(i,1);
      return true;
    };
    async function mount(nextTheme,resume) {
      app?.destroy();
      theme=nextTheme;
      app=await mountVerify(root,{jobData:item.data,workshop,theme,library,store,reviews,saveReview,resume,
        onSunMode:(on,state)=>mount(on?"paper":"dark",state),onClose:home});
    }
    try {await mount(theme);}
    catch(e){await home();fault(e);}
  }
  async function home() {
    stop();selected=null;
    const version=revision;
    const drafts=await transaction(scope);
    if(disposed || revision!==version)return;
    const saved=new Map(drafts.map(d=>[d.id,d]));
    const items=[...entries,...drafts.filter(d=>d.local).map(d=>({id:d.id,data:d.local}))];
    items.sort((a,b)=>(saved.get(b.id)?.saved||0)-(saved.get(a.id)?.saved||0));
    root.innerHTML=`<section class="qd">
      <header><div><img src="/brand/anchor-mark.png" alt="">Anchor <span> / </span> 3D quotes</div>
        ${close?'<button data-qd-close>Back to Anchor</button>':'<small>Local workspace</small>'}</header>
      <main><div class="qd-title"><div><h1>3D quotes</h1><p>Open a model to review openings or work on its estimate.</p></div>
        <button class="qd-add">＋ Import model</button><input type="file" accept=".json,application/json" hidden></div>
      <div class="qd-message" hidden role="alert"></div>
      <div class="qd-bar"><b>Jobs <span>${items.length}</span></b><input type="search" placeholder="Search jobs" aria-label="Search jobs"></div>
      <div class="qd-grid"></div><p class="qd-empty" hidden>No matching 3D jobs.</p>
      <footer>${saveModel?"Import an Anchor 3D model (.json) to your private account. Save Workshop drafts to your account to use them on other devices.":"Imported models and Workshop drafts are saved on this device. Import an Anchor 3D model (.json) to add a job."}</footer>
      </main></section>`;
    const grid=$(".qd-grid"),search=$(".qd-bar input"),picker=$(".qd-title input");
    if(close) $("[data-qd-close]").onclick=close;
    $(".qd-add").onclick=()=>picker.click();
    picker.onchange=async()=>{
      const file=picker.files[0]; if(!file)return;
      const add=$(".qd-add");
      add.disabled=true;add.textContent="Importing…";
      try {
        if(file.size>1024*1024)throw new Error("Choose a model file under 1 MB.");
        const source=JSON.parse(await file.text());
        const local=saveModel?accountModel(source):checkModel(source);
        if(!saveModel)local.job.slug="local-"+crypto.randomUUID();
        const shot=await thumbnail(structuredClone(local));
        if(disposed || revision!==version)return;
        if(saveModel) {
          const entry=await saveModel(local);
          entries.unshift(entry);
          cache.set(entry.id,shot);
        } else {
          const id=local.job.slug;
          await transaction(scope,id,{local,saved:Date.now()});
          cache.set(id,shot);
        }
        if(!disposed && revision===version)await home();
      } catch(e){if(!disposed && revision===version)fault(e);}
      finally {picker.value="";add.disabled=false;add.textContent="＋ Import model";}
    };
    const cards=items.map(item=>{
      const card=document.createElement("button"), data=item.data, draft=saved.get(item.id);
      const ops=data.openings.filter(o=>o.kind!=="ohgd"&&!data.rules.byOthersKinds?.includes(o.kind));
      const windows=ops.filter(o=>o.kind==="window").length;
      const checked=Object.values(draft?.results||item.results||{}).filter(o=>o.status).length;
      card.className="qd-card";
      card.innerHTML=`<div class="qd-img"><span>Rendering model…</span><em>${data.job.planOnly||!data.orders?.length?"Plan only":"Orders attached"}</em></div>
      <div class="qd-info"><h2></h2><p>${windows} windows · ${ops.length-windows} doors</p><span aria-hidden="true">↗</span></div>
      <div class="qd-foot"><span>${checked?checked+" / "+ops.length+" checked":ops.length+" openings"}</span><span>${item.cloudSaved?"Saved "+dateLabel(item.cloudSaved):draft?.saved?"Saved "+dateLabel(draft.saved):item.remote?"Anchor job":"Ready to review"}</span></div>`;
      card.querySelector("h2").textContent=data.job.name||"Untitled model";
      card.onclick=()=>open(item).catch(fault);
      grid.append(card);return card;
    });
    search.oninput=()=>{
      cards.forEach((card,i)=>card.hidden=!String(items[i].data.job.name||"").toLowerCase().includes(search.value.toLowerCase().trim()));
      $(".qd-empty").hidden=cards.some(card=>!card.hidden);
    };
    search.oninput();
    for(const [i,item] of items.entries()) {
      if(disposed || version!==revision)return;
      const place=cards[i].querySelector(".qd-img span");
      try {
        if(!cache.has(item.id)) {
          await new Promise(resolve=>requestAnimationFrame(resolve));
          if(disposed || version!==revision)return;
          cache.set(item.id,await thumbnail(item.data));
        }
        const img=new Image();img.alt="";img.src=cache.get(item.id);place.replaceWith(img);
      } catch(e){place.textContent="Preview unavailable";}
    }
  }
  const ready=home().catch(fault);
  return {ready,home,get app(){return app;},get selected(){return selected;},destroy(){disposed=true;stop();}};
}
