import React, { useState, useEffect, useRef } from "react";
import {
  X, Trash2, Loader2, Send, AlertTriangle, Landmark,
  ChevronDown, ExternalLink, ShieldCheck, CheckCircle2, Plus, Link2,
} from "lucide-react";
import { toast } from "sonner";
import { useWallet } from "@solana/wallet-adapter-react";
import type { FlowNode, WorkflowEdge } from "@/lib/workflow";
import { wouldCreateCycle, type RouterRule } from "@/lib/graphFlow";
import {
  ALERT_PROVIDERS,
  getAlertProvider,
  isAlertProvider,
  isValidAlertFrom,
} from "@/lib/alertProviders";
import {
  alertChannelLabel,
  fetchAlertChannelHealth,
  isValidAlertEmail,
  sendAlert,
} from "@/lib/alerts";
import { useVaultReady } from "@/lib/useVaultReady";
import { getWorkflowId } from "@/lib/workflowStore";
import {
  assetToBaseUnits,
  baseUnitsToAmount,
  findVaultAssetByMint,
  isAssetSupportedOnCluster,
  VAULT_ASSETS,
  VAULT_ASSET_LIST,
  type VaultAssetSymbol,
} from "@/lib/vaultTokens";
import { useCluster } from "@/lib/network";
import {
  depositVaultSol,
  depositVaultSpl,
  fetchVaultSnapshot,
  initializeVaultPolicy,
  lamportsToSol,
  setVaultPaused,
  updateVaultPolicy,
  vaultScopeId,
  withdrawVaultSol,
  withdrawVaultSpl,
  type VaultPolicy,
  type VaultSnapshot,
  type VaultWallet,
} from "@/lib/vault";
import { PublicKey } from "@solana/web3.js";
import { notifyTxSuccess } from "@/lib/tx-toast";
import { addPendingPublishNotice } from "@/lib/notificationStore";
import { solscanUrl } from "@/lib/solana";
import AlertMessageEditor, { ALERT_MESSAGE_VARIABLES, type AlertVariable } from "./AlertMessageEditor";
import {
  getExecutionFrequency,
  getExecutionMode,
  getFlowEdges,
  getFlowNodes,
  getScenarioName,
  setFlowEdges,
  subscribeExecutionFrequency,
  subscribeExecutionMode,
} from "@/lib/workflowStore";
import {
  executionModeLabel,
  scheduleLabel,
  type ExecutionMode,
  type ScheduleFrequency,
} from "@/lib/schedule";
import NodeVaultSection from "./NodeVaultSection";
import SwapVaultSetup from "./SwapVaultSetup";

/* ── Per-module field definitions ────────────────────────────── */
interface FieldDef {
  key: string;
  label: string;
  type: "text" | "email" | "number" | "select" | "textarea" | "toggle";
  placeholder?: string;
  description?: string;
  options?: { value: string; label: string }[];
  /** Only show this field when another param matches. */
  showWhen?: { key: string; equals: string | string[] };
  /** Parse the textarea value as JSON instead of plain text. */
  json?: boolean;
}

type ProviderStatus = {
  provider: string;
  fromEmail: string;
  configured: boolean;
  updatedAt: string | null;
};

type TelegramStatus = {
  chatId: string;
  configured: boolean;
  updatedAt: string | null;
};

const MODULE_FIELDS: Record<string, FieldDef[]> = {
  /* ── Triggers ──────────────────────────── */
  price_monitor: [
    {
      key: "asset", label: "Asset", type: "select", description: "Token to monitor",
      options: [
        { value: "SOL", label: "SOL" },
        { value: "BONK", label: "BONK" },
        { value: "JUP", label: "JUP" },
        { value: "MF", label: "MF" },
      ]
    },
    {
      key: "condition", label: "Price condition", type: "select", description: "Choose the rule that fires the alert",
      options: [
        { value: "price", label: "Price check (always report)" },
        { value: "above", label: "Price is above target" },
        { value: "below", label: "Price is below target" },
        { value: "change_pct", label: "24h change ≥ threshold (%)" },
      ]
    },
    {
      key: "value", label: "Target price (USD)", type: "number",
      showWhen: { key: "condition", equals: ["above", "below"] },
      placeholder: "e.g. 150",
      description: "The alert fires when the current price is above or below this USD value",
    },
    {
      key: "value", label: "24h change threshold (%)", type: "number",
      showWhen: { key: "condition", equals: "change_pct" },
      placeholder: "e.g. 5",
      description: "Fires when the absolute 24h price change is at least this percentage, up or down",
    },
  ],

  dexscreener_pair: [
    { key: "pairAddress", label: "Pair Address", type: "text", placeholder: "Enter DexScreener pair address", description: "The address of the pair to watch" },
    {
      key: "apiType", label: "API Type", type: "select", description: "DexScreener endpoint to use",
      options: [
        { value: "pairs", label: "Pairs — /dex/pairs/:chainId/:pairAddresses" },
        { value: "tokens", label: "Tokens — /dex/tokens/:tokenAddresses" },
        { value: "search", label: "Search — /dex/search/?q=:query" },
      ]
    },
    {
      key: "metric", label: "Metric", type: "select", description: "What to watch",
      options: [
        { value: "price", label: "Price (USD)" },
        { value: "volume", label: "Volume (24h)" },
        { value: "liquidity", label: "Liquidity" },
        { value: "priceChange", label: "Price Change %" },
      ]
    },
    {
      key: "condition", label: "Condition", type: "select",
      options: [
        { value: "above", label: "Goes above" },
        { value: "below", label: "Goes below" },
      ]
    },
    { key: "value", label: "Threshold", type: "number", placeholder: "0" },
  ],

  raydium_pool: [
    { key: "poolId", label: "Pool ID (Raydium)", type: "text", placeholder: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", description: "ID del pool en Raydium. Si no lo sabes, usa mintA + mintB." },
    { key: "mintA", label: "Mint A (opcional)", type: "text", placeholder: "So11111111111111111111111111111111111111112", description: "Se usa solo si no hay Pool ID." },
    { key: "mintB", label: "Mint B (opcional)", type: "text", placeholder: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", description: "Se usa solo si no hay Pool ID." },
    {
      key: "metric", label: "Métrica", type: "select",
      options: [
        { value: "price", label: "Precio del pool" },
        { value: "tvl", label: "Liquidez (TVL)" },
        { value: "volume24h", label: "Volumen 24h" },
        { value: "fee24h", label: "Fees 24h" },
        { value: "apr", label: "APR 24h" },
      ]
    },
    {
      key: "condition", label: "Condición", type: "select",
      options: [
        { value: "below", label: "Por debajo de" },
        { value: "above", label: "Por encima de" },
        { value: "price", label: "En cada comprobación" },
      ]
    },
    { key: "value", label: "Umbral", type: "number", placeholder: "0" },
  ],

  // Cadence is global (bottom toolbar). No per-node frequency fields.
  schedule: [],

  webhook: [
    { key: "path", label: "Webhook Path", type: "text", placeholder: "/solana-event" },
    {
      key: "eventType", label: "Event Type", type: "select", description: "Filter specific blockchain events",
      options: [
        { value: "all", label: "All Activity" },
        { value: "transfer", label: "Only Transfers" },
        { value: "swap", label: "Only Swaps" },
        { value: "nft_mint", label: "NFT Mints" },
      ]
    },
    { key: "account", label: "Monitored Account", type: "text", placeholder: "Wallet address to watch" }
  ],

  /* ── Steps ──────────────────────────── */
  send_transaction: [
    { key: "to", label: "Recipient Wallet", type: "text", placeholder: "Enter wallet address…", description: "Solana address to send to" },
    { key: "amount", label: "Amount", type: "number", placeholder: "0.1", description: "How much to send" },
    {
      key: "asset", label: "Token", type: "select", description: "Which token to transfer",
      options: [
        { value: "SOL", label: "SOL" },
        { value: "USDC", label: "USDC" },
        { value: "BONK", label: "BONK" },
        { value: "JUP", label: "JUP" },
        { value: "MF", label: "MF" },
      ]
    },
  ],

  send_alert: [
    {
      key: "channel", label: "Alert Channel", type: "select", description: "Where to send the alert",
      options: [
        { value: "app", label: "In-App Notification" },
        { value: "telegram", label: "Telegram" },
        { value: "discord", label: "Discord Webhook" },
        { value: "email", label: "Email" },
        { value: "whatsapp", label: "WhatsApp" },
      ]
    },
    {
      key: "title", label: "Título", type: "text",
      // Telegram's sendMessage only accepts a text body, so a title makes no
      // sense there. Keep it for channels that render a separate heading.
      showWhen: { key: "channel", equals: ["app", "email", "discord", "whatsapp"] },
      placeholder: "Alerta de precio",
      description: "Asunto del email o título de la notificación (opcional)",
    },
    { key: "message", label: "Mensaje", type: "textarea", placeholder: "Precio: {{price}} | status={{http.status}} | item={{item.id}} | total={{aggregated.length}}", description: "Usa variables del trigger y del contexto: {{http.json...}}, {{steps.n...}}, {{item...}}, {{loop.index}}, {{aggregated}}. Las no disponibles se limpian al enviar." },
    {
      key: "email", label: "Email destinatario", type: "email",
      showWhen: { key: "channel", equals: "email" },
      placeholder: "tu@email.com",
      description: "Debe ser válido. Configura el destinatario en este nodo.",
    },
    {
      key: "webhookUrl", label: "Discord Webhook URL", type: "text",
      showWhen: { key: "channel", equals: "discord" },
      placeholder: "https://discord.com/api/webhooks/…",
      description: "Pégalo en este nodo; no se guarda en ajustes globales.",
    },
    {
      key: "phone", label: "WhatsApp", type: "text",
      showWhen: { key: "channel", equals: "whatsapp" },
      placeholder: "+5215512345678",
      description: "Número con código de país configurado en este nodo.",
    },
  ],

  swap: [
    {
      key: "from", label: "Token de origen", type: "select", description: "Token a depositar/vender desde la bóveda",
      options: [
        { value: "USDC", label: "USDC" },
        { value: "SOL", label: "SOL" },
        { value: "BONK", label: "BONK" },
        { value: "JUP", label: "JUP" },
      ]
    },
    {
      key: "to", label: "Token de destino", type: "select", description: "Token objetivo del swap (referencia DCA)",
      options: [
        { value: "SOL", label: "SOL" },
        { value: "USDC", label: "USDC" },
        { value: "BONK", label: "BONK" },
        { value: "JUP", label: "JUP" },
      ]
    },
    { key: "amount", label: "Monto", type: "number", placeholder: "1", description: "Monto del token de origen por ejecución" },
    { key: "slippage", label: "Slippage máximo (%)", type: "number", placeholder: "1", description: "Slippage máximo (referencia para swap)" },
  ],

  http_request: [
    {
      key: "method", label: "Method", type: "select",
      options: [
        { value: "GET", label: "GET" },
        { value: "POST", label: "POST" },
        { value: "PUT", label: "PUT" },
        { value: "DELETE", label: "DELETE" },
      ]
    },
    { key: "url", label: "URL", type: "text", placeholder: "https://api.example.com/data?id={{http.json.id}}", description: "Puedes usar plantillas {{...}} con datos del trigger o pasos previos." },
    { key: "body", label: "Body (JSON)", type: "textarea", placeholder: '{ "asset": "{{asset}}", "price": "{{price}}" }', description: "Request body para POST/PUT. Soporta plantillas {{...}} (trigger, http, steps, item, loop).", json: true },
  ],

  condition: [
    {
      key: "left", label: "Valor a evaluar", type: "text",
      placeholder: "{{http.status}}",
      description: "Usa {{...}} para leer el contexto. Ejemplos: {{http.status}}, {{http.json.message}}, {{steps.0.json.total}}, {{loop.index}}.",
    },
    {
      key: "operator", label: "Operador", type: "select",
      options: [
        { value: "==", label: "Igual (==)" },
        { value: "!=", label: "Distinto (!=)" },
        { value: ">", label: "Mayor que (>)" },
        { value: "<", label: "Menor que (<)" },
        { value: "contains", label: "Contiene" },
        { value: "exists", label: "Existe (no vacío)" },
        { value: "truthy", label: "Es verdadero" },
      ],
    },
    {
      key: "right", label: "Valor de comparación", type: "text",
      placeholder: "200",
      description: "Se compara con el valor de arriba. Se resuelven plantillas {{...}}.",
      showWhen: { key: "operator", equals: ["==", "!=", ">", "<", "contains"] },
    },
    {
      key: "onFail", label: "Si no se cumple", type: "select",
      options: [
        { value: "stop", label: "Detener el workflow" },
        { value: "skip", label: "Saltar hasta el final del bloque (reanuda en la siguiente iteración)" },
      ],
      description: "El resultado siempre queda disponible en {{steps.n.conditionMet}}.",
    },
  ],

  repeater: [
    {
      key: "count", label: "Iteraciones", type: "number", placeholder: "3",
      description: "Número de veces que se ejecuta el bloque. Máximo de seguridad: 50.",
    },
    {
      key: "blockSteps", label: "Pasos en el bloque", type: "number", placeholder: "1",
      description: "Cuántos pasos siguientes se repiten (empezando por el nodo inmediatamente posterior). Máximo: 50.",
    },
  ],

  iterator: [
    {
      key: "source", label: "Array de entrada", type: "text",
      placeholder: "{{http.json.items}}",
      description: "Usa {{...}} para leer una lista del contexto (ej. {{http.json.items}}, {{steps.1.json.data}} o {{aggregated}}).",
    },
    {
      key: "blockSteps", label: "Pasos en el bloque (0 = automático)", type: "number", placeholder: "0",
      description: "0 detecta el alcance hasta el Array Aggregator correspondiente (o hasta el final). Un número > 0 fija cuántos pasos siguientes se iteran (máx. 50).",
    },
    {
      key: "maxItems", label: "Máximo de elementos", type: "number", placeholder: "50",
      description: "Tope de elementos a procesar por ejecución. Máximo de seguridad: 50.",
    },
    {
      key: "onInvalidInput", label: "Si la entrada no es un array", type: "select",
      options: [
        { value: "skip", label: "Omitir bloque y continuar" },
        { value: "error", label: "Detener con error" },
      ],
      description: "Un array vacío ([]) omite el bloque sin producir error.",
    },
  ],

  array_aggregator: [
    {
      key: "value", label: "Valor a acumular", type: "textarea",
      placeholder: "{{last}}",
      description: "Plantilla o JSON agregado en cada iteración (ej. {{last}}, {{http.json}}, {{item.id}} o {\"id\": \"{{item.id}}\"}).",
      json: true,
    },
    {
      key: "outputKey", label: "Nombre en el contexto", type: "text",
      placeholder: "aggregated",
      description: "Publica el array resultante en {{aggregated}} (o el nombre configurado) y en {{steps.n.items}}.",
    },
    {
      key: "skipEmpty", label: "Omitir valores vacíos", type: "toggle",
      description: "Si está activo, no agrega null, undefined ni cadenas vacías.",
    },
  ],

  if_else: [
    {
      key: "left", label: "Valor a evaluar", type: "text",
      placeholder: "{{http.status}}",
      description: "Usa {{...}} para leer el contexto (ej. {{http.status}}, {{last.ok}}, {{item.active}}).",
    },
    {
      key: "operator", label: "Operador", type: "select",
      options: [
        { value: "==", label: "Igual (==)" },
        { value: "!=", label: "Distinto (!=)" },
        { value: ">", label: "Mayor que (>)" },
        { value: "<", label: "Menor que (<)" },
        { value: "contains", label: "Contiene" },
        { value: "exists", label: "Existe (no vacío)" },
        { value: "truthy", label: "Es verdadero" },
      ],
    },
    {
      key: "right", label: "Valor de comparación", type: "text",
      placeholder: "200",
      showWhen: { key: "operator", equals: ["==", "!=", ">", "<", "contains"] },
    },
    {
      key: "trueLabel", label: "Etiqueta rama True", type: "text",
      placeholder: "True",
    },
    {
      key: "falseLabel", label: "Etiqueta rama False", type: "text",
      placeholder: "False",
    },
  ],

  router: [
    {
      key: "mode", label: "Modo de evaluación", type: "select",
      options: [
        { value: "first_match", label: "Primera ruta que coincida (exclusivo)" },
        { value: "all_matching", label: "Todas las rutas que coincidan (paralelo)" },
      ],
      description: "Si ninguna regla coincide, se sigue la ruta marcada como Default.",
    },
    {
      key: "defaultLabel", label: "Etiqueta ruta Default", type: "text",
      placeholder: "Default",
    },
  ],

  merge: [
    {
      key: "strategy", label: "Estrategia de unión", type: "select",
      options: [
        { value: "first", label: "Primera ruta (orden determinista)" },
        { value: "last", label: "Última ruta (orden determinista)" },
        { value: "combine", label: "Combinar salidas en {{last.items}}" },
      ],
      description: "Espera a que todas las rutas activas lleguen (o se descarten) y continúa una sola vez. Publica detalles en {{merged}}.",
    },
  ],

  ai_decision: [
    { key: "prompt", label: "AI Prompt", type: "textarea", placeholder: "Analiza {{http.json}} y decide la acción para {{asset}} (iteración {{loop.index}}).", description: "Instrucción para el agente. Soporta {{...}} (trigger, http, steps, item, loop, aggregated)." },
  ],

  dexscreener_lookup: [
    { key: "pairAddress", label: "Pair Address", type: "text", placeholder: "Enter pair address…", description: "DexScreener pair to look up" },
    {
      key: "apiType", label: "API Endpoint", type: "select", description: "Which DexScreener API endpoint to call",
      options: [
        { value: "pairs", label: "Pairs — /dex/pairs/:chainId/:pairAddresses" },
        { value: "tokens", label: "Tokens — /dex/tokens/:tokenAddresses" },
        { value: "search", label: "Search — /dex/search/?q=:query" },
      ]
    },
  ],

  raydium_lookup: [
    { key: "poolId", label: "Pool ID (Raydium)", type: "text", placeholder: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", description: "ID del pool a consultar (se registra en los logs)." },
    { key: "mintA", label: "Mint A (opcional)", type: "text", placeholder: "So11111111111111111111111111111111111111112" },
    { key: "mintB", label: "Mint B (opcional)", type: "text", placeholder: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  ],

  clmm_position: [
    { key: "positionId", label: "Position ID", type: "text", placeholder: "ID de la posición CLMM", description: "Cuenta de la posición en Raydium CLMM." },
    {
      key: "metric", label: "Métrica", type: "select",
      options: [
        { value: "unclaimedUsd", label: "Fees/rewards sin reclamar (USD)" },
        { value: "usdValue", label: "Valor de la posición (USD)" },
      ]
    },
    {
      key: "condition", label: "Condición", type: "select",
      options: [
        { value: "above", label: "Por encima de" },
        { value: "below", label: "Por debajo de" },
      ]
    },
    { key: "value", label: "Umbral", type: "number", placeholder: "0" },
  ],

  harvest_rewards: [
    { key: "positionId", label: "Position ID", type: "text", placeholder: "ID de la posición CLMM", description: "El keeper detecta los fees/rewards y deja el enlace para firmar la cosecha." },
  ],
};

/* ── Swap provider cards ─────────────────────────────────────── */
const SWAP_PROVIDERS = [
  { id: "auto", label: "Automático", short: "A", accent: "#22D3EE", networks: "Según la red" },
  { id: "jupiter", label: "Jupiter", short: "J", accent: "#19FB9B", networks: "Mainnet" },
  { id: "raydium", label: "Raydium", short: "R", accent: "#7C5CFF", networks: "Mainnet + Devnet" },
] as const;

function swapProviderHint(provider: string, cluster: string): string {
  const mainnet = cluster === "mainnet-beta";
  if (provider === "jupiter") {
    return mainnet
      ? "Jupiter cotiza y ejecuta en mainnet. Ideal para pares con mucha liquidez."
      : "Jupiter solo opera en mainnet. En esta red el swap se simula para no romper el flujo.";
  }
  if (provider === "raydium") {
    return mainnet
      ? "Raydium cotiza y ejecuta en mainnet. Si el par no tiene ruta, el swap se marca como simulado."
      : "Raydium opera en devnet. Si no hay pool/ruta para el par, el swap se simula.";
  }
  return mainnet
    ? "Automático usa Jupiter en mainnet."
    : "Automático usa Raydium en devnet. Si no hay ruta/liquidez, el swap se simula.";
}

/* ── Component ───────────────────────────────────────────────── */
const NodeSettingsModal: React.FC<{
  node: FlowNode;
  onSave: (updatedNode: FlowNode) => void;
  onClose: () => void;
  onDelete?: (id: string) => void;
  vaultRequired?: boolean;
  vaultGlobalFunded?: boolean;
}> = ({ node, onSave, onClose, onDelete, vaultRequired = false, vaultGlobalFunded = false }) => {
  const vaultReady = useVaultReady();
  const { publicKey } = useWallet();
  const ownerWallet = publicKey?.toBase58() || "";
  const cluster = useCluster();

  const mergeParams = (nodeParams: any) => {
    const defaults = node.module.defaultParams || {};
    const incoming = nodeParams || {};

    let merged = { ...defaults, ...incoming };

    // Legacy cadence params are no longer editable: the global selector wins.
    delete merged.interval;
    delete merged.every;

    if (merged.fromAsset) {
      merged.asset = merged.fromAsset;
      delete merged.fromAsset;
    }

    if (merged.to === undefined || merged.to === null) {
      merged.to = "";
    }
    return merged;
  };

  const [params, setParams] = useState<Record<string, any>>(() =>
    mergeParams(node.params)
  );
  const [globalFrequency, setGlobalFrequency] = useState<ScheduleFrequency>(() =>
    getExecutionFrequency(),
  );
  const [globalMode, setGlobalMode] = useState<ExecutionMode>(() =>
    getExecutionMode(),
  );
  const [testingAlert, setTestingAlert] = useState(false);
  const [channelHealth, setChannelHealth] = useState<Record<string, unknown> | null>(null);
  const [emailProvider, setEmailProvider] = useState("resend");
  const [emailApiKey, setEmailApiKey] = useState("");
  const [emailFrom, setEmailFrom] = useState("");
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatus | null>(null);
  const [telegramToken, setTelegramToken] = useState("");
  const [savingTelegram, setSavingTelegram] = useState(false);
  const [savePhase, setSavePhase] = useState<"idle" | "saved">("idle");
  const saveCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [edgesState, setEdgesState] = useState<WorkflowEdge[]>(() => getFlowEdges());
  const [connectTargetId, setConnectTargetId] = useState<string>("");
  const [connectRouteId, setConnectRouteId] = useState<string>("default");

  const nodeId = String(params.nodeKey || "").trim();
  const providerDef = getAlertProvider(emailProvider);
  const isAlertNode = node.module.type === "send_alert";
  const availableAlertVariables = React.useMemo<AlertVariable[]>(() => {
    if (!isAlertNode) return ALERT_MESSAGE_VARIABLES;
    const nodes = getFlowNodes();
    const idx = nodes.findIndex((n) => n.id === node.id);
    const before = idx >= 0 ? nodes.slice(0, idx) : nodes;
    const trigger = before.find((n) => n.module.kind === "trigger");
    const hasPriceTrigger =
      trigger?.module.type === "price_monitor" ||
      trigger?.module.type === "dexscreener_pair" ||
      trigger?.module.type === "raydium_pool";
    const hasTxStep = before.some((n) => n.module.type === "send_transaction" || n.module.type === "swap");
    return ALERT_MESSAGE_VARIABLES.filter((v) => {
      if (v.group === "tx") return hasTxStep;
      if (v.group === "trigger") return hasPriceTrigger;
      return true; // general
    });
  }, [isAlertNode, node.id]);

  useEffect(() => {
    return () => {
      if (saveCloseTimer.current) clearTimeout(saveCloseTimer.current);
    };
  }, []);

  useEffect(() => {
    const unsubscribeFrequency = subscribeExecutionFrequency(setGlobalFrequency);
    const unsubscribeMode = subscribeExecutionMode(setGlobalMode);
    return () => {
      unsubscribeFrequency();
      unsubscribeMode();
    };
  }, []);

  useEffect(() => {
    const cleanParams = mergeParams(node.params);
    setParams(cleanParams);
  }, [node.id, JSON.stringify(node.params)]);

  useEffect(() => {
    if (!isAlertNode || nodeId) return;
    const key =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `alert-${Date.now()}`;
    setParams((prev) => ({ ...prev, nodeKey: key }));
  }, [isAlertNode, nodeId]);

  useEffect(() => {
    if (node.module.type !== "send_transaction" && node.module.type !== "swap") return;
    const current = String(params.vaultNodeKey || "").trim();
    if (current) return;
    const key =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${node.module.type}-${Date.now()}`;
    setParams((prev) => ({ ...prev, vaultNodeKey: key }));
  }, [node.module.type, node.id, params.vaultNodeKey]);

  useEffect(() => {
    if (!isAlertNode) return;
    setEmailProvider(isAlertProvider(params.provider) ? params.provider : "resend");
    setEmailFrom(String(params.fromEmail || ""));
  }, [isAlertNode, node.id, params.provider, params.fromEmail]);

  useEffect(() => {
    if (!isAlertNode || !ownerWallet || !nodeId) return;
    let active = true;
    setProviderStatus(null);
    fetch(`/api/alert-provider?ownerWallet=${encodeURIComponent(ownerWallet)}&nodeId=${encodeURIComponent(nodeId)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: ProviderStatus | null) => {
        if (!active || !data) return;
        setProviderStatus(data);
        if (data.configured) {
          setEmailProvider(isAlertProvider(data.provider) ? data.provider : "resend");
          setEmailFrom(data.fromEmail || "");
        }
      })
      .catch(() => { });
    return () => {
      active = false;
    };
  }, [isAlertNode, ownerWallet, nodeId]);

  useEffect(() => {
    if (!isAlertNode || !ownerWallet || !nodeId) return;
    let active = true;
    setTelegramStatus(null);
    fetch(`/api/alert-telegram?ownerWallet=${encodeURIComponent(ownerWallet)}&nodeId=${encodeURIComponent(nodeId)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: TelegramStatus | null) => {
        if (!active || !data) return;
        setTelegramStatus(data);
        if (data.chatId) {
          setParams((prev) => ({ ...prev, chatId: data.chatId }));
        }
      })
      .catch(() => { });
    return () => {
      active = false;
    };
  }, [isAlertNode, ownerWallet, nodeId]);

  useEffect(() => {
    if (!ownerWallet || !nodeId) {
      setChannelHealth(null);
      return;
    }
    let active = true;
    fetchAlertChannelHealth(ownerWallet, nodeId).then((health) => {
      if (active) setChannelHealth(health);
    });
    return () => {
      active = false;
    };
  }, [ownerWallet, nodeId]);

  const fields = MODULE_FIELDS[node.module.type] ?? [];
  const visibleFields = fields.filter((field) => {
    // En swap, origen/destino/monto viven en el panel de depósito unificado.
    if (node.module.type === "swap" && ["from", "to", "amount"].includes(field.key)) {
      return false;
    }
    if (!field.showWhen) return true;
    const current = params[field.showWhen.key];
    return Array.isArray(field.showWhen.equals)
      ? field.showWhen.equals.includes(current)
      : current === field.showWhen.equals;
  });

  const handleChange = (key: string, value: any) => {
    setParams((prev) => ({ ...prev, [key]: value }));
  };

  const allCanvasNodes = getFlowNodes();
  const outgoingEdges = edgesState.filter((edge) => edge.source === node.id);
  const routerRules: RouterRule[] = Array.isArray(params.routes)
    ? (params.routes as RouterRule[])
    : [];

  const routeOptionsForNode = React.useMemo(() => {
    if (node.module.type === "if_else") {
      return [
        { value: "true", label: String(params.trueLabel || "True"), isDefault: false },
        { value: "false", label: String(params.falseLabel || "False"), isDefault: false },
      ];
    }
    if (node.module.type === "router") {
      return [
        ...routerRules.map((r, idx) => ({
          value: r.id || `route-${idx + 1}`,
          label: r.label || r.id || `Ruta ${idx + 1}`,
          isDefault: false,
        })),
        {
          value: "default",
          label: String(params.defaultLabel || "Default"),
          isDefault: true,
        },
      ];
    }
    return [];
  }, [node.module.type, params.trueLabel, params.falseLabel, params.defaultLabel, routerRules]);

  useEffect(() => {
    if (routeOptionsForNode.length > 0 && !routeOptionsForNode.some((o) => o.value === connectRouteId)) {
      setConnectRouteId(routeOptionsForNode[0].value);
    }
  }, [routeOptionsForNode, connectRouteId]);

  const handleAddRouterRule = () => {
    const nextNum = routerRules.length + 1;
    const nextRule: RouterRule = {
      id: `route-${Date.now().toString(36)}-${nextNum}`,
      label: `Ruta ${nextNum}`,
      left: "{{http.status}}",
      operator: "==",
      right: "200",
    };
    handleChange("routes", [...routerRules, nextRule]);
  };

  const handleUpdateRouterRule = (idx: number, patch: Partial<RouterRule>) => {
    const next = routerRules.map((rule, i) => (i === idx ? { ...rule, ...patch } : rule));
    handleChange("routes", next);
  };

  const handleRemoveRouterRule = (idx: number) => {
    const removed = routerRules[idx];
    const next = routerRules.filter((_, i) => i !== idx);
    handleChange("routes", next);
    if (removed?.id) {
      const nextEdges = edgesState.map((edge) =>
        edge.source === node.id && edge.routeId === removed.id
          ? { ...edge, routeId: "default", label: String(params.defaultLabel || "Default"), isDefault: true }
          : edge,
      );
      setEdgesState(nextEdges);
      setFlowEdges(nextEdges);
    }
  };

  const handleConnectExistingNode = () => {
    if (!connectTargetId) return;
    if (wouldCreateCycle(edgesState, node.id, connectTargetId)) {
      toast.error("No se puede conectar: crearía un ciclo en el flujo.");
      return;
    }
    const alreadyExists = edgesState.some(
      (e) => e.source === node.id && e.target === connectTargetId,
    );
    if (alreadyExists) {
      toast.error("Ya existe una conexión hacia ese nodo.");
      return;
    }
    const selectedRoute = routeOptionsForNode.find((o) => o.value === connectRouteId);
    const newEdge: WorkflowEdge = {
      id: `e-${node.id}-${connectTargetId}-${Date.now().toString(36)}`,
      source: node.id,
      target: connectTargetId,
      routeId: selectedRoute ? selectedRoute.value : undefined,
      label: selectedRoute ? selectedRoute.label : undefined,
      isDefault: selectedRoute ? selectedRoute.isDefault : false,
      order: edgesState.length,
    };
    const nextEdges = [...edgesState, newEdge];
    setEdgesState(nextEdges);
    setFlowEdges(nextEdges);
    setConnectTargetId("");
    toast.success("Conexión agregada");
  };

  const handleEdgeRouteChange = (edgeId: string, nextRouteId: string) => {
    const opt = routeOptionsForNode.find((o) => o.value === nextRouteId);
    const nextEdges = edgesState.map((edge) =>
      edge.id === edgeId
        ? {
          ...edge,
          routeId: opt ? opt.value : nextRouteId,
          label: opt ? opt.label : nextRouteId,
          isDefault: Boolean(opt?.isDefault),
        }
        : edge,
    );
    setEdgesState(nextEdges);
    setFlowEdges(nextEdges);
  };

  const handleRemoveOutgoingEdge = (edgeId: string) => {
    const nextEdges = edgesState.filter((edge) => edge.id !== edgeId);
    setEdgesState(nextEdges);
    setFlowEdges(nextEdges);
  };

  const handleSaveProvider = async () => {
    if (!ownerWallet) {
      toast.error("Conecta tu wallet para guardar el proveedor de email.");
      return;
    }
    if (!nodeId) {
      toast.error("Guarda el nodo antes de configurar el proveedor de email.");
      return;
    }
    if (!isAlertProvider(emailProvider)) {
      toast.error("Selecciona un proveedor de email.");
      return;
    }
    if (!isValidAlertFrom(emailFrom)) {
      toast.error("Introduce un remitente válido.");
      return;
    }
    const key = emailApiKey.trim();
    const keepsExistingKey =
      providerStatus?.configured && emailProvider === providerStatus.provider;
    if (key.length < 8 && !keepsExistingKey) {
      toast.error("Introduce una API key válida para este proveedor.");
      return;
    }

    setSavingProvider(true);
    try {
      const response = await fetch("/api/alert-provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ownerWallet,
          nodeId,
          provider: emailProvider,
          apiKey: key,
          fromEmail: emailFrom.trim(),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudo guardar");
      setProviderStatus(data);
      setEmailApiKey("");
      setParams((prev) => ({
        ...prev,
        nodeKey: nodeId,
        provider: data.provider,
        fromEmail: data.fromEmail,
      }));
      setChannelHealth(await fetchAlertChannelHealth(ownerWallet, nodeId));
      toast.success(`${providerDef.label} guardado en este nodo. La alerta ya puede usar Email.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar el proveedor.");
    } finally {
      setSavingProvider(false);
    }
  };

  const handleSaveTelegram = async () => {
    if (!ownerWallet) {
      toast.error("Conecta tu wallet para guardar Telegram en el nodo.");
      return;
    }
    if (!nodeId) {
      toast.error("Guarda el nodo antes de configurar Telegram.");
      return;
    }
    const chatId = String(params.chatId || "").trim();
    if (!chatId || !/^@?[A-Za-z0-9_-]+$/.test(chatId)) {
      toast.error("Introduce un Chat ID válido.");
      return;
    }
    const token = telegramToken.trim();
    if (token.length < 10 && !telegramStatus?.configured) {
      toast.error("Introduce el token del bot de Telegram.");
      return;
    }

    setSavingTelegram(true);
    try {
      const response = await fetch("/api/alert-telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerWallet, nodeId, botToken: token, chatId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudo guardar");
      setTelegramStatus(data);
      setTelegramToken("");
      setParams((prev) => ({ ...prev, nodeKey: nodeId, chatId: data.chatId }));
      setChannelHealth(await fetchAlertChannelHealth(ownerWallet, nodeId));
      toast.success("Telegram guardado en este nodo. La alerta ya puede usar Telegram.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar Telegram.");
    } finally {
      setSavingTelegram(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (savePhase === "saved") return;
    const finalParams = mergeParams(params);
    if (isAlertNode) {
      finalParams.nodeKey = nodeId || finalParams.nodeKey;
      finalParams.provider = isAlertProvider(emailProvider) ? emailProvider : "resend";
      finalParams.fromEmail = emailFrom.trim();
      if (params.channel === "telegram") {
        finalParams.title = "";
      }
    }

    // Keep the dialog open just long enough to acknowledge the save, then let
    // the canvas close it and pulse the edited node.
    setSavePhase("saved");
    toast.warning(`Cambios guardados en ${node.module.name}`, {
      description: "Actualiza el workflow on-chain para que el cron los aplique.",
    });
    addPendingPublishNotice(getScenarioName());
    saveCloseTimer.current = setTimeout(() => {
      saveCloseTimer.current = null;
      onSave({ ...node, params: finalParams });
    }, 780);
  };

  const handleTestAlert = async () => {
    if (params.channel === "email" && !isValidAlertEmail(params.email)) {
      toast.error("Introduce un email válido en el nodo.");
      return;
    }
    if (params.channel === "telegram" && !String(params.chatId || "").trim()) {
      toast.error("Introduce el Chat ID de Telegram en el nodo.");
      return;
    }
    setTestingAlert(true);
    try {
      const result = await sendAlert({
        channel: params.channel,
        title: params.channel === "telegram" ? undefined : params.title || "Prueba de alerta",
        message:
          params.message ||
          "Esta es una alerta de prueba enviada desde Solana Workflow.",
        email: params.email,
        chatId: params.chatId,
        webhookUrl: params.webhookUrl,
        phone: params.phone,
        ownerWallet,
        nodeId,
      });
      if (result.ok) {
        toast.success(result.message);
      } else {
        toast.error(result.message);
      }
    } finally {
      setTestingAlert(false);
    }
  };

  const Icon = node.module.icon;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-2 backdrop-blur-sm sm:items-center sm:p-4"
    >
      <div
        className="relative flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-2xl sm:max-h-[85vh]"
        onClick={(e) => e.stopPropagation()}
        style={{ animation: "fadeIn 0.2s ease-out" }}
        role="dialog"
        aria-modal="true"
        aria-label={`Configurar ${node.module.name}`}
      >
        <div className="flex items-center gap-3 border-b border-border/40 p-4 sm:p-5">
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center text-white shrink-0 shadow-md"
            style={{ backgroundColor: node.module.color }}
          >
            <Icon className="h-5 w-5" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-semibold text-foreground truncate">
              {node.module.name}
            </h2>
            {node.module.description && (
              <p className="text-xs text-muted-foreground">{node.module.description}</p>
            )}
          </div>
          <button
            onClick={onClose}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted"
            aria-label="Cerrar"
          >
            <X className="h-5 w-5 text-muted-foreground" />
          </button>
        </div>

        {vaultRequired && (
          <div className="mx-4 mt-3 flex items-start gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-900 shadow-sm dark:border-amber-500/30 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-amber-900 dark:text-amber-100">
                {vaultReady
                  ? "Configura la bóveda del nodo"
                  : "Publica el workflow antes de configurar la bóveda del nodo"}
              </p>
              <p className="mt-0.5">
                {vaultReady
                  ? "Este nodo usa su propia bóveda al ejecutar on-chain. Créala y ajusta los límites en la sección de abajo. La simulación del canvas no usa esos fondos."
                  : "Publica el workflow on-chain para fijar su identificador; así la bóveda del nodo no quedará inaccesible. Después ajusta los límites en la sección de abajo."}
                {vaultReady && vaultGlobalFunded && (
                  <> Si ya tienes fondos en la bóveda global, activa «Usar bóveda global» en este nodo para usarlos.</>
                )}
              </p>
              <button
                type="button"
                onClick={() => {
                  if (!vaultReady) {
                    onClose();
                    window.setTimeout(() => window.dispatchEvent(new Event("publish-workflow")), 80);
                    return;
                  }
                  document.getElementById("node-vault-section")?.scrollIntoView({
                    behavior: "smooth",
                    block: "center",
                  });
                }}
                className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-600/50 px-3 py-1.5 font-medium text-amber-900 transition-colors hover:bg-amber-500/15 dark:border-amber-400/50 dark:text-amber-100 dark:hover:bg-amber-400/10"
              >
                <Landmark className="h-3.5 w-3.5" />
                {vaultReady ? "Ir a la bóveda del nodo" : "Publicar on-chain"}
              </button>
            </div>
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:p-5"
        >
          <section className="mb-4 rounded-xl border border-sky-500/25 bg-sky-500/5 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Ejecución global
            </p>
            <p className="mt-1 text-xs text-foreground">
              Frecuencia: <span className="font-medium">{scheduleLabel(globalFrequency)}</span>
              {" · "}Modo: <span className="font-medium">{executionModeLabel(globalMode)}</span>
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Se aplica a todos los nodos. Cámbialo en el modal de ejecución de la barra inferior;
              los disparadores ya no tienen un intervalo propio.
            </p>
          </section>

          {visibleFields.length === 0 ? (
            <div className="text-sm text-muted-foreground text-center py-8">
              Este nodo no tiene parámetros propios: usa la frecuencia y el modo globales.
            </div>
          ) : (
            <div className="space-y-5">
              {visibleFields.map((field) => (
                <div key={field.key}>
                  <label
                    htmlFor={`field-${field.key}`}
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    {field.label}
                  </label>
                  {field.description && (
                    <p className="text-xs text-muted-foreground mb-2">{field.description}</p>
                  )}

                  {field.type === "select" ? (
                    <select
                      id={`field-${field.key}`}
                      value={params[field.key] ?? ""}
                      onChange={(e) => handleChange(field.key, e.target.value)}
                      className="w-full rounded-lg border border-border/40 bg-muted/50 px-3 py-3 text-base text-foreground transition-all focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                    >
                      {field.options?.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : field.type === "textarea" && isAlertNode && field.key === "message" ? (
                    <AlertMessageEditor
                      id={`field-${field.key}`}
                      value={String(params[field.key] ?? "")}
                      onChange={(next) => handleChange(field.key, next)}
                      placeholder={field.placeholder}
                      availableVariables={availableAlertVariables}
                    />
                  ) : field.type === "textarea" ? (
                    <textarea
                      id={`field-${field.key}`}
                      value={
                        field.json && typeof params[field.key] === "object"
                          ? JSON.stringify(params[field.key], null, 2)
                          : params[field.key] ?? ""
                      }
                      onChange={(e) => {
                        if (!field.json) {
                          handleChange(field.key, e.target.value);
                          return;
                        }
                        try {
                          const parsed = JSON.parse(e.target.value);
                          handleChange(field.key, parsed);
                        } catch {
                          handleChange(field.key, e.target.value);
                        }
                      }}
                      placeholder={field.placeholder}
                      rows={3}
                      className="w-full resize-none rounded-lg border border-border/40 bg-muted/50 px-3 py-3 font-mono text-base text-foreground transition-all focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                    />
                  ) : field.type === "toggle" ? (
                    <button
                      type="button"
                      id={`field-${field.key}`}
                      onClick={() => handleChange(field.key, !params[field.key])}
                      className={`relative h-6 w-11 rounded-full transition-colors after:absolute after:-inset-2 after:content-[''] ${params[field.key] ? "bg-primary" : "bg-muted"
                        }`}
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${params[field.key] ? "translate-x-5" : "translate-x-0"
                          }`}
                      />
                    </button>
                  ) : (
                    <input
                      id={`field-${field.key}`}
                      type={field.type}
                      value={params[field.key] ?? ""}
                      onChange={(e) =>
                        handleChange(
                          field.key,
                          field.type === "number" ? Number(e.target.value) : e.target.value
                        )
                      }
                      placeholder={field.placeholder}
                      step={field.type === "number" ? "any" : undefined}
                      className="w-full rounded-lg border border-border/40 bg-muted/50 px-3 py-3 text-base text-foreground transition-all focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                    />
                  )}
                </div>
              ))}
            </div>
          )}

          {node.module.type === "price_monitor" && (
            <p className="mt-3 rounded-lg border border-border/40 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              {params.condition === "change_pct"
                ? `Se activa si ${params.asset || "el token"} cambia ${params.value ?? 0}% o más en 24h, en cualquier dirección.`
                : params.condition === "price"
                  ? `Se activa en cada comprobación y reporta el precio actual de ${params.asset || "el token"}.`
                  : `Se activa si ${params.asset || "el token"} está ${params.condition === "above" ? "por encima" : "por debajo"} de $${params.value ?? 0}.`}
            </p>
          )}

          {(node.module.type === "condition" || node.module.type === "repeater" || node.module.type === "iterator" || node.module.type === "array_aggregator") && (
            <section className="mt-3 rounded-lg border border-border/40 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">Variables de control de flujo</p>
              <p className="mt-1">
                Dentro de Repeater/Iterator están disponibles {"{{loop.index}}"} (desde 0) y {"{{loop.count}}"} (total). En Iterator además tienes {"{{item}}"} y {"{{item.campo}}"}.
              </p>
              <p className="mt-1">
                Cada If guarda {"{{steps.n.conditionMet}}"}; con “saltar” pasa a la siguiente iteración. Array Aggregator publica el resultado en {"{{"}
                {node.module.type === "array_aggregator" ? (String(params.outputKey || "").trim() || "aggregated") : "aggregated"}
                {"}}"} y {"{{steps.n.items}}"}.
              </p>
            </section>
          )}

          {node.module.type === "router" && (
            <section className="mt-4 rounded-xl border border-sky-500/30 bg-sky-500/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-foreground">
                    Reglas de rutas
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    Cada regla define una condición sobre el contexto. Asigna las salidas abajo o desde el canvas.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleAddRouterRule}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-xs font-medium text-sky-600 transition-colors hover:bg-sky-500/20 dark:text-sky-300"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Regla
                </button>
              </div>

              <div className="mt-3 space-y-2.5">
                {routerRules.map((rule, idx) => (
                  <div key={rule.id || idx} className="rounded-lg border border-border/50 bg-background/70 p-2.5">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={rule.label ?? ""}
                        onChange={(e) => handleUpdateRouterRule(idx, { label: e.target.value })}
                        placeholder={`Ruta ${idx + 1}`}
                        className="min-w-0 flex-1 rounded-md border border-border/40 bg-muted/50 px-2.5 py-1.5 text-xs font-medium text-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveRouterRule(idx)}
                        className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        title="Eliminar regla"
                        aria-label="Eliminar regla"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <input
                        type="text"
                        value={String(rule.left ?? "")}
                        onChange={(e) => handleUpdateRouterRule(idx, { left: e.target.value })}
                        placeholder="{{http.status}}"
                        className="rounded-md border border-border/40 bg-muted/50 px-2.5 py-1.5 text-xs text-foreground"
                      />
                      <select
                        value={String(rule.operator || "==")}
                        onChange={(e) => handleUpdateRouterRule(idx, { operator: e.target.value })}
                        className="rounded-md border border-border/40 bg-muted/50 px-2 py-1.5 text-xs text-foreground"
                      >
                        <option value="==">Igual (==)</option>
                        <option value="!=">Distinto (!=)</option>
                        <option value=">">Mayor (&gt;)</option>
                        <option value="<">Menor (&lt;)</option>
                        <option value="contains">Contiene</option>
                        <option value="exists">Existe</option>
                        <option value="truthy">Verdadero</option>
                      </select>
                      {!["exists", "truthy"].includes(String(rule.operator || "==")) && (
                        <input
                          type="text"
                          value={String(rule.right ?? "")}
                          onChange={(e) => handleUpdateRouterRule(idx, { right: e.target.value })}
                          placeholder="200"
                          className="rounded-md border border-border/40 bg-muted/50 px-2.5 py-1.5 text-xs text-foreground"
                        />
                      )}
                    </div>
                  </div>
                ))}
                {routerRules.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    Sin reglas configuradas: siempre seguirá la ruta Default.
                  </p>
                )}
              </div>
            </section>
          )}

          {(node.module.type === "router" || node.module.type === "if_else" || node.module.type === "merge") && (
            <section className="mt-3 rounded-lg border border-border/40 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">Contexto de ramas y unión</p>
              <p className="mt-1">
                {node.module.type === "merge"
                  ? "Merge une rutas activas y publica {{merged.count}}, {{merged.selectedRoute}}, {{merged.branches}} y {{merged.items}}."
                  : "Cada rama hereda el contexto actual; con Merge puedes unir varias ramas antes de continuar."}
              </p>
            </section>
          )}

          {allCanvasNodes.length > 1 && (
            <section className="mt-4 rounded-xl border border-border/40 bg-muted/20 p-3">
              <div className="flex items-center gap-2">
                <Link2 className="h-3.5 w-3.5 text-muted-foreground" />
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Conexiones de salida
                </p>
              </div>
              {outgoingEdges.length > 0 ? (
                <div className="mt-2 space-y-2">
                  {outgoingEdges.map((edge) => {
                    const targetNode = allCanvasNodes.find((n) => n.id === edge.target);
                    return (
                      <div
                        key={edge.id}
                        className="flex flex-wrap items-center gap-2 rounded-lg border border-border/40 bg-background/60 px-2.5 py-2 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          → {targetNode ? targetNode.module.name : edge.target}
                        </span>
                        {routeOptionsForNode.length > 0 && (
                          <select
                            value={edge.isDefault ? "default" : (edge.routeId || routeOptionsForNode[0].value)}
                            onChange={(e) => handleEdgeRouteChange(edge.id, e.target.value)}
                            className="rounded-md border border-border/40 bg-muted/50 px-2 py-1 text-xs text-foreground"
                          >
                            {routeOptionsForNode.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        )}
                        <button
                          type="button"
                          onClick={() => handleRemoveOutgoingEdge(edge.id)}
                          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                          title="Quitar conexión"
                          aria-label="Quitar conexión"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Sin conexiones de salida. Añade una rama desde el canvas o conecta a un nodo existente abajo.
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <select
                  value={connectTargetId}
                  onChange={(e) => setConnectTargetId(e.target.value)}
                  className="min-w-[140px] flex-1 rounded-lg border border-border/40 bg-muted/50 px-2.5 py-2 text-xs text-foreground"
                >
                  <option value="">Conectar a nodo existente…</option>
                  {allCanvasNodes
                    .filter((candidate) => candidate.id !== node.id && candidate.module.kind !== "trigger")
                    .map((candidate, idx) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.module.name} (#{idx + 1})
                      </option>
                    ))}
                </select>
                {routeOptionsForNode.length > 0 && (
                  <select
                    value={connectRouteId}
                    onChange={(e) => setConnectRouteId(e.target.value)}
                    className="rounded-lg border border-border/40 bg-muted/50 px-2.5 py-2 text-xs text-foreground"
                  >
                    {routeOptionsForNode.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={handleConnectExistingNode}
                  disabled={!connectTargetId}
                  className="inline-flex items-center gap-1 rounded-lg bg-primary/15 px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/25 disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Conectar
                </button>
              </div>
            </section>
          )}

          {node.module.type === "swap" && (
            <section className="mt-5 rounded-xl border border-border/40 bg-muted/20 p-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Proveedor de swap
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    Elige con qué servicio opera este nodo. Se guarda en el nodo, así que puedes tener
                    distintos proveedores por workflow.
                  </p>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary">
                  {cluster === "mainnet-beta" ? "Mainnet" : cluster === "devnet" ? "Devnet" : "Testnet"}
                </span>
              </div>

              <div className="mt-3 grid grid-cols-3 gap-2">
                {SWAP_PROVIDERS.map((provider) => {
                  const selected = String(params.provider || "auto") === provider.id;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      onClick={() => handleChange("provider", provider.id)}
                      aria-pressed={selected}
                      className={`flex flex-col items-center gap-1 rounded-lg border-2 px-2 py-2.5 text-center transition-all ${
                        selected ? "bg-background shadow-sm" : "border-border/40 bg-background/40 hover:border-border"
                      }`}
                      style={selected ? { borderColor: provider.accent } : undefined}
                    >
                      <span
                        className="flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold text-black"
                        style={{ backgroundColor: provider.accent }}
                      >
                        {provider.short}
                      </span>
                      <span className="text-xs font-semibold text-foreground">{provider.label}</span>
                      <span className="text-[10px] leading-tight text-muted-foreground">{provider.networks}</span>
                    </button>
                  );
                })}
              </div>

              <p className="mt-2 rounded-lg border border-border/40 bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground">
                {swapProviderHint(String(params.provider || "auto"), cluster)}
              </p>
            </section>
          )}

          {node.module.type === "send_alert" && params.channel === "email" && (
            <section className="mt-5 space-y-3 rounded-xl border border-border/40 bg-muted/20 p-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Proveedor de email de este nodo
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    La API key se guarda cifrada y solo pertenece a esta alerta.
                  </p>
                </div>
                {providerStatus?.configured && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-1 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-3 w-3" />
                    Guardado
                  </span>
                )}
              </div>

              <div>
                <label htmlFor="alert-provider" className="mb-1.5 block text-xs font-medium text-foreground">
                  Servicio
                </label>
                <div className="relative w-full">
                  <select
                    id="alert-provider"
                    value={emailProvider}
                    onChange={(event) => setEmailProvider(event.target.value)}
                    className="w-full cursor-pointer appearance-none rounded-lg border border-border/40 bg-background/70 px-3 py-3 pr-10 text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                  >
                    {ALERT_PROVIDERS.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-muted-foreground" />
                </div>
                <a
                  href={providerDef.website}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                >
                  Visitar sitio oficial de {providerDef.label}
                  <ExternalLink className="h-3 w-3" />
                </a>
              </div>

              <div>
                <label htmlFor="alert-api-key" className="mb-1.5 block text-xs font-medium text-foreground">
                  {providerDef.keyLabel}
                </label>
                <input
                  id="alert-api-key"
                  type="password"
                  value={emailApiKey}
                  onChange={(event) => setEmailApiKey(event.target.value)}
                  placeholder={providerDef.keyPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-border/40 bg-background/70 px-3 py-3 font-mono text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {providerStatus?.configured
                    ? emailProvider === providerStatus.provider
                      ? "Ya hay una key guardada. Déjalo vacío para conservarla o introduce otra para reemplazarla."
                      : "Este proveedor necesita su propia key. Pégala antes de guardar."
                    : "Nunca se muestra ni se guarda en el navegador."}
                </p>
              </div>

              <div>
                <label htmlFor="alert-from-email" className="mb-1.5 block text-xs font-medium text-foreground">
                  Remitente
                </label>
                <input
                  id="alert-from-email"
                  type="text"
                  value={emailFrom}
                  onChange={(event) => setEmailFrom(event.target.value)}
                  placeholder="Solana Workflow <alerts@tu-dominio.com>"
                  className="w-full rounded-lg border border-border/40 bg-background/70 px-3 py-3 text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">{providerDef.fromHint}</p>
              </div>

              <button
                type="button"
                onClick={handleSaveProvider}
                disabled={savingProvider}
                className="flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-60"
              >
                {savingProvider && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {savingProvider ? "Guardando…" : "Guardar proveedor de email en este nodo"}
              </button>
            </section>
          )}

          {node.module.type === "send_alert" && params.channel === "telegram" && (
            <section className="mt-5 space-y-3 rounded-xl border border-border/40 bg-muted/20 p-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Bot de Telegram de este nodo
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    Necesitas un bot propio. Su token se guarda cifrado y solo pertenece a esta alerta.
                  </p>
                </div>
                {telegramStatus?.configured && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-1 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-3 w-3" />
                    Guardado
                  </span>
                )}
              </div>

              <a
                href="https://t.me/BotFather"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
              >
                Crear bot con BotFather
                <ExternalLink className="h-3 w-3" />
              </a>

              <div>
                <label htmlFor="alert-telegram-token" className="mb-1.5 block text-xs font-medium text-foreground">
                  Token del bot
                </label>
                <input
                  id="alert-telegram-token"
                  type="password"
                  value={telegramToken}
                  onChange={(event) => setTelegramToken(event.target.value)}
                  placeholder="123456789:AA..."
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-border/40 bg-background/70 px-3 py-3 font-mono text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {telegramStatus?.configured
                    ? "Ya hay un token guardado. Déjalo vacío para conservarlo o pega otro para reemplazarlo."
                    : "Nunca se muestra ni se guarda en el navegador."}
                </p>
              </div>

              <div>
                <label htmlFor="alert-telegram-chat" className="mb-1.5 block text-xs font-medium text-foreground">
                  Chat ID
                </label>
                <input
                  id="alert-telegram-chat"
                  type="text"
                  value={params.chatId || ""}
                  onChange={(event) => handleChange("chatId", event.target.value)}
                  placeholder="123456789 o @tu_canal"
                  className="w-full rounded-lg border border-border/40 bg-background/70 px-3 py-3 text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:py-2.5 sm:text-sm"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  Envía /start a tu bot y usa tu ID de usuario (por ejemplo desde @userinfobot), no el ID del bot. Para un canal usa @su_usuario.
                </p>
              </div>

              <button
                type="button"
                onClick={handleSaveTelegram}
                disabled={savingTelegram}
                className="flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-60"
              >
                {savingTelegram && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {savingTelegram ? "Guardando…" : "Guardar Telegram en este nodo"}
              </button>
            </section>
          )}

          {node.module.type === "swap" ? (
            <SwapVaultSetup
              nodeKey={String(params.vaultNodeKey || "").trim()}
              from={String(params.from || "USDC")}
              to={String(params.to || "SOL")}
              amount={params.amount}
              onSaved={(next) =>
                onSave({ ...node, params: mergeParams({ ...params, ...next }) })
              }
            />
          ) : node.module.type === "send_transaction" ? (
            <NodeVaultSection
              nodeType="send_transaction"
              nodeKey={String(params.vaultNodeKey || "").trim()}
              ownerWallet={ownerWallet}
              destination={String(params.to || "").trim()}
              transferAsset={String(params.asset || "USDC")}
              amountHint={params.amount}
              useGlobalVault={Boolean(params.useGlobalVault)}
              onUseGlobalVaultChange={(value) =>
                setParams((prev) => ({ ...prev, useGlobalVault: value }))
              }
            />
          ) : null}

          {node.module.type === "send_alert" && (
            <>
              {params.channel && params.channel !== "app" && channelHealth && (
                <div
                  className={`mt-4 rounded-lg border px-3 py-2 text-xs ${
                    Boolean(channelHealth[String(params.channel)])
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200"
                  }`}
                >
                  <p>
                    {Boolean(channelHealth[String(params.channel)])
                      ? `${alertChannelLabel(params.channel)} listo para enviar.`
                      : params.channel === "email"
                        ? "Configura el proveedor de email en este nodo antes de enviar alertas."
                        : `Configura ${alertChannelLabel(params.channel)} en este nodo antes de enviar alertas.`}
                  </p>
                </div>
              )}
              <button
                type="button"
                onClick={handleTestAlert}
                disabled={testingAlert}
                className="mt-5 flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-4 py-2 text-sm font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-60"
              >
                {testingAlert ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                {testingAlert ? "Enviando prueba…" : "Enviar alerta de prueba"}
              </button>
              <p className="mt-2 text-xs text-muted-foreground">
                La alerta de prueba no ejecuta el trigger. Las variables como {"{{price}}"} se
                resuelven cuando ejecutas el workflow.
              </p>
            </>
          )}

          <div className="mt-6 grid grid-cols-2 gap-2 border-t border-border/30 pt-4 sm:flex sm:justify-end sm:gap-3">
            {onDelete && (
              <button
                type="button"
                onClick={() => onDelete(node.id)}
                className="col-span-2 flex min-h-11 items-center justify-center gap-2 rounded-lg bg-destructive/10 px-4 py-2 text-sm font-medium text-destructive transition-colors hover:bg-destructive/20 sm:col-auto sm:mr-auto"
                title="Eliminar nodo"
              >
                <Trash2 className="h-4 w-4" />
                <span>Eliminar</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 rounded-lg bg-muted/50 px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted"
            >
              Cancelar
            </button>
            <button
              type="submit"
              className="min-h-11 rounded-lg bg-gradient-purple-cyan px-5 py-2 text-sm font-medium text-white shadow-md transition-opacity hover:opacity-90"
            >
              Guardar
            </button>
          </div>
        </form>

        {savePhase === "saved" && (
          <div
            className="absolute inset-0 z-30 flex animate-fade-in flex-col items-center justify-center gap-2 bg-card/95 px-6 text-center backdrop-blur-sm"
            role="status"
            aria-live="polite"
          >
            <div className="relative mb-1 flex h-16 w-16 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/20" />
              <span
                className="relative flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg"
                style={{ animation: "savePop 0.45s cubic-bezier(0.34, 1.56, 0.64, 1)" }}
              >
                <CheckCircle2 className="h-8 w-8" />
              </span>
            </div>
            <p className="text-base font-semibold text-foreground">Cambios guardados</p>
            <p className="text-xs text-muted-foreground">
              {node.module.name} · actualizando el workflow…
            </p>
            <div className="mt-2 h-1 w-32 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-gradient-purple-cyan"
                style={{ animation: "saveProgress 0.78s linear forwards" }}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default NodeSettingsModal;
