// Synthetic plan with no supplier data. Run with node tools/verify-dashboard.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
async function moduleFor(name) {
  const source=readFileSync(new URL("../verify/"+name+".js",import.meta.url),"utf8").replace(/^import .*$/gm,"");
  return import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
}
const [{checkModel,accountModel},{analyzeJob},{modelTakeoff}]=await Promise.all(["dashboard","verify","workshop"].map(moduleFor));
const model={
  schema:"anchor-verify/1",job:{name:"Test",planOnly:true},orders:[],
  rules:{windowMO:3.5,roAdd:.5,doorMOWidth:3.5,doorMOHeight:2,multiSlideMO:2,windowHeadMO:96,fieldCheck:.5,fieldOk:.25},
  model:{center:[15,10],outline:[[0,0,"b"],[30,0,"b"],[30,20,"b"],[0,20,"b"]],edgeTypes:{b:{bottom:0,blockTop:10}},roofs:[]},
  openings:[
    {id:"A",at:[8,0],kind:"window",struct:"block",style:{t:"mull",n:2},plan:{size:[72,60],count:2}},
    {id:"B",at:[18,0],kind:"door",struct:"block",style:{t:"slider",n:5},plan:{size:[120,90],type:"BIFOLD",panels:5}},
    {id:"C",at:[8,20],kind:"ohgd",struct:"block",style:{t:"ohgd"},plan:{size:[120,90]}}
  ]
};
const data=checkModel(structuredClone(model));
assert.deepEqual(data,model);
const imported=accountModel({...model,quote:{private:true},results:{},share_token:"ignored",user_id:"other"});
assert.equal(imported.job.slug,"test");
for(const k of ["quote","results","share_token","user_id"])assert.ok(!(k in imported));
assert.equal(accountModel({...model,job:{name:"Sample",slug:"sample-2"}}).job.slug,"sample-2");
assert.equal(accountModel({...model,job:{name:"Plan A",slug:"../wrong"}}).job.slug,"plan-a");
assert.equal(model.job.slug,undefined);
const job=analyzeJob(data), rows=modelTakeoff(job);
assert.equal(rows.length,2);
assert.equal(rows[0].qty,1);
assert.ok(rows[1].isBifold && !rows[1].isSwing && !rows[1].isSlider);
assert.equal(rows[1].panels,5);
assert.equal(job.openings[0].flags[0].code,"NOT_ORDERED");
assert.throws(()=>checkModel({...model,openings:[model.openings[0],model.openings[0]]}));
assert.throws(()=>checkModel({...model,orders:null}));
assert.throws(()=>checkModel({...model,rules:{...model.rules,windowMO:"invalid"}}));
console.log("3D model import and plan-only pricing checks passed");
