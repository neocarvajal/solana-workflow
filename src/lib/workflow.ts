import {
  Activity, Bell, Braces, Clock, Combine, Droplets, Gift, GitBranch, Globe, LineChart,
  ListOrdered, Repeat2, Send, Sparkles, Webhook, ArrowLeftRight, type LucideIcon,
} from "lucide-react";

import {
  getSettings,
  getExecutionFrequency,
  setExecutionFrequency,
  getExecutionMode,
  setExecutionMode,
  getWorkflowId,
  setWorkflowId,
} from "@/lib/workflowStore";
import { scheduleToSeconds, type ExecutionMode } from "@/lib/schedule";

export type TriggerType =
  | "price_monitor" | "schedule" | "webhook" | "dexscreener_pair" | "raydium_pool";
export type StepType =
  | "send_transaction" | "send_alert" | "http_request"
  | "ai_decision" | "dexscreener_lookup" | "swap"
  | "raydium_lookup" | "clmm_position" | "harvest_rewards"
  | "condition" | "repeater" | "iterator" | "array_aggregator";

export interface Workflow {
  name: string;
  schedule?: string;
  scheduleSeconds?: number;
  executionMode?: ExecutionMode;
  workflowId?: string;
  trigger: { type: TriggerType; params: Record<string, any> };
  steps: { type: StepType; params: Record<string, any> }[];
}

export interface ModuleDef {
  type: TriggerType | StepType;
  kind: "trigger" | "step";
  name: string;
  description?: string;
  color: string;
  icon: LucideIcon;
  defaultParams: Record<string, any>;
}

export const TRIGGER_MODULES: ModuleDef[] = [
  {
    type: "price_monitor", kind: "trigger", name: "Price Monitor", description: "Vigila el precio de un token y dispara el flujo", color: "#14F195", icon: LineChart,
    defaultParams: { asset: "SOL", condition: "below", value: 80 }
  },
  {
    type: "dexscreener_pair", kind: "trigger", name: "DexScreener Pair", description: "Vigila un par de DEX en DexScreener", color: "#FF6B6B", icon: Activity,
    defaultParams: { pairAddress: "", metric: "price", condition: "above", value: 0 }
  },
  {
    type: "raydium_pool", kind: "trigger", name: "Raydium Pool", description: "Precio y liquidez de un pool de Raydium", color: "#00C2FF", icon: Droplets,
    defaultParams: { poolId: "", mintA: "", mintB: "", metric: "price", condition: "below", value: 0 }
  },
  {
    type: "schedule", kind: "trigger", name: "Schedule", description: "Ejecuta el flujo según la frecuencia global", color: "#FFB020", icon: Clock,
    defaultParams: {}
  },
  {
    type: "webhook", kind: "trigger", name: "Webhook In", description: "Punto de entrada HTTP para eventos externos", color: "#D85A6A", icon: Webhook,
    defaultParams: { path: "/incoming" }
  },
];

export const STEP_MODULES: ModuleDef[] = [
  {
    type: "send_transaction", kind: "step", name: "Wallet Transfer", description: "Envía SOL o tokens SPL desde la wallet", color: "#9945FF", icon: Send,
    defaultParams: { to: "", amount: 1, asset: "USDC", vaultNodeKey: "" }
  },
  {
    type: "send_alert", kind: "step", name: "Alert", description: "Notifica al usuario por tus canales", color: "#F59E0B", icon: Bell,
    defaultParams: {
      channel: "app",
      title: "Alerta de Solana Workflow",
      message: "¡Disparador activado!",
      email: "",
      chatId: "",
      webhookUrl: "",
      phone: "",
      provider: "resend",
      fromEmail: "",
      // Stable per-node key used to resolve the provider configuration stored
      // in Vault. It is not a secret and travels with the workflow JSON.
      nodeKey: "",
    }
  },
  {
    type: "swap", kind: "step", name: "Swap", description: "Intercambio de tokens con proveedor seleccionable", color: "#22D3EE", icon: ArrowLeftRight,
    defaultParams: {
      from: "USDC",
      to: "SOL",
      amount: 1,
      slippage: 1,
      provider: "auto",
      // Optional extra price gate (normally the Price Monitor trigger handles this).
      priceAsset: "",
      priceCondition: "",
      priceThreshold: "",
      vaultNodeKey: "",
    }
  },
  {
    type: "http_request", kind: "step", name: "HTTP Request", description: "Llama a una API externa", color: "#2196F3", icon: Globe,
    defaultParams: { method: "POST", url: "", body: {} }
  },
  {
    type: "condition", kind: "step", name: "If / Condition", description: "Evalúa el contexto y decide si el flujo continúa", color: "#F97316", icon: GitBranch,
    defaultParams: { left: "{{last.ok}}", operator: "truthy", right: "", onFail: "stop" }
  },
  {
    type: "repeater", kind: "step", name: "Repeater", description: "Repite los siguientes pasos N veces", color: "#6366F1", icon: Repeat2,
    defaultParams: { count: 3, blockSteps: 1 }
  },
  {
    type: "iterator", kind: "step", name: "Iterator", description: "Recorre un array del contexto elemento por elemento", color: "#8B5CF6", icon: ListOrdered,
    defaultParams: { source: "{{http.json.items}}", blockSteps: 0, maxItems: 50, onInvalidInput: "skip" }
  },
  {
    type: "array_aggregator", kind: "step", name: "Array Aggregator", description: "Acumula las salidas de cada iteración en un array", color: "#EC4899", icon: Combine,
    defaultParams: { value: "{{last}}", outputKey: "aggregated", skipEmpty: false }
  },
  {
    type: "ai_decision", kind: "step", name: "AI Agent", description: "Razonamiento del AI Agent con LLM", color: "#10A37F", icon: Sparkles,
    defaultParams: { prompt: "Analyze the data and decide next action." }
  },
  {
    type: "dexscreener_lookup", kind: "step", name: "DexScreener Lookup", description: "Consulta datos de un par de DEX", color: "#FF6B6B", icon: Braces,
    defaultParams: { pairAddress: "" }
  },
  {
    type: "raydium_lookup", kind: "step", name: "Raydium Pool Lookup", description: "Consulta precio y liquidez del pool", color: "#00C2FF", icon: Droplets,
    defaultParams: { poolId: "", mintA: "", mintB: "" }
  },
  {
    type: "clmm_position", kind: "step", name: "CLMM Position", description: "Monitorea una posición CLMM", color: "#8B5CF6", icon: Activity,
    defaultParams: { positionId: "", metric: "unclaimedUsd", condition: "above", value: 0 }
  },
  {
    type: "harvest_rewards", kind: "step", name: "Harvest Rewards", description: "Cosecha fees y rewards de CLMM", color: "#22C55E", icon: Gift,
    defaultParams: { positionId: "", action: "collect" }
  },
];

export const ALL_MODULES = [...TRIGGER_MODULES, ...STEP_MODULES];

export function moduleFor(type: string): ModuleDef | undefined {
  return ALL_MODULES.find((m) => m.type === type);
}

export interface FlowNode {
  id: string;
  module: ModuleDef;
  params: Record<string, any>;
  x: number;
  y: number;
}

const NODE_SPACING_X = 220;
const START_X = 200;
const START_Y = 300;

export function workflowToNodes(wf: Workflow): FlowNode[] {
  const nodes: FlowNode[] = [];
  let idx = 0;
  if (wf.schedule) {
    setExecutionFrequency(wf.schedule, { sync: false });
  }
  if (wf.executionMode) {
    setExecutionMode(wf.executionMode, { sync: false });
  }
  if (wf.workflowId) {
    setWorkflowId(wf.workflowId);
  }
  const settings = getSettings();
  const globalWallet = settings?.recipientWallet || "";

  const normalize = (module: ModuleDef, params: any, stepIndex = -1) => {
    const defaults = module.defaultParams || {};
    const allowedKeys = Object.keys(defaults);

    const cleanParams: any = { ...defaults };

    if (params) {
      allowedKeys.forEach(key => {
        if (params[key] !== undefined) {
          cleanParams[key] = params[key];
        }
      });
    }

    if (params?.fromAsset && !cleanParams.asset) {
      cleanParams.asset = params.fromAsset;
    }

    if (module.type === "send_transaction") {
      if (globalWallet) {
        cleanParams.to = globalWallet;
      } else {
        cleanParams.to = "";
      }
    }

    if (module.type === "send_alert" && stepIndex >= 0) {
      // Older workflows have no node key. Derive a stable one from the step
      // position so their config can be migrated without losing the node.
      const savedKey = typeof cleanParams.nodeKey === "string" ? cleanParams.nodeKey.trim() : "";
      cleanParams.nodeKey = savedKey || `alert-${stepIndex + 1}`;
    }

    if ((module.type === "send_transaction" || module.type === "swap") && stepIndex >= 0) {
      const savedKey = typeof cleanParams.vaultNodeKey === "string" ? cleanParams.vaultNodeKey.trim() : "";
      cleanParams.vaultNodeKey = savedKey || `${module.type}-${stepIndex + 1}`;
    }

    return cleanParams;
  };

  const t = moduleFor(wf.trigger.type);

  if (t) {
    const pos = wf.trigger.params?._pos;
    nodes.push({
      id: `n-${Date.now()}-trig`,
      module: t,
      params: normalize(t, wf.trigger.params),
      x: pos?.x ?? START_X + idx * NODE_SPACING_X,
      y: pos?.y ?? START_Y,
    });
    idx++;
  }
  wf.steps.forEach((s, i) => {
    const m = moduleFor(s.type);
    if (m) {
      const pos = s.params?._pos;
      nodes.push({
        id: `n-${Date.now()}-${i}`,
        module: m,
        params: normalize(m, s.params, i),
        x: pos?.x ?? START_X + idx * NODE_SPACING_X,
        y: pos?.y ?? START_Y,
      });
      idx++;
    }
  });
  return nodes;
}

/** Cadence is global now; legacy node-level values must not be published. */
function withoutLegacyCadence(params: Record<string, any>): Record<string, any> {
  const clean = { ...params };
  delete clean.interval;
  delete clean.every;
  return clean;
}

export function nodesToWorkflow(name: string, nodes: FlowNode[]): Workflow | null {
  if (nodes.length === 0) return null;
  const [first, ...rest] = nodes;
  if (first.module.kind !== "trigger") return null;
  const schedule = getExecutionFrequency();
  return {
    name,
    schedule,
    scheduleSeconds: scheduleToSeconds(schedule),
    executionMode: getExecutionMode(),
    workflowId: getWorkflowId(),
    trigger: {
      type: first.module.type as TriggerType,
      params: { ...withoutLegacyCadence(first.params), _pos: { x: first.x, y: first.y } },
    },
    steps: rest.map((n) => ({
      type: n.module.type as StepType,
      params: { ...withoutLegacyCadence(n.params), _pos: { x: n.x, y: n.y } },
    })),
  };
}

const KEY = "solflows_device_id";
export function getDeviceId(): string {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}
