/**
 * Shared DAG workflow model, migration helpers, and execution engine.
 *
 * Deliberately dependency-free so the exact same source can be mirrored in
 * `supabase/functions/_shared/graphFlow.ts` and executed identically in the
 * browser, Node validation scripts, and Supabase Edge Functions.
 */

export const MAX_GRAPH_EXECUTIONS = 200;

export type RouterMode = "first_match" | "all_matching";
export type MergeStrategy = "first" | "last" | "combine";

export interface WorkflowNodeData {
  id: string;
  kind: "trigger" | "step";
  type: string;
  params: Record<string, any>;
  position?: { x: number; y: number };
}

export interface WorkflowEdgeData {
  id: string;
  source: string;
  target: string;
  routeId?: string;
  label?: string;
  isDefault?: boolean;
  order?: number;
}

export interface RouterRule {
  id: string;
  label?: string;
  left?: unknown;
  operator?: string;
  right?: unknown;
}

export interface NormalizedRouterParams {
  mode: RouterMode;
  routes: RouterRule[];
  defaultLabel: string;
}

export interface NormalizedIfElseParams {
  left: unknown;
  operator: string;
  right: unknown;
  trueLabel: string;
  falseLabel: string;
}

export interface NormalizedMergeParams {
  strategy: MergeStrategy;
}

export interface NormalizedGraph {
  nodes: WorkflowNodeData[];
  edges: WorkflowEdgeData[];
  migratedFromLinear: boolean;
}

export interface ConditionEvalLike {
  conditionMet: boolean;
  operator: string;
  onFail: string;
  left: unknown;
  right: unknown;
  reason: string;
}

export type EvaluateConditionFn = (input: {
  left?: unknown;
  right?: unknown;
  operator?: string;
  onFail?: string;
}) => ConditionEvalLike;

export type ResolveTemplatesFn = <T>(value: T, context: Record<string, unknown>) => T;

export interface GraphNodeRunResult {
  output?: Record<string, unknown> | null;
  http?: unknown;
  stopBranch?: boolean;
  abortWorkflow?: boolean;
  error?: string;
  extraContext?: Record<string, unknown>;
}

export interface GraphExecutionCallbacks {
  resolveTemplates: ResolveTemplatesFn;
  evaluateCondition: EvaluateConditionFn;
  runNode: (args: {
    node: WorkflowNodeData;
    nodeIndex: number;
    context: Record<string, unknown>;
    incomingEdge: WorkflowEdgeData | null;
  }) => Promise<GraphNodeRunResult>;
  runLinearSegment?: (args: {
    segmentNodes: WorkflowNodeData[];
    nodeIndices: Map<string, number>;
    context: Record<string, unknown>;
  }) => Promise<{ context: Record<string, unknown>; abortWorkflow?: boolean; error?: string }>;
  onBeforeEdge?: (edge: WorkflowEdgeData, fromNode: WorkflowNodeData) => Promise<void>;
  onNodeSkipped?: (node: WorkflowNodeData, nodeIndex: number, reason: string) => void;
  maxSteps?: number;
}

export interface GraphExecutionResult {
  ok: boolean;
  executedCount: number;
  executedNodeIds: string[];
  finalContext: Record<string, unknown>;
  error?: string;
  failedNodeId?: string;
  failedNodeIndex?: number;
}

export function normalizeRouterParams(params: Record<string, any> = {}): NormalizedRouterParams {
  const mode: RouterMode = params.mode === "all_matching" ? "all_matching" : "first_match";
  const rawRoutes = Array.isArray(params.routes) ? params.routes : [];
  const routes: RouterRule[] = rawRoutes.map((route: any, idx: number) => ({
    id: String(route?.id || "").trim() || `route-${idx + 1}`,
    label: String(route?.label || "").trim() || `Ruta ${idx + 1}`,
    left: route?.left ?? "",
    operator: String(route?.operator || "=="),
    right: route?.right ?? "",
  }));
  return {
    mode,
    routes,
    defaultLabel: String(params.defaultLabel || "").trim() || "Default",
  };
}

export function normalizeIfElseParams(params: Record<string, any> = {}): NormalizedIfElseParams {
  return {
    left: params.left ?? "",
    operator: String(params.operator || "truthy"),
    right: params.right ?? "",
    trueLabel: String(params.trueLabel || "").trim() || "True",
    falseLabel: String(params.falseLabel || "").trim() || "False",
  };
}

export function normalizeMergeParams(params: Record<string, any> = {}): NormalizedMergeParams {
  const strategy: MergeStrategy =
    params.strategy === "last" || params.strategy === "combine" ? params.strategy : "first";
  return { strategy };
}

/**
 * Normalizes either a v2 graph workflow (`nodes` + `edges`) or a legacy linear
 * workflow (`trigger` + `steps`) into `{ nodes, edges }`.
 */
export function normalizeWorkflowGraph(workflow: {
  trigger?: { type: string; params?: Record<string, any> };
  steps?: Array<{ type: string; params?: Record<string, any> }>;
  nodes?: WorkflowNodeData[];
  edges?: WorkflowEdgeData[];
}): NormalizedGraph {
  if (Array.isArray(workflow?.nodes) && workflow.nodes.length > 0 && Array.isArray(workflow?.edges)) {
    const seenIds = new Set<string>();
    const nodes: WorkflowNodeData[] = [];
    workflow.nodes.forEach((raw, idx) => {
      if (!raw || !raw.type) return;
      const baseId = String(raw.id || "").trim() || (idx === 0 ? "trig-0" : `step-${idx}`);
      const id = seenIds.has(baseId) ? `${baseId}-${idx}` : baseId;
      seenIds.add(id);
      nodes.push({
        id,
        kind: raw.kind === "trigger" || idx === 0 ? "trigger" : "step",
        type: String(raw.type),
        params: raw.params && typeof raw.params === "object" ? { ...raw.params } : {},
        position: raw.position,
      });
    });

    const seenEdgeIds = new Set<string>();
    const edges: WorkflowEdgeData[] = [];
    workflow.edges.forEach((raw, idx) => {
      if (!raw || !raw.source || !raw.target) return;
      if (!seenIds.has(raw.source) || !seenIds.has(raw.target)) return;
      if (raw.source === raw.target) return;
      const baseId = String(raw.id || "").trim() || `e-${raw.source}-${raw.target}-${idx}`;
      const id = seenEdgeIds.has(baseId) ? `${baseId}-${idx}` : baseId;
      seenEdgeIds.add(id);
      edges.push({
        id,
        source: raw.source,
        target: raw.target,
        routeId: raw.routeId !== undefined ? String(raw.routeId) : undefined,
        label: raw.label !== undefined ? String(raw.label) : undefined,
        isDefault: Boolean(raw.isDefault),
        order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : idx,
      });
    });

    return { nodes, edges, migratedFromLinear: false };
  }

  const nodes: WorkflowNodeData[] = [];
  const edges: WorkflowEdgeData[] = [];
  if (workflow?.trigger?.type) {
    const pos = workflow.trigger.params?._pos;
    nodes.push({
      id: "trig-0",
      kind: "trigger",
      type: String(workflow.trigger.type),
      params: workflow.trigger.params ? { ...workflow.trigger.params } : {},
      position: pos && typeof pos.x === "number" && typeof pos.y === "number" ? { x: pos.x, y: pos.y } : undefined,
    });
  }

  const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];
  steps.forEach((step, idx) => {
    if (!step?.type) return;
    const pos = step.params?._pos;
    const id = `step-${idx + 1}`;
    nodes.push({
      id,
      kind: "step",
      type: String(step.type),
      params: step.params ? { ...step.params } : {},
      position: pos && typeof pos.x === "number" && typeof pos.y === "number" ? { x: pos.x, y: pos.y } : undefined,
    });
    if (nodes.length >= 2) {
      const prev = nodes[nodes.length - 2];
      edges.push({
        id: `e-${prev.id}-${id}`,
        source: prev.id,
        target: id,
        order: edges.length,
      });
    }
  });

  return { nodes, edges, migratedFromLinear: true };
}

const BRANCH_NODE_TYPES = new Set(["router", "if_else", "merge"]);

/**
 * Returns `true` when the workflow uses branches, merges, or multi-edge topology
 * instead of a single linear chain. Pure linear workflows continue using the
 * `FlowCursor` runner for full Repeater/Iterator/Array Aggregator support.
 */
export function isBranchedGraph(nodes: WorkflowNodeData[], edges: WorkflowEdgeData[]): boolean {
  if (nodes.some((n) => BRANCH_NODE_TYPES.has(n.type))) return true;
  if (edges.some((e) => Boolean(e.routeId) || Boolean(e.isDefault))) return true;

  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const edge of edges) {
    outCount.set(edge.source, (outCount.get(edge.source) || 0) + 1);
    inCount.set(edge.target, (inCount.get(edge.target) || 0) + 1);
    if ((outCount.get(edge.source) || 0) > 1 || (inCount.get(edge.target) || 0) > 1) {
      return true;
    }
  }

  if (nodes.length > 1 && edges.length !== nodes.length - 1) {
    return true;
  }
  return false;
}

/** Orders nodes along a single linear chain starting at the trigger node. */
export function orderLinearGraphNodes<T extends { id: string; kind?: string }>(
  nodes: T[],
  edges: WorkflowEdgeData[],
): T[] {
  if (nodes.length <= 1) return [...nodes];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const nextBySource = new Map<string, string>();
  const sortedEdges = [...edges].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  for (const edge of sortedEdges) {
    if (!nextBySource.has(edge.source)) {
      nextBySource.set(edge.source, edge.target);
    }
  }

  const root = nodes.find((n) => n.kind === "trigger") || nodes[0];
  const ordered: T[] = [];
  const visited = new Set<string>();
  let curr: T | undefined = root;
  while (curr && !visited.has(curr.id)) {
    ordered.push(curr);
    visited.add(curr.id);
    const nextId = nextBySource.get(curr.id);
    curr = nextId ? byId.get(nextId) : undefined;
  }

  for (const node of nodes) {
    if (!visited.has(node.id)) ordered.push(node);
  }
  return ordered;
}

export function wouldCreateCycle(
  edges: Array<{ source: string; target: string }>,
  sourceId: string,
  targetId: string,
): boolean {
  if (sourceId === targetId) return true;
  const out = new Map<string, string[]>();
  for (const edge of edges) {
    const list = out.get(edge.source) || [];
    list.push(edge.target);
    out.set(edge.source, list);
  }

  const stack = [targetId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === sourceId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const nxt of out.get(current) || []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return false;
}

export function detectCycle(
  nodes: Array<{ id: string }>,
  edges: Array<{ source: string; target: string }>,
): boolean {
  const inDegree = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    out.set(node.id, []);
  }
  for (const edge of edges) {
    if (!inDegree.has(edge.source) || !inDegree.has(edge.target)) continue;
    inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
    out.get(edge.source)!.push(edge.target);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited += 1;
    for (const nxt of out.get(id) || []) {
      const nextDeg = (inDegree.get(nxt) || 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }

  return visited < nodes.length;
}

export function evaluateIfElseNode(
  params: Record<string, any>,
  context: Record<string, unknown>,
  resolveTemplates: ResolveTemplatesFn,
  evaluateCondition: EvaluateConditionFn,
) {
  const config = normalizeIfElseParams(params);
  const resolved = resolveTemplates({ left: config.left, right: config.right }, context);
  const evaluation = evaluateCondition({
    left: resolved.left,
    right: resolved.right,
    operator: config.operator,
    onFail: "skip",
  });
  return {
    ...config,
    ...evaluation,
    branch: evaluation.conditionMet ? "true" : "false",
  };
}

export function evaluateRouterNode(
  params: Record<string, any>,
  context: Record<string, unknown>,
  resolveTemplates: ResolveTemplatesFn,
  evaluateCondition: EvaluateConditionFn,
) {
  const config = normalizeRouterParams(params);
  const evaluations: Array<{
    id: string;
    label: string;
    conditionMet: boolean;
    operator: string;
    left: unknown;
    right: unknown;
    reason: string;
  }> = [];
  const matchedRouteIds: string[] = [];

  for (const rule of config.routes) {
    const resolved = resolveTemplates({ left: rule.left, right: rule.right }, context);
    const ev = evaluateCondition({
      left: resolved.left,
      right: resolved.right,
      operator: rule.operator,
      onFail: "skip",
    });
    evaluations.push({
      id: rule.id,
      label: rule.label || rule.id,
      conditionMet: ev.conditionMet,
      operator: ev.operator,
      left: ev.left,
      right: ev.right,
      reason: ev.reason,
    });
    if (ev.conditionMet) {
      if (config.mode === "first_match") {
        if (matchedRouteIds.length === 0) matchedRouteIds.push(rule.id);
      } else {
        matchedRouteIds.push(rule.id);
      }
    }
  }

  return {
    mode: config.mode,
    defaultLabel: config.defaultLabel,
    matchedRouteIds,
    usedDefault: matchedRouteIds.length === 0,
    evaluations,
  };
}

function cloneBranchContext(ctx: Record<string, unknown>): Record<string, unknown> {
  return {
    ...ctx,
    trigger: ctx.trigger && typeof ctx.trigger === "object"
      ? { ...(ctx.trigger as Record<string, unknown>) }
      : {},
    steps: Array.isArray(ctx.steps) ? [...ctx.steps] : [],
  };
}

function isDefaultEdge(edge: WorkflowEdgeData): boolean {
  return Boolean(edge.isDefault) || edge.routeId === "default";
}

function selectOutgoingEdges(
  node: WorkflowNodeData,
  outEdges: WorkflowEdgeData[],
  ctx: Record<string, unknown>,
  nodeIndex: number,
  callbacks: GraphExecutionCallbacks,
): {
  taken: WorkflowEdgeData[];
  dead: WorkflowEdgeData[];
  stepOutput: Record<string, unknown> | null;
} {
  if (node.type === "if_else") {
    const res = evaluateIfElseNode(
      node.params,
      ctx,
      callbacks.resolveTemplates,
      callbacks.evaluateCondition,
    );
    const taken: WorkflowEdgeData[] = [];
    const dead: WorkflowEdgeData[] = [];
    for (const edge of outEdges) {
      const targetBranch = edge.routeId === "false" ? "false" : "true";
      if (targetBranch === res.branch) taken.push(edge);
      else dead.push(edge);
    }
    const stepOutput = {
      type: "if_else",
      ok: true,
      stepIndex: nodeIndex,
      nodeId: node.id,
      conditionMet: res.conditionMet,
      branch: res.branch,
      operator: res.operator,
      left: res.left,
      right: res.right,
      reason: res.reason,
      takenRoutes: taken.map((e) => e.label || e.routeId || e.target),
    };
    return { taken, dead, stepOutput };
  }

  if (node.type === "router") {
    const res = evaluateRouterNode(
      node.params,
      ctx,
      callbacks.resolveTemplates,
      callbacks.evaluateCondition,
    );
    const matchedSet = new Set(res.matchedRouteIds);
    const taken: WorkflowEdgeData[] = [];
    const dead: WorkflowEdgeData[] = [];

    if (res.usedDefault) {
      for (const edge of outEdges) {
        if (isDefaultEdge(edge)) taken.push(edge);
        else dead.push(edge);
      }
    } else {
      for (const edge of outEdges) {
        if (edge.routeId && matchedSet.has(edge.routeId)) {
          taken.push(edge);
        } else {
          dead.push(edge);
        }
      }
    }

    const stepOutput = {
      type: "router",
      ok: true,
      stepIndex: nodeIndex,
      nodeId: node.id,
      mode: res.mode,
      matchedRoutes: res.matchedRouteIds,
      usedDefault: res.usedDefault,
      evaluations: res.evaluations,
      takenRoutes: taken.map((e) => e.label || e.routeId || e.target),
    };
    return { taken, dead, stepOutput };
  }

  return { taken: outEdges, dead: [], stepOutput: null };
}

/**
 * Executes a DAG workflow deterministically (DFS-ordered ready queue with
 * branch context isolation and deterministic Merge synchronization).
 */
export async function executeWorkflowGraph(
  nodes: WorkflowNodeData[],
  edges: WorkflowEdgeData[],
  initialContext: Record<string, unknown>,
  callbacks: GraphExecutionCallbacks,
): Promise<GraphExecutionResult> {
  if (nodes.length === 0) {
    return { ok: true, executedCount: 0, executedNodeIds: [], finalContext: cloneBranchContext(initialContext) };
  }

  if (detectCycle(nodes, edges)) {
    return {
      ok: false,
      executedCount: 0,
      executedNodeIds: [],
      finalContext: cloneBranchContext(initialContext),
      error: "El workflow contiene un ciclo entre nodos y no puede ejecutarse.",
    };
  }

  const nodeById = new Map<string, WorkflowNodeData>();
  const indexById = new Map<string, number>();
  nodes.forEach((n, idx) => {
    nodeById.set(n.id, n);
    indexById.set(n.id, idx);
  });

  const outEdgesMap = new Map<string, WorkflowEdgeData[]>();
  const inEdgesMap = new Map<string, WorkflowEdgeData[]>();
  nodes.forEach((n) => {
    outEdgesMap.set(n.id, []);
    inEdgesMap.set(n.id, []);
  });

  const sortedEdges = [...edges].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  for (const edge of sortedEdges) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    outEdgesMap.get(edge.source)!.push(edge);
    inEdgesMap.get(edge.target)!.push(edge);
  }

  const root = nodes.find((n) => n.kind === "trigger") || nodes[0];

  // Determine reachable subgraph from trigger; unreachable edges are dead so
  // Merge nodes never wait forever on disconnected islands.
  const reachable = new Set<string>();
  const bfsQueue = [root.id];
  while (bfsQueue.length > 0) {
    const id = bfsQueue.shift()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of outEdgesMap.get(id) || []) {
      if (!reachable.has(edge.target)) bfsQueue.push(edge.target);
    }
  }

  type EdgeState =
    | { status: "pending" }
    | { status: "dead" }
    | { status: "taken"; context: Record<string, unknown> };

  const edgeStates = new Map<string, EdgeState>();
  for (const edge of sortedEdges) {
    edgeStates.set(edge.id, reachable.has(edge.source) ? { status: "pending" } : { status: "dead" });
  }

  const maxSteps = callbacks.maxSteps ?? MAX_GRAPH_EXECUTIONS;
  const readyStack: string[] = [root.id];
  const queuedOrProcessed = new Set<string>([root.id]);
  const executedNodeIds: string[] = [];
  let finalContext = cloneBranchContext(initialContext);

  const resolveEdge = (edge: WorkflowEdgeData, state: EdgeState) => {
    edgeStates.set(edge.id, state);
    const targetId = edge.target;
    if (queuedOrProcessed.has(targetId)) return;
    const incoming = inEdgesMap.get(targetId) || [];
    const allResolved = incoming.every((inEdge) => edgeStates.get(inEdge.id)?.status !== "pending");
    if (allResolved) {
      queuedOrProcessed.add(targetId);
      readyStack.push(targetId);
    }
  };

  const resolveOutgoing = async (
    fromNode: WorkflowNodeData,
    takenEdges: WorkflowEdgeData[],
    deadEdges: WorkflowEdgeData[],
    branchCtx: Record<string, unknown>,
  ) => {
    for (const edge of deadEdges) {
      resolveEdge(edge, { status: "dead" });
    }
    // Push taken edges in reverse order so the readyStack (LIFO) visits the
    // first route completely before moving to sibling branches.
    const reversed = [...takenEdges].reverse();
    for (const edge of reversed) {
      if (callbacks.onBeforeEdge) {
        await callbacks.onBeforeEdge(edge, fromNode);
      }
      resolveEdge(edge, { status: "taken", context: cloneBranchContext(branchCtx) });
    }
  };

  while (readyStack.length > 0) {
    if (executedNodeIds.length >= maxSteps) {
      return {
        ok: false,
        executedCount: executedNodeIds.length,
        executedNodeIds,
        finalContext,
        error: `Se alcanzó el límite máximo de seguridad (${maxSteps} nodos ejecutados).`,
      };
    }

    const nodeId = readyStack.pop()!;
    const node = nodeById.get(nodeId);
    const nodeIndex = indexById.get(nodeId) ?? 0;
    if (!node) continue;

    const outEdges = outEdgesMap.get(nodeId) || [];
    const inEdges = inEdgesMap.get(nodeId) || [];

    let branchCtx: Record<string, unknown>;
    let primaryIncomingEdge: WorkflowEdgeData | null = null;

    if (node.id === root.id) {
      branchCtx = cloneBranchContext(initialContext);
    } else {
      const arrived = inEdges
        .map((edge, idx) => ({ edge, idx, state: edgeStates.get(edge.id) }))
        .filter((entry): entry is { edge: WorkflowEdgeData; idx: number; state: { status: "taken"; context: Record<string, unknown> } } =>
          entry.state?.status === "taken"
        );

      if (arrived.length === 0) {
        callbacks.onNodeSkipped?.(node, nodeIndex, "branch_not_taken");
        await resolveOutgoing(node, [], outEdges, finalContext);
        continue;
      }

      if (node.type === "merge") {
        const mergeConfig = normalizeMergeParams(node.params);
        const selected = mergeConfig.strategy === "last" ? arrived[arrived.length - 1] : arrived[0];
        primaryIncomingEdge = selected.edge;
        const mergedCtx = cloneBranchContext(selected.state.context);

        const combinedSteps: Array<Record<string, unknown> | null> = Array.isArray(mergedCtx.steps)
          ? [...(mergedCtx.steps as Array<Record<string, unknown> | null>)]
          : [];
        for (const branch of arrived) {
          const branchSteps = Array.isArray(branch.state.context.steps)
            ? (branch.state.context.steps as Array<Record<string, unknown> | null>)
            : [];
          branchSteps.forEach((entry, idx) => {
            if (entry && !combinedSteps[idx]) {
              combinedSteps[idx] = entry;
            }
          });
        }

        const mergedMeta = {
          strategy: mergeConfig.strategy,
          count: arrived.length,
          selectedRoute: selected.edge.label || selected.edge.routeId || selected.edge.source,
          branches: arrived.map((b) => ({
            source: b.edge.source,
            routeId: b.edge.routeId || null,
            label: b.edge.label || null,
            last: b.state.context.last ?? null,
          })),
          items: arrived.map((b) => b.state.context.last ?? null),
        };

        const mergeStepOutput = {
          type: "merge",
          ok: true,
          stepIndex: nodeIndex,
          nodeId: node.id,
          ...mergedMeta,
        };

        combinedSteps[nodeIndex] = mergeStepOutput;
        mergedCtx.steps = combinedSteps;
        mergedCtx.merged = mergedMeta;
        mergedCtx.http =
          selected.state.context.http ??
          arrived.find((a) => a.state.context.http)?.state.context.http ??
          null;
        mergedCtx.last =
          mergeConfig.strategy === "combine"
            ? mergeStepOutput
            : (selected.state.context.last ?? mergeStepOutput);

        executedNodeIds.push(node.id);
        // Notify runner so UI/logs can display Merge execution cleanly.
        const mergeRun = await callbacks.runNode({
          node,
          nodeIndex,
          context: mergedCtx,
          incomingEdge: primaryIncomingEdge,
        });
        if (mergeRun.abortWorkflow) {
          return {
            ok: false,
            executedCount: executedNodeIds.length,
            executedNodeIds,
            finalContext: mergedCtx,
            error: mergeRun.error || "El paso Merge falló.",
            failedNodeId: node.id,
            failedNodeIndex: nodeIndex,
          };
        }
        finalContext = mergedCtx;
        await resolveOutgoing(node, outEdges, [], mergedCtx);
        continue;
      }

      // Non-merge node with >=1 taken incoming edges: deterministically use the first.
      primaryIncomingEdge = arrived[0].edge;
      branchCtx = cloneBranchContext(arrived[0].state.context);
    }

    // Linear Repeater / Iterator segment inside a branch
    if ((node.type === "repeater" || node.type === "iterator") && callbacks.runLinearSegment) {
      const segmentNodes: WorkflowNodeData[] = [node];
      const internalEdges: WorkflowEdgeData[] = [];
      let tail = node;

      while (true) {
        const tailOut = outEdgesMap.get(tail.id) || [];
        if (tailOut.length !== 1) break;
        const nextEdge = tailOut[0];
        const nextNode = nodeById.get(nextEdge.target);
        if (!nextNode) break;
        const nextIn = inEdgesMap.get(nextNode.id) || [];
        if (nextIn.length !== 1 || BRANCH_NODE_TYPES.has(nextNode.type)) break;
        internalEdges.push(nextEdge);
        segmentNodes.push(nextNode);
        queuedOrProcessed.add(nextNode.id);
        tail = nextNode;
      }

      const segmentResult = await callbacks.runLinearSegment({
        segmentNodes,
        nodeIndices: indexById,
        context: branchCtx,
      });

      segmentNodes.forEach((sn) => executedNodeIds.push(sn.id));
      for (const edge of internalEdges) {
        edgeStates.set(edge.id, { status: "taken", context: segmentResult.context });
      }
      finalContext = segmentResult.context;

      if (segmentResult.abortWorkflow) {
        return {
          ok: false,
          executedCount: executedNodeIds.length,
          executedNodeIds,
          finalContext,
          error: segmentResult.error || "El bloque de flujo falló.",
          failedNodeId: node.id,
          failedNodeIndex: nodeIndex,
        };
      }

      const tailOutEdges = outEdgesMap.get(tail.id) || [];
      await resolveOutgoing(tail, tailOutEdges, [], segmentResult.context);
      continue;
    }

    if (node.type === "router" || node.type === "if_else") {
      const routing = selectOutgoingEdges(node, outEdges, branchCtx, nodeIndex, callbacks);
      if (routing.stepOutput) {
        (branchCtx.steps as Array<Record<string, unknown> | null>)[nodeIndex] = routing.stepOutput;
        branchCtx.last = routing.stepOutput;
      }
      const runRes = await callbacks.runNode({
        node,
        nodeIndex,
        context: branchCtx,
        incomingEdge: primaryIncomingEdge,
      });
      executedNodeIds.push(node.id);
      if (runRes.abortWorkflow) {
        return {
          ok: false,
          executedCount: executedNodeIds.length,
          executedNodeIds,
          finalContext: branchCtx,
          error: runRes.error || `El nodo ${node.type} falló.`,
          failedNodeId: node.id,
          failedNodeIndex: nodeIndex,
        };
      }
      finalContext = branchCtx;
      await resolveOutgoing(node, routing.taken, routing.dead, branchCtx);
      continue;
    }

    const result = await callbacks.runNode({
      node,
      nodeIndex,
      context: branchCtx,
      incomingEdge: primaryIncomingEdge,
    });
    executedNodeIds.push(node.id);

    if (result.extraContext) {
      Object.assign(branchCtx, result.extraContext);
    }
    if (result.http !== undefined) {
      branchCtx.http = result.http;
    }
    if (result.output !== undefined && result.output !== null) {
      (branchCtx.steps as Array<Record<string, unknown> | null>)[nodeIndex] = result.output;
      branchCtx.last = result.output;
    }
    finalContext = branchCtx;

    if (result.abortWorkflow) {
      return {
        ok: false,
        executedCount: executedNodeIds.length,
        executedNodeIds,
        finalContext,
        error: result.error || `El paso ${nodeIndex} falló.`,
        failedNodeId: node.id,
        failedNodeIndex: nodeIndex,
      };
    }

    if (result.stopBranch) {
      await resolveOutgoing(node, [], outEdges, branchCtx);
      continue;
    }

    await resolveOutgoing(node, outEdges, [], branchCtx);
  }

  return {
    ok: true,
    executedCount: executedNodeIds.length,
    executedNodeIds,
    finalContext,
  };
}
