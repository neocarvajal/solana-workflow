import React, { useState, useRef, useCallback, useEffect } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import NodeSettingsModal from "./NodeSettingsModal";
import { Plus, Sparkles, Search, Zap, Wrench, X, ZoomIn, ZoomOut, Link2 } from "lucide-react";
import { toast } from "sonner";
import DraggableNode from "./DraggableNode";
import type { FlowNode, ModuleDef, WorkflowEdge } from "@/lib/workflow";
import { STEP_MODULES, ALL_MODULES } from "@/lib/workflow";
import { isBranchedGraph, wouldCreateCycle } from "@/lib/graphFlow";
import {
  getFlowNodes, setFlowNodes, subscribeNodes,
  getFlowEdges, setFlowEdges, setFlowGraph, subscribeEdges,
  getCanvasScale, setCanvasScale, subscribeScale,
  subscribeRunningNode, subscribeAnimatingLine, subscribeAnimatingEdge,
  subscribeErrorNode, getErrorNodeId, setErrorNodeId,
  subscribeSavedNode, getSavedNodeId, flashSavedNode,
  getExecutionMode, subscribeExecutionMode,
  getWorkflowId, subscribeWorkflowId,
} from "@/lib/workflowStore";
import { isFinancialExecutionMode } from "@/lib/schedule";
import { getVaultRequirement, type VaultRequirement } from "@/lib/vault";

const NODE_RADIUS = 48;

const DraggableCanvas: React.FC = () => {
  const { publicKey } = useWallet();
  const [nodes, setNodes] = useState<FlowNode[]>(getFlowNodes());
  const [edges, setEdges] = useState<WorkflowEdge[]>(getFlowEdges());
  const [settingsNode, setSettingsNode] = useState<FlowNode | null>(null);

  const openSettings = (node: FlowNode) => {
    setSettingsNode(node);
  };

  const closeSettings = () => {
    setSettingsNode(null);
  };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [insertContext, setInsertContext] = useState<{
    kind: "root" | "append" | "edge";
    sourceId?: string;
    edgeId?: string;
    routeId?: string;
    label?: string;
    isDefault?: boolean;
    yOffset?: number;
  }>({ kind: "root" });
  const [connectingFrom, setConnectingFrom] = useState<{
    sourceId: string;
    routeId?: string;
    label?: string;
    isDefault?: boolean;
  } | null>(null);
  const [search, setSearch] = useState("");
  const [pickerCategory, setPickerCategory] = useState<"all" | "ai" | "triggers" | "actions" | "flow">("all");
  const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
  const [errorNodeId, setErrorNodeIdState] = useState<string | null>(getErrorNodeId());
  const [savedNodeId, setSavedNodeIdState] = useState<string | null>(getSavedNodeId());
  const [animatingLineIndex, setAnimatingLineIndex] = useState<number>(-1);
  const [animatingEdgeId, setAnimatingEdgeId] = useState<string | null>(null);
  const [executionMode, setExecutionMode] = useState(getExecutionMode);
  const [vaultRequirements, setVaultRequirements] = useState<Record<string, VaultRequirement>>({});

  /* Canvas pan, wheel zoom & pinch zoom */
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [scale, setScale] = useState(getCanvasScale());
  const containerRef = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const panStart = useRef({ x: 0, y: 0 });
  const pinchStart = useRef<{
    distance: number;
    scale: number;
    offset: { x: number; y: number };
    center: { x: number; y: number };
  } | null>(null);
  const offsetRef = useRef(offset);
  const scaleRef = useRef(scale);

  /* Sync with store */
  useEffect(() => {
    const unsubNodes = subscribeNodes((n) => setNodes([...n]));
    const unsubEdges = subscribeEdges((e) => setEdges([...e]));
    const unsubScale = subscribeScale((s) => setScale(s));
    const unsubRunning = subscribeRunningNode((id) => setRunningNodeId(id));
    const unsubError = subscribeErrorNode((id) => setErrorNodeIdState(id));
    const unsubSaved = subscribeSavedNode((id) => setSavedNodeIdState(id));
    const unsubAnimating = subscribeAnimatingLine((idx) => setAnimatingLineIndex(idx));
    const unsubAnimatingEdge = subscribeAnimatingEdge((id) => setAnimatingEdgeId(id));
    const unsubExecutionMode = subscribeExecutionMode(setExecutionMode);
    return () => {
      unsubNodes();
      unsubEdges();
      unsubScale();
      unsubRunning();
      unsubError();
      unsubSaved();
      unsubAnimating();
      unsubAnimatingEdge();
      unsubExecutionMode();
    };
  }, []);

  useEffect(() => {
    if (!connectingFrom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConnectingFrom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connectingFrom]);

  const vaultSignature = React.useMemo(
    () =>
      nodes
        .filter((n) => n.module.type === "send_transaction" || n.module.type === "swap")
        .map(
          (n) =>
            `${n.id}|${String(n.params.vaultNodeKey || "")}|${n.params.useGlobalVault ? "1" : "0"}`,
        )
        .join(","),
    [nodes],
  );

  useEffect(() => {
    let cancelled = false;
    const checkVault = async () => {
      const workflowId = getWorkflowId();
      if (!publicKey || !workflowId) {
        setVaultRequirements({});
        return;
      }
      const financialNodes = getFlowNodes().filter(
        (n) => n.module.type === "send_transaction" || n.module.type === "swap",
      );
      const entries = await Promise.all(
        financialNodes.map(async (n) => {
          try {
            const requirement = await getVaultRequirement(
              publicKey,
              workflowId,
              String(n.params.vaultNodeKey || ""),
              n.params.useGlobalVault === true,
            );
            return [n.id, requirement] as const;
          } catch {
            return null;
          }
        }),
      );
      if (!cancelled) {
        setVaultRequirements(
          Object.fromEntries(entries.filter((e): e is readonly [string, VaultRequirement] => Boolean(e))),
        );
      }
    };
    void checkVault();
    const unsubWorkflowId = subscribeWorkflowId(() => void checkVault());
    const onVaultUpdated = () => void checkVault();
    window.addEventListener("vault-updated", onVaultUpdated);
    return () => {
      cancelled = true;
      unsubWorkflowId();
      window.removeEventListener("vault-updated", onVaultUpdated);
    };
  }, [publicKey, vaultSignature]);

  useEffect(() => { offsetRef.current = offset; }, [offset]);
  useEffect(() => { scaleRef.current = scale; }, [scale]);

  const clampScale = (value: number) => Math.min(2, Math.max(0.3, value));

  const applyOffset = useCallback((next: { x: number; y: number }) => {
    offsetRef.current = next;
    setOffset(next);
  }, []);

  /* Zoom keeps the point under the finger/cursor fixed. */
  const zoomAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      nextScaleRaw: number,
      baseScale: number,
      baseOffset: { x: number; y: number }
    ) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || baseScale <= 0) return;

      const nextScale = clampScale(nextScaleRaw);
      const cx = clientX - rect.left;
      const cy = clientY - rect.top;
      const ratio = nextScale / baseScale;

      applyOffset({
        x: cx - (cx - baseOffset.x) * ratio,
        y: cy - (cy - baseOffset.y) * ratio,
      });
      setCanvasScale(nextScale);
    },
    [applyOffset]
  );

  /* Wheel needs a non-passive native listener to prevent page scroll. */
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const baseScale = scaleRef.current;
      const factor = event.deltaY > 0 ? 0.9 : 1.1;
      zoomAtPoint(
        event.clientX,
        event.clientY,
        baseScale * factor,
        baseScale,
        offsetRef.current
      );
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [zoomAtPoint]);

  const onCanvasPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const target = event.target as HTMLElement;
    if (target.closest("[data-node]") || target.closest("button") || target.closest("input")) {
      return;
    }

    const el = event.currentTarget;
    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.current.size === 1) {
      pinchStart.current = null;
      panStart.current = {
        x: event.clientX - offsetRef.current.x,
        y: event.clientY - offsetRef.current.y,
      };
    } else if (pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      pinchStart.current = {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        scale: scaleRef.current,
        offset: { ...offsetRef.current },
        center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
    }
  };

  const onCanvasPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.current.size >= 2 && pinchStart.current) {
      const [a, b] = Array.from(pointers.current.values());
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const pinch = pinchStart.current;

      if (pinch.distance > 0) {
        zoomAtPoint(
          pinch.center.x,
          pinch.center.y,
          pinch.scale * (distance / pinch.distance),
          pinch.scale,
          pinch.offset
        );
      }
      return;
    }

    if (pointers.current.size === 1) {
      applyOffset({
        x: event.clientX - panStart.current.x,
        y: event.clientY - panStart.current.y,
      });
    }
  };

  const endCanvasPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }

    if (pointers.current.size < 2) pinchStart.current = null;

    if (pointers.current.size === 1) {
      const [remaining] = Array.from(pointers.current.values());
      panStart.current = {
        x: remaining.x - offsetRef.current.x,
        y: remaining.y - offsetRef.current.y,
      };
    }
  };

  /* ── Node drag ─────────────────────────────── */
  const onNodeDrag = useCallback(
    (id: string, x: number, y: number) => {
      const updated = getFlowNodes().map((n) =>
        n.id === id ? { ...n, x, y } : n
      );
      setFlowNodes(updated);
    },
    []
  );

  /* ── Next available branch metadata for Router / If-Else ── */
  const nextRouteMetaForNode = (sourceNode: FlowNode, currentEdges: WorkflowEdge[]) => {
    const out = currentEdges.filter((e) => e.source === sourceNode.id);
    if (sourceNode.module.type === "if_else") {
      const hasTrue = out.some((e) => e.routeId === "true" || !e.routeId);
      if (!hasTrue) {
        return { routeId: "true", label: String(sourceNode.params.trueLabel || "True"), isDefault: false, yOffset: -115 };
      }
      return { routeId: "false", label: String(sourceNode.params.falseLabel || "False"), isDefault: false, yOffset: 115 };
    }
    if (sourceNode.module.type === "router") {
      const rules = Array.isArray(sourceNode.params.routes) ? sourceNode.params.routes : [];
      const usedRouteIds = new Set(out.map((e) => e.routeId).filter(Boolean));
      const freeRule = rules.find((r: any) => r?.id && !usedRouteIds.has(r.id));
      const offsetSteps = [0, -120, 120, -230, 230];
      const yOffset = offsetSteps[out.length % offsetSteps.length] ?? out.length * 110;
      if (freeRule) {
        return { routeId: String(freeRule.id), label: String(freeRule.label || freeRule.id), isDefault: false, yOffset };
      }
      const hasDefault = out.some((e) => e.isDefault || e.routeId === "default");
      if (!hasDefault) {
        return { routeId: "default", label: String(sourceNode.params.defaultLabel || "Default"), isDefault: true, yOffset };
      }
      const firstRule = rules[0];
      return {
        routeId: firstRule ? String(firstRule.id) : "default",
        label: firstRule ? String(firstRule.label || firstRule.id) : String(sourceNode.params.defaultLabel || "Default"),
        isDefault: !firstRule,
        yOffset,
      };
    }
    return { routeId: undefined, label: undefined, isDefault: false, yOffset: 0 };
  };

  /* ── Node click / double-click → connect or settings ── */
  const onNodeDoubleClick = useCallback((node: FlowNode) => {
    if (connectingFrom) {
      if (connectingFrom.sourceId === node.id) {
        setConnectingFrom(null);
        return;
      }
      if (node.module.kind === "trigger") {
        toast.error("No puedes conectar una salida hacia el trigger inicial.");
        return;
      }
      const currentEdges = getFlowEdges();
      if (wouldCreateCycle(currentEdges, connectingFrom.sourceId, node.id)) {
        toast.error("Esa conexión crearía un ciclo en el flujo.");
        return;
      }
      if (currentEdges.some((e) => e.source === connectingFrom.sourceId && e.target === node.id)) {
        toast.error("Ya existe una conexión entre esos nodos.");
        setConnectingFrom(null);
        return;
      }
      const newEdge: WorkflowEdge = {
        id: `e-${connectingFrom.sourceId}-${node.id}-${Date.now().toString(36)}`,
        source: connectingFrom.sourceId,
        target: node.id,
        routeId: connectingFrom.routeId,
        label: connectingFrom.label,
        isDefault: connectingFrom.isDefault,
        order: currentEdges.length,
      };
      setFlowEdges([...currentEdges, newEdge]);
      setConnectingFrom(null);
      toast.success("Nodos conectados");
      return;
    }
    openSettings(node);
  }, [connectingFrom]);

  /* ── Delete node ───────────────────────────── */
  const onDeleteNode = useCallback((id: string) => {
    const currentNodes = getFlowNodes();
    const currentEdges = getFlowEdges();
    const inEdges = currentEdges.filter((e) => e.target === id);
    const outEdges = currentEdges.filter((e) => e.source === id);
    let nextEdges = currentEdges.filter((e) => e.source !== id && e.target !== id);

    // Si era un nodo de paso 1-a-1, reconecta entrada con salida preservando ruta.
    if (inEdges.length === 1 && outEdges.length === 1) {
      const eIn = inEdges[0];
      const eOut = outEdges[0];
      if (eIn.source !== eOut.target && !wouldCreateCycle(nextEdges, eIn.source, eOut.target)) {
        nextEdges = [
          ...nextEdges,
          {
            id: `e-${eIn.source}-${eOut.target}-${Date.now().toString(36)}`,
            source: eIn.source,
            target: eOut.target,
            routeId: eIn.routeId,
            label: eIn.label,
            isDefault: eIn.isDefault,
            order: eIn.order ?? nextEdges.length,
          },
        ];
      }
    }

    setFlowGraph(currentNodes.filter((n) => n.id !== id), nextEdges);
  }, []);

  /* ── Add node (from picker) ────────────────── */
  const openRootPicker = () => {
    setInsertContext({ kind: "root" });
    setSearch("");
    setPickerCategory("all");
    setPickerOpen(true);
  };

  const openPickerForEdge = (edge: WorkflowEdge) => {
    setInsertContext({ kind: "edge", edgeId: edge.id });
    setSearch("");
    setPickerCategory("actions");
    setPickerOpen(true);
  };

  const openPickerFromNode = (
    sourceId: string,
    branch?: { routeId?: string; label?: string; isDefault?: boolean; yOffset?: number },
  ) => {
    setInsertContext({
      kind: "append",
      sourceId,
      routeId: branch?.routeId,
      label: branch?.label,
      isDefault: branch?.isDefault,
      yOffset: branch?.yOffset ?? 0,
    });
    setSearch("");
    setPickerCategory("actions");
    setPickerOpen(true);
  };

  const addModule = (mod: ModuleDef) => {
    const current = getFlowNodes();
    const currentEdges = getFlowEdges();
    let x = 200;
    let y = 300;

    const newNodeParams = { ...mod.defaultParams };
    if (mod.type === "send_alert") {
      newNodeParams.nodeKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `alert-${Date.now()}`;
    }
    if (mod.type === "send_transaction") {
      const { getSettings } = require("@/lib/workflowStore");
      const settings = getSettings();
      if (settings?.recipientWallet) {
        newNodeParams.to = settings.recipientWallet;
      }
    }

    const newNodeId = `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    if (insertContext.kind === "edge" && insertContext.edgeId) {
      const targetEdge = currentEdges.find((e) => e.id === insertContext.edgeId);
      if (targetEdge) {
        const src = current.find((n) => n.id === targetEdge.source);
        const dst = current.find((n) => n.id === targetEdge.target);
        if (src && dst) {
          x = (src.x + dst.x) / 2;
          y = (src.y + dst.y) / 2;
        }
        const newNode: FlowNode = { id: newNodeId, module: mod, params: newNodeParams, x, y };
        const edgeIdx = currentEdges.findIndex((e) => e.id === targetEdge.id);
        const nextNodes = [...current];
        const dstIdx = nextNodes.findIndex((n) => n.id === targetEdge.target);
        if (dstIdx >= 0) nextNodes.splice(dstIdx, 0, newNode);
        else nextNodes.push(newNode);

        // Nudge target node right if too close on same horizontal line
        if (dst && Math.abs(dst.y - y) < 40 && dst.x - x < 160) {
          const shift = 220;
          for (let k = 0; k < nextNodes.length; k++) {
            if (nextNodes[k].id !== newNodeId && nextNodes[k].x >= dst.x) {
              nextNodes[k] = { ...nextNodes[k], x: nextNodes[k].x + shift };
            }
          }
          if (src) newNode.x = src.x + 220;
        }

        const firstHalf: WorkflowEdge = {
          id: `e-${targetEdge.source}-${newNodeId}-${Date.now().toString(36)}`,
          source: targetEdge.source,
          target: newNodeId,
          routeId: targetEdge.routeId,
          label: targetEdge.label,
          isDefault: targetEdge.isDefault,
          order: targetEdge.order,
        };
        const secondHalf: WorkflowEdge = {
          id: `e-${newNodeId}-${targetEdge.target}-${Date.now().toString(36)}`,
          source: newNodeId,
          target: targetEdge.target,
          order: edgeIdx + 1,
        };
        const nextEdges = [...currentEdges];
        nextEdges.splice(edgeIdx, 1, firstHalf, secondHalf);
        setFlowGraph(nextNodes, nextEdges);
        setPickerOpen(false);
        return;
      }
    }

    if (insertContext.kind === "append" && insertContext.sourceId) {
      const sourceNode = current.find((n) => n.id === insertContext.sourceId);
      if (sourceNode) {
        x = sourceNode.x + 220;
        y = sourceNode.y + (insertContext.yOffset ?? 0);
        const newNode: FlowNode = { id: newNodeId, module: mod, params: newNodeParams, x, y };
        const nextNodes = [...current, newNode];
        const newEdge: WorkflowEdge = {
          id: `e-${sourceNode.id}-${newNodeId}-${Date.now().toString(36)}`,
          source: sourceNode.id,
          target: newNodeId,
          routeId: insertContext.routeId,
          label: insertContext.label,
          isDefault: insertContext.isDefault,
          order: currentEdges.length,
        };
        setFlowGraph(nextNodes, [...currentEdges, newEdge]);
        setPickerOpen(false);
        return;
      }
    }

    // Root or fallback append
    if (current.length > 0) {
      const last = current[current.length - 1];
      x = last.x + 220;
      y = last.y;
    }
    const newNode: FlowNode = { id: newNodeId, module: mod, params: newNodeParams, x, y };
    const nextNodes = [...current, newNode];
    const nextEdges =
      current.length > 0
        ? [
          ...currentEdges,
          {
            id: `e-${current[current.length - 1].id}-${newNodeId}-${Date.now().toString(36)}`,
            source: current[current.length - 1].id,
            target: newNodeId,
            order: currentEdges.length,
          },
        ]
        : currentEdges;
    setFlowGraph(nextNodes, nextEdges);
    setPickerOpen(false);
  };

  const baseModules = nodes.length === 0 ? ALL_MODULES : STEP_MODULES;
  const FLOW_TYPES = new Set(["condition", "repeater", "iterator", "array_aggregator", "router", "if_else", "merge"]);
  const filtered = baseModules.filter((m) => {
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      m.name.toLowerCase().includes(q) ||
      (m.description || "").toLowerCase().includes(q) ||
      m.type.toLowerCase().includes(q);
    if (!matchesSearch) return false;
    if (pickerCategory === "all") return true;
    if (pickerCategory === "triggers") return m.kind === "trigger";
    if (pickerCategory === "flow") return FLOW_TYPES.has(m.type);
    if (pickerCategory === "actions") return m.kind === "step" && m.type !== "ai_decision";
    if (pickerCategory === "ai") return m.type === "ai_decision";
    return true;
  });

  const nodeMap = React.useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const branched = React.useMemo(
    () =>
      isBranchedGraph(
        nodes.map((n) => ({ id: n.id, kind: n.module.kind, type: n.module.type, params: n.params })),
        edges,
      ),
    [nodes, edges],
  );

  const edgeGeometry = (edge: WorkflowEdge) => {
    const src = nodeMap.get(edge.source);
    const dst = nodeMap.get(edge.target);
    if (!src || !dst) return null;
    const x1 = src.x + NODE_RADIUS;
    const y1 = src.y;
    const x2 = dst.x - NODE_RADIUS;
    const y2 = dst.y;
    let c1x: number;
    let c1y: number;
    let c2x: number;
    let c2y: number;
    if (x2 >= x1) {
      const dx = Math.max(48, (x2 - x1) * 0.5);
      c1x = x1 + dx;
      c1y = y1;
      c2x = x2 - dx;
      c2y = y2;
    } else {
      const lift = y1 <= y2 ? -80 : 80;
      c1x = x1 + 80;
      c1y = y1 + lift;
      c2x = x2 - 80;
      c2y = y2 + lift;
    }
    const d = `M ${x1} ${y1} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${x2} ${y2}`;
    const mx = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
    const my = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2;
    return { d, mx, my };
  };

  const edgeBadgeClass = (edge: WorkflowEdge) => {
    if (edge.routeId === "true") {
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
    }
    if (edge.routeId === "false") {
      return "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300";
    }
    if (edge.isDefault || edge.routeId === "default") {
      return "border-border bg-card/95 text-muted-foreground";
    }
    return "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300";
  };

  /* ── SVG connections ───────────────────────── */
  const renderConnections = () => {
    if (edges.length === 0) return null;
    return (
      <svg
        className="absolute inset-0 w-full h-full pointer-events-none"
        style={{ zIndex: 0, overflow: "visible" }}
      >
        {edges.map((edge, i) => {
          const geom = edgeGeometry(edge);
          if (!geom) return null;
          const isActive =
            animatingEdgeId === edge.id || (!branched && animatingLineIndex === i);
          return (
            <React.Fragment key={`conn-frag-${edge.id}`}>
              <path
                d={geom.d}
                fill="none"
                className={`dotted-connection ${isActive ? "active-path" : ""}`}
              />
              {isActive && (
                <circle r="6" fill="#14F195" style={{ filter: "drop-shadow(0 0 6px #14F195)" }}>
                  <animateMotion path={geom.d} dur="1.2s" repeatCount="indefinite" />
                </circle>
              )}
            </React.Fragment>
          );
        })}
      </svg>
    );
  };

  /* ── Edge pills, "+" buttons & branch outputs ─ */
  const renderAddButtons = () => {
    const controls: React.ReactNode[] = [];

    edges.forEach((edge) => {
      const geom = edgeGeometry(edge);
      if (!geom) return;
      const routeText = edge.label || (edge.isDefault ? "Default" : edge.routeId);
      controls.push(
        <div
          key={`edge-ctrl-${edge.id}`}
          className="group/edge flex items-center gap-1"
          style={{
            position: "absolute",
            left: geom.mx,
            top: geom.my,
            transform: "translate(-50%, -50%)",
            zIndex: 6,
          }}
        >
          {routeText && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold shadow-sm backdrop-blur-sm ${edgeBadgeClass(edge)}`}
            >
              {routeText}
            </span>
          )}
          <button
            type="button"
            className="add-between-btn"
            onClick={() => openPickerForEdge(edge)}
            title="Insertar paso en esta ruta"
            aria-label="Insertar paso en esta ruta"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-full border border-border/60 bg-background/90 text-muted-foreground opacity-0 shadow transition-opacity hover:border-destructive hover:text-destructive group-hover/edge:opacity-100 focus:opacity-100"
            onClick={() => setFlowEdges(getFlowEdges().filter((e) => e.id !== edge.id))}
            title="Desconectar ruta"
            aria-label="Desconectar ruta"
          >
            <X className="h-3 w-3" />
          </button>
        </div>,
      );
    });

    nodes.forEach((node) => {
      const outEdges = edges.filter((e) => e.source === node.id);

      if (node.module.type === "if_else") {
        const hasTrue = outEdges.some((e) => e.routeId === "true" || !e.routeId);
        const hasFalse = outEdges.some((e) => e.routeId === "false");
        if (!hasTrue) {
          controls.push(
            <button
              key={`branch-true-${node.id}`}
              type="button"
              className="flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 shadow-sm transition-colors hover:bg-emerald-500/25 dark:text-emerald-300"
              style={{ position: "absolute", left: node.x + NODE_RADIUS + 10, top: node.y - 36, zIndex: 5 }}
              onClick={() =>
                openPickerFromNode(node.id, {
                  routeId: "true",
                  label: String(node.params.trueLabel || "True"),
                  yOffset: -115,
                })
              }
              title="Añadir rama True"
            >
              <Plus className="h-3 w-3" />
              {String(node.params.trueLabel || "True")}
            </button>,
          );
        }
        if (!hasFalse) {
          controls.push(
            <button
              key={`branch-false-${node.id}`}
              type="button"
              className="flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-700 shadow-sm transition-colors hover:bg-rose-500/25 dark:text-rose-300"
              style={{ position: "absolute", left: node.x + NODE_RADIUS + 10, top: node.y + 8, zIndex: 5 }}
              onClick={() =>
                openPickerFromNode(node.id, {
                  routeId: "false",
                  label: String(node.params.falseLabel || "False"),
                  yOffset: 115,
                })
              }
              title="Añadir rama False"
            >
              <Plus className="h-3 w-3" />
              {String(node.params.falseLabel || "False")}
            </button>,
          );
        }
      } else if (node.module.type === "router") {
        const nextMeta = nextRouteMetaForNode(node, outEdges);
        controls.push(
          <button
            key={`branch-router-${node.id}`}
            type="button"
            className="flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-700 shadow-sm transition-colors hover:bg-sky-500/25 dark:text-sky-300"
            style={{ position: "absolute", left: node.x + NODE_RADIUS + 10, top: node.y - 24, zIndex: 5 }}
            onClick={() => openPickerFromNode(node.id, nextMeta)}
            title="Añadir rama desde el Router"
          >
            <Plus className="h-3.5 w-3.5" />
            Rama
          </button>,
        );
      } else if (outEdges.length === 0) {
        controls.push(
          <button
            key={`add-end-${node.id}`}
            type="button"
            className="add-end-btn"
            style={{
              position: "absolute",
              left: node.x + NODE_RADIUS + 10,
              top: node.y - 20,
              zIndex: 5,
            }}
            onClick={() => openPickerFromNode(node.id)}
            title="Añadir siguiente paso"
            aria-label="Añadir siguiente paso"
          >
            <Plus className="h-5 w-5" />
          </button>,
        );
      }

      if (nodes.length > 1) {
        controls.push(
          <button
            key={`link-node-${node.id}`}
            type="button"
            className={`flex h-7 w-7 items-center justify-center rounded-full border shadow-sm transition-colors ${
              connectingFrom?.sourceId === node.id
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border/60 bg-background/90 text-muted-foreground hover:border-primary hover:text-primary"
            }`}
            style={{
              position: "absolute",
              left: node.x + NODE_RADIUS + 12,
              top: node.y + (node.module.type === "if_else" ? 42 : 24),
              zIndex: 5,
            }}
            onClick={() => {
              if (connectingFrom?.sourceId === node.id) {
                setConnectingFrom(null);
                return;
              }
              const meta = nextRouteMetaForNode(node, edges);
              setConnectingFrom({
                sourceId: node.id,
                routeId: meta.routeId,
                label: meta.label,
                isDefault: meta.isDefault,
              });
            }}
            title="Conectar salida a otro nodo existente"
            aria-label={`Conectar salida de ${node.module.name}`}
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>,
        );
      }
    });

    return controls;
  };

  const vaultRequiredFor = (node: FlowNode) =>
    isFinancialExecutionMode(executionMode) &&
    (node.module.type === "send_transaction" || node.module.type === "swap") &&
    vaultRequirements[node.id]?.configured === false;

  const vaultGlobalFundedFor = (node: FlowNode) =>
    node.params.useGlobalVault !== true &&
    vaultRequirements[node.id]?.globalFunded === true;

  return (
    <div className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        ref={containerRef}
        className="w-full h-full grid-pattern cursor-grab active:cursor-grabbing touch-none select-none"
        onPointerDown={onCanvasPointerDown}
        onPointerMove={onCanvasPointerMove}
        onPointerUp={endCanvasPointer}
        onPointerCancel={endCanvasPointer}
      >
        <div
          className="relative w-full h-full"
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
            transformOrigin: "0 0",
          }}
        >
          {renderConnections()}
          {renderAddButtons()}

          {nodes.map((node, i) => (
            <DraggableNode
              key={node.id}
              node={node}
              isFirst={i === 0}
              index={i}
              scale={scale}
              isActive={runningNodeId === node.id && errorNodeId !== node.id}
              hasError={errorNodeId === node.id}
              justSaved={savedNodeId === node.id}
              vaultRequired={vaultRequiredFor(node)}
              vaultGlobalFunded={vaultGlobalFundedFor(node)}
              onDrag={onNodeDrag}
              onDoubleClick={onNodeDoubleClick}
              onSettings={openSettings}
            />
          ))}

          {nodes.length === 0 && (
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 flex flex-col items-center">
              <button
                type="button"
                onClick={openRootPicker}
                className="w-28 h-28 rounded-full bg-muted/60 border-2 border-dashed border-muted-foreground/40 flex items-center justify-center hover:border-primary hover:bg-muted transition-all animate-glow"
                aria-label="Añadir el primer módulo"
              >
                <Plus className="h-10 w-10 text-muted-foreground" />
              </button>
              <div className="mt-4 px-6 text-center text-muted-foreground text-sm">
                Toca para añadir tu primer módulo
              </div>
            </div>
          )}
        </div>
      </div>

      {connectingFrom && (
        <div className="absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-primary/40 bg-background/95 px-4 py-1.5 text-xs font-medium text-foreground shadow-lg backdrop-blur-sm">
          <span>
            Selecciona el nodo destino para{" "}
            <strong className="text-primary">
              {nodeMap.get(connectingFrom.sourceId)?.module.name || "este nodo"}
            </strong>
            {connectingFrom.label ? ` (${connectingFrom.label})` : ""}
          </span>
          <button
            type="button"
            onClick={() => setConnectingFrom(null)}
            className="rounded-full bg-muted px-2 py-0.5 text-[11px] hover:bg-muted/80"
          >
            Cancelar
          </button>
        </div>
      )}

      {/* Mobile zoom controls float at the bottom-right of the canvas so the
          bottom toolbar stays compact. */}
      <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-full border border-border/60 bg-background/90 p-1 shadow-lg backdrop-blur-sm lg:hidden">
        <button
          type="button"
          onClick={() => setCanvasScale(scale - 0.1)}
          className="flex h-9 w-9 items-center justify-center rounded-full text-foreground transition-colors hover:bg-muted"
          title="Alejar"
          aria-label="Alejar"
        >
          <ZoomOut className="h-4 w-4" />
        </button>
        <span className="w-10 text-center font-mono text-[11px]">{Math.round(scale * 100)}%</span>
        <button
          type="button"
          onClick={() => setCanvasScale(scale + 0.1)}
          className="flex h-9 w-9 items-center justify-center rounded-full text-foreground transition-colors hover:bg-muted"
          title="Acercar"
          aria-label="Acercar"
        >
          <ZoomIn className="h-4 w-4" />
        </button>
      </div>

      {settingsNode && (
        <NodeSettingsModal
          node={settingsNode}
          vaultRequired={vaultRequiredFor(settingsNode)}
          vaultGlobalFunded={vaultGlobalFundedFor(settingsNode)}
          onSave={(updatedNode) => {
            const list = getFlowNodes().map((n) => (n.id === updatedNode.id ? updatedNode : n));
            setFlowNodes(list);
            if (getErrorNodeId() === updatedNode.id) setErrorNodeId(null);
            flashSavedNode(updatedNode.id);
            closeSettings();
          }}
          onDelete={(id) => {
            onDeleteNode(id);
            if (getErrorNodeId() === id) setErrorNodeId(null);
            closeSettings();
          }}
          onClose={closeSettings}
        />
      )}

      {pickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-2 backdrop-blur-sm sm:items-center sm:p-4"
        >
          <div
            className="flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border/60 bg-card shadow-2xl sm:max-h-[80vh] sm:flex-row"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Añadir módulo"
          >
            <div className="hidden w-40 shrink-0 flex-col gap-1 border-r border-border/40 bg-muted/30 p-3 sm:flex md:w-48">
              <button
                type="button"
                onClick={() => setPickerCategory("all")}
                className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${pickerCategory === "all" ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"}`}
              >
                <span className="grid place-items-center w-5 h-5">▦</span>
                All modules
              </button>
              <button
                type="button"
                onClick={() => setPickerCategory("ai")}
                className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${pickerCategory === "ai" ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"}`}
              >
                <Sparkles className="h-4 w-4" /> AI modules
              </button>
              <button
                type="button"
                onClick={() => setPickerCategory("triggers")}
                disabled={nodes.length > 0}
                className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${pickerCategory === "triggers" ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"}`}
              >
                <Zap className="h-4 w-4" /> Triggers
              </button>
              <button
                type="button"
                onClick={() => setPickerCategory("actions")}
                className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${pickerCategory === "actions" ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"}`}
              >
                <Wrench className="h-4 w-4" /> Actions
              </button>
              <button
                type="button"
                onClick={() => setPickerCategory("flow")}
                className={`flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${pickerCategory === "flow" ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"}`}
              >
                <span className="grid h-4 w-4 place-items-center text-[13px]">⑂</span> Flow control
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center gap-2 border-b border-border/40 p-3">
                <div className="relative min-w-0 flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Buscar módulos..."
                    className="w-full rounded-lg border border-border/40 bg-muted/50 py-2.5 pl-9 pr-3 text-base focus:outline-none focus:ring-2 focus:ring-primary/50 sm:text-sm"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => { setPickerOpen(false); setSearch(""); }}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  aria-label="Cerrar"
                  title="Cerrar"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="flex gap-1 overflow-x-auto border-b border-border/40 p-2 sm:hidden">
                {([
                  { key: "all", label: "All" },
                  { key: "ai", label: "AI" },
                  { key: "triggers", label: "Triggers", disabled: nodes.length > 0 },
                  { key: "actions", label: "Actions" },
                  { key: "flow", label: "Flow" },
                ] as const).map((cat) => (
                  <button
                    key={cat.key}
                    type="button"
                    disabled={"disabled" in cat && cat.disabled}
                    onClick={() => setPickerCategory(cat.key)}
                    className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 ${
                      pickerCategory === cat.key ? "bg-primary/15 text-primary" : "bg-muted/60 text-muted-foreground hover:bg-muted"
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                <div className="px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {pickerCategory === "flow"
                    ? "Flow control"
                    : pickerCategory === "triggers"
                      ? "Triggers"
                      : pickerCategory === "ai"
                        ? "AI modules"
                        : nodes.length === 0 ? "All modules" : "Action modules"}
                </div>
                {filtered.map((mod) => {
                  const Icon = mod.icon;
                  return (
                    <button
                      key={mod.type}
                      onClick={() => addModule(mod)}
                      className="group flex w-full min-h-14 items-center gap-3 rounded-lg p-2.5 text-left transition-colors hover:bg-muted/60"
                    >
                      <div
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white shadow-md transition-shadow group-hover:shadow-lg"
                        style={{ backgroundColor: mod.color }}
                      >
                        <Icon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{mod.name}</div>
                        {mod.description && (
                          <div className="line-clamp-2 text-xs text-muted-foreground sm:truncate">
                            {mod.description}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default DraggableCanvas;
