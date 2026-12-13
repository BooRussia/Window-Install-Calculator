// Run with node tools/verify-review.test.mjs. Skip the browser-only CDN imports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../verify/verify.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");
const { analyzeJob, orderDecisions, reasonsOf, canBuck } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

const testOpening = {
  id: "test", struct: "block", kind: "window",
  plan: { type: "SH", count: 2, size: [30, 50], tagged: true },
  order: { type: "PIC", units: 1, unit: [32, 50] }
};
const job = { rules: { windowMO: 3.5, roAdd: .5 }, openings: [testOpening] };
const [o] = analyzeJob(job).openings;
const original = JSON.stringify([o.plan, o.order, o.mo, o.ro]);
assert.deepEqual(o.flags.map(f => f.code), ["TYPE", "COUNT", "SIZE"]);
const actions = orderDecisions([]);
actions.record(o, o.flags[0], true);
assert.equal(o.status, "error");
assert.deepEqual(actions.remaining(o).map(f => f.code), ["COUNT", "SIZE"]);
const loaded = orderDecisions(o.flags.map(f => ({ opening_id: o.id, code: f.code })));
loaded.updateStatus(o);
assert.equal(o.status, "confirmed");
assert.equal(o.flagCount, 0);
loaded.record(o, o.flags[0], false);
assert.equal(o.flagCount, 1);
assert.equal(o.status, "error");
assert.equal(JSON.stringify([o.plan, o.order, o.mo, o.ro]), original);
assert.equal(loaded.confirmed({ id: "another" }, o.flags[1]), false);
const missing = analyzeJob({ ...job, openings: [{ ...o, order: null }] }).openings[0];
assert.equal(missing.status, "warn");
assert.equal(missing.flags[0].code, "NOT_ORDERED");

for (const tags of [["out_of_square", "too_small"], ["too_small", "out_of_square"]]) {
  assert.deepEqual(reasonsOf({ status: "bad", tags }), ["too_small", "out_of_square"]);
}
assert.deepEqual(reasonsOf({ status: "bad", note: "Not cut yet" }), ["not_built"]);
assert.equal(canBuck(o,"mo"), true);
assert.equal(canBuck(o,"ro"), false);
assert.equal(canBuck(o,"unit"), false);
assert.equal(canBuck({ struct: "frame" },"ro"), false);
console.log("Verifier review checks passed");
