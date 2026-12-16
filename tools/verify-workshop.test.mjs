// Run with node tools/verify-workshop.test.mjs. Execute the real Anchor helpers
// in isolation. No user files, storage, accounts, plan reads or network access.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const section = title=>html.lastIndexOf("/* ====",html.indexOf("\n   "+title+"\n"));
const fn = name=>{
  const at=html.indexOf("\nfunction "+name+"(");
  assert.ok(at>0,name);
  return html.slice(at,html.indexOf("\n}",at)+2);
};
const engine = [
  html.slice(section("DEFAULT CONFIG"),section("RENDER")),
  html.match(/function cleanLF[^\n]*/)[0],
  ...["normalizeCustomerTag","resolveMarginForJob","resolveCrewCostForJob","applyJobToState","clampMarginPct",
    "verifyQuoteBridge","schedulePanels","scheduleTakeoff","matchManufacturer","parseGrokResponse","parseOpenings","parsePlanApprovals",
    "normalizeBuckDimToken","masonryFromRaw","buckMarkOf","buckByOpening","optimizeCutList","buckYardOrderString"].map(fn),
  html.slice(html.indexOf("const BUCK_RULES ="),html.indexOf("const BUCK_DIM_TYPES"))
].join("\n");
const shim = `
  const noop=()=>{}, localStorage={getItem:()=>null,setItem:noop,removeItem:noop},sessionStorage=localStorage;
  const document={getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[],addEventListener:noop,documentElement:{getAttribute:()=>null}};
  const window={track:noop,addEventListener:noop,localStorage},navigator={},requestAnimationFrame=noop,setTimeout=noop,clearTimeout=noop;
  const getOrgContext=()=>null, isCrewAccount=()=>false, isAccountLapsed=()=>false;
  let currentUser={id:"tester"};
`;
const ctx = vm.createContext({console});
vm.runInContext(shim+engine+`
  const api=verifyQuoteBridge(null,"tester"), original=STATE;
  globalThis.test={api, original, now:()=>STATE, calculate, getData:()=>DATA, parseOpenings,
    direct:state=>{STATE=state;try{return calculate()}finally{STATE=original}},
    signOut:()=>{currentUser=null}
  };
`,ctx);
const {api,original,now,direct,signOut}=ctx.test;
const {defaults}=api.setup();
const text="OPENING | A | 38 | 50 | 2 | window | nominal\nOPENING | B | 40 | 50 | 1 | window | ro\nOPENING | C | 90 | 80 | 1 | slider | mo | 3\nOPENING | D | 144 | 90 | 1 | bifold | mo | 4";
const {rows}=await api.read([{name:"fixture.txt",text:async()=>text}]);
for(const houseType of ["Block Framed","Stick Framed"]) for(const markup of [null,0,22.5]) {
  const state={...defaults,houseType,marginOverride:markup,permitEnabled:true,liftEnabled:true,stories:2,trimEnabled:true};
  const q=api.price(state,rows);
  assert.equal(q.result.wc,3);
  assert.equal(q.result.lf,47.7);
  assert.equal(q.result.slidingDoors.count,1);
  assert.equal(q.result.bifoldDoors.count,1);
  assert.equal(!!q.stock,houseType==="Block Framed");
  const manual={...state,windowCount:"3",totalLF:"47.7",buckList:q.state.buckList,
    slidingDoors:[{qty:1,panels:3,width:90,height:80}],bifoldDoors:[{qty:1,panels:4,width:144,height:90}]};
  assert.deepEqual(q.result,direct(manual));
  assert.equal(now(),original);
}
assert.throws(()=>api.price(defaults,[{...rows[0],qty:-1}]));
assert.equal(now(),original);
const ui=readFileSync(new URL("../verify/workshop.js",import.meta.url),"utf8");
const {modelTakeoff,orderSummary,markRows}=await import("data:text/javascript;base64,"+Buffer.from(ui).toString("base64"));
assert.equal(orderSummary([{total:10},{total:null}]).total,null);
assert.equal(orderSummary([{total:10},{total:0}]).total,10);
assert.equal(orderSummary([]).total,null);
const openings=modelTakeoff({openings:[
  {id:"A",kind:"window",struct:"frame",ro:[28,40],order:{units:3}},
  {id:"B",kind:"door",struct:"block",mo:[60,80],order:{type:"FRENCH",panels:2}},
  {id:"C",byOthers:true}
]});
const block={...defaults,houseType:"Block Framed",includeBucking:true};
const mixed=api.price(block,openings);
assert.equal(mixed.result.wc,1);
assert.equal(mixed.result.swingDoors.double,1);
assert.equal(mixed.stock.pieces,3);
assert.ok(mixed.stock.boards.flatMap(b=>b.cuts).every(c=>c.opId==="B" && c.type!=="Sill"));
// Cut list uses plan marks: W1 head/sill/jambs, grouped per opening
const marked=api.price(block,markRows([{room:"W1 · Garage",qty:1,dimType:"mo",rawWidth:40,rawHeight:50},
  {room:"Office",qty:1,dimType:"mo",rawWidth:30,rawHeight:40},{room:"Den",qty:2,dimType:"mo",rawWidth:24,rawHeight:36,mark:"W7",place:"Den"}]));
assert.deepEqual(JSON.parse(JSON.stringify(marked.byOpening.map(o=>[o.id,o.room]))),[["W1","Garage"],["W2","Office"],["W7","Den"]]);
assert.deepEqual(JSON.parse(JSON.stringify(marked.byOpening[0].parts.map(p=>[p.type,p.length,p.count]))),[["Head",40,1],["Sill",40,1],["Jamb",47,2]]);
assert.equal(marked.byOpening[2].parts.find(p=>p.type==="Jamb").count,4);
assert.ok(marked.stock.boards.flatMap(b=>b.cuts).every(c=>/^W[127]$/.test(c.opId)));
const frame=api.price(block,[openings[0]]);
assert.equal(frame.stock,null);
assert.ok(!frame.result.rows.some(r=>r.id==="wood_bucking"));
const noSliderBuck=api.price(block,[rows[0],{...rows[2],noBuck:true}]);
assert.equal(noSliderBuck.stock.pieces,8);
assert.equal(noSliderBuck.result.rows.find(r=>r.id==="wood_bucking").quantity,noSliderBuck.stock.totalStockLF);
await assert.rejects(api.read([{name:"bad.txt",text:async()=>text+"\nOPENING | Bad | 0 | 0 | 1"}]));
const owner=html.slice(html.indexOf("async function openVerify(slug"),html.indexOf("function closeVerify()"));
const shared=html.slice(html.indexOf("async function openVerifyShared"),html.indexOf("function verifyQuoteBridge("));
assert.match(owner,/!isCrewAccount\(\) && !isAccountLapsed\(\)/);
assert.doesNotMatch(shared,/workshop\s*[:,]/i);
assert.doesNotMatch(readFileSync(new URL("../verify/verify.js",import.meta.url),"utf8"),/ord\.total/);
assert.equal(now(),original);
signOut();
assert.throws(()=>api.price(defaults,rows));
console.log("Workshop pricing parity and isolation passed");
