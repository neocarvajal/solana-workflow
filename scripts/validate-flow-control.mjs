/**
 * Validación rápida del control de flujo lineal (Fase 1 + Fase 2).
 * Ejecutar con: npm run validate:flow
 * Requiere Node >= 23 (strip de tipos nativo para los .ts importados).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  CONDITION_OPERATORS,
  FlowCursor,
  MAX_ITERATOR_ITEMS,
  MAX_REPEAT_BLOCK_STEPS,
  MAX_REPEAT_ITERATIONS,
  evaluateCondition,
  normalizeAggregatorParams,
  normalizeIteratorInput,
  normalizeRepeaterParams,
  resolveIteratorBlock,
} from "../src/lib/flowControl.ts";
import { resolveTemplates } from "../src/lib/template.ts";

// Verificar paridad exacta de código entre src/lib y supabase/functions/_shared
for (const [a, b] of [
  ["src/lib/flowControl.ts", "supabase/functions/_shared/flowControl.ts"],
  ["src/lib/template.ts", "supabase/functions/_shared/template.ts"],
]) {
  assert.equal(
    fs.readFileSync(path.resolve(a), "utf8"),
    fs.readFileSync(path.resolve(b), "utf8"),
    `Paridad rota entre ${a} y ${b}`,
  );
}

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

function run(stepsInput, initialContext = {}) {
  const steps = stepsInput.map((s) => (typeof s === "string" ? { type: s, params: {} } : s));
  const cursor = new FlowCursor(steps.length);
  const seen = [];
  const context = { steps: [], last: null, ...initialContext };

  while (!cursor.done && seen.length < 400) {
    const i = cursor.index;
    const step = steps[i];
    const params = step.params || {};
    context.loop = cursor.loop ? { ...cursor.loop } : null;
    if (cursor.hasItem) {
      context.item = cursor.item;
    } else {
      delete context.item;
    }

    seen.push({
      type: step.type,
      index: i,
      loop: context.loop ? { ...context.loop } : null,
      item: cursor.hasItem ? cursor.item : undefined,
    });

    if (step.type === "repeater") {
      cursor.enterRepeat(params);
    } else if (step.type === "iterator") {
      const resolvedSource = resolveTemplates(params.source ?? "", context);
      const entry = cursor.enterIterator(steps, resolvedSource, params);
      if (entry.block?.aggregatorIndex !== null && entry.block?.aggregatorIndex !== undefined) {
        const aggCfg = normalizeAggregatorParams(steps[entry.block.aggregatorIndex]?.params || {});
        context[aggCfg.outputKey] = [];
      }
      if (entry.status === "error_invalid") {
        throw new Error(`invalid_iterator_input:${entry.reason}`);
      }
    } else if (step.type === "array_aggregator") {
      const aggCfg = normalizeAggregatorParams(params);
      const rawVal = params.value !== undefined && params.value !== "" ? params.value : "{{last}}";
      const val = resolveTemplates(rawVal, context);
      const items = cursor.recordAggregate(i, val, { skipEmpty: aggCfg.skipEmpty });
      context[aggCfg.outputKey] = items;
      context.steps[i] = { type: "array_aggregator", items, count: items.length };
      context.last = context.steps[i];
    } else if (step.type === "condition") {
      if (params.fail) {
        cursor.onConditionFail(params.onFail || "stop");
      } else if (params.left !== undefined) {
        const resolved = resolveTemplates({ left: params.left, right: params.right }, context);
        const evalRes = evaluateCondition({ ...params, left: resolved.left, right: resolved.right });
        if (!evalRes.conditionMet) cursor.onConditionFail(evalRes.onFail);
      }
    } else if (typeof params.onRun === "function") {
      const out = params.onRun(context, i);
      context.steps[i] = out;
      context.last = out;
    }
    cursor.advance();
  }
  return { seen, cursor, context };
}

// ── Fase 1: Repeater + Condition ────────────────────────────────────────────
const simple = run([
  { type: "repeater", params: { count: 3, blockSteps: 2 } },
  "http",
  "alert",
]);
assert.deepEqual(simple.seen.map((s) => `${s.type}:${s.index}`), [
  "repeater:0", "http:1", "alert:2", "http:1", "alert:2", "http:1", "alert:2",
]);
assert.deepEqual(simple.seen.filter((s) => s.type === "http").map((s) => s.loop.index), [0, 1, 2]);
assert.equal(simple.cursor.done, true);
assert.equal(simple.cursor.loop, null);

const nested = run([
  { type: "repeater", params: { count: 2, blockSteps: 2 } },
  { type: "repeater", params: { count: 2, blockSteps: 1 } },
  "http",
]);
assert.deepEqual(nested.seen.map((s) => `${s.type}:${s.index}:${s.loop?.index ?? "-"}`), [
  "repeater:0:-", "repeater:1:0", "http:2:0", "http:2:1",
  "repeater:1:1", "http:2:0", "http:2:1",
]);

// Bloque anidado que termina antes del padre: no debe saltar pasos del padre
const nestedMidBlock = run([
  { type: "repeater", params: { count: 2, blockSteps: 3 } },
  { type: "repeater", params: { count: 2, blockSteps: 1 } },
  "http",
  "alert",
]);
assert.deepEqual(nestedMidBlock.seen.map((s) => `${s.type}:${s.index}`), [
  "repeater:0",
  "repeater:1", "http:2", "http:2", "alert:3",
  "repeater:1", "http:2", "http:2", "alert:3",
]);

const skipped = run([
  { type: "repeater", params: { count: 3, blockSteps: 2 } },
  { type: "condition", params: { fail: true, onFail: "skip" } },
  "alert",
  "http",
]);
assert.deepEqual(skipped.seen.map((s) => `${s.type}:${s.index}`), [
  "repeater:0", "condition:1", "condition:1", "condition:1", "http:3",
]);

const stopped = run([
  { type: "condition", params: { fail: true, onFail: "stop" } },
  "alert",
]);
assert.deepEqual(stopped.seen.map((s) => s.type), ["condition"]);
assert.equal(stopped.cursor.stop, true);

const skipNoBlock = run([
  { type: "condition", params: { fail: true, onFail: "skip" } },
  "alert",
]);
assert.deepEqual(skipNoBlock.seen.map((s) => s.type), ["condition"]);

// ── Fase 2: Iterator + Array Aggregator + Límites ──────────────────────────
const iterCaps = normalizeIteratorInput(Array.from({ length: 80 }, (_, idx) => idx), { maxItems: 100 });
assert.equal(iterCaps.valid, true);
assert.equal(iterCaps.count, MAX_ITERATOR_ITEMS);
assert.equal(iterCaps.originalCount, 80);
assert.equal(iterCaps.truncated, true);
assert.equal(iterCaps.warnings.length, 2);

const iterInvalidObj = normalizeIteratorInput({ items: [1, 2] }, { onInvalidInput: "error" });
assert.equal(iterInvalidObj.valid, false);
assert.equal(iterInvalidObj.reason, "not_array");

const iterJsonStr = normalizeIteratorInput('[{"id":1},{"id":2}]');
assert.equal(iterJsonStr.valid, true);
assert.equal(iterJsonStr.count, 2);

// Alcance automático hasta Array Aggregator + filtro con If (skip) + salida custom
const iterWithAgg = run(
  [
    { type: "iterator", params: { source: "{{http.json.items}}" } },
    { type: "condition", params: { left: "{{item.active}}", operator: "truthy", onFail: "skip" } },
    {
      type: "work",
      params: {
        onRun: (ctx) => ({ id: ctx.item.id, label: `${ctx.item.name}#${ctx.loop.index}` }),
      },
    },
    { type: "array_aggregator", params: { value: "{{last}}", outputKey: "resultados" } },
    {
      type: "alert",
      params: {
        onRun: (ctx) => ({
          total: resolveTemplates("{{resultados.length}}", ctx),
          first: resolveTemplates("{{resultados[0].label}}", ctx),
          hasLeakItem: "item" in ctx,
        }),
      },
    },
  ],
  {
    http: {
      json: {
        items: [
          { id: 10, name: "SOL", active: true },
          { id: 20, name: "BONK", active: false },
          { id: 30, name: "JUP", active: true },
        ],
      },
    },
  },
);
assert.deepEqual(iterWithAgg.context.resultados, [
  { id: 10, label: "SOL#0" },
  { id: 30, label: "JUP#2" },
]);
assert.equal(iterWithAgg.context.steps[4].total, 2);
assert.equal(iterWithAgg.context.steps[4].first, "SOL#0");
assert.equal(iterWithAgg.context.steps[4].hasLeakItem, false);
assert.equal(iterWithAgg.cursor.hasItem, false);

// Array vacío: omite el bloque e inicializa el aggregator en []
const emptyIter = run(
  [
    { type: "iterator", params: { source: "{{http.json.items}}" } },
    "work",
    { type: "array_aggregator", params: { value: "{{item}}", outputKey: "aggregated" } },
    "alert",
  ],
  { http: { json: { items: [] } } },
);
assert.deepEqual(emptyIter.seen.map((s) => s.type), ["iterator", "alert"]);
assert.deepEqual(emptyIter.context.aggregated, []);

// Input no-array con onInvalidInput=skip vs onInvalidInput=error
const skipInvalid = run(
  [
    { type: "iterator", params: { source: "{{http.json.items}}", onInvalidInput: "skip" } },
    "work",
    { type: "array_aggregator", params: { value: "{{item}}" } },
    "alert",
  ],
  { http: { json: { items: "no-es-array" } } },
);
assert.deepEqual(skipInvalid.seen.map((s) => s.type), ["iterator", "alert"]);
assert.deepEqual(skipInvalid.context.aggregated, []);

assert.throws(
  () =>
    run(
      [
        { type: "iterator", params: { source: "{{http.json.items}}", onInvalidInput: "error" } },
        "work",
      ],
      { http: { json: { items: { bad: true } } } },
    ),
  /invalid_iterator_input:not_array/,
);

// Iterator sin Array Aggregator con blockSteps fijo y hasta el final
const fixedBlock = resolveIteratorBlock(
  [{ type: "iterator" }, { type: "http" }, { type: "alert" }, { type: "final" }],
  0,
  { blockSteps: 2 },
);
assert.equal(fixedBlock?.scopeMode, "fixed");
assert.equal(fixedBlock?.end, 2);

const untilEndBlock = resolveIteratorBlock(
  [{ type: "iterator" }, { type: "http" }, { type: "alert" }],
  0,
  { blockSteps: 0 },
);
assert.equal(untilEndBlock?.scopeMode, "until_end");
assert.equal(untilEndBlock?.end, 2);

// Iterator anidado dentro de Iterator con su propio Array Aggregator
const nestedIter = run(
  [
    { type: "iterator", params: { source: "{{groups}}" } },
    { type: "iterator", params: { source: "{{item.tags}}" } },
    { type: "array_aggregator", params: { value: "{{item}}", outputKey: "innerTags" } },
    { type: "array_aggregator", params: { value: { group: "{{item.name}}", tags: "{{innerTags}}" }, outputKey: "grouped" } },
  ],
  {
    groups: [
      { name: "A", tags: ["x", "y"] },
      { name: "B", tags: ["z"] },
    ],
  },
);
assert.deepEqual(nestedIter.context.grouped, [
  { group: "A", tags: ["x", "y"] },
  { group: "B", tags: ["z"] },
]);

// Plantillas con {{item}}, {{aggregated}} y {{aggregated.length}}
const resolvedSummary = resolveTemplates(
  "Procesados {{aggregated.length}} ítems: {{aggregated}} (primero={{aggregated[0].name}})",
  { aggregated: [{ name: "SOL" }, { name: "USDC" }] },
);
assert.equal(
  resolvedSummary,
  'Procesados 2 ítems: [{"name":"SOL"},{"name":"USDC"}] (primero=SOL)',
);

console.log("Fase 1 + Fase 2 OK: condiciones, loops, iterator, array_aggregator, límites y paridad");
