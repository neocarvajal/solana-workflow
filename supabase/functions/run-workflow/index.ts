import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { deliverAlert, resolveAlertMessage } from "../_shared/alerts.ts";
import { executeHttpStep, summarizeHttpOutputForLog } from "../_shared/http.ts";
import { resolveTemplates } from "../_shared/template.ts";
import {
  evaluateCondition,
  FlowCursor,
  normalizeAggregatorParams,
  type LoopState,
} from "../_shared/flowControl.ts";
import {
  executeWorkflowGraph,
  isBranchedGraph,
  normalizeWorkflowGraph,
  orderLinearGraphNodes,
  type WorkflowNodeData,
} from "../_shared/graphFlow.ts";
import { vaultScopeId } from "../_shared/vault.ts";
import {
  assetToBaseUnits,
  baseUnitsToAmount,
  isAssetSupportedOnCluster,
  normalizeVaultAsset,
  VAULT_ASSETS,
} from "../_shared/vaultTokens.ts";

const COIN_IDS: Record<string, string> = {
  SOL: "solana", BONK: "bonk", JUP: "jupiter-exchange-solana", WIF: "dogwifcoin", USDC: "usd-coin",
};

async function getPriceData(asset: string): Promise<{ price: number | null; change24h: number | null }> {
  const id = COIN_IDS[asset.toUpperCase()] || asset.toLowerCase();
  const r = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd&include_24hr_change=true`,
  );
  if (!r.ok) return { price: null, change24h: null };
  const json = await r.json();
  return {
    price: typeof json[id]?.usd === "number" ? json[id].usd : null,
    change24h: typeof json[id]?.usd_24h_change === "number" ? json[id].usd_24h_change : null,
  };
}

async function getDexPair(addr: string) {
  const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${addr}`);
  if (!r.ok) return null;
  return await r.json();
}

function raydiumApiHost(cluster: string): string {
  return cluster === "mainnet-beta"
    ? "https://api-v3.raydium.io"
    : "https://api-v3-devnet.raydium.io";
}

function raydiumPositionHost(cluster: string): string {
  return cluster === "mainnet-beta"
    ? "https://dynamic-ipfs.raydium.io"
    : "https://dynamic-ipfs-devnet.raydium.io";
}

async function getRaydiumPool(cluster: string, poolId: string): Promise<any | null> {
  if (!poolId) return null;
  const host = raydiumApiHost(cluster);
  const res = await fetch(`${host}/pools/info/ids?ids=${encodeURIComponent(poolId)}`);
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  const data = Array.isArray(body?.data) ? body.data : body?.data?.data;
  return Array.isArray(data) ? data[0] || null : null;
}

async function getRaydiumPosition(cluster: string, positionId: string): Promise<any | null> {
  if (!positionId) return null;
  const host = raydiumPositionHost(cluster);
  const res = await fetch(`${host}/clmm/position?id=${encodeURIComponent(positionId)}`);
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

function raydiumPoolValue(pool: any, metric: string): number | null {
  if (!pool) return null;
  const raw =
    metric === "tvl" ? pool.tvl
      : metric === "volume24h" ? (pool?.day?.volumeQuote ?? pool?.day?.volume)
        : metric === "fee24h" ? pool?.day?.volumeFee
          : metric === "apr" ? pool?.day?.apr
            : pool.price;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Same explorer URL format used by the client (src/lib/solana.ts). */
function solanaExplorerTxUrl(signature: string, cluster?: string): string {
  const activeCluster = (cluster || "devnet").trim();
  const clusterQuery = activeCluster === "mainnet-beta" ? "" : `?cluster=${activeCluster}`;
  return `https://explorer.solana.com/tx/${signature}${clusterQuery}`;
}

type Step = { type: string; params: Record<string, any> };
type Workflow = {
  name: string;
  schedule?: string;
  executionMode?: string;
  workflowId?: string;
  trigger: { type: string; params: Record<string, any> };
  steps: Step[];
  nodes?: WorkflowNodeData[];
  edges?: Array<{
    id: string;
    source: string;
    target: string;
    routeId?: string;
    label?: string;
    isDefault?: boolean;
    order?: number;
  }>;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const body = await req.json();
    const workflow: Workflow = body.workflow;
    const workflowId: string | undefined = body.workflowId || workflow?.workflowId;
    const stableWorkflowId: string | undefined =
      body.stableWorkflowId || workflow?.workflowId || body.workflowId;
    const ownerWallet: string | undefined = body.ownerWallet || body.owner_wallet;
    const executionMode: string = body.executionMode || workflow?.executionMode || "manual";
    const notifyOnly = Boolean(body.notifyOnly) || executionMode === "notify" || executionMode === "manual";
    const financialAutomation =
      executionMode === "vault_transfer" ||
      executionMode === "vault_dca" ||
      executionMode === "subscription";
    const scheduledFor: string | undefined = body.scheduledFor;
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const vaultExecutionEnabled = Deno.env.get("VAULT_EXECUTION_ENABLED") === "true";
    const sb = supabaseUrl && serviceKey ? createClient(supabaseUrl, serviceKey) : null;

    // Cron visual pacing: when the app is listening on the progress channel,
    // hold each node for a short highlight window, run the step (which is when
    // external effects such as Telegram alerts are delivered), then hold the
    // edge travel before the next node. If nobody is subscribed, pacing and
    // broadcasts are disabled so scheduled runs keep their normal latency.
    const NODE_HIGHLIGHT_MS = Number(Deno.env.get("STEP_NODE_MS") || 450);
    const EDGE_TRAVEL_MS = Number(Deno.env.get("STEP_EDGE_MS") || 650);
    const MAX_PACED_STEPS = 12;
    const progressChannelId = scheduledFor && sb
      ? `workflow-progress:${stableWorkflowId || workflowId || "unknown"}`
      : null;
    const progressChannel = progressChannelId ? sb.channel(progressChannelId) : null;
    const progressReady = progressChannel
      ? new Promise<boolean>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(ok);
          };
          timer = setTimeout(() => finish(false), 1000);
          progressChannel.subscribe((status: string) => {
            if (status === "SUBSCRIBED") finish(true);
            else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") finish(false);
          });
        })
      : Promise.resolve(false);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let paced = false;
    let pacedSteps = 0;
    const emitProgress = async (event: string, payload: Record<string, unknown>) => {
      if (!progressChannel || !paced) return;
      try {
        await progressChannel.send({
          type: "broadcast",
          event,
          payload: { scheduledFor, ...payload },
        });
      } catch (error) {
        console.warn("Could not broadcast workflow progress", error);
      }
    };



    if (!workflow) {
      return new Response(JSON.stringify({ error: "workflow required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const logs: any[] = [];
    let triggered = false;
    let triggerData: any = {};
    let vaultTransferExecuted = false;
    const cluster = Deno.env.get("SOLANA_CLUSTER") || "devnet";
    /** Last successful wallet transfer, so the next Alert can link the tx. */
    let lastExecutedTx: { index: number; signature: string } | null = null;
    /** A failed step blocks every downstream step (no false success alerts). */
    let stopProcessing = false;
    let failedStepIndex: number | null = null;
    const blockStep = (index: number) => {
      failedStepIndex = index;
      stopProcessing = true;
    };

    const t = workflow.trigger;
    if (t.type === "price_monitor") {
      const asset = String(t.params.asset || "SOL").toUpperCase();
      const snapshot = await getPriceData(asset);
      const price = snapshot.price;
      const priceChange24h = snapshot.change24h;
      const threshold = Number(t.params.value);
      const thresholdValue = Number.isFinite(threshold) ? threshold : null;
      triggerData = {
        asset,
        price,
        priceChange24h,
        condition: t.params.condition,
        value: thresholdValue,
        threshold: thresholdValue,
      };
      logs.push({ step: "trigger", type: t.type, price, change24h: priceChange24h, condition: t.params.condition });
      if (price !== null) {
        const cond = t.params.condition;
        if (cond === "price") triggered = true;
        else if (cond === "above") triggered = price > threshold;
        else if (cond === "below") triggered = price < threshold;
        else if (cond === "change_pct") {
          triggered = priceChange24h !== null && Math.abs(priceChange24h) >= Math.abs(threshold);
        }
      }
    } else if (t.type === "dexscreener_pair") {
      const data = await getDexPair(t.params.pairAddress);
      triggerData = { pair: data?.pairs?.[0] };
      const pair = data?.pairs?.[0];
      const metric = t.params.metric || "price";
      const val = metric === "price" ? Number(pair?.priceUsd)
        : metric === "volume" ? Number(pair?.volume?.h24)
        : Number(pair?.liquidity?.usd);
      triggerData = {
        ...triggerData,
        metric,
        value: Number.isNaN(val) ? null : val,
        price: metric === "price" && !Number.isNaN(val) ? val : undefined,
        condition: t.params.condition,
        threshold: Number(t.params.value),
      };
      logs.push({ step: "trigger", type: t.type, metric, val });
      if (!isNaN(val)) {
        triggered = t.params.condition === "above" ? val > t.params.value : val < t.params.value;
      }
    } else if (t.type === "raydium_pool") {
      const poolId = String(t.params.poolId || "").trim();
      const metric = String(t.params.metric || "price");
      const condition = String(t.params.condition || "below");
      const threshold = Number(t.params.value);
      const pool = await getRaydiumPool(cluster, poolId);
      const value = raydiumPoolValue(pool, metric);
      const symbolA = String(pool?.mintA?.symbol || "TOKEN_A");
      const symbolB = String(pool?.mintB?.symbol || "TOKEN_B");
      triggerData = {
        asset: `${symbolA}/${symbolB}`,
        poolId,
        pair: `${symbolA}/${symbolB}`,
        metric,
        price: typeof pool?.price === "number" ? pool.price : null,
        tvl: typeof pool?.tvl === "number" ? pool.tvl : null,
        volume24h: Number(pool?.day?.volumeQuote) || null,
        fee24h: Number(pool?.day?.volumeFee) || null,
        apr: Number(pool?.day?.apr) || null,
        value,
        condition,
        threshold: Number.isFinite(threshold) ? threshold : null,
      };
      logs.push({ step: "trigger", type: t.type, poolId, metric, value, condition });
      if (value !== null) {
        triggered = condition === "price"
          ? true
          : condition === "above"
            ? value > threshold
            : value < threshold;
      }
    } else {
      // schedule / webhook → assume triggered when invoked manually
      triggered = true;
      triggerData = { manual: true };
    }

    const executionContext: Record<string, unknown> = {
      ...triggerData,
      trigger: { ...(triggerData || {}) },
      http: null,
      steps: [] as Array<Record<string, unknown> | null>,
      last: null as Record<string, unknown> | null,
      loop: null as LoopState | null,
      workflow: workflow.name,
    };

    if (!triggered) {
      logs.push({ result: "condition_not_met" });
    } else {
      const normalizedGraph = normalizeWorkflowGraph(workflow as any);
      const triggerNode = normalizedGraph.nodes.find((n) => n.kind === "trigger") || normalizedGraph.nodes[0];
      const stepNodes = triggerNode
        ? normalizedGraph.nodes.filter((n) => n.id !== triggerNode.id)
        : normalizedGraph.nodes;
      // Keep legacy step descriptors for Repeater/Iterator block resolution.
      const workflowSteps = stepNodes.map((n) => ({ type: n.type, params: n.params || {} }));

      if (triggerNode) {
        executionContext.steps[0] = { type: triggerNode.type, kind: "trigger", ok: true, data: { ...(triggerData || {}) } };
        executionContext.last = executionContext.steps[0];
      }

      const executeStep = async (
        stepIndex: number,
        step: Step,
        cursor: FlowCursor | null,
        opts?: {
          stopBranchOnConditionFail?: boolean;
          stepDescriptors?: Array<{ type: string; params: Record<string, any> }>;
        },
      ) => {
        const stepDescriptors = opts?.stepDescriptors || workflowSteps;
        executionContext.loop = cursor?.loop ? { ...cursor.loop } : null;
        if (cursor?.hasItem) {
          executionContext.item = cursor.item;
        } else {
          delete executionContext.item;
        }
        try {
          if (step.type === "router") {
            const stepOut = executionContext.steps[stepIndex] as Record<string, any> | undefined;
            logs.push({
              step: "router",
              stepIndex,
              ok: true,
              mode: stepOut?.mode,
              matchedRoutes: stepOut?.matchedRoutes || [],
              usedDefault: Boolean(stepOut?.usedDefault),
              takenRoutes: stepOut?.takenRoutes || [],
            });
            return;
          } else if (step.type === "if_else") {
            const stepOut = executionContext.steps[stepIndex] as Record<string, any> | undefined;
            logs.push({
              step: "if_else",
              stepIndex,
              ok: true,
              branch: stepOut?.branch,
              conditionMet: Boolean(stepOut?.conditionMet),
              reason: stepOut?.reason,
              takenRoutes: stepOut?.takenRoutes || [],
            });
            return;
          } else if (step.type === "merge") {
            const stepOut = executionContext.steps[stepIndex] as Record<string, any> | undefined;
            logs.push({
              step: "merge",
              stepIndex,
              ok: true,
              strategy: stepOut?.strategy,
              count: stepOut?.count,
              selectedRoute: stepOut?.selectedRoute,
            });
            return;
          } else if (step.type === "repeater") {
            if (!cursor) throw new Error("El Repeater requiere ejecución lineal.");
            const setup = cursor.enterRepeat(step.params);
            if (!setup) {
              logs.push({
                step: "repeater", stepIndex, skipped: true, reason: "empty_block",
                note: "El Repeater necesita al menos un paso después para repetir.",
              });
              blockStep(stepIndex);
            } else {
              const loop = { index: 0, count: setup.count };
              const stepOutput = {
                type: "repeater", stepIndex, ok: true,
                count: setup.count, blockSteps: setup.blockLength,
                start: setup.start, end: setup.end, loop,
              };
              executionContext.steps[stepIndex] = stepOutput;
              executionContext.last = stepOutput;
              logs.push({
                step: "repeater", stepIndex, ok: true,
                count: setup.count, blockSteps: setup.blockLength,
                start: setup.start, end: setup.end, loop,
                warnings: setup.warnings,
                note: `Bloque de ${setup.blockLength} paso(s) × ${setup.count} iteración(es).`,
              });
            }
          } else if (step.type === "iterator") {
            if (!cursor) throw new Error("El Iterator requiere ejecución lineal.");
            const resolvedSource = resolveTemplates(step.params?.source ?? "", executionContext);
            const entry = cursor.enterIterator(stepDescriptors, resolvedSource, step.params);
            const allWarnings = [...entry.warnings, ...(entry.block?.warnings || [])];

            if (entry.block?.aggregatorIndex !== null && entry.block?.aggregatorIndex !== undefined) {
              const aggIdx = entry.block.aggregatorIndex;
              const aggConfig = normalizeAggregatorParams(stepDescriptors[aggIdx]?.params || {});
              executionContext[aggConfig.outputKey] = [];
              executionContext.steps[aggIdx] = {
                type: "array_aggregator",
                ok: true,
                stepIndex: aggIdx,
                outputKey: aggConfig.outputKey,
                items: [],
                count: 0,
                skipped: entry.status === "skipped_empty" || entry.status === "skipped_invalid",
                reason: entry.reason,
              };
            }

            if (entry.status === "empty_block") {
              logs.push({
                step: "iterator", stepIndex, skipped: true, reason: "empty_block",
                note: "El Iterator necesita al menos un paso después para iterar.",
              });
              blockStep(stepIndex);
            } else if (entry.status === "error_invalid") {
              const note = entry.reason === "empty_or_missing"
                ? "El input del Iterator está vacío o no existe."
                : "El input del Iterator no es un array válido.";
              logs.push({
                step: "iterator", stepIndex, ok: false, reason: entry.reason, error: note,
                warnings: allWarnings,
              });
              blockStep(stepIndex);
            } else if (entry.status === "skipped_empty" || entry.status === "skipped_invalid") {
              const stepOutput = {
                type: "iterator",
                stepIndex,
                ok: true,
                valid: entry.valid,
                count: 0,
                originalCount: entry.originalCount,
                truncated: false,
                skipped: true,
                reason: entry.reason,
                start: entry.block?.start ?? null,
                end: entry.block?.end ?? null,
                scopeMode: entry.block?.scopeMode ?? null,
                warnings: allWarnings,
              };
              executionContext.steps[stepIndex] = stepOutput;
              executionContext.last = stepOutput;
              logs.push({
                step: "iterator",
                stepIndex,
                ok: true,
                skipped: true,
                reason: entry.reason,
                count: 0,
                warnings: allWarnings,
                note: entry.status === "skipped_empty"
                  ? "Array vacío: se omite el bloque del Iterator."
                  : "La entrada no es un array: se omite el bloque del Iterator.",
              });
            } else {
              const loop = { index: 0, count: entry.count };
              const stepOutput = {
                type: "iterator",
                stepIndex,
                ok: true,
                valid: true,
                count: entry.count,
                originalCount: entry.originalCount,
                truncated: entry.truncated,
                start: entry.block!.start,
                end: entry.block!.end,
                blockSteps: entry.block!.blockLength,
                scopeMode: entry.block!.scopeMode,
                aggregatorIndex: entry.block!.aggregatorIndex,
                loop,
                warnings: allWarnings,
              };
              executionContext.steps[stepIndex] = stepOutput;
              executionContext.last = stepOutput;
              logs.push({
                step: "iterator",
                stepIndex,
                ok: true,
                count: entry.count,
                originalCount: entry.originalCount,
                truncated: entry.truncated,
                start: entry.block!.start,
                end: entry.block!.end,
                blockSteps: entry.block!.blockLength,
                scopeMode: entry.block!.scopeMode,
                aggregatorIndex: entry.block!.aggregatorIndex,
                loop,
                warnings: allWarnings,
                note: `Iterando ${entry.count} elemento(s) en ${entry.block!.blockLength} paso(s).`,
              });
            }
          } else if (step.type === "array_aggregator") {
            const aggConfig = normalizeAggregatorParams(step.params);
            const rawValue = step.params?.value !== undefined && step.params?.value !== ""
              ? step.params.value
              : "{{last}}";
            const resolvedValue = resolveTemplates(rawValue, executionContext);
            const items = cursor
              ? cursor.recordAggregate(stepIndex, resolvedValue, { skipEmpty: aggConfig.skipEmpty })
              : (aggConfig.skipEmpty && (resolvedValue === undefined || resolvedValue === null || resolvedValue === "")
                ? []
                : [resolvedValue]);
            executionContext[aggConfig.outputKey] = items;
            const stepOutput = {
              type: "array_aggregator",
              stepIndex,
              ok: true,
              outputKey: aggConfig.outputKey,
              items,
              count: items.length,
              lastItem: items.length > 0 ? items[items.length - 1] : null,
              loop: executionContext.loop ? { ...executionContext.loop } : null,
              warnings: aggConfig.warnings,
            };
            executionContext.steps[stepIndex] = stepOutput;
            executionContext.last = stepOutput;
            logs.push({
              step: "array_aggregator",
              stepIndex,
              ok: true,
              outputKey: aggConfig.outputKey,
              count: items.length,
              items: items.slice(0, 20),
              loop: stepOutput.loop,
              warnings: aggConfig.warnings,
              note: `Acumulados ${items.length} elemento(s) en {{${aggConfig.outputKey}}}.`,
            });
          } else if (step.type === "condition") {
            const raw = {
              left: step.params.left,
              right: step.params.right,
              operator: step.params.operator,
              onFail: step.params.onFail,
            };
            const resolved = resolveTemplates(
              { left: raw.left, right: raw.right },
              executionContext,
            );
            const evaluation = evaluateCondition({ ...raw, left: resolved.left, right: resolved.right });
            const stepOutput = {
              type: "condition", stepIndex, ok: true,
              conditionMet: evaluation.conditionMet,
              operator: evaluation.operator,
              onFail: evaluation.onFail,
              left: evaluation.left,
              right: evaluation.right,
              reason: evaluation.reason,
              loop: executionContext.loop ? { ...executionContext.loop } : null,
            };
            executionContext.steps[stepIndex] = stepOutput;
            executionContext.last = stepOutput;
            logs.push({
              step: "condition", stepIndex,
              conditionMet: evaluation.conditionMet,
              operator: evaluation.operator,
              left: evaluation.left,
              right: evaluation.right,
              reason: evaluation.reason,
              onFail: evaluation.onFail,
              loop: stepOutput.loop,
            });
            if (!evaluation.conditionMet) {
              if (cursor) {
                cursor.onConditionFail(evaluation.onFail);
              } else if (evaluation.onFail === "stop" && opts?.stopBranchOnConditionFail) {
                executionContext.__stopBranch = true;
              }
              logs.push({
                step: "condition", stepIndex, skipped: true,
                reason: evaluation.onFail === "stop" ? "condition_not_met_stop" : "condition_not_met_skip",
                note: evaluation.onFail === "stop"
                  ? "Condición no cumplida: el flujo se detiene."
                  : "Condición no cumplida: se omiten los pasos restantes del bloque.",
              });
            }
          } else if (step.type === "send_transaction") {

            const requestedAsset = String(step.params.asset || "SOL").toUpperCase();
            const payload = { to: step.params.to, amount: step.params.amount, asset: requestedAsset };
            if (financialAutomation) {
              const asset = normalizeVaultAsset(requestedAsset);
              const requestedDestination = step.params.to
                ? String(step.params.to)
                : undefined;
              let amountBaseUnits: number | null = null;
              let assetError: string | null = null;
              if (!asset) {
                assetError = "Activo no soportado por la bóveda. Usa SOL, USDC, JUP o BONK.";
              } else if (!isAssetSupportedOnCluster(asset, cluster)) {
                assetError = `${asset} no tiene un mint SPL válido en ${cluster}.`;
              } else {
                try {
                  amountBaseUnits = assetToBaseUnits(asset, step.params.amount);
                } catch (e) {
                  assetError = e instanceof Error ? e.message : "Monto inválido";
                }
              }

              if (executionMode !== "vault_transfer" && executionMode !== "vault_dca") {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: "execution_mode_not_implemented",
                  executionMode,
                  payload,
                  note: "Este modo de fondos todavía no tiene una ruta de ejecución para transferencias.",
                });
                blockStep(stepIndex);
              } else if (!vaultExecutionEnabled) {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: "vault_execution_disabled",
                  executionMode,
                  payload,
                  note: "El ejecutor de la bóveda está pausado en el servidor (kill switch).",
                });
                blockStep(stepIndex);
              } else if (!ownerWallet || !stableWorkflowId) {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: "owner_or_workflow_missing",
                  executionMode,
                  payload,
                  note: "No se puede derivar la bóveda sin owner y workflow_id.",
                });
                blockStep(stepIndex);
              } else if (assetError) {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: asset && !isAssetSupportedOnCluster(asset, cluster)
                    ? "asset_not_available_on_network"
                    : "unsupported_asset",
                  executionMode,
                  payload,
                  note: assetError,
                });
                blockStep(stepIndex);
              } else if (
                amountBaseUnits === null ||
                !Number.isSafeInteger(amountBaseUnits) ||
                amountBaseUnits <= 0
              ) {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: "invalid_amount",
                  executionMode,
                  payload,
                  note: "El monto debe ser un número positivo en el activo indicado.",
                });
                blockStep(stepIndex);
              } else if (!supabaseUrl || !serviceKey) {
                logs.push({
                  step: "send_transaction",
                  skipped: true,
                  reason: "vault_server_not_configured",
                  executionMode,
                  payload,
                });
                blockStep(stepIndex);
              } else {
                const transferNodeKey = String(step.params.vaultNodeKey || "").trim();
                const useGlobalVault = step.params.useGlobalVault === true;
                const transferScopedWorkflowId = useGlobalVault
                  ? stableWorkflowId
                  : vaultScopeId(stableWorkflowId, transferNodeKey);
                const response = await fetch(`${supabaseUrl}/functions/v1/execute-vault`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${serviceKey}`,
                  },
                  body: JSON.stringify({
                    owner_wallet: ownerWallet,
                    workflow_id: transferScopedWorkflowId,
                    asset,
                    amount_base_units: amountBaseUnits,
                    destination: requestedDestination,
                  }),
                });
                const result = await response.json().catch(() => ({}));
                const minIntervalPending =
                  response.status === 429 &&
                  /minimum interval/i.test(String(result.error || ""));

                if (minIntervalPending) {
                  // The on-chain vault guard only means the previous transfer is
                  // still inside its minimum interval. This is a normal timing
                  // skip, not a failed run: the next cron tick will try again as
                  // soon as that interval has elapsed.
                  logs.push({
                    step: "send_transaction",
                    skipped: true,
                    reason: "vault_min_interval",
                    status: response.status,
                    note: "La bóveda aún está dentro de su intervalo mínimo. No se movieron fondos; se reintentará en el próximo ciclo.",
                    executionMode,
                    payload,
                  });
                  blockStep(stepIndex);
                } else if (!response.ok || !result.ok) {
                  const vaultError = String(result.error || "");
                  const vaultNoteMap: Record<string, string> = {
                    "Operational kill switch: vault execution is paused on the server.":
                      "Kill switch operativo: la ejecución de la bóveda está en pausa en el servidor.",
                    "Supported assets: SOL, USDC, JUP, BONK.":
                      "Activos compatibles: SOL, USDC, JUP, BONK.",
                  };
                  const rawNote = typeof result.note === "string" ? result.note : "";
                  const mappedNote =
                    vaultError === "asset_mint_mismatch"
                      ? "La bóveda autoriza otro activo. Ábrela, selecciona el activo del workflow, guarda los límites y vuelve a activar el cron."
                      : vaultError === "Vault policy not found" && useGlobalVault
                        ? "La bóveda global del workflow no tiene política on-chain. Configúrala desde el panel de bóveda o desactiva «Usar bóveda global» en este nodo."
                        : vaultError === "Vault policy not found"
                          ? "La bóveda de este nodo no está configurada. Activa «Usar bóveda global» en el nodo si ya configuraste la bóveda del workflow."
                          : vaultNoteMap[rawNote] || rawNote || undefined;
                  logs.push({
                    step: "send_transaction",
                    executed: false,
                    reason: "vault_execution_failed",
                    status: response.status,
                    error: vaultError || "execute-vault failed",
                    note: mappedNote,
                    executionMode,
                    payload,
                  });
                  blockStep(stepIndex);
                } else {
                  vaultTransferExecuted = true;
                  if (typeof result.signature === "string" && result.signature.trim()) {
                    lastExecutedTx = { index: stepIndex, signature: result.signature.trim() };
                  }
                  logs.push({
                    step: "send_transaction",
                    executed: true,
                    signature: result.signature,
                    policy: result.policy,
                    vault: result.vault,
                    destination: result.destination,
                    asset: result.asset || "SOL",
                    amount_base_units:
                      result.amount_base_units ?? result.amount_lamports,
                    amount_lamports: result.amount_lamports,
                    executionMode,
                    payload,
                  });
                }
              }
            } else if (notifyOnly) {
              logs.push({
                step: "send_transaction",
                skipped: true,
                reason: "requires_user_signature",
                executionMode,
                payload,
                note: "El cron no puede firmar por el usuario. Transferencia pendiente de aprobación.",
              });
            } else {
              logs.push({
                step: "send_transaction",
                simulated: true,
                payload,
                note: "Transacción simulada — la firma de la wallet aún no está integrada.",
              });
            }
          } else if (step.type === "swap") {
            const fromAsset = String(step.params.from || "USDC").toUpperCase();
            const toAsset = String(step.params.to || "SOL").toUpperCase();
            const payload = { from: fromAsset, to: toAsset, amount: step.params.amount };
            if (financialAutomation) {
              // Optional extra price gate. Usually the Price Monitor trigger already handled this.
              const priceAsset = String(step.params.priceAsset || "").trim().toUpperCase();
              const priceCondition = String(step.params.priceCondition || "").trim();
              const rawThreshold = step.params.priceThreshold;
              const hasPriceGate =
                priceAsset !== "" &&
                (priceCondition === "above" || priceCondition === "below") &&
                rawThreshold !== "" &&
                rawThreshold !== null &&
                rawThreshold !== undefined &&
                Number.isFinite(Number(rawThreshold));

              let priceOk = true;
              let currentPrice: number | null = null;
              let priceThreshold: number | null = null;
              if (hasPriceGate) {
                priceThreshold = Number(rawThreshold);
                const priceSnapshot = await getPriceData(priceAsset);
                currentPrice = priceSnapshot.price;
                priceOk =
                  currentPrice !== null && priceThreshold !== null
                    ? priceCondition === "above"
                      ? currentPrice > priceThreshold
                      : currentPrice < priceThreshold
                    : false;
                logs.push({
                  step: "swap_price_check",
                  asset: priceAsset,
                  price: currentPrice,
                  condition: priceCondition,
                  threshold: priceThreshold,
                  passed: priceOk,
                });
              }

              if (!priceOk) {
                logs.push({
                  step: "swap",
                  skipped: true,
                  reason: "price_condition_not_met",
                  executionMode,
                  payload,
                  note: `No se ejecutó: ${priceAsset} ${priceCondition} ${priceThreshold ?? "?"} (precio actual: ${currentPrice ?? "n/d"}).`,
                });
              } else {
                const asset = normalizeVaultAsset(fromAsset);
                const nodeKey = String(step.params.vaultNodeKey || "").trim();
                const scopedWorkflowId = vaultScopeId(stableWorkflowId, nodeKey);
                let amountBaseUnits: number | null = null;
                let assetError: string | null = null;
                if (!asset) {
                  assetError = "Activo de origen no soportado por la bóveda. Usa SOL, USDC, JUP o BONK.";
                } else if (!isAssetSupportedOnCluster(asset, cluster)) {
                  assetError = `${asset} no tiene un mint SPL válido en ${cluster}.`;
                } else {
                  try { amountBaseUnits = assetToBaseUnits(asset, step.params.amount); }
                  catch (e) { assetError = e instanceof Error ? e.message : "Monto inválido"; }
                }

                if (!vaultExecutionEnabled) {
                  logs.push({ step: "swap", skipped: true, reason: "vault_execution_disabled", executionMode, payload, note: "El ejecutor de la bóveda está pausado en el servidor (kill switch)." });
                  blockStep(stepIndex);
                } else if (!ownerWallet || !scopedWorkflowId) {
                  logs.push({ step: "swap", skipped: true, reason: "owner_or_workflow_missing", executionMode, payload, note: "No se puede derivar la bóveda sin owner y workflow_id." });
                  blockStep(stepIndex);
                } else if (assetError) {
                  logs.push({ step: "swap", skipped: true, reason: "unsupported_asset", executionMode, payload, note: assetError });
                  blockStep(stepIndex);
                } else if (amountBaseUnits === null || !Number.isSafeInteger(amountBaseUnits) || amountBaseUnits <= 0) {
                  logs.push({ step: "swap", skipped: true, reason: "invalid_amount", executionMode, payload, note: "El monto debe ser un número positivo." });
                  blockStep(stepIndex);
                } else if (!String(step.params.to || "").trim()) {
                  logs.push({ step: "swap", skipped: true, reason: "swap_target_required", executionMode, payload, note: "El nodo Swap no tiene activo de destino." });
                  blockStep(stepIndex);
                } else if (!supabaseUrl || !serviceKey) {
                  logs.push({ step: "swap", skipped: true, reason: "vault_server_not_configured", executionMode, payload });
                  blockStep(stepIndex);
                } else {
                  const targetAsset = String(step.params.to || "").trim().toUpperCase();
                  const slippagePct = Number(step.params.slippage ?? 1);
                  const slippageBps = Number.isFinite(slippagePct)
                    ? Math.max(1, Math.min(5000, Math.round(slippagePct * 100)))
                    : 100;
                  const response = await fetch(`${supabaseUrl}/functions/v1/execute-vault`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` },
                    body: JSON.stringify({
                      action: "swap",
                      owner_wallet: ownerWallet,
                      workflow_id: scopedWorkflowId,
                      asset,
                      to: targetAsset,
                      amount_base_units: amountBaseUnits,
                      slippage_bps: slippageBps,
                      // destination omitted: use policy destination (owner wallet for swap vault)
                    }),
                  });
                  const result = await response.json().catch(() => ({}));
                  const minIntervalPending = response.status === 429 && /minimum interval/i.test(String(result.error || ""));
                  if (minIntervalPending) {
                    logs.push({ step: "swap", skipped: true, reason: "vault_min_interval", status: response.status, executionMode, payload, note: "La bóveda aún está dentro de su intervalo mínimo. Se reintentará en el próximo ciclo." });
                  } else if (!response.ok || !result.ok) {
                    logs.push({
                      step: "swap",
                      executed: false,
                      reason: result.code || "vault_swap_failed",
                      status: response.status,
                      error: String(result.error || "execute-vault failed"),
                      detail: typeof result.detail === "string" ? result.detail : undefined,
                      executionMode,
                      payload,
                      note: typeof result.note === "string" ? result.note : undefined,
                    });
                    blockStep(stepIndex);
                  } else {
                    vaultTransferExecuted = true;
                    if (typeof result.signature === "string" && result.signature.trim()) {
                      lastExecutedTx = { index: stepIndex, signature: result.signature.trim() };
                    }
                    logs.push({
                      step: "swap",
                      executed: true,
                      mode: "vault_swap",
                      provider: result.provider || "raydium",
                      signature: result.signature,
                      policy: result.policy,
                      vault: result.vault,
                      destination: result.destination,
                      asset,
                      to: result.to || targetAsset,
                      input_mint: result.input_mint,
                      output_mint: result.output_mint,
                      amount_in_base_units: result.amount_in_base_units ?? result.amount_base_units,
                      amount_base_units: result.amount_base_units,
                      expected_amount_out: result.expected_amount_out,
                      min_amount_out: result.min_amount_out,
                      executionMode,
                      payload,
                      note: hasPriceGate
                        ? `Precio ${priceAsset}=${currentPrice} cumplió condición (${priceCondition} ${priceThreshold}). Se ejecutó un swap real de ${asset} → ${result.to || targetAsset} desde la bóveda vía Raydium.`
                        : `Se ejecutó un swap real de ${asset} → ${result.to || targetAsset} desde la bóveda vía Raydium.`,
                    });
                  }
                }
              }
            } else if (notifyOnly) {
              logs.push({
                step: "swap",
                skipped: true,
                reason: "requires_user_signature",
                executionMode,
                payload,
                note: "El cron no puede firmar el swap. Pendiente de aprobación.",
              });
            } else {
              logs.push({
                step: "swap",
                simulated: true,
                payload,
                note: "Swap simulado — la firma de la wallet aún no está integrada.",
              });
            }
          } else if (step.type === "send_alert") {
            // Only an immediately preceding successful wallet transfer has a
            // real signature to link. Skipped/failed transfers expose nothing.
            const txContext: Record<string, unknown> = {};
            if (lastExecutedTx && stepIndex === lastExecutedTx.index + 1) {
              const txUrl = solanaExplorerTxUrl(lastExecutedTx.signature, cluster);
              txContext.txUrl = txUrl;
              txContext.explorerUrl = txUrl;
              txContext.txSignature = lastExecutedTx.signature;
            }
            const variables = {
              ...executionContext,
              ...triggerData,
              ...txContext,
              trigger: { ...(triggerData || {}) },
              http: executionContext.http,
              steps: executionContext.steps,
              last: executionContext.last,
              workflow: workflow.name,
            };
            const alert = await deliverAlert({
              channel: step.params.channel || "app",
              title: step.params.title,
              message: step.params.message || "¡Disparador activado!",
              email: step.params.email,
              chatId: step.params.chatId,
              webhookUrl: step.params.webhookUrl,
              phone: step.params.phone,
              ownerWallet,
              nodeId: step.params.nodeKey,
              variables,
              appendPriceContext: !financialAutomation,
            });
            if (!alert.ok) throw new Error(alert.message);

            if (alert.channel === "app") {
              if (!sb) {
                throw new Error(
                  "Falta la configuración de Supabase en el servidor; no se puede guardar la notificación in-app.",
                );
              }
              if (!ownerWallet) {
                throw new Error(
                  "Falta ownerWallet en la ejecución; no se puede guardar la notificación in-app.",
                );
              }

              const title = resolveAlertMessage(
                String(step.params.title || "").trim() || "Alerta de Solana Workflow",
                variables,
                { appendPriceContext: false, appendTransactionContext: false },
              ).slice(0, 200);
              const message = resolveAlertMessage(
                String(step.params.message || "¡Disparador activado!"),
                variables,
                { appendPriceContext: !financialAutomation },
              ).slice(0, 4000);

              const { error: notificationError } = await sb.from("user_notifications").insert({
                owner_wallet: ownerWallet,
                workflow_id: stableWorkflowId || workflowId || null,
                workflow_name: workflow.name,
                title,
                message,
                channel: "app",
                status: "success",
                metadata: {
                  scheduledFor: scheduledFor || null,
                  trigger: triggerData,
                },
              });

              if (notificationError) {
                throw new Error(
                  `No se pudo guardar la notificación in-app: ${notificationError.message}`,
                );
              }
            }

            logs.push({
              step: "send_alert",
              channel: alert.channel,
              provider: alert.provider,
              ok: true,
              persisted: alert.channel === "app",
              message: alert.message,
            });
          } else if (step.type === "http_request") {
            const httpOutput = await executeHttpStep(
              {
                method: String(step.params.method || "GET"),
                url: String(step.params.url || ""),
                body: step.params.body,
                headers: (step.params.headers && typeof step.params.headers === "object" && !Array.isArray(step.params.headers))
                  ? (step.params.headers as Record<string, string>)
                  : undefined,
              },
              executionContext,
            );

            executionContext.http = httpOutput;
            const stepOutput = { type: "http_request", stepIndex, ...httpOutput };
            executionContext.steps[stepIndex] = stepOutput;
            executionContext.last = stepOutput;

            logs.push({
              step: "http_request",
              stepIndex,
              ok: httpOutput.ok,
              status: httpOutput.status,
              statusText: httpOutput.statusText,
              url: httpOutput.url,
              method: httpOutput.method,
              durationMs: httpOutput.durationMs,
              truncated: httpOutput.truncated,
              json: httpOutput.json,
              bodyText: httpOutput.bodyText.slice(0, 500),
              error: httpOutput.error,
              preview: summarizeHttpOutputForLog(httpOutput),
            });

            if (!httpOutput.ok) {
              throw new Error(httpOutput.error || `HTTP ${httpOutput.status} al llamar ${httpOutput.url}`);
            }
          } else if (step.type === "dexscreener_lookup") {
            const data = await getDexPair(step.params.pairAddress);
            logs.push({ step: "dexscreener_lookup", pair: data?.pairs?.[0]?.baseToken });
          } else if (step.type === "raydium_lookup") {
            const poolId = String(step.params.poolId || "").trim();
            const pool = await getRaydiumPool(cluster, poolId);
            const symbolA = String(pool?.mintA?.symbol || "TOKEN_A");
            const symbolB = String(pool?.mintB?.symbol || "TOKEN_B");
            logs.push({
              step: "raydium_lookup",
              poolId,
              pair: `${symbolA}/${symbolB}`,
              price: raydiumPoolValue(pool, "price"),
              tvl: raydiumPoolValue(pool, "tvl"),
              volume24h: raydiumPoolValue(pool, "volume24h"),
              fee24h: raydiumPoolValue(pool, "fee24h"),
              apr: raydiumPoolValue(pool, "apr"),
            });
          } else if (step.type === "clmm_position") {
            const positionId = String(step.params.positionId || "").trim();
            const position = await getRaydiumPosition(cluster, positionId);
            const info = position?.positionInfo;
            const pool = position?.poolInfo;
            const unclaimedUsd = Number(info?.unclaimedFee?.usdValue);
            const threshold = Number(step.params.value);
            const condition = String(step.params.condition || "above");
            const metricValue = Number.isFinite(unclaimedUsd) ? unclaimedUsd : 0;
            const passed = condition === "above" ? metricValue >= threshold : metricValue <= threshold;
            logs.push({
              step: "clmm_position",
              positionId,
              poolId: pool?.id,
              pair: pool ? `${pool?.mintA?.symbol || "?"}/${pool?.mintB?.symbol || "?"}` : undefined,
              inRange: typeof info?.inRange === "boolean" ? info.inRange : undefined,
              unclaimedUsd: Number.isFinite(unclaimedUsd) ? unclaimedUsd : null,
              usdValue: Number(info?.usdValue) || null,
              condition,
              threshold: Number.isFinite(threshold) ? threshold : null,
              passed,
            });
          } else if (step.type === "harvest_rewards") {
            const positionId = String(step.params.positionId || "").trim();
            const position = await getRaydiumPosition(cluster, positionId);
            const info = position?.positionInfo;
            const unclaimedUsd = Number(info?.unclaimedFee?.usdValue);
            logs.push({
              step: "harvest_rewards",
              positionId,
              unclaimedUsd: Number.isFinite(unclaimedUsd) ? unclaimedUsd : null,
              note:
                "La cosecha real requiere una firma de la wallet dueña de la posición. " +
                "Abre Raydium Portfolio para completarla.",
              url: "https://raydium.io/portfolio",
            });
          } else if (step.type === "ai_decision") {
            const prompt = String(resolveTemplates(String(step.params.prompt || ""), executionContext));
            const output = { type: "ai_decision", stepIndex, ok: true, prompt, note: "Pendiente: conectar con el gateway de IA." };
            executionContext.steps[stepIndex] = output;
            executionContext.last = output;
            logs.push({ step: "ai_decision", stepIndex, prompt, note: "Pendiente: conectar con el gateway de IA." });
          } else {
            logs.push({ step: step.type, skipped: true });
          }

          // Publica la salida del paso en el contexto para plantillas {{steps.n...}} / {{last...}}.
          if (!executionContext.steps[stepIndex]) {
            const matching = [...logs].reverse().find((entry) => entry?.step === step.type && entry?.stepIndex === stepIndex);
            if (matching) {
              const stepOutput = { ...matching, type: step.type, stepIndex };
              executionContext.steps[stepIndex] = stepOutput;
              executionContext.last = stepOutput;
            }
          }
        } catch (e) {
          logs.push({ step: step.type, stepIndex, error: String(e) });
          blockStep(stepIndex);
        }
      };

      paced = await progressReady;
      const pacedExecuteStep = async (
        stepIndex: number,
        step: Step,
        cursor: FlowCursor | null,
        opts?: Parameters<typeof executeStep>[3],
      ) => {
        if (!paced || pacedSteps >= MAX_PACED_STEPS) {
          return executeStep(stepIndex, step, cursor, opts);
        }
        pacedSteps += 1;
        await emitProgress("node", { stepIndex });
        await wait(NODE_HIGHLIGHT_MS);
        await executeStep(stepIndex, step, cursor, opts);
        await emitProgress("after", { stepIndex, logs });
        if (!stopProcessing) await wait(EDGE_TRAVEL_MS);
      };

      const runLinear = async (nodes: WorkflowNodeData[], indexById?: Map<string, number>) => {
        const descriptors = nodes.map((n) => ({ type: n.type, params: n.params || {} }));
        const cursor = new FlowCursor(nodes.length);
        while (!cursor.done && !stopProcessing) {
          const localIdx = cursor.index;
          const node = nodes[localIdx];
          const globalIdx = indexById?.get(node.id) ?? localIdx;
          await pacedExecuteStep(globalIdx, { type: node.type, params: node.params || {} }, cursor, {
            stepDescriptors: descriptors,
          });
          cursor.advance();
        }
      };

      const branched = isBranchedGraph(normalizedGraph.nodes, normalizedGraph.edges);
      if (!branched) {
        const ordered = orderLinearGraphNodes(stepNodes, normalizedGraph.edges);
        const linearIndexById = new Map(normalizedGraph.nodes.map((n, i) => [n.id, i]));
        await runLinear(ordered, linearIndexById);
      } else {
        const graphRes = await executeWorkflowGraph(normalizedGraph.nodes, normalizedGraph.edges, executionContext, {
          resolveTemplates,
          evaluateCondition,
          runNode: async ({ node, nodeIndex, context }) => {
            // Sync shared context reference for legacy code paths.
            for (const k of Object.keys(executionContext)) delete (executionContext as any)[k];
            Object.assign(executionContext, context);
            if (node.kind === "trigger") return {};
            await pacedExecuteStep(nodeIndex, { type: node.type, params: node.params || {} }, null, { stopBranchOnConditionFail: true });
            const stopBranch = Boolean((executionContext as any).__stopBranch);
            delete (executionContext as any).__stopBranch;
            // Sync back
            for (const k of Object.keys(context as any)) delete (context as any)[k];
            Object.assign(context as any, executionContext);
            return {
              stopBranch,
              abortWorkflow: stopProcessing,
              error: stopProcessing ? `El paso ${failedStepIndex ?? nodeIndex} falló.` : undefined,
            };
          },
          runLinearSegment: async ({ segmentNodes, nodeIndices, context }) => {
            for (const k of Object.keys(executionContext)) delete (executionContext as any)[k];
            Object.assign(executionContext, context);
            const flowSegment = segmentNodes.filter((n) => n.kind !== "trigger");
            const adjusted = new Map<string, number>();
            nodeIndices.forEach((idx, id) => adjusted.set(id, idx));
            await runLinear(flowSegment, adjusted);
            for (const k of Object.keys(context as any)) delete (context as any)[k];
            Object.assign(context as any, executionContext);
            return { context, abortWorkflow: stopProcessing, error: stopProcessing ? "El bloque de flujo falló." : undefined };
          },
        });
        if (!graphRes.ok && !stopProcessing) {
          logs.push({ step: "graph", ok: false, error: graphRes.error });
        }
        for (const k of Object.keys(executionContext)) delete (executionContext as any)[k];
        Object.assign(executionContext, graphRes.finalContext as any);
      }
    }
    if (paced) await emitProgress("done", { logs });
    if (progressChannel) {
      try { await progressChannel.unsubscribe(); } catch { /* best effort */ }
    }
    const txSignature =
      logs.find(
        (entry) =>
          entry?.step === "send_transaction" &&
          entry?.executed === true &&
          typeof entry?.signature === "string",
      )?.signature || null;

    if (vaultTransferExecuted && txSignature && sb && ownerWallet) {
      const transferLog = logs.find(
        (entry) =>
          (entry?.step === "send_transaction" || entry?.step === "swap") &&
          entry?.executed === true,
      );
      const assetSymbol = normalizeVaultAsset(transferLog?.asset) || "SOL";
      const baseUnits =
        typeof transferLog?.amount_base_units === "number"
          ? transferLog.amount_base_units
          : typeof transferLog?.amount_lamports === "number"
            ? transferLog.amount_lamports
            : 0;
      const amountDisplay = baseUnitsToAmount(assetSymbol, baseUnits);
      const assetLabel = VAULT_ASSETS[assetSymbol].symbol;
      const destination = String(transferLog?.destination || "");
      const shortDestination = destination
        ? `${destination.slice(0, 4)}…${destination.slice(-4)}`
        : "la dirección configurada";
      const explorerUrl = solanaExplorerTxUrl(txSignature, cluster);

      const { error: transferNotificationError } = await sb
        .from("user_notifications")
        .insert({
          owner_wallet: ownerWallet,
          workflow_id: stableWorkflowId || workflowId || null,
          workflow_name: workflow.name,
          title: `Transferencia ejecutada · ${workflow.name}`,
          message: `${amountDisplay} ${assetLabel} enviados a ${shortDestination}\nVer en Explorer: ${explorerUrl}`,
          channel: "app",
          status: "success",
          metadata: {
            scheduledFor: scheduledFor || null,
            txSignature,
            explorerUrl,
            amountLamports: transferLog?.amount_lamports ?? null,
            amountBaseUnits: baseUnits,
            asset: assetLabel,
            destination: destination || null,
          },
        });

      if (transferNotificationError) {
        console.error("Could not persist the vault transfer notification", transferNotificationError);
      }
    }

    if (workflowId && sb) {
      await sb.from("workflow_runs").insert({
        workflow_id: workflowId,
        status: triggered ? "executed" : "skipped",
        trigger_data: triggerData,
        output: {
          logs,
          executionMode,
          notifyOnly,
          scheduledFor,
          vaultTransferExecuted,
          txSignature,
          failedStepIndex,
          stepFailed: failedStepIndex !== null,
        },
        execution_mode: executionMode,
        scheduled_for: scheduledFor || null,
        tx_signature: txSignature,
      });
    }

    return new Response(JSON.stringify({ triggered, triggerData, logs, txSignature, failedStepIndex }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
