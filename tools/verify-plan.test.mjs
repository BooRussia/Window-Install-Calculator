import assert from "node:assert/strict";
import { scalesIn, planBounds, modelSegments } from "../verify/plan.js";

// Drawing scale notes → PDF points per foot
assert.deepEqual(scalesIn(`Scale: 1/4" = 1'-0"`), [18]);
assert.deepEqual(scalesIn(`SCALE: 1/8" = 1'-0"`), [9]);
assert.deepEqual(scalesIn(`3/16" = 1'`), [13.5]);
assert.deepEqual(scalesIn(`SCALE: 2" = 1'-0"`), [144]);
assert.deepEqual(scalesIn(`no scale here`), []);
assert.deepEqual(scalesIn(`Scale: 1/4" = 1'-0" and again 1/4" = 1'-0"`), [18]);

// Outline closes back on itself; interior walls come first
const M = {
  outline: [[0, 0, "a"], [10, 0, "a"], [10, 8, "a"], [0, 8, "a"]],
  interior: { walls: [[5, 0, 5, 8]] },
  columns: [{ at: [14, 4] }]
};
const segs = modelSegments(M);
assert.equal(segs.length, 5);
assert.deepEqual(segs[0], [5, 0, 5, 8]);
assert.deepEqual(segs[4], [0, 8, 0, 0]);

// Crop keeps the house and porch columns plus a margin
assert.deepEqual(planBounds(M, 2), { x0: -2, y0: -2, x1: 16, y1: 10 });

console.log("Floor plan helpers passed");
