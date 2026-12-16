// Private, in-memory quote view. Only the owner route supplies the Anchor bridge.
const escape = s => String(s ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const usd = new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
const money = n => Number.isFinite(n) ? usd.format(n) : "—";
const compact = n => Number(n.toFixed(2)).toLocaleString("en-US");
const options = (items,value) => items.map(([key,text])=>`<option value="${escape(key)}" ${key===value?"selected":""}>${escape(text)}</option>`).join("");
const kinds = [["window","Window"],["swing","Single swing"],["double","Double swing"],["slider","Sliding"],["bifold","Bifold"]];
const dims = [["mo","Masonry"],["ro","Rough"],["nominal","Unit"]];
const kindOf = o => o.isBifold ? "bifold" : o.isSlider ? "slider" : o.isSwing ? (o.panels===2 ? "double" : "swing") : "window";
// 75.5 → 75½″ (nearest ⅛″, the way it reads on a tape)
const inch = n => {
  if (!Number.isFinite(n)) return "—";
  let w = Math.floor(n), e = Math.round((n - w) * 8);
  if (e === 8) { w++; e = 0; }
  return w + (["","⅛","¼","⅜","½","⅝","¾","⅞"][e]) + "″";
};
const MARK = /^\s*([A-Z]{1,3}-?\d{1,3}[A-Za-z]?)(?=$|[\s·:,\-–—])[\s·:,\-–—]*(.*)$/;
// Every row gets a plan mark for the cut list: its own, one read off the front of
// the room ("W1 · Garage"), or the next free W#/D# for that kind.
export function markRows(rows) {
  if (!rows) return rows;
  const used = new Set(), next = { W:0, D:0 };
  const read = o => o.mark ? { mark:o.mark, place:o.place ?? o.room } : (m => m && { mark:m[1].replace("-",""), place:m[2].trim() })(String(o.room||"").match(MARK));
  const found = rows.map(read);
  found.forEach(f => f && used.add(f.mark));
  return rows.map((o,i) => {
    if (found[i]) return { ...o, ...found[i] };
    const k = o.isSwing||o.isSlider||o.isBifold ? "D" : "W";
    let id; do id = k + (++next[k]); while (used.has(id));
    used.add(id);
    return { ...o, mark:id, place:o.room };
  });
}

export function modelTakeoff(job) {
  return job.openings.filter(o=>!o.byOthers).map(o=>{
    // Use one assembled opening per installation, even for mulled units.
    const size = o.struct==="frame" ? o.ro : o.mo;
    const type = o.order?.type || o.plan?.type || "";
    const isSlider = o.rule==="multislide" || /slide|sliding|sgd/i.test(type);
    const isBifold = /bifold/i.test(type);
    const isSwing = o.kind==="door" && !isSlider && !isBifold;
    const panels = Number(o.order?.panels || o.plan?.panels || ((isBifold || isSlider) && o.style?.n)) || (isSwing ? (type==="FRENCH" ? 2 : 1) : null);
    return { room:[o.id,o.room].filter(Boolean).join(" · "), mark:o.id, place:o.room||"", qty:1, panels, isSlider,isBifold,isSwing,
      noBuck:o.struct==="frame", dimType:"mo", rawWidth:size?.[0], rawHeight:size?.[1] };
  });
}

export function orderSummary(orders) {
  const amounts = orders.map(o => {
    const raw = String(o.total ?? "").trim().replace(/^[$]/,"");
    return /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw) ? Number(raw.replace(/,/g,"")) : null;
  });
  const complete = amounts.length>0 && amounts.every(Number.isFinite);
  return { amounts, total:complete ? amounts.reduce((s,n)=>s+n,0) : null };
}

export function installRows(rows) {
  return rows?.filter(o=>!o.supplyOnly && !o.byOthers && o.kind!=="interior") ?? rows;
}
export function doorRequest(doors,selection) {
  const cell=value=>{
    const raw=String(value??"");
    return '"'+(/^\s*[=+@-]/.test(raw)?"'":"")+raw.replace(/"/g,'""')+'"';
  };
  return [["Mark","Room","Type","Width (in)","Height (in)","Leaves","Scope","Review"],
    ...doors.filter(d=>selection.has(d.id)).map(d=>[d.id,d.room,d.type,d.width,d.height,d.leaves,
      "Supply only - installed by others",d.width&&d.height?"Confirm size, handing and specs":"Size required - hold for review"])]
    .map(row=>row.map(cell).join(",")).join("\r\n");
}

export function createWorkshop(root,job,bridge,hide,library) {
  const {saved,savedPrice,defaults,choices} = bridge.setup();
  const model = modelTakeoff(job);
  const sources = { model:{ name:"3D model", rows:model, settings:{...defaults,jobName:job.job.name,
    houseType:model.some(r=>!r.noBuck) ? "Block Framed" : "Stick Framed"} } };
  if (saved) sources.saved = {name:"Linked quote",rows:null,settings:saved};
  const orders = job.orders || [], vendor = orderSummary(orders);
  let cost = vendor.total, active = saved ? "saved" : "model", visible=false, busy=false, message="", error="", cutView="opening";
  const draft=library?.draft;
  const doors=job.model?.interior?.doors||[];
  const selectedDoors=new Set(doors.filter(d=>draft?.interiorIds?.includes(d.id)).map(d=>d.id));
  if (draft) {
    if (draft.model) sources.model=draft.model;
    if (draft.schedule) sources.schedule=draft.schedule;
    if (saved && draft.overrides) Object.assign(saved,draft.overrides);
    if (sources[draft.active]) active=draft.active;
    cost=draft.cost;
  }
  let priced=null;
  const $ = selector => root.querySelector(selector);
  const data = ()=>sources[active];
  const field = (key,title) => `<label>${title}<select data-setting="${key}">${options(choices[key].map(k=>[k,k]),data().settings[key])}</select></label>`;
  const toggle = (key,title) => `<label class="qw-check"><input type="checkbox" data-setting="${key}" ${data().settings[key]?"checked":""}>${title}</label>`;
  const PART = { Head:"head", Sill:"sill", Jamb:"jamb" };
  const cutsHTML = (stock,byOpening,yard,lumber,floors) => `
    <div class="qw-cutbar"><p>${escape(yard)} · ${escape(lumber)}${floors>1?" · repeat × "+floors:""}</p>
      <button class="qw-primary qw-pdf" data-cut-pdf>${'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 11l5 5 5-5M5 21h14"/></svg>'}Cut list PDF</button></div>
    <div class="qw-seg" role="tablist"><button role="tab" data-cut-view="opening" aria-selected="${cutView==="opening"}">By opening</button><button role="tab" data-cut-view="board" aria-selected="${cutView==="board"}">By board</button></div>
    <div class="qw-byop" data-cut-pane="opening" ${cutView==="opening"?"":"hidden"}>${(byOpening||[]).map(op=>`<div class="qw-op">
      <b class="qw-mark">${escape(op.id)}</b><small>${escape(op.room)}</small>
      <div>${op.parts.map(p=>`<span class="qw-part ${PART[p.type]||""}"><i>${escape(p.type)}${p.splice?" pt "+p.splice:""}</i>${p.count>1?p.count+" × ":""}${inch(p.length)}</span>`).join("")}</div></div>`).join("")}</div>
    <div class="qw-boards" data-cut-pane="board" ${cutView==="board"?"":"hidden"}>${(stock.boards||[]).map(b=>`<div class="qw-board">
      <div class="qw-bhead"><b>Board ${b.n}</b><span>${b.stock/12} ft${b.drop>0?" · drop "+inch(b.drop):""}</span></div>
      ${b.cuts.map(c=>{const t=c.type.startsWith("Jamb")?"Jamb":c.type;return `<div class="qw-cut"><b class="qw-mark">${escape(c.opId)}</b><span class="qw-part ${PART[t]||""}"><i>${escape(c.type)}${c.splice?" pt "+c.splice:""}</i></span><strong>${inch(c.length)}</strong></div>`;}).join("")}</div>`).join("")}</div>`;
  const line = (k,v,sub="")=>`<div class="qw-line"><span>${escape(k)}${sub?`<small>${escape(sub)}</small>`:""}</span><b>${escape(v)}</b></div>`;
  const doorPicker=()=>doors.length?`<details class="qw-card qw-doors">
    <summary><h3>Interior doors</h3><b data-quantity>${selectedDoors.size} / ${doors.length}</b></summary>
    <p>Optional supply only · Installed by others. These doors add no labor, flashing or bucking. Include their supplier price in order cost only once.</p>
    <div class="qw-opts"><button data-all-doors>Select all</button><button data-no-doors>Clear</button></div>
    <div class="qw-doorlist">${doors.map(d=>`<label>
      <input type="checkbox" data-door="${escape(d.id)}" ${selectedDoors.has(d.id)?"checked":""}>
      <span><b>${escape(d.id)} · ${escape(d.room)}</b><small>${escape(d.type)} · ${escape(d.leaves)} ${d.leaves===1?"leaf":"leaves"}</small></span>
      <em>${d.width&&d.height?escape(d.width)+"″ × "+escape(d.height)+"″":"Verify size"}</em></label>`).join("")}</div>
    <button data-door-csv ${selectedDoors.size?"":"disabled"}>Export selected doors (.csv)</button>
    <p>Preliminary request for pricing. Verify dimensions, swing, handing and any rating requirements before ordering.</p>
    </details>`:"";
  const rowHTML = (o,i) => {
    const input = (key,label,value,min,step) => `<label>${label}<input type="number" inputmode="${step===1?"numeric":"decimal"}" data-row="${key}" min="${min}" step="${step}" value="${escape(value)}" required></label>`;
    return `<div class="qw-row" data-index="${i}">
      <div><b>${escape(o.room)}</b><button data-remove="${i}" aria-label="Remove row ${i+1} from estimate">Remove</button></div>
      <label>Opening<select data-row="kind">${options(kinds,kindOf(o))}</select></label>
      <label>Size given<select data-row="dimType">${options(o.noBuck && active==="model" ? [["mo","Actual R/O"]] : dims,o.dimType)}</select></label>
      ${input("qty","Qty",o.qty,1,1)}
      ${input("rawWidth","Width (in)",o.rawWidth,.01,"any")}${input("rawHeight","Height (in)",o.rawHeight,.01,"any")}
      ${o.isSlider||o.isBifold ? input("panels","Panels",o.panels||"",2,1) : ""}
      ${active==="schedule"?`<label class="qw-check"><input type="checkbox" data-row="supplyOnly" ${o.supplyOnly?"checked":""}>Supply only</label>`:""}
      ${o.isSwing ? `<label class="qw-check"><input type="checkbox" data-row="flashing" ${o.flashing!==false?"checked":""}>Flashing</label>`:""}
      ${data().settings.houseType==="Block Framed" ? `<label class="qw-check"><input type="checkbox" data-row="noBuck" ${o.noBuck?"":"checked"}>Buck</label>`:""}
    </div>`;
  };
  function render(expand=false) {
    if (!visible) return;
    const rowScroll = $(".qw-rows")?.scrollTop || 0;
    const {rows,settings:s} = data();
    const n=rows?.reduce((n,o)=>n+o.qty,0);
    root.innerHTML=`<header class="qw-head">
      <div><b>Workshop</b><small>${escape(job.job.name)}</small></div>
      ${library ? '<button data-vf="jobs" class="qw-save">Save &amp; exit</button>' : ""}
      <button data-show title="Hide all pricing and return to the model">Show mode <span>↗</span></button>
    </header>
    <div class="qw-body"><main>
      ${library?`<div class="qw-draft"><button data-vf="save-job">${library.cloud?"Save to account":"Save draft"}</button><small data-draft-status role="status">${library.localOnly?"This device has an older draft. Save to sync it.":library.cloud?"Private to your account":"On this device"}</small></div>`:""}
      <div class="qw-title"><div><small>PRIVATE ESTIMATE</small><h2>Installation quote</h2></div>
      <select aria-label="Quote source" data-source>${options(Object.entries(sources).map(([k,v])=>[k,v.name]),active)}</select></div>
      <section class="qw-card">
        ${job.job.planOnly ? '<div class="qw-plan">Plan estimate · Verify dimensions and door systems against the supplier schedule before ordering.</div>' : ""}
        <button class="qw-drop" data-browse ${busy?"disabled":""}>
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/></svg>
          <span><b>${busy?"Reading schedule…":"Drop a window or door schedule"}</b>
          <small>${escape(bridge.hint || "PDF, image or Anchor text · AI reads may apply")}</small></span><strong>Browse</strong>
        </button>
        <input hidden data-file type="file" multiple accept="${escape(bridge.fileTypes || ".pdf,.jpg,.jpeg,.png,.webp,.txt")}">
        <p role="status" class="qw-status" ${!message&&!error?"hidden":""}>${escape(error||message)}</p>
        <div data-summary></div>
        ${rows ? `<details class="qw-edit" ${expand?"open":""}><summary>Review ${n} openings</summary>
          <p>${active==="model"?"One installation per opening. Framed openings use the actual rough size and start without bucks.":"Check each size and door type. Schedule readers can list hinged doors as windows."} Edits only affect this estimate.</p>
          <div class="qw-rows">${rows.map(rowHTML).join("")}</div><button data-add>+ Add opening</button></details>`:
          '<p>Using the linked job’s takeoff with current Anchor rates. Edit floors and individual openings in Anchor.</p>'}
      </section>
      ${doorPicker()}
      <section class="qw-card"><h3>Job setup</h3><div class="qw-grid">
        ${field("constructionType","Construction")}${field("houseType","Framing")}${field("manufacturer","Manufacturer")}
        ${field("application","Installation")}${field("impact","Glass")}
        <label>Stories<input data-setting="stories" type="number" min="1" step="1" value="${escape(s.stories)}" required></label>
        </div><div class="qw-opts">
        ${s.houseType==="Block Framed"?toggle("includeBucking","Bucking"):""}
        ${toggle("permitEnabled","Permit")}${toggle("liftEnabled","Lift")}${toggle("trimEnabled","Interior trim")}${toggle("blockSealerEnabled","Block sealer")}
        ${s.liftEnabled?`<label>Lift days<input type="number" min="1" step="1" data-setting="liftDays" value="${escape(s.liftDays)}" required></label>`:""}
        </div></section>
      <div data-detail></div>
    </main><aside>
      <section class="qw-card qw-price"><div data-price aria-live="polite"></div>
        <label class="qw-markup">Install markup (%)<input type="number" step=".01" min="0" max="999" data-setting="marginOverride" value="${escape(s.marginOverride)}" placeholder="Default"></label>
        ${bridge.open?'<button class="qw-primary" data-continue>Continue in Anchor →</button><p>Open the full calculator to save, export or send. Save your Workshop draft separately.</p>':'<p>Preview uses default Anchor rates. Save &amp; exit keeps this estimate on this device.</p>'}
      </section>
      <section class="qw-card"><h3>Supplier orders</h3>
        ${orders.map((o,i)=>line(o.vendor,money(vendor.amounts[i]),o.quote ? "#"+o.quote : "")).join("")}
        <label class="qw-markup">Order cost ($)<input type="number" min="0" step=".01" placeholder="Unknown" data-cost value="${cost===null?"":cost.toFixed(2)}"></label>
        <div data-combined></div><p>Order cost is separate from Anchor’s install quote. No added markup on supplier orders.</p>
      </section>
    </aside></div>`;
    if (expand && $(".qw-rows")) $(".qw-rows").scrollTop=rowScroll;
    recalc();
  }

  function recalc() {
    if (!visible) return;
    priced=null;
    try {
      if (root.querySelector("input:invalid:not([data-cost])")) throw new Error("Check the highlighted fields before quoting.");
      const {rows,settings} = data();
      priced=bridge.price(settings,markRows(installRows(rows)));
      const {result:r,materials,procurement,stock,byOpening,yard,lumber,floors}=priced;
      const doorCount=group=>group.items.reduce((sum,d)=>sum+d.qty,0);
      const sliding=doorCount(r.slidingDoors), folding=doorCount(r.bifoldDoors);
      const doors=r.swingDoors.total+sliding+folding;
      if (rows) $(".qw-edit summary").textContent="Review "+(r.wc+doors)+" openings";
      const labor=r.rows.find(x=>x.isLabor);
      const disabled=[["Swing",r.swingDoors.total,r.swingDoors.enabled],["Sliding",sliding,r.slidingDoors.enabled],["Bifold",folding,r.bifoldDoors.enabled]].filter(([,n,en])=>n&&!en);
      $("[data-summary]").innerHTML=`<div class="qw-stats">${[[r.wc,"Windows"],[doors,"Doors"],[compact(r.lf),"Window LF"]].map(([n,k])=>`<div><b>${n}</b><small>${k}</small></div>`).join("")}</div>
        ${disabled.map(([name])=>`<p class="qw-alert">${name} door pricing is disabled in Anchor settings.</p>`).join("")}
        ${active==="schedule" && r.wc+doors!==model.length ? `<p class="qw-alert">Schedule has ${r.wc+doors} openings. Model has ${model.length}. Check quantities and door types.</p>`:""}`;
      $("[data-price]").innerHTML=`<small>INSTALL PRICE</small><strong>${money(r.sellingPrice)}</strong>
        ${active==="saved" ? line("Last saved price",money(savedPrice)) : ""}
        ${line("Install cost",money(r.totalCost))}${line("Labor included",money(labor?.totalCost??0),labor?.rateLabel)}
        ${line("Profit",money(r.profit))}`;
      $('[data-setting="marginOverride"]').placeholder=String(r.margin);
      $("[data-detail]").innerHTML=`<section class="qw-card qw-detail">
        <details><summary>Cost breakdown <b>${money(r.totalCost)}</b></summary>
        ${r.rows.map(x=>line(x.name,money(x.totalCost),compact(x.quantity||0)+" "+(x.unit||""))).join("")}</details>
        <details><summary>Materials to buy <b>${money(procurement)}</b></summary>
        <p>Full packs at purchase prices. These are already accounted for in the estimate at usage rates.</p>
        ${materials.map(x=>line(x.label,money(x.cost),x.qty)).join("")}</details>
        <details class="qw-cuts"><summary>Buck cut list <b>${stock?stock.totalBoards+" boards"+(floors>1?" per floor":""):r.rows.some(x=>x.id==="wood_bucking")?"Estimated":"Off"}</b></summary>
        ${stock?cutsHTML(stock,byOpening,yard,lumber,floors):
          '<p>No cut list priced. Check the wall type, bucking setting and schedule.</p>'}</details>
      </section>`;
    } catch(e) {
      priced=null;
      $("[data-summary]").replaceChildren(); $("[data-detail]").replaceChildren();
      $("[data-price]").innerHTML=`<p class="qw-alert">${escape(e.message)}</p>`;
    }
    if ($("[data-continue]")) $("[data-continue]").disabled=!priced||busy;
    combined();
  }
  function combined() {
    const sum = priced && cost!==null ? money(priced.result.sellingPrice+cost) : "—";
    $("[data-combined]").innerHTML=line("Order + installation",sum);
  }
  async function read(files) {
    if (busy || !files.length) return;
    if (sources.schedule && !confirm("Replace the imported schedule and its edits?")) return;
    busy=true; error=""; message="Reading schedule…"; render();
    try {
      const parsed=await bridge.read(files,text=>{
        message=text;
        if (visible) $('[role="status"]').textContent=text;
      });
      const settings={...defaults,jobName:job.job.name,planApprovals:parsed.approvals};
      if (parsed.manufacturer) settings.manufacturer=parsed.manufacturer;
      for(const row of parsed.rows) {
        if(/\b(?:interior|int\.? door|supply only|by others)\b/i.test(row.room||"") ||
          doors.some(d=>String(row.room||"").split(/\s|·/)[0]===d.id))row.supplyOnly=true;
      }
      if(installRows(parsed.rows).length)bridge.price(settings,installRows(parsed.rows));
      sources.schedule={name:"Schedule",rows:parsed.rows,settings};
      active="schedule"; message="Check door types, sizes and framing. Mark interior doors Supply only to exclude them from installation.";
    } catch(e) { error=e.message; message=""; }
    finally { busy=false; render(active==="schedule"); }
  }
  function edit(el) {
    if(el.dataset.door){
      if(el.checked)selectedDoors.add(el.dataset.door);else selectedDoors.delete(el.dataset.door);
      updateDoors();return;
    }
    const {settings,rows}=data();
    const value=el.type==="checkbox" ? el.checked : el.value;
    if (el.hasAttribute("data-cost")) {
      cost=value===""||!el.validity.valid ? null : Number(value);
      combined(); return;
    }
    if (el.hasAttribute("data-source")) { active=value; message=error=""; render(); return; }
    if (el.dataset.setting) {
      settings[el.dataset.setting]=value;
      if (["houseType","liftEnabled"].includes(el.dataset.setting)) { render($(".qw-edit")?.open); return; }
    } else if (el.dataset.row) {
      const o=rows[el.closest("[data-index]").dataset.index], k=el.dataset.row;
      if (k==="kind") {
        Object.assign(o,{isSlider:value==="slider",isBifold:value==="bifold",isSwing:["swing","double"].includes(value),
          panels:value==="swing"?1:value==="window"?null:value==="bifold"?3:2});
        render(true); return;
      }
      o[k]=k==="noBuck" ? !value : el.type==="number"?Number(value):value;
    } else return;
    recalc();
  }
  function updateDoors(){
    $("[data-quantity]").textContent=selectedDoors.size+" / "+doors.length;
    $("[data-door-csv]").disabled=!selectedDoors.size;
    root.querySelectorAll("[data-door]").forEach(el=>el.checked=selectedDoors.has(el.dataset.door));
  }
  root.oninput=e=>{ if (e.target.type==="number") edit(e.target); };
  root.onchange=e=>{
    if (e.target.hasAttribute("data-file")) read([...e.target.files]);
    else if (e.target.type!=="number") edit(e.target);
  };
  root.onclick=e=>{
    const b=e.target.closest("button");
    if (!b) return;
    if(b.hasAttribute("data-all-doors")||b.hasAttribute("data-no-doors")){
      selectedDoors.clear();
      if(b.hasAttribute("data-all-doors"))doors.forEach(d=>selectedDoors.add(d.id));
      updateDoors();return;
    }
    if(b.hasAttribute("data-door-csv")){
      const a=document.createElement("a");
      a.download="interior-doors.csv";
      a.href=URL.createObjectURL(new Blob([doorRequest(doors,selectedDoors)],{type:"text/csv;charset=utf-8"}));
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);return;
    }
    if (b.hasAttribute("data-show")) hide();
    else if (b.hasAttribute("data-browse")) $("[data-file]").click();
    else if (b.hasAttribute("data-continue") && priced) bridge.open(priced.state);
    else if (b.hasAttribute("data-cut-pdf") && priced?.stock) {
      try { bridge.cutListPdf(priced.stock,{name:job.job?.name,address:job.job?.address}); }
      catch(e) { alert(e.message); }
    } else if (b.dataset.cutView) {
      cutView=b.dataset.cutView;
      root.querySelectorAll("[data-cut-view]").forEach(x=>x.setAttribute("aria-selected",String(x.dataset.cutView===cutView)));
      root.querySelectorAll("[data-cut-pane]").forEach(x=>x.hidden=x.dataset.cutPane!==cutView);
    }
    else if (b.hasAttribute("data-add")) {
      data().rows.push({room:"New opening",qty:1,dimType:"nominal",rawWidth:"",rawHeight:""});
      render(true); $(".qw-row:last-child [data-row=rawWidth]").focus();
    } else if (b.hasAttribute("data-remove")) {
      data().rows.splice(Number(b.dataset.remove),1); render(true);
    }
  };
  root.ondragover=e=>{e.preventDefault();$(".qw-drop")?.classList.add("over");};
  root.ondragleave=e=>{if (!root.contains(e.relatedTarget)) $(".qw-drop")?.classList.remove("over");};
  root.ondrop=e=>{e.preventDefault();$(".qw-drop")?.classList.remove("over");if(visible)read([...e.dataTransfer.files]);};
  return {
    snapshot(){
      if (busy) throw new Error("Wait for the schedule to finish reading.");
      const keys=["manufacturer","application","constructionType","houseType","impact","stories","liftDays","liftEnabled","includeBucking","marginOverride","trimEnabled","permitEnabled","blockSealerEnabled"];
      const overrides=saved?Object.fromEntries(keys.map(k=>[k,saved[k]])):null;
      return {active,model:sources.model,schedule:sources.schedule,overrides,cost,interiorIds:[...selectedDoors]};
    },
    show(){bridge.check?.();visible=true;render();root.scrollTop=0;},
    hide(){visible=false;root.replaceChildren();priced=null;}
  };
}
