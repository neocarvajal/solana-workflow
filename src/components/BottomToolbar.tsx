import React, { useState, useEffect, useCallback } from 'react';
import { Save, Play, ZoomIn, ZoomOut, Clock, Upload, RefreshCw, Loader2, ShieldCheck, Landmark } from 'lucide-react';
import { useWallet } from '@solana/wallet-adapter-react';
import { Buffer } from 'buffer';
import bs58 from 'bs58';
import { Transaction, VersionedTransaction } from '@solana/web3.js';
import { connection, confirmTransactionOverHttp, publishWorkflowMemo,solexplorerUrl } from '@/lib/solana';
import { getCluster, isMainnet, type SolanaCluster } from '@/lib/network';
import {
  isAssetSupportedOnCluster,
  normalizeVaultAsset,
  supportedAssetLabel,
} from '@/lib/vaultTokens';
import { notifyTxSuccess } from '@/lib/tx-toast';
import { addPendingPublishNotice, clearPendingPublishNotice } from '@/lib/notificationStore';
import { useVaultReady } from '@/lib/useVaultReady';
import MainnetPublishWarning from './MainnetPublishWarning';
import ExecutionSettingsModal from './ExecutionSettingsModal';
import ThemeToggle from './ThemeToggle';
import { Switch } from '@/components/ui/switch';
import {
  fetchAutomationRows,
  findAutomation,
  indexAutomation,
  setAutomationActive,
  type WorkflowAutomationRow,
} from '@/lib/automation';
import { workflowToGraph, nodesToWorkflow, type WorkflowEdge } from "@/lib/workflow";
import {
  getWorkflow, getOnchainMeta, setOnchainMeta, setScenarioName, setFlowNodes, setFlowGraph, updateWorkflow,
  getFlowNodes, getFlowEdges, getCanvasScale, setCanvasScale, subscribeScale, getScenarioName,
  setRunningNodeId, setAnimatingLineIndex, setAnimatingEdgeId, setErrorNodeId, saveWorkflow, saveLocalOnly,
  rememberSavedWorkflow, getSavedWorkflows,
  getExecutionFrequency, subscribeExecutionFrequency,
  getExecutionMode, subscribeExecutionMode,
  getWorkflowId, setWorkflowId, subscribeWorkflowId, subscribeOnchainMeta, type OnchainMeta,
  getScheduledRunState, subscribeScheduledRun, type ScheduledRunState,
} from '@/lib/workflowStore';
import {
  executionModeLabel,
  nextRunForSchedule,
  scheduleLabel,
  scheduleToSeconds,
  type ExecutionMode,
} from '@/lib/schedule';

import { FlowNode } from "@/lib/workflow";
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import TransactionSuccessModal from './TransactionSuccessModal';
import { TriggerEngine } from "@/lib/triggerEngine";
import { sendAlert } from "@/lib/alerts";
import { useRouter } from 'next/router';
import { buildHttpErrorMessage, resolveHttpParams, summarizeHttpOutputForLog, type HttpStepOutput } from "@/lib/httpStep";
import { resolveTemplates, type TemplateContext } from "@/lib/template";
import {
  evaluateCondition,
  FlowCursor,
  normalizeAggregatorParams,
  type LoopState,
} from "@/lib/flowControl";
import {
  executeWorkflowGraph,
  isBranchedGraph,
  orderLinearGraphNodes,
} from "@/lib/graphFlow";

const MAINNET_ACK_KEY = "solflows_mainnet_publish_warning_ack";
const UNSUPPORTED_ASSET_ACK_KEY = "solflows_unsupported_asset_publish_ack_v1";

function mainnetWarningAcknowledged(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(MAINNET_ACK_KEY) === "true";
  } catch {
    return false;
  }
}

function unsupportedAssetAckKey(cluster: SolanaCluster, assets: string[]): string {
  return `${cluster}:${[...assets].sort().join(",")}`;
}

function unsupportedAssetsAcknowledged(cluster: SolanaCluster, assets: string[]): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(UNSUPPORTED_ASSET_ACK_KEY) ===
      unsupportedAssetAckKey(cluster, assets)
    );
  } catch {
    return false;
  }
}

/** Assets in the flow that the vault/dapp cannot transfer on the current network. */
function findUnsupportedAssets(cluster: SolanaCluster): string[] {
  const unsupported = new Set<string>();
  for (const node of getFlowNodes()) {
    const params = node.params || {};
    const candidates =
      node.module?.type === "swap"
        ? [params.from, params.to]
        : [params.asset];
    for (const raw of candidates) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const symbol = normalizeVaultAsset(raw);
      if (!symbol || !isAssetSupportedOnCluster(symbol, cluster)) {
        unsupported.add(raw.trim().toUpperCase());
      }
    }
  }
  return [...unsupported];
}

const BottomToolbar: React.FC = () => {
  const [publishing, setPublishing] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [scale, setScale] = useState(getCanvasScale());
  const [executionFrequency, setExecutionFrequency] = useState(getExecutionFrequency());
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(getExecutionMode());
  const [executionSettingsOpen, setExecutionSettingsOpen] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [lastTxData, setLastTxData] = useState<{ signature: string; actionType: string; blockhash?: string } | null>(null);
  const [scheduledRun, setScheduledRun] = useState<ScheduledRunState>(getScheduledRunState());
  const [activationRow, setActivationRow] = useState<WorkflowAutomationRow | null>(null);
  const [togglingActivation, setTogglingActivation] = useState(false);
  const [mainnetWarningOpen, setMainnetWarningOpen] = useState(false);
  const [unsupportedAssetOpen, setUnsupportedAssetOpen] = useState(false);
  const [unsupportedAssets, setUnsupportedAssets] = useState<string[]>([]);
  const { publicKey, connected, sendTransaction } = useWallet();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const router = useRouter();
  const wallet = useWallet();

  const signSavePayload = async (owner: string, workflowId: string) => {
    if (!wallet.signMessage) {
      throw new Error("Tu wallet no permite firmar mensajes; no se puede guardar en la nube.");
    }
    const message = new TextEncoder().encode(
      `Autorizo guardar este workflow\nWallet: ${owner}\nWorkflow: ${workflowId}`,
    );
    const signature = await wallet.signMessage(message);
    return bs58.encode(signature);
  };

  useEffect(() => {
    const unsub = subscribeScale((s) => setScale(s));
    return () => { unsub(); };
  }, []);

  useEffect(() => {
    const unsub = subscribeExecutionFrequency((value) => setExecutionFrequency(value));
    return () => { unsub(); };
  }, []);

  useEffect(() => {
    const unsub = subscribeExecutionMode((value) => setExecutionMode(value));
    return () => { unsub(); };
  }, []);

  useEffect(() => {
    const unsub = subscribeScheduledRun((value) => setScheduledRun(value));
    return () => { unsub(); };
  }, []);

  useEffect(() => {
    if (publicKey) {
      setWalletAddress(publicKey.toBase58());
    } else {
      setWalletAddress(null);
    }
  }, [publicKey]);

  const [onchainMeta, setOnchainMetaState] = useState<OnchainMeta>(() => getOnchainMeta());

  useEffect(() => {
    const unsubMeta = subscribeOnchainMeta(setOnchainMetaState);
    const unsubId = subscribeWorkflowId(() => setOnchainMetaState(getOnchainMeta()));
    return () => { unsubMeta(); unsubId(); };
  }, []);

  // A confirmed memo signature means this workflow already has an on-chain
  // reference; the action then becomes an update of that reference.
  const hasPublishedReference = Boolean(
    onchainMeta && String(onchainMeta.signature || "").trim(),
  );
  const publishMode: "publish" | "update" = hasPublishedReference ? "update" : "publish";
  const vaultReady = useVaultReady();
  const vaultDisabledTitle = vaultReady
    ? "Configurar bóveda y límites"
    : "Publica el workflow on-chain para configurar la bóveda";

  const loadActivation = useCallback(async () => {
    if (!walletAddress) {
      setActivationRow(null);
      return;
    }
    try {
      const rows = await fetchAutomationRows(walletAddress, { includeUnpublished: true });
      const row = findAutomation(
        indexAutomation(rows),
        getWorkflowId(),
        getOnchainMeta().cid,
      );
      setActivationRow(row);
    } catch (error) {
      console.error("No se pudo cargar el estado de activación", error);
      setActivationRow(null);
    }
  }, [walletAddress]);

  useEffect(() => {
    void loadActivation();
  }, [loadActivation]);

  const handleToggleActivation = async (nextActive: boolean) => {
    if (!activationRow || !walletAddress || togglingActivation) return;
    setTogglingActivation(true);
    try {
      const updated = await setAutomationActive({
        row: activationRow,
        ownerWallet: walletAddress,
        nextActive,
        schedule: executionFrequency,
      });
      setActivationRow(updated);
      toast.success(nextActive ? "Workflow activado" : "Workflow desactivado", {
        description: nextActive
          ? "El cron volverá a ejecutarlo según su frecuencia."
          : "El cron dejará de ejecutarlo hasta que lo actives de nuevo.",
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "No se pudo cambiar el estado del workflow",
      );
    } finally {
      setTogglingActivation(false);
    }
  };

  useEffect(() => {
    if (!router.isReady || !walletAddress || !router.query.id) {
      return;
    }

    const { id } = router.query;
    const saved = getSavedWorkflows(walletAddress);
    const found = saved.find(w => w.id === id || w.pinataId === id);

    if (found) {
      setEditingId(found.pinataId || found.id);
      setWorkflowId(found.workflow.workflowId || found.workflowId || found.id);
      setScenarioName(found.name);
      const graph = workflowToGraph(found.workflow);
      setFlowGraph(graph.nodes, graph.edges);
      void loadActivation();
    } else {
      console.warn("Workflow not found for the provided ID");
    }
  }, [router.isReady, router.query.id, walletAddress]);


  const handleSave = async () => {
    if (!connected || !publicKey) {
      toast.error("Wallet no conectada", {
        description: "Conecta tu wallet para continuar.",
      });
      return;
    }

    const wf = getWorkflow();
    if (!wf) {
      toast.error("Crea o genera un workflow primero");
      return;
    }

    const walletAddress = publicKey.toBase58();
    const currentWorkflow = nodesToWorkflow(getScenarioName(), getFlowNodes(), getFlowEdges());

    if (currentWorkflow) {
      wf.version = currentWorkflow.version;
      wf.trigger = currentWorkflow.trigger;
      wf.steps = currentWorkflow.steps;
      wf.nodes = currentWorkflow.nodes;
      wf.edges = currentWorkflow.edges;
      wf.name = getScenarioName();
    }
    wf.schedule = getExecutionFrequency();
    wf.scheduleSeconds = scheduleToSeconds(wf.schedule);
    wf.executionMode = getExecutionMode();
    wf.workflowId = getWorkflowId();

    let saveSignature: string;
    try {
      saveSignature = await signSavePayload(walletAddress, wf.workflowId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo firmar el guardado");
      return;
    }

    const saved = getSavedWorkflows(walletAddress);
    // FIX: Search using actual storage record properties
    // const existing = saved.find(s => s.id === editingId || (s as any).pinata_file_id === editingId);

    // CRITICAL FIX: Pinata requires the actual "pinata_file_id" from cloud to update the JSON
    // const cloudTargetId = (existing as any)?.pinata_file_id || existing?.id || editingId;
    // const oldCid = existing?.cid;

    toast.promise(
      async () => {
        if (editingId) {
          const result = await updateWorkflow(
            editingId,
            wf.name,
            wf,
            walletAddress,
            saveSignature,
          );
          return result;
        } else {
          const result = await saveWorkflow(
            wf.name,
            wf,
            walletAddress,
            saveSignature,
            editingId
          );
          if (result.id) setEditingId(result.id);
          return result;
        }
      },
      {
        loading: editingId ? "Syncing updates with IPFS network..." : "Uploading workflow to IPFS...",
        success: () => {
          addPendingPublishNotice(wf.name);
          return "Cambios guardados · actualiza el workflow on-chain para aplicarlos";
        },
        error: (e) => {
          console.error("Cloud operational sync failed:", e);

          try {
            if (editingId) {
              updateWorkflow(editingId, wf.name, wf, walletAddress, saveSignature);
            } else {
              saveLocalOnly(wf.name, wf, walletAddress);
            }
            return "Saved locally (Cloud sync failed)";
          } catch (localError) {
            return "Critical save failure: storage unavailable";
          }
        }
      }
    );
  };

  const runSimulation = async () => {
    const nodes = getFlowNodes();
    if (nodes.length === 0) {
      toast.error("Añade al menos un nodo para simular el workflow");
      return;
    }

    setIsRunning(true);
    setErrorNodeId(null);
    const triggerEngine = new TriggerEngine();
    toast.info("Iniciando simulación del workflow…");

    let simulatedTxSnapshot = null;
    let activeNodeId: string | null = null;
    let triggerVariables: Record<string, unknown> = {};
    const executionContext: TemplateContext & {
      trigger: Record<string, unknown>;
      http: HttpStepOutput | null;
      steps: Array<Record<string, unknown> | null>;
      last: Record<string, unknown> | null;
      loop: LoopState | null;
    } = {
      trigger: {},
      http: null,
      steps: [],
      last: null,
      loop: null,
    };
    const syncExecutionContext = () => {
      // Keep flat trigger fields for backward compat ({{price}}, {{asset}}, etc.)
      Object.assign(executionContext, triggerVariables);
      executionContext.trigger = { ...triggerVariables };
      executionContext.workflow = getScenarioName();
    };
    let lastExecutedTx: { index: number; nodeId: string; signature: string } | null = null;

    const executeStepOnContext = async (
      node: FlowNode,
      i: number,
      execCtx: typeof executionContext,
      stepDescriptors: Array<{ type: string; params: Record<string, any> }>,
      cursor: FlowCursor | null,
      options?: { stopBranchOnConditionFail?: boolean; incomingEdgeSource?: string | null },
    ): Promise<{ stopBranch?: boolean }> => {
      const previousStepOutput = execCtx.steps[i];
      activeNodeId = node.id;
      setRunningNodeId(node.id);
      setAnimatingLineIndex(-1);
      setAnimatingEdgeId(null);

      if (node.module.kind === "trigger") {
        toast.info(`Validando el trigger: ${node.module.name}…`);
        const evaluation = await triggerEngine.evaluateTrigger(node);

        if (!evaluation.triggered) {
          setErrorNodeId(node.id);
          setRunningNodeId(null);
          setAnimatingLineIndex(-1);
          setAnimatingEdgeId(null);
          throw new Error(`No se cumplió la condición: ${node.module.name}`);
        }

        triggerVariables = evaluation.data;
        Object.assign(execCtx, triggerVariables);
        execCtx.trigger = { ...triggerVariables };
        execCtx.workflow = getScenarioName();
        execCtx.steps[i] = {
          type: node.module.type,
          kind: "trigger",
          ok: true,
          data: { ...evaluation.data },
        };
        execCtx.last = execCtx.steps[i];
        toast.success("¡Condición del trigger cumplida!");
        return {};
      }

      toast.info(`Ejecutando paso ${i}: ${node.module.name}…`);
      await new Promise((r) => setTimeout(r, 850));

      let desc = "Action executed successfully.";
      let stepSignature: string | null = null;
      let stopBranch = false;

      try {
        if (node.module.type === "router") {
          const stepOut = execCtx.steps[i] as Record<string, any> | null;
          const routes = Array.isArray(stepOut?.takenRoutes) ? stepOut.takenRoutes : [];
          desc = stepOut?.usedDefault
            ? "Router: tomando ruta Default."
            : `Router: ruta(s) activa(s) → ${routes.join(", ") || "ninguna"}.`;
        } else if (node.module.type === "if_else") {
          const stepOut = execCtx.steps[i] as Record<string, any> | null;
          desc = `If / Else → rama ${stepOut?.branch === "true" ? "True" : "False"} (${stepOut?.reason || ""}).`;
        } else if (node.module.type === "merge") {
          const stepOut = execCtx.steps[i] as Record<string, any> | null;
          desc = `Merge: ${stepOut?.count ?? 1} ruta(s) unida(s) (${stepOut?.strategy || "first"}).`;
        } else if (node.module.type === "repeater") {
          if (!cursor) {
            throw new Error("El Repeater requiere un bloque lineal válido.");
          }
          const setup = cursor.enterRepeat(node.params);
          if (!setup) {
            throw new Error("El Repeater necesita al menos un paso después para repetir.");
          }
          const loop = { index: 0, count: setup.count };
          execCtx.steps[i] = {
            type: "repeater", ok: true, stepIndex: i,
            count: setup.count, blockSteps: setup.blockLength,
            start: setup.start, end: setup.end, loop,
          };
          execCtx.last = execCtx.steps[i];
          desc = `Bloque de ${setup.blockLength} paso(s) × ${setup.count} iteración(es).${setup.warnings.length ? ` ${setup.warnings.join(" ")}` : ""}`;
          toast.info(desc);
        } else if (node.module.type === "iterator") {
          if (!cursor) {
            throw new Error("El Iterator requiere un bloque lineal válido.");
          }
          const resolvedSource = resolveTemplates(node.params.source ?? "", execCtx);
          const entry = cursor.enterIterator(stepDescriptors, resolvedSource, node.params);
          const allWarnings = [...entry.warnings, ...(entry.block?.warnings || [])];

          if (entry.block?.aggregatorIndex !== null && entry.block?.aggregatorIndex !== undefined) {
            const aggIdx = entry.block.aggregatorIndex;
            const aggConfig = normalizeAggregatorParams(stepDescriptors[aggIdx]?.params || {});
            execCtx[aggConfig.outputKey] = [];
            execCtx.steps[aggIdx] = {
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
            throw new Error("El Iterator necesita al menos un paso después para iterar.");
          }
          if (entry.status === "error_invalid") {
            const msg = entry.reason === "empty_or_missing"
              ? "El input del Iterator está vacío o no existe."
              : "El input del Iterator no es un array válido.";
            throw new Error(msg);
          }

          if (entry.status === "skipped_empty" || entry.status === "skipped_invalid") {
            const stepOutput = {
              type: "iterator",
              ok: true,
              stepIndex: i,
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
            execCtx.steps[i] = stepOutput;
            execCtx.last = stepOutput;
            desc = entry.status === "skipped_empty"
              ? "Array vacío: se omite el bloque del Iterator."
              : "La entrada no es un array: se omite el bloque del Iterator.";
            toast.info(desc);
          } else {
            const loop = { index: 0, count: entry.count };
            const stepOutput = {
              type: "iterator",
              ok: true,
              stepIndex: i,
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
            execCtx.steps[i] = stepOutput;
            execCtx.last = stepOutput;
            desc = `Iterando ${entry.count} elemento(s) en ${entry.block!.blockLength} paso(s).${allWarnings.length ? ` ${allWarnings.join(" ")}` : ""}`;
            toast.info(desc);
          }
        } else if (node.module.type === "array_aggregator") {
          const aggConfig = normalizeAggregatorParams(node.params);
          const rawValue = node.params.value !== undefined && node.params.value !== ""
            ? node.params.value
            : "{{last}}";
          const resolvedValue = resolveTemplates(rawValue, execCtx);
          const items = cursor
            ? cursor.recordAggregate(i, resolvedValue, { skipEmpty: aggConfig.skipEmpty })
            : (aggConfig.skipEmpty && (resolvedValue === undefined || resolvedValue === null || resolvedValue === "")
              ? []
              : [resolvedValue]);
          execCtx[aggConfig.outputKey] = items;
          const stepOutput = {
            type: "array_aggregator",
            ok: true,
            stepIndex: i,
            outputKey: aggConfig.outputKey,
            items,
            count: items.length,
            lastItem: items.length > 0 ? items[items.length - 1] : null,
            loop: execCtx.loop ? { ...execCtx.loop } : null,
            warnings: aggConfig.warnings,
          };
          execCtx.steps[i] = stepOutput;
          execCtx.last = stepOutput;
          desc = `Acumulados ${items.length} elemento(s) en {{${aggConfig.outputKey}}}.${aggConfig.warnings.length ? ` ${aggConfig.warnings.join(" ")}` : ""}`;
        } else if (node.module.type === "condition") {
          const raw = {
            left: node.params.left,
            right: node.params.right,
            operator: node.params.operator,
            onFail: node.params.onFail,
          };
          const resolved = resolveTemplates(
            { left: raw.left, right: raw.right },
            execCtx,
          );
          const evaluation = evaluateCondition({
            ...raw,
            left: resolved.left,
            right: resolved.right,
          });
          const output = {
            type: "condition", ok: true, stepIndex: i,
            conditionMet: evaluation.conditionMet,
            operator: evaluation.operator,
            onFail: evaluation.onFail,
            left: evaluation.left,
            right: evaluation.right,
            reason: evaluation.reason,
            loop: execCtx.loop ? { ...execCtx.loop } : null,
          };
          execCtx.steps[i] = output;
          execCtx.last = output;
          desc = `Condición ${evaluation.conditionMet ? "cumplida" : "no cumplida"}: ${evaluation.reason}`;
          if (!evaluation.conditionMet) {
            if (cursor) {
              cursor.onConditionFail(evaluation.onFail);
              if (cursor.stop) {
                throw new Error(`Condición no cumplida (${evaluation.reason}). No hay más pasos que ejecutar.`);
              }
              desc = `Condición no cumplida: se omiten los pasos restantes del bloque (${evaluation.reason}).`;
            } else if (evaluation.onFail === "stop") {
              if (options?.stopBranchOnConditionFail) {
                stopBranch = true;
                desc = `Condición no cumplida (${evaluation.reason}): se detiene esta rama.`;
              } else {
                throw new Error(`Condición no cumplida (${evaluation.reason}). No hay más pasos que ejecutar.`);
              }
            }
          }
        } else if (node.module.type === "send_transaction") {
              // Extract parameters with defaults
              const toParam = node.params?.to ?? "";
              const amountParam = node.params?.amount;
              const assetParam = node.params?.asset;

              // Validate required parameters
              if (!amountParam) {
                toast.error("Falta el monto de la transferencia", {
                  description: "Configura el monto en los ajustes del nodo.",
                });
                throw new Error("Falta el monto");
              }
              if (!assetParam) {
                toast.error("Falta el activo de la transferencia", {
                  description: "Configura el activo en los ajustes del nodo.",
                });
                throw new Error("Falta el activo");
              }

              if (!toParam || toParam.trim() === "") {
                toast.error("Falta el destinatario de la transferencia", {
                  description: "Configura la wallet destinataria en los ajustes del nodo.",
                });
                throw new Error("Falta el destinatario");
              }

              const targetAmount = amountParam;
              const targetAsset = assetParam;
              const targetTo = toParam;

              toast.info(`Preparando transferencia de ${targetAmount} ${targetAsset}…`, {
                description: "Firma la transacción en tu wallet",
              });

              const payload = {
                actionType: "send_transaction",
                owner: publicKey?.toBase58(),
                params: {
                  to: targetTo,
                  amount: parseFloat(targetAmount),
                  asset: targetAsset,
                },
              };

              console.log("Send Transaction Payload", JSON.stringify(payload, null, 2));

              const { data, error } = await supabase.functions.invoke("simulate-transfer", {
                body: {
                  actionType: "send_transaction",
                  owner: publicKey?.toBase58(),
                  params: {
                    to: targetTo,
                    amount: parseFloat(targetAmount),
                    asset: targetAsset,
                  },
                },
              });

              if (error) {
                throw new Error(error.message);
              }

              if (!data?.serializedTx) {
                throw new Error("No se pudo simular la transacción");
              }

              const transaction = Transaction.from(Buffer.from(data.serializedTx, "base64"));

              const signature = await sendTransaction(transaction, connection).catch((err) => {
                if (err.name === "WalletSendTransactionError" || err.message?.includes("User rejected")) {
                  throw new Error("Cancelado por el usuario");
                }
                throw err;
              });

              toast.info("¡Transacción enviada! Esperando confirmación…");
              await confirmTransactionOverHttp(connection, signature);

              desc = `Se envió ${targetAmount} ${targetAsset} a ${targetTo.slice(0, 6)}... correctamente`;
              stepSignature = signature;
              lastExecutedTx = { index: i, nodeId: node.id, signature };
              simulatedTxSnapshot = { signature, actionType: "send_transaction" };
              setLastTxData(simulatedTxSnapshot);
            } else if (node.module.type === "http_request") {
              const resolvedParams = resolveHttpParams(
                {
                  method: String(node.params.method || "GET"),
                  url: String(node.params.url || ""),
                  body: node.params.body,
                  headers: (node.params.headers && typeof node.params.headers === "object" && !Array.isArray(node.params.headers))
                    ? (node.params.headers as Record<string, string>)
                    : undefined,
                },
                execCtx,
              );

              if (!resolvedParams.url) {
                throw new Error("Falta la URL del HTTP Request");
              }

              // The browser cannot always call arbitrary third-party URLs
              // directly (CORS/mixed content). Proxy through our own API so the
              // HTTP Request node behaves the same as the server-side cron.
              const response = await fetch("/api/http-request", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  method: resolvedParams.method,
                  url: resolvedParams.url,
                  body: resolvedParams.body,
                  headers: resolvedParams.headers,
                }),
              });

              const envelope = (await response.json().catch(() => null)) as
                | (HttpStepOutput & { error?: string })
                | { error?: string; detail?: string }
                | null;

              if (!response.ok) {
                const message =
                  envelope && typeof envelope === "object" && "error" in envelope && envelope.error
                    ? String((envelope as any).detail || envelope.error)
                    : `HTTP ${response.status} al llamar ${resolvedParams.url}`;
                throw new Error(message);
              }

              if (!envelope || typeof envelope !== "object" || !("status" in envelope)) {
                throw new Error("Respuesta inválida del proxy de HTTP Request");
              }

              const httpOutput = envelope as HttpStepOutput;
              execCtx.http = httpOutput;
              execCtx.steps[i] = { type: "http_request", ...httpOutput };
              execCtx.last = execCtx.steps[i];

              if (!httpOutput.ok) {
                throw new Error(
                  buildHttpErrorMessage(httpOutput),
                );
              }

              desc = summarizeHttpOutputForLog(httpOutput);
            } else if (node.module.type === "ai_decision") {
              const prompt = resolveTemplates(String(node.params.prompt || ""), execCtx);
              const output = {
                type: "ai_decision",
                ok: true,
                prompt,
                note: "Pendiente: conectar con el gateway de IA.",
              };
              execCtx.steps[i] = output;
              execCtx.last = output;
              desc = `Prompt resuelto: ${String(prompt).slice(0, 160)}`;
            } else if (node.module.type === "send_alert") {
              const txContext: Record<string, unknown> = {};
              if (
                lastExecutedTx &&
                (i === lastExecutedTx.index + 1 ||
                  (options?.incomingEdgeSource && options.incomingEdgeSource === lastExecutedTx.nodeId))
              ) {
                const txUrl = solexplorerUrl(lastExecutedTx.signature, getCluster());
                txContext.txUrl = txUrl;
                txContext.explorerUrl = txUrl;
                txContext.txSignature = lastExecutedTx.signature;
              }
              const alertVariables = {
                ...execCtx,
                ...triggerVariables,
                ...txContext,
                trigger: { ...triggerVariables },
                http: execCtx.http,
                steps: execCtx.steps,
                last: execCtx.last,
                workflow: getScenarioName(),
              };
              const alertResult = await sendAlert({
                channel: node.params.channel || "app",
                title: node.params.title,
                message: node.params.message || "Trigger fired!",
                email: node.params.email,
                chatId: node.params.chatId,
                webhookUrl: node.params.webhookUrl,
                phone: node.params.phone,
                ownerWallet: publicKey?.toBase58(),
                nodeId: node.params.nodeKey,
                variables: alertVariables,
              });

              if (!alertResult.ok) {
                throw new Error(alertResult.message);
              }

              desc = alertResult.message;
            } else if (node.module.type === "swap") {

              const { amount, from, to } = node.params;
  
              if (!amount || !from || !to) {
                throw new Error("Faltan parámetros del swap (monto, origen o destino)");
              }

              const fromLabel = String(from || "").slice(0, 6);
              const toLabel = String(to || "").slice(0, 6);
              const cluster = getCluster();
              const provider = String(node.params.provider || "auto");
              const slippageBps = Math.max(
                1,
                Math.round(Number(node.params.slippage || 1) * 100),
              );

              toast.info("Preparando swap…");

              const { data: swapOrder, error: swapOrderError } = await supabase.functions.invoke("simulate-swap", {
                body: {
                  owner: publicKey?.toBase58(),
                  cluster,
                  params: {
                    fromMint: from,
                    toMint: to,
                    amount: amount,
                    slippageBps,
                    provider,
                  },
                },
              });
              if (swapOrderError) {
                throw new Error(swapOrderError.message || "No se pudo inicializar la orden de swap");
              }
              const swapError = swapOrder?.error;
              if (swapError) throw new Error(String(swapError));

              // Devnet (o par sin ruta): el proveedor no puede cotizar y el
              // servidor devuelve `simulated` para no romper el flujo.
              if (swapOrder?.simulated) {
                toast.info("Simulando swap (el proveedor no tiene ruta en esta red)…");
                await new Promise((r) => setTimeout(r, 900));
                const reason = swapOrder.reason || swapOrder.detail || "sin ruta disponible";
                desc = `[Simulado ${swapOrder.provider || "swap"}] Swap de ${amount} ${fromLabel}... a ${toLabel}... (${reason})`;
                stepSignature = null;
                simulatedTxSnapshot = { signature: null, actionType: "swap_simulated" };
                setLastTxData(simulatedTxSnapshot);
                toast.success("Swap simulado correctamente", { description: desc });
              } else if (swapOrder?.provider === "raydium") {
                const transactions: string[] = Array.isArray(swapOrder.transactions)
                  ? swapOrder.transactions
                  : swapOrder.transaction
                    ? [swapOrder.transaction]
                    : [];
                if (transactions.length === 0) {
                  throw new Error("Raydium no devolvió una transacción válida");
                }
                if (!wallet.signTransaction) {
                  throw new Error("La wallet conectada no soporta firmar transacciones para swap.");
                }

                toast.info("Firmando y enviando swap vía Raydium…");
                let lastSignature: string | null = null;

                for (const base64Tx of transactions) {
                  const tx = VersionedTransaction.deserialize(Buffer.from(base64Tx, "base64"));
                  const signedTx = await wallet.signTransaction(tx).catch((err: any) => {
                    if (err?.name === "WalletSignTransactionError" || err?.message?.toLowerCase?.().includes("reject")) {
                      throw new Error("Cancelado por el usuario");
                    }
                    throw err;
                  });
                  lastSignature = await connection.sendRawTransaction(signedTx.serialize(), {
                    skipPreflight: false,
                    maxRetries: 3,
                  });
                  await confirmTransactionOverHttp(connection, lastSignature);
                }

                desc = `Swap de ${amount} ${fromLabel}... a ${toLabel}... vía Raydium`;
                stepSignature = lastSignature;
                simulatedTxSnapshot = { signature: lastSignature, actionType: "swap" };
                setLastTxData(simulatedTxSnapshot);
              } else {
                const transaction = swapOrder?.transaction;
                const requestId = swapOrder?.requestId;
                if (!transaction || !requestId) throw new Error("No se pudo inicializar la orden de swap");

                // Deserializar la VersionedTransaction (v0)
                const tx = VersionedTransaction.deserialize(Buffer.from(transaction, "base64"));

                // Firmar (no enviar a la red; Jupiter execute la aterriza)
                if (!wallet.signTransaction) {
                  throw new Error("La wallet conectada no soporta firmar transacciones para swap.");
                }
                const signedTx = await wallet.signTransaction(tx).catch((err: any) => {
                  if (err?.name === "WalletSignTransactionError" || err?.message?.toLowerCase?.().includes("reject")) {
                    throw new Error("Cancelado por el usuario");
                  }
                  throw err;
                });

                // Ejecución gestionada por Jupiter (Managed Landing)
                toast.info("Ejecutando swap vía Jupiter…");

                const jupiterApiKey = process.env.NEXT_PUBLIC_JUPITER_API || process.env.NEXT_PUBLIC_JUPITER_API_KEY || "";
                const executeHeaders: Record<string, string> = { "Content-Type": "application/json" };
                if (jupiterApiKey) executeHeaders["x-api-key"] = jupiterApiKey;

                const executeRes = await fetch("https://api.jup.ag/swap/v2/execute", {
                  method: "POST",
                  headers: executeHeaders,
                  body: JSON.stringify({
                    signedTransaction: Buffer.from(signedTx.serialize()).toString("base64"),
                    requestId: requestId,
                  }),
                });

                const executeText = await executeRes.text();
                let executeResult: any = {};
                try { executeResult = executeText ? JSON.parse(executeText) : {}; } catch { executeResult = { raw: executeText }; }

                if (!executeRes.ok || executeResult.error) {
                  console.error("Jupiter Execute Error:", executeRes.status, executeResult);
                  const msg = executeResult?.error || executeResult?.message || executeResult?.raw || `HTTP ${executeRes.status}`;
                  throw new Error(`Falló la ejecución: ${msg}`);
                }

                desc = `Swap de ${amount} ${fromLabel}... a ${toLabel}... vía Jupiter`;
                if (executeResult.signature) {
                  stepSignature = executeResult.signature;
                  notifyTxSuccess("Swap completado correctamente", executeResult.signature, {
                    description: desc,
                  });
                } else {
                  toast.success("¡Swap completado correctamente!", { description: desc });
                }
                simulatedTxSnapshot = { signature: executeResult.signature || null, actionType: "swap" };
                setLastTxData(simulatedTxSnapshot);
              }
            }
              // desc = `Swapped ${node.params.amount || 1} ${node.params.from || 'SOL'} for ${node.params.to || 'USDC'} via Jupiter`;
        if (execCtx.steps[i] === previousStepOutput) {
          execCtx.steps[i] = {
            type: node.module.type, ok: true, description: desc,
            loop: execCtx.loop ? { ...execCtx.loop } : null,
          };
          execCtx.last = execCtx.steps[i];
        }
        if (stepSignature) {
          notifyTxSuccess(`Paso ${i} completado: ${node.module.name}`, stepSignature, {
            description: desc,
          });
        } else {
          toast.success(`Paso ${i} completado: ${node.module.name}`, { description: desc });
        }
        return { stopBranch };
      } catch (err: any) {
        if (err.message === "Cancelado por el usuario") {
          throw err;
        }
        setErrorNodeId(node.id);
        console.error("Step execution error:", err);
        const raw = err?.message || String(err);
        if (raw.includes("insufficient lamports")) {
          const m = raw.match(/insufficient lamports (\d+), need (\d+)/);
          const have = m ? (Number(m[1]) / 1e9).toFixed(6) : "?";
          const need = m ? (Number(m[2]) / 1e9).toFixed(6) : "?";
          throw new Error(
            `El paso ${i} falló: saldo SOL insuficiente para pagar rent/fees (tienes ${have} SOL, se requieren ~${need} SOL). Fondea con SOL la wallet que firma/paga esta transacción.`
          );
        }
        throw new Error(`El paso ${i} falló: ${raw}`);
      }
    };

    const runLinearFlow = async (
      linearNodes: FlowNode[],
      execCtx: typeof executionContext,
      indexLookup?: Map<string, number>,
      flowEdges: WorkflowEdge[] = [],
    ) => {
      const descriptors = linearNodes.map((n) => ({ type: n.module.type, params: n.params }));
      const cursor = new FlowCursor(linearNodes.length);
      while (!cursor.done) {
        const localIdx = cursor.index;
        execCtx.loop = cursor.loop ? { ...cursor.loop } : null;
        if (cursor.hasItem) {
          execCtx.item = cursor.item;
        } else {
          delete execCtx.item;
        }
        const node = linearNodes[localIdx];
        const globalIdx = indexLookup?.get(node.id) ?? localIdx;
        await executeStepOnContext(node, globalIdx, execCtx, descriptors, cursor);
        cursor.advance();
        if (!cursor.done) {
          setRunningNodeId(null);
          if (indexLookup) {
            const nextNode = linearNodes[cursor.index];
            const edge = flowEdges.find((e) => e.source === node.id && e.target === nextNode?.id);
            if (edge) {
              setAnimatingEdgeId(edge.id);
              await new Promise((r) => setTimeout(r, 900));
              setAnimatingEdgeId(null);
            } else {
              await new Promise((r) => setTimeout(r, 350));
            }
          } else {
            setAnimatingLineIndex(localIdx);
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
    };

    try {
      setLastTxData(null);
      const edges = getFlowEdges();
      const graphNodes = nodes.map((n) => ({
        id: n.id,
        kind: n.module.kind,
        type: n.module.type,
        params: n.params,
      }));
      const branched = isBranchedGraph(graphNodes, edges);

      if (!branched) {
        const orderedNodes = orderLinearGraphNodes(nodes, edges);
        await runLinearFlow(orderedNodes, executionContext);
      } else {
        const nodeById = new Map(nodes.map((n) => [n.id, n]));
        const graphRes = await executeWorkflowGraph(graphNodes, edges, executionContext, {
          resolveTemplates,
          evaluateCondition,
          runNode: async ({ node, nodeIndex, context, incomingEdge }) => {
            const flowNode = nodeById.get(node.id);
            if (!flowNode) return {};
            const res = await executeStepOnContext(
              flowNode,
              nodeIndex,
              context as typeof executionContext,
              graphNodes,
              null,
              {
                stopBranchOnConditionFail: true,
                incomingEdgeSource: incomingEdge?.source ?? null,
              },
            );
            return { stopBranch: res.stopBranch };
          },
          runLinearSegment: async ({ segmentNodes, nodeIndices, context }) => {
            const flowSegment = segmentNodes
              .map((sn) => nodeById.get(sn.id))
              .filter((n): n is FlowNode => Boolean(n));
            const ctx = context as typeof executionContext;
            await runLinearFlow(flowSegment, ctx, nodeIndices, edges);
            return { context: ctx };
          },
          onBeforeEdge: async (edge) => {
            setRunningNodeId(null);
            setAnimatingEdgeId(edge.id);
            await new Promise((r) => setTimeout(r, 900));
            setAnimatingEdgeId(null);
          },
        });
        if (!graphRes.ok) {
          throw new Error(graphRes.error || "La simulación del grafo falló");
        }
      }

      setRunningNodeId(null);
      setAnimatingLineIndex(-1);
      setAnimatingEdgeId(null);
      if (simulatedTxSnapshot?.signature) {
        notifyTxSuccess("Simulación completada correctamente", simulatedTxSnapshot.signature, {
          description: "La simulación del canvas firma desde tu wallet y no mueve fondos de la bóveda.",
        });
      } else {
        toast.success("¡Simulación del workflow completada correctamente! 🎉");
      }
      if (simulatedTxSnapshot) setIsModalOpen(true);

    } catch (err: any) {
      console.error(err);
      toast.error(err.message || "La simulación falló");
      if (activeNodeId && err?.message !== "Cancelado por el usuario") {
        setErrorNodeId(activeNodeId);
      }
      setRunningNodeId(null);
      setAnimatingLineIndex(-1);
      setAnimatingEdgeId(null);
    } finally {
      setIsRunning(false);
    }
  };

  const continuePublish = (mode: "publish" | "update" = publishMode) => {
    const cluster = getCluster();
    const unsupported = findUnsupportedAssets(cluster);
    if (unsupported.length > 0 && !unsupportedAssetsAcknowledged(cluster, unsupported)) {
      setUnsupportedAssets(unsupported);
      setUnsupportedAssetOpen(true);
      return;
    }
    void performPublish(mode);
  };

  const publishOnchain = () => {
    if (isMainnet() && !mainnetWarningAcknowledged()) {
      setMainnetWarningOpen(true);
      return;
    }
    continuePublish(publishMode);
  };

  // The vault panel asks for a published workflow before creating a vault so
  // the PDA can always be recovered from the on-chain reference.
  useEffect(() => {
    const publish = () => publishOnchain();
    window.addEventListener("publish-workflow", publish);
    return () => window.removeEventListener("publish-workflow", publish);
  });

  const performPublish = async (mode: "publish" | "update" = "publish") => {
    // Rebuild from the canvas so the IPFS JSON always matches what the user
    // sees, including the latest node parameters and positions.
    const flowNodes = getFlowNodes();
    const currentWorkflow = nodesToWorkflow(getScenarioName(), flowNodes, getFlowEdges());
    const wf = currentWorkflow || getWorkflow();
    if (!wf) {
      if (flowNodes.length === 0) {
        toast.error("Crea o genera un workflow primero");
      } else if (flowNodes[0]?.module.kind !== "trigger") {
        toast.error("El primer nodo debe ser un trigger", {
          description: "Añade un trigger (por ejemplo Schedule o Price Monitor) al inicio del workflow.",
        });
      } else {
        toast.error("No se pudo construir el workflow", {
          description: "Revisa que el workflow tenga un trigger y al menos un paso válido.",
        });
      }
      return;
    }

    if (!connected || !publicKey) {
      toast.error("Wallet no conectada", {
        description: "Conecta tu wallet con el botón superior."
      });
      return;
    }

    setPublishing(true);
    try {
    // 1. Preparación de datos segura
    const schedule = getExecutionFrequency();
    const executionMode = getExecutionMode();
    const scheduleSeconds = scheduleToSeconds(schedule);
    const workflowId = getWorkflowId();
    const owner = publicKey.toBase58();
    const automationStatus = schedule !== "manual" ? "active" : "inactive";
    const fallbackNextRunAt = nextRunForSchedule(
      schedule === "manual" ? "15m" : schedule,
    ).toISOString();

    // An update only swaps the on-chain reference (new CID, signature and
    // version). The existing automation state must survive the new pin.
    const isUpdate = mode === "update";
    let preservedExecution: {
      enabled: boolean;
      automation_status: string;
      next_run_at: string | null;
    } | null = null;

    if (isUpdate) {
      if (activationRow) {
        preservedExecution = {
          enabled: activationRow.enabled,
          automation_status: activationRow.automation_status,
          next_run_at: activationRow.next_run_at ?? null,
        };
      } else {
        const { data: existing } = await supabase
          .from("workflows")
          .select("enabled,automation_status,next_run_at")
          .eq("owner_wallet", owner)
          .eq("workflow_id", workflowId)
          .maybeSingle();
        if (existing) {
          preservedExecution = {
            enabled: Boolean(existing.enabled),
            automation_status: String(existing.automation_status || "inactive"),
            next_run_at: existing.next_run_at ?? null,
          };
        }
      }
      // An active automation must always keep a due timestamp: a null value
      // would leave the row invisible to claim_due_workflows even while the UI
      // still shows the switch as active.
      if (preservedExecution) {
        const preservedActive =
          preservedExecution.enabled &&
          preservedExecution.automation_status === "active";
        if (preservedActive && !preservedExecution.next_run_at) {
          preservedExecution.next_run_at = fallbackNextRunAt;
        }
      }
    }

    const saveSignature = await signSavePayload(owner, workflowId);
    const workflowName = (wf.name && wf.name.trim() !== "") ? wf.name : "Untitled Workflow";
    const nextRunAt = automationStatus === "active" ? fallbackNextRunAt : null;
    const publishableWorkflow = {
      ...wf,
      name: workflowName,
      schedule,
      scheduleSeconds,
      executionMode,
      workflowId,
    };
    const body = {
      json: publishableWorkflow,
      name: workflowName,
      owner_wallet: owner,
      signature: saveSignature,
      schedule,
      workflow_id: workflowId,
      execution_mode: executionMode,
      schedule_seconds: scheduleSeconds,
      next_run_at: nextRunAt,
    };

    // 2. Llamada a Supabase (IPFS)
    const { data: pin, error: pinErr, response } = await supabase.functions.invoke("pin-to-ipfs", { body });
    if (pinErr) {
      const errorBody = response ? await response.json().catch(() => ({})) : {};
      throw new Error(errorBody.error?.message || pinErr.message || "Falló el guardado en IPFS");
    }
    const cid = pin?.cid;
    if (!cid) throw new Error("IPFS no devolvió un CID");

    // 3. Publicación On-Chain
    const prev = getOnchainMeta();
    const version = (prev.version ?? 0) + 1;
    const { signature } = await publishWorkflowMemo({ sendTransaction, publicKey }, { name: workflowName, cid, version });
    setOnchainMeta({ cid, signature, version });
    clearPendingPublishNotice();

    // 4. Persistencia: pin-to-ipfs ya crea/actualiza la fila por (owner_wallet, workflow_id).
    // Usamos su id para evitar duplicados y aplicamos la firma real de la publicación.
    const safeJson = JSON.parse(JSON.stringify(publishableWorkflow));
    const automationRow = {
      json: safeJson,
      cid,
      schedule,
      schedule_seconds: scheduleSeconds,
      execution_mode: executionMode,
      workflow_id: workflowId,
      onchain_signature: signature,
      updated_at: new Date().toISOString(),
      ...(isUpdate && preservedExecution
        ? {
            enabled: preservedExecution.enabled,
            automation_status: preservedExecution.automation_status,
            next_run_at: preservedExecution.next_run_at,
          }
        : {
            // Keep the UI switch and the cron in sync: the scheduler claims
            // rows where `enabled` AND `automation_status` are both active.
            enabled: automationStatus === "active",
            automation_status: automationStatus,
            next_run_at: nextRunAt,
          }),
    };

    let rowId = typeof pin?.id === "string" ? pin.id : undefined;

    if (!rowId) {
      const { data: byWorkflow } = await supabase
        .from("workflows")
        .select("id")
        .eq("owner_wallet", owner)
        .eq("workflow_id", workflowId)
        .maybeSingle();
      rowId = byWorkflow?.id;
    }

    if (!rowId) {
      const { data: byName } = await supabase
        .from("workflows")
        .select("id")
        .eq("owner_wallet", owner)
        .eq("name", workflowName)
        .maybeSingle();
      rowId = byName?.id;
    }

    let dbError;
    if (rowId) {
      const { error } = await supabase
        .from("workflows")
        .update(automationRow)
        .eq("id", rowId);
      dbError = error;
    } else {
      const { error } = await supabase.from("workflows").insert({
        ...automationRow,
        name: workflowName,
        owner_wallet: owner,
      });
      dbError = error;
    }

    if (dbError) throw new Error(`DB Error: ${dbError.message}`);

    void loadActivation();

    // Keep the local "My Workflows" list in sync with the IPFS/on-chain
    // publish so the flow can be reopened without loading it from the chain.
    const savedRecord = rememberSavedWorkflow({
      id: editingId || undefined,
      pinataId: typeof pin?.id === "string" ? pin.id : undefined,
      name: workflowName,
      workflow: publishableWorkflow,
      ownerWallet: owner,
      cid,
      workflowId,
      executionMode,
    });
    if (!editingId) setEditingId(savedRecord.id);

    if (executionMode === "vault_transfer" || executionMode === "vault_dca" || executionMode === "subscription") {
      toast.info("Modo de fondos guardado", {
        description: "Configura la bóveda de cada nodo de transferencia (o activa «Usar bóveda global») y autoriza sus límites para que el cron pueda transferir dentro de ellos.",
      });
    }

    notifyTxSuccess(
      isUpdate ? "Workflow actualizado on-chain" : "Guardado en IPFS y publicado on-chain",
      signature,
      {
        description: isUpdate
          ? `Nueva referencia v${version} · CID ${cid.slice(0, 8)}... · automatización sin cambios`
          : `CID: ${cid.slice(0, 8)}... · v${version} · ${automationStatus === "active" ? "cron activo" : "sin cron"}`,
      },
    );
  } catch (e: any) {
    console.error("--- PUBLISH ERROR ---", e);
    toast.error(e.message || "La publicación falló");
  } finally {
    setPublishing(false);
  }
  };

  const isWorkflowActive = Boolean(
    activationRow?.enabled && activationRow?.automation_status === "active",
  );
  const activationTitle = !activationRow
    ? "Publica el workflow on-chain para poder activarlo"
    : executionFrequency === "manual" && !isWorkflowActive
      ? "Workflow manual: cambia la frecuencia para activarlo"
      : isWorkflowActive
        ? "Desactivar workflow"
        : "Activar workflow";

  return (
    <>
      <div className="dapp-toolbar relative z-30 w-full shrink-0 border-t border-border bg-background px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-2 lg:h-12 lg:px-4 lg:py-0">
        <div className="flex flex-wrap items-center gap-2 lg:h-full lg:flex-nowrap lg:justify-between lg:gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 lg:flex-nowrap lg:justify-start">
            <button
              onClick={handleSave}
              className="flex min-h-10 shrink-0 items-center gap-1 rounded-md px-2 py-2 text-sm text-foreground transition-all duration-150 active:scale-95 hover:bg-muted"
            >
              <Save className="h-4 w-4" />
              <span>Guardar</span>
            </button>
            <button
              onClick={runSimulation}
              disabled={isRunning || scheduledRun.status === "running"}
              className="flex min-h-10 shrink-0 items-center gap-1 rounded-md px-2 py-2 text-sm text-foreground transition-all duration-150 active:scale-95 hover:bg-muted disabled:opacity-50"
              title={
                scheduledRun.status === "running"
                  ? "El cron está ejecutando este workflow"
                  : "Ejecutar el workflow manualmente"
              }
            >
              {isRunning || scheduledRun.status === "running" ? (
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
              ) : (
                <Play className="h-4 w-4 text-emerald-400 fill-emerald-400/20" />
              )}
              <span className="whitespace-nowrap">
                {isRunning || scheduledRun.status === "running" ? "Ejecutando..." : "Ejecutar"}
              </span>
            </button>
            {(scheduledRun.status === "queued" || scheduledRun.status === "running") && (
              <span
                className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-all duration-150 active:scale-95"
                title={
                  scheduledRun.workflowName
                    ? `${scheduledRun.workflowName} · ${scheduledRun.status === "queued" ? "esperando al cron" : "ejecución programada en curso"}`
                    : undefined
                }
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                <span className="whitespace-nowrap">
                  {scheduledRun.status === "queued" ? "Programado" : "On-chain"}
                </span>
              </span>
            )}
            <button
              onClick={publishOnchain}
              disabled={publishing}
              className="flex min-h-10 shrink-0 items-center gap-1.5 rounded-md bg-gradient-purple-cyan px-2.5 py-1.5 text-sm font-medium text-white transition-all duration-150 active:scale-95 hover:opacity-90 disabled:opacity-60"
              title={
                publishMode === "update"
                  ? "Actualizar la referencia on-chain de este workflow a la nueva versión"
                  : "Pin JSON to IPFS and record CID on Solana"
              }
            >
              {publishing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : publishMode === "update" ? (
                <RefreshCw className="h-4 w-4" />
              ) : (
                <Upload className="h-4 w-4" />
              )}
              <span className="whitespace-nowrap">
                <span className="lg:hidden">
                  {publishMode === "update" ? "Actualizar" : "Publicar"}
                </span>
                <span className="hidden lg:inline">
                  {publishMode === "update" ? "Actualizar workflow on-chain" : "Publicar on-chain"}
                </span>
              </span>
            </button>

            {/* Switch, vault and theme share one compact row on mobile so the
                canvas keeps as much height as possible. */}
            <div className="flex w-full min-w-0 items-center gap-2 lg:w-auto lg:shrink-0">
              <div
                className="flex min-h-10 shrink-0 items-center gap-1.5 rounded-full bg-muted/50 px-2"
                onClick={(event) => event.stopPropagation()}
              >
                <Switch
                  checked={isWorkflowActive}
                  onCheckedChange={(checked) => void handleToggleActivation(checked)}
                  disabled={
                    !activationRow ||
                    togglingActivation ||
                    (executionFrequency === "manual" && !isWorkflowActive)
                  }
                  title={activationTitle}
                  aria-label={isWorkflowActive ? "Desactivar workflow" : "Activar workflow"}
                />
                <span className="whitespace-nowrap text-xs text-muted-foreground">
                  {togglingActivation ? "…" : isWorkflowActive ? "Activo" : "Inactivo"}
                </span>
              </div>

              <button
                onClick={() => window.dispatchEvent(new Event("open-vault"))}
                disabled={!vaultReady}
                className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-full border border-border px-2.5 py-1.5 text-sm text-foreground transition-all duration-150 active:scale-95 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent lg:flex-none"
                title={vaultDisabledTitle}
                aria-label="Abrir bóveda"
              >
                <Landmark className="h-4 w-4" />
                <span className="whitespace-nowrap">Bóveda</span>
              </button>

              <ThemeToggle inline />
            </div>
          </div>

          <div className="flex w-full min-w-0 items-stretch gap-2 lg:w-auto lg:justify-end">
          <button
            type="button"
            onClick={() => setExecutionSettingsOpen(true)}
            className="flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-full bg-muted/50 px-2 text-xs text-foreground transition-colors hover:bg-muted lg:flex-none"
            title={`Frecuencia: ${scheduleLabel(executionFrequency)}`}
            aria-label="Configurar frecuencia y modo de ejecución"
          >
            <Clock className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{scheduleLabel(executionFrequency)}</span>
          </button>

          <button
            type="button"
            onClick={() => setExecutionSettingsOpen(true)}
            className="flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-full bg-muted/50 px-2 text-xs text-foreground transition-colors hover:bg-muted lg:flex-none"
            title={`Modo: ${executionModeLabel(executionMode)}`}
            aria-label="Configurar modo de ejecución"
          >
            <ShieldCheck className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{executionModeLabel(executionMode)}</span>
          </button>

          {/* On mobile the zoom controls float over the canvas instead. */}
          <div className="hidden items-center justify-end gap-2 lg:flex">
            <button
              onClick={() => setCanvasScale(scale - 0.1)}
              className="flex h-10 w-10 items-center justify-center rounded-md text-foreground transition-colors hover:bg-muted"
              title="Zoom Out"
              aria-label="Alejar"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <span className="w-10 text-center font-mono text-xs">{Math.round(scale * 100)}%</span>
            <button
              onClick={() => setCanvasScale(scale + 0.1)}
              className="flex h-10 w-10 items-center justify-center rounded-md text-foreground transition-colors hover:bg-muted"
              title="Zoom In"
              aria-label="Acercar"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
          </div>
          </div>
        </div>
      </div>
      <ExecutionSettingsModal
        open={executionSettingsOpen}
        onClose={() => setExecutionSettingsOpen(false)}
      />
      <TransactionSuccessModal
        isOpen={isModalOpen}
        onClose={setIsModalOpen}
        txData={lastTxData}
      />
      <MainnetPublishWarning
        open={mainnetWarningOpen}
        isUpdate={publishMode === "update"}
        onCancel={() => setMainnetWarningOpen(false)}
        onConfirm={(dontShowAgain) => {
          if (dontShowAgain && typeof window !== "undefined") {
            try {
              window.localStorage.setItem(MAINNET_ACK_KEY, "true");
            } catch {
              // Ignore storage failures; the warning still applies this time.
            }
          }
          setMainnetWarningOpen(false);
          continuePublish(publishMode);
        }}
      />
      <MainnetPublishWarning
        kind="unsupported_asset"
        open={unsupportedAssetOpen}
        isUpdate={publishMode === "update"}
        assets={unsupportedAssets}
        cluster={getCluster()}
        supportedAssets={supportedAssetLabel(getCluster())}
        onCancel={() => setUnsupportedAssetOpen(false)}
        onConfirm={(dontShowAgain) => {
          if (dontShowAgain && typeof window !== "undefined") {
            try {
              window.localStorage.setItem(
                UNSUPPORTED_ASSET_ACK_KEY,
                unsupportedAssetAckKey(getCluster(), unsupportedAssets),
              );
            } catch {
              // Ignore storage failures; the warning still applies this time.
            }
          }
          setUnsupportedAssetOpen(false);
          void performPublish(publishMode);
        }}
      />
    </>
  );
};

export default BottomToolbar;