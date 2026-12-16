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
import { useVaultReady } from '@/lib/useVaultReady';
import MainnetPublishWarning from './MainnetPublishWarning';
import ThemeToggle from './ThemeToggle';
import { Switch } from '@/components/ui/switch';
import {
  fetchAutomationRows,
  findAutomation,
  indexAutomation,
  setAutomationActive,
  type WorkflowAutomationRow,
} from '@/lib/automation';
import { workflowToNodes, nodesToWorkflow } from "@/lib/workflow";
import {
  getWorkflow, getOnchainMeta, setOnchainMeta, setScenarioName, setFlowNodes, updateWorkflow,
  getFlowNodes, getCanvasScale, setCanvasScale, subscribeScale, getScenarioName,
  setRunningNodeId, setAnimatingLineIndex, setErrorNodeId, saveWorkflow, saveLocalOnly,
  rememberSavedWorkflow, getSavedWorkflows,
  getExecutionFrequency, setExecutionFrequency as persistExecutionFrequency, subscribeExecutionFrequency,
  getExecutionMode, setExecutionMode as persistExecutionMode, subscribeExecutionMode,
  getWorkflowId, setWorkflowId, subscribeWorkflowId, subscribeOnchainMeta, type OnchainMeta,
  getScheduledRunState, subscribeScheduledRun, type ScheduledRunState,
} from '@/lib/workflowStore';
import {
  CALENDAR_FREQUENCIES,
  CALENDAR_FREQUENCY_LABELS,
  EXECUTION_MODE_OPTIONS,
  INTERVAL_FREQUENCIES,
  INTERVAL_FREQUENCY_LABELS,
  formatOneOffSchedule,
  formatSpecificDays,
  isOneOffSchedule,
  isSpecificDaysFrequency,
  nextRunForSchedule,
  parseOneOffSchedule,
  parseSpecificDays,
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

const MAINNET_ACK_KEY = "solflows_mainnet_publish_warning_ack";
const UNSUPPORTED_ASSET_ACK_KEY = "solflows_unsupported_asset_publish_ack_v1";

const WEEKDAY_OPTIONS = [
  { day: 1, label: "L" },
  { day: 2, label: "M" },
  { day: 3, label: "X" },
  { day: 4, label: "J" },
  { day: 5, label: "V" },
  { day: 6, label: "S" },
  { day: 7, label: "D" },
];

/** `datetime-local` expects local wall-clock time, not a UTC ISO string. */
function toDateTimeLocalValue(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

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
      setFlowNodes(workflowToNodes(found.workflow));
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
    const currentWorkflow = nodesToWorkflow(getScenarioName(), getFlowNodes());

    if (currentWorkflow) {
      wf.trigger = currentWorkflow.trigger;
      wf.steps = currentWorkflow.steps;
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
        success: () => editingId ? "Workflow updated successfully" : "Workflow saved to cloud",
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
    let lastExecutedTx: { index: number; signature: string } | null = null;

    try {
      setLastTxData(null);
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i] as FlowNode;
        activeNodeId = node.id;
        setRunningNodeId(node.id);
        setAnimatingLineIndex(-1);

        const params = node.params || {};

        if (node.module.kind === "trigger") {
          toast.info(`Validando el trigger: ${node.module.name}…`);
          const evaluation = await triggerEngine.evaluateTrigger(node);

          if (!evaluation.triggered) {
            setErrorNodeId(node.id);
            setRunningNodeId(null);
            setAnimatingLineIndex(-1);
            toast.error(`No se cumplió la condición: ${node.module.name}`);
            return;
          }

          triggerVariables = evaluation.data;
          toast.success("¡Condición del trigger cumplida!");

        } else {
          toast.info(`Ejecutando paso ${i}: ${node.module.name}…`);
          await new Promise((r) => setTimeout(r, 1000));

          let desc = "Action executed successfully.";
          let stepSignature: string | null = null;

          try {
            if (node.module.type === "send_transaction") {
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
              lastExecutedTx = { index: i, signature };
              simulatedTxSnapshot = { signature, actionType: "send_transaction" };
              setLastTxData(simulatedTxSnapshot);
            } else if (node.module.type === "send_alert") {
              const txContext: Record<string, unknown> = {};
              if (lastExecutedTx && i === lastExecutedTx.index + 1) {
                const txUrl = solexplorerUrl(lastExecutedTx.signature, getCluster());
                txContext.txUrl = txUrl;
                txContext.explorerUrl = txUrl;
                txContext.txSignature = lastExecutedTx.signature;
              }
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
                variables: {
                  ...triggerVariables,
                  ...txContext,
                  trigger: triggerVariables,
                  workflow: getScenarioName(),
                },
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
            if (stepSignature) {
              notifyTxSuccess(`Paso ${i} completado: ${node.module.name}`, stepSignature, {
                description: desc,
              });
            } else {
              toast.success(`Paso ${i} completado: ${node.module.name}`, { description: desc });
            }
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
        }

        if (i < nodes.length - 1) {
          setRunningNodeId(null);
          setAnimatingLineIndex(i);
          await new Promise((r) => setTimeout(r, 1200));
        }
      }

      setRunningNodeId(null);
      setAnimatingLineIndex(-1);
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
    const currentWorkflow = nodesToWorkflow(getScenarioName(), getFlowNodes());
    const wf = currentWorkflow || getWorkflow();
    if (!wf) {
      toast.error("Crea o genera un workflow primero");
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
    }

    const saveSignature = await signSavePayload(owner, workflowId);
    const workflowName = (wf.name && wf.name.trim() !== "") ? wf.name : "Untitled Workflow";
    const automationStatus = schedule !== "manual" ? "active" : "inactive";
    const nextRunAt = automationStatus === "active"
      ? nextRunForSchedule(schedule).toISOString()
      : null;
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
        description: "Configura la bóveda y autoriza sus límites para que el cron pueda transferir dentro de ellos.",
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

  const oneOffRange = parseOneOffSchedule(executionFrequency);
  const updateOneOffDate = (field: "start" | "end", value: string) => {
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms)) return;
    let start = oneOffRange?.start ?? Date.now() + 3_600_000;
    let end = oneOffRange?.end ?? start + 3_600_000;
    if (field === "start") {
      start = ms;
      if (end <= start) end = start + 3_600_000;
    } else {
      end = ms;
      if (end <= start) start = end - 3_600_000;
    }
    persistExecutionFrequency(formatOneOffSchedule(start, end));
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
          <div className="flex min-w-0 flex-1 flex-col gap-1 lg:flex-none">
            <div className="flex min-w-0 items-center gap-1 rounded-full bg-muted/50">
              <div className="flex min-w-0 items-center gap-1 px-2 py-0 text-muted-foreground">
                <Clock className="h-4 w-4 shrink-0" />
                <select
                  value={executionFrequency}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === "manual") {
                      const start = Date.now() + 3_600_000;
                      persistExecutionFrequency(formatOneOffSchedule(start, start + 3_600_000));
                      return;
                    }
                    persistExecutionFrequency(value);
                  }}
                  className="h-10 w-full min-w-0 border-none bg-transparent text-base focus:outline-none lg:w-auto lg:text-sm"
                  aria-label="Frecuencia de ejecución"
                  title={`Frecuencia del workflow: ${scheduleLabel(executionFrequency)}`}
                >
                  <optgroup label="Intervalos regulares">
                    {INTERVAL_FREQUENCIES.map((value) => (
                      <option key={value} value={value}>
                        {INTERVAL_FREQUENCY_LABELS[value]}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Calendario">
                    {CALENDAR_FREQUENCIES.map((value) => (
                      <option key={value} value={value}>
                        {CALENDAR_FREQUENCY_LABELS[value]}
                      </option>
                    ))}
                    <option
                      value={isSpecificDaysFrequency(executionFrequency) ? executionFrequency : "days:1"}
                    >
                      Días específicos (09:00 UTC)
                    </option>
                  </optgroup>
                  <option value={isOneOffSchedule(executionFrequency) ? executionFrequency : "manual"}>
                    Manual (elegir desde/hasta)
                  </option>
                </select>
              </div>
            </div>
            {isSpecificDaysFrequency(executionFrequency) && (
              <div
                className="flex items-center justify-center gap-1 rounded-full border border-border/40 bg-background/60 px-2 py-1"
                aria-label="Días específicos de ejecución"
              >
                {WEEKDAY_OPTIONS.map(({ day, label }) => {
                  const selected = parseSpecificDays(executionFrequency).includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        const current = parseSpecificDays(executionFrequency);
                        const next = selected
                          ? current.filter((value) => value !== day)
                          : [...current, day];
                        persistExecutionFrequency(formatSpecificDays(next));
                      }}
                      className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-medium transition-colors ${
                        selected
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
            {oneOffRange && (
              <div className="flex flex-col gap-1 rounded-lg border border-border/40 bg-background/60 px-2 py-1.5">
                <div className="flex gap-2">
                  <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-[10px] text-muted-foreground">
                    Desde
                    <input
                      type="datetime-local"
                      value={toDateTimeLocalValue(oneOffRange.start)}
                      onChange={(event) => updateOneOffDate("start", event.target.value)}
                      className="h-8 w-full min-w-0 rounded border border-border/40 bg-background px-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary/50"
                      aria-label="Fecha y hora de inicio"
                    />
                  </label>
                  <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-[10px] text-muted-foreground">
                    Hasta
                    <input
                      type="datetime-local"
                      value={toDateTimeLocalValue(oneOffRange.end)}
                      onChange={(event) => updateOneOffDate("end", event.target.value)}
                      className="h-8 w-full min-w-0 rounded border border-border/40 bg-background px-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary/50"
                      aria-label="Fecha y hora de fin"
                    />
                  </label>
                </div>
                <p className="text-[10px] text-muted-foreground">
                  Horas en tu zona local. Se ejecutará una sola vez dentro del rango; no se repetirá.
                </p>
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-full bg-muted/50 lg:flex-none">
            <div className="flex min-w-0 items-center gap-1 px-2 py-0 text-muted-foreground">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <select
                value={executionMode}
                onChange={(event) => persistExecutionMode(event.target.value)}
                className="h-10 w-full min-w-0 border-none bg-transparent text-base focus:outline-none lg:w-auto lg:text-sm"
                aria-label="Modo de ejecución"
                title="Define si el cron solo avisa o si puede mover fondos desde una bóveda autorizada"
              >
                {EXECUTION_MODE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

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