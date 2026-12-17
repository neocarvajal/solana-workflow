/**
 * Validación rápida del control de flujo lineal (Fase 1).
 * Ejecutar con: npm run validate:flow
 * Requiere Node >= 23 (strip de tipos nativo para los .ts importados).
 */
import assert from "node:assert/strict";
import {
  CONDITION_OPERATORS,
  FlowCursor,
  MAX_REPEAT_BLOCK_STEPS,
  MAX_REPEAT_ITERATIONS,
  evaluateCondition,
  normalizeRepeaterParams,
} from "../src/lib/flowControl.ts";

const check = (input, expected, label) => {
  const result = evaluateCondition(input);
  assert.equal(result.conditionMet, expected, `${label}: ${result.reason}`);
};

assert.equal(CONDITION_OPERATORS.length, 7);
check({ left: 200, operator: "==", right: "200" }, true, "numeric ==");
check({ left: "ok", operator: "==", right: "no" }, false, "string ==");
check({ left: 200, operator: "!=", right: 404 }, true, "!=");
check({ left: 10, operator: ">", right: 5 }, true, ">");
check({ left: "10", operator: "<", right: 5 }, false, "<");
check({ left: "abc", operator: ">", right: 1 }, false, "non-numeric >");
check({ left: ["a", "b"], operator: "contains", right: "b" }, true, "array contains");
check({ left: "hello world", operator: "contains", right: "world" }, true, "string contains");
check({ left: null, operator: "exists" }, false, "exists null");
check({ left: 0, operator: "exists" }, true, "exists 0");
check({ left: "false", operator: "truthy" }, false, "truthy string false");
check({ left: [], operator: "truthy" }, false, "truthy empty array");
check({ left: { a: 1 }, operator: "truthy" }, true, "truthy object");
assert.equal(evaluateCondition({ operator: "bogus", left: 1, right: 1 }).operator, "==");

const caps = normalizeRepeaterParams({ count: 999, blockSteps: -3 });
assert.equal(caps.count, MAX_REPEAT_ITERATIONS);
assert.equal(caps.blockSteps, 1);
assert.equal(caps.warnings.length, 1);

function run(types, params = {}) {
  const cursor = new FlowCursor(types.length);
  const seen = [];
  const context = {};
  while (!cursor.done && seen.length < 200) {
    const i = cursor.index;
    context.loop = cursor.loop ? { ...cursor.loop } : null;
    seen.push({ type: types[i], index: i, loop: context.loop ? { ...context.loop } : null });
    if (types[i] === "repeater") cursor.enterRepeat(params[i] || {});
    if (types[i] === "condition" && params[i]?.fail) cursor.onConditionFail(params[i]?.onFail || "stop");
    cursor.advance();
  }
  return { seen, cursor };
}

const simple = run(["repeater", "http", "alert"], [{ count: 3, blockSteps: 2 }]);
assert.deepEqual(simple.seen.map((s) => `${s.type}:${s.index}`), [
  "repeater:0", "http:1", "alert:2", "http:1", "alert:2", "http:1", "alert:2",
]);
assert.deepEqual(simple.seen.filter((s) => s.type === "http").map((s) => s.loop.index), [0, 1, 2]);
assert.equal(simple.cursor.done, true);
assert.equal(simple.cursor.loop, null);

const nested = run(["repeater", "repeater", "http"], [
  { count: 2, blockSteps: 2 }, { count: 2, blockSteps: 1 },
]);
assert.deepEqual(nested.seen.map((s) => `${s.type}:${s.index}:${s.loop?.index ?? "-"}`), [
  "repeater:0:-", "repeater:1:0", "http:2:0", "http:2:1",
  "repeater:1:1", "http:2:0", "http:2:1",
]);

const skipped = run(["repeater", "condition", "alert", "http"], [
  { count: 3, blockSteps: 2 }, { fail: true, onFail: "skip" },
]);
assert.deepEqual(skipped.seen.map((s) => `${s.type}:${s.index}`), [
  "repeater:0", "condition:1", "condition:1", "condition:1",
]);

const stopped = run(["condition", "alert"], [{ fail: true, onFail: "stop" }]);
assert.deepEqual(stopped.seen.map((s) => s.type), ["condition"]);
assert.equal(stopped.cursor.stop, true);

const skipNoBlock = run(["condition", "alert"], [{ fail: true, onFail: "skip" }]);
assert.deepEqual(skipNoBlock.seen.map((s) => s.type), ["condition"]);

console.log("Fase 1 OK: condiciones, loops, anidamiento, skip/stop y límites de seguridad");
