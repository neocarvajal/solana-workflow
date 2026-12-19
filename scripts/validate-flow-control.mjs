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
import {
  executeWorkflowGraph,
  normalizeWorkflowGraph,
  isBranchedGraph,
} from "../src/lib/graphFlow.ts";

// Verificar paridad exacta de código entre src/lib y supabase/functions/_shared
for (const [a, b] of [
  ["src/lib/flowControl.ts", "supabase/functions/_shared/flowControl.ts"],
  ["src/lib/template.ts", "supabase/functions/_shared/template.ts"],
  ["src/lib/graphFlow.ts", "supabase/functions/_shared/graphFlow.ts"],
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

// ── Fase 3: grafo con Router / If-Else / Merge ─────────────────────────────
const graphWf = {
  trigger: { type: "manual", params: {} },
  nodes: [
    { id: "t", kind: "trigger", type: "manual", params: {} },
    { id: "r", kind: "step", type: "router", params: { mode: "all_matching", routes: [
      { id:"r1", label:"Ruta A", left:"{{trigger.score}}", operator:">", right:"5" },
      { id:"r2", label:"Ruta B", left:"{{trigger.score}}", operator:">", right:"9" },
    ], defaultLabel:"Default" } },
    { id: "a", kind: "step", type: "send_alert", params: { message: "A" } },
    { id: "b", kind: "step", type: "send_alert", params: { message: "B" } },
    { id: "m", kind: "step", type: "merge", params: { strategy: "combine" } },
  ],
  edges: [
    { id:"e1", source:"t", target:"r", order:0 },
    { id:"e2", source:"r", target:"a", routeId:"r1", label:"Ruta A", order:1 },
    { id:"e3", source:"r", target:"b", routeId:"r2", label:"Ruta B", order:2 },
    { id:"e4", source:"a", target:"m", order:3 },
    { id:"e5", source:"b", target:"m", order:4 },
  ],
};
const g = normalizeWorkflowGraph(graphWf);
assert.equal(isBranchedGraph(g.nodes, g.edges), true);
const gCtx = { trigger: { score: 10 }, steps: [], last: null, http: null };
const gRes = await executeWorkflowGraph(g.nodes, g.edges, gCtx, {
  resolveTemplates,
  evaluateCondition,
  runNode: async ({ node, nodeIndex, context }) => {
    if (node.kind === "trigger") return {};
    if (node.type === "send_alert") {
      const out = { type: node.type, ok: true, nodeId: node.id, msg: node.params.message };
      context.steps[nodeIndex] = out;
      context.last = out;
      return { output: out };
    }
    if (node.type === "merge") {
      return { output: context.steps[nodeIndex] || context.last || null };
    }
    return {};
  },
});
assert.equal(gRes.ok, true);
assert.deepEqual(gRes.executedNodeIds, ["t","r","a","b","m"]);
const mergeOut = gRes.finalContext.steps.find((s) => s?.type === "merge");
assert.equal(mergeOut.count, 2);
assert.equal(mergeOut.strategy, "combine");
assert.equal(Array.isArray(mergeOut.items), true);
assert.equal(mergeOut.items.length, 2);

const ifWf = {
  trigger: { type: "manual", params: {} },
  nodes: [
    { id:"t", kind:"trigger", type:"manual", params:{} },
    { id:"if1", kind:"step", type:"if_else", params:{ left:"{{trigger.x}}", operator:"==", right:"1" } },
    { id:"a", kind:"step", type:"send_alert", params:{} },
    { id:"b", kind:"step", type:"send_alert", params:{} },
  ],
  edges: [
    { id:"e1", source:"t", target:"if1", order:0 },
    { id:"e2", source:"if1", target:"a", routeId:"true", label:"True", order:1 },
    { id:"e3", source:"if1", target:"b", routeId:"false", label:"False", order:2 },
  ],
};
const g2 = normalizeWorkflowGraph(ifWf);
const r2 = await executeWorkflowGraph(g2.nodes, g2.edges, { trigger:{x:"2"}, steps:[], last:null }, {
  resolveTemplates, evaluateCondition,
  runNode: async ({ node, nodeIndex, context }) => {
    if (node.kind === "trigger") return {};
    const out = { type: node.type, ok:true, nodeId: node.id };
    context.steps[nodeIndex] = out; context.last = out; return { output: out };
  },
});
assert.deepEqual(r2.executedNodeIds, ["t","if1","b"]);

// Router default path when no rule matches
const routerDefault = {
  trigger: { type: "manual", params: {} },
  nodes: [
    { id:"t", kind:"trigger", type:"manual", params:{} },
    { id:"r", kind:"step", type:"router", params:{ mode:"first_match", routes:[{id:"r1",label:"R1",left:"{{trigger.x}}",operator:"==",right:"1"}], defaultLabel:"Default" } },
    { id:"a", kind:"step", type:"send_alert", params:{} },
    { id:"d", kind:"step", type:"send_alert", params:{} },
  ],
  edges: [
    { id:"e1", source:"t", target:"r", order:0 },
    { id:"e2", source:"r", target:"a", routeId:"r1", label:"R1", order:1 },
    { id:"e3", source:"r", target:"d", routeId:"default", label:"Default", isDefault:true, order:2 },
  ],
};
const g3 = normalizeWorkflowGraph(routerDefault);
const r3 = await executeWorkflowGraph(g3.nodes, g3.edges, { trigger:{x:"2"}, steps:[], last:null }, {
  resolveTemplates, evaluateCondition,
  runNode: async ({ node, nodeIndex, context }) => {
    if (node.kind === "trigger") return {};
    const out = { type: node.type, ok:true, nodeId: node.id };
    context.steps[nodeIndex] = out; context.last = out; return { output: out };
  },
});
assert.deepEqual(r3.executedNodeIds, ["t","r","d"]);

// No matching route and no default: branch dead-ends safely (no downstream execution)
const noRoute = {
  trigger: { type: "manual", params: {} },
  nodes: [
    { id:"t", kind:"trigger", type:"manual", params:{} },
    { id:"r", kind:"step", type:"router", params:{ mode:"first_match", routes:[{id:"r1",label:"R1",left:"{{trigger.x}}",operator:"==",right:"1"}], defaultLabel:"Default" } },
    { id:"a", kind:"step", type:"send_alert", params:{} },
  ],
  edges: [
    { id:"e1", source:"t", target:"r", order:0 },
    { id:"e2", source:"r", target:"a", routeId:"r1", label:"R1", order:1 },
  ],
};
const g4 = normalizeWorkflowGraph(noRoute);
const r4 = await executeWorkflowGraph(g4.nodes, g4.edges, { trigger:{x:"2"}, steps:[], last:null }, {
  resolveTemplates, evaluateCondition,
  runNode: async ({ node, nodeIndex, context }) => {
    if (node.kind === "trigger") return {};
    const out = { type: node.type, ok:true, nodeId: node.id };
    context.steps[nodeIndex] = out; context.last = out; return { output: out };
  },
});
assert.deepEqual(r4.executedNodeIds, ["t","r"]);

// Graph safety limit
const g5 = normalizeWorkflowGraph({ trigger:{type:"manual",params:{}}, steps:[{type:"send_alert",params:{}},{type:"send_alert",params:{}}] });
const r5 = await executeWorkflowGraph(g5.nodes, g5.edges, { trigger:{}, steps:[], last:null }, {
  resolveTemplates, evaluateCondition, maxSteps: 2,
  runNode: async ({ node, nodeIndex, context }) => {
    const out = { type: node.type, ok:true, nodeId: node.id };
    context.steps[nodeIndex] = out; context.last = out; return { output: out };
  },
});
assert.equal(r5.ok, false);
assert.match(String(r5.error), /límite máximo/);

// Composed E2E-style case: HTTP response context -> Router/Merge -> Alert template
const composed = {
  trigger: { type: "manual", params: {} },
  nodes: [
    { id:"t", kind:"trigger", type:"manual", params:{} },
    { id:"r", kind:"step", type:"router", params:{ mode:"all_matching", routes:[
      {id:"ok",label:"OK",left:"{{http.status}}",operator:"==",right:"200"},
      {id:"has",label:"HAS",left:"{{http.json.items}}",operator:"exists",right:""},
    ], defaultLabel:"Default" } },
    { id:"a", kind:"step", type:"send_alert", params:{ message:"status {{http.status}}" } },
    { id:"b", kind:"step", type:"send_alert", params:{ message:"count {{http.json.items.length}}" } },
    { id:"m", kind:"step", type:"merge", params:{ strategy:"combine" } },
  ],
  edges: [
    { id:"e1", source:"t", target:"r", order:0 },
    { id:"e2", source:"r", target:"a", routeId:"ok", label:"OK", order:1 },
    { id:"e3", source:"r", target:"b", routeId:"has", label:"HAS", order:2 },
    { id:"e4", source:"a", target:"m", order:3 },
    { id:"e5", source:"b", target:"m", order:4 },
  ],
};
const gc = normalizeWorkflowGraph(composed);
const ctxC = { trigger:{}, steps:[], last:null, http:{ ok:true, status:200, json:{ items:[{name:"SOL"},{name:"JUP"}] } } };
const rc = await executeWorkflowGraph(gc.nodes, gc.edges, ctxC, {
  resolveTemplates, evaluateCondition,
  runNode: async ({ node, nodeIndex, context }) => {
    if (node.kind === "trigger") return {};
    if (node.type === "send_alert") {
      const out = { type:"send_alert", ok:true, nodeId: node.id, message: resolveTemplates(node.params.message || "", context) };
      context.steps[nodeIndex] = out; context.last = out; return { output: out };
    }
    if (node.type === "merge") return { output: context.steps[nodeIndex] || context.last || null };
    return {};
  },
});
assert.equal(rc.ok, true);
assert.deepEqual(rc.finalContext.last.items.map((x)=>x.message), ["status 200","count 2"]);

console.log("Fase 1 + Fase 2 + Fase 3 OK: condiciones, loops, iterator, aggregator, router/if_else/merge y paridad");
