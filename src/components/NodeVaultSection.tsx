import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { AlertTriangle, ExternalLink, Landmark, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useCluster } from "@/lib/network";
import { getWorkflowId } from "@/lib/workflowStore";
import { solscanUrl, shortAddr } from "@/lib/solana";
import { notifyTxSuccess } from "@/lib/tx-toast";
import { supabase } from "@/integrations/supabase/client";
import { Switch } from "@/components/ui/switch";
import {
  depositVaultSol,
  depositVaultSpl,
  fetchVaultSnapshot,
  initializeVaultPolicy,
  lamportsToSol,
  prepareVaultSwapAccounts,
  setVaultPaused,
  updateVaultPolicy,
  vaultScopeId,
  withdrawVaultSol,
  withdrawVaultSpl,
  type VaultPolicy,
  type VaultSnapshot,
  type VaultWallet,
} from "@/lib/vault";
import {
  assetToBaseUnits,
  baseUnitsToAmount,
  findVaultAssetByMint,
  isAssetSupportedOnCluster,
  VAULT_ASSETS,
  VAULT_ASSET_LIST,
  type VaultAssetSymbol,
} from "@/lib/vaultTokens";

type Props = {
  nodeType: "send_transaction" | "swap";
  nodeKey: string;
  ownerWallet: string;
  /** For transfer nodes: destination wallet from node params. */
  destination: string;
  /** For swap nodes: input asset symbol (from). */
  swapFromAsset?: string;
  /** For swap nodes: output asset symbol (to). */
  swapToAsset?: string;
  /** For transfer nodes: asset symbol. */
  transferAsset?: string;
  /** Amount hint for deposit/limits. */
  amountHint?: string | number;
  /** When true, this node uses the workflow's global vault instead of its own. */
  useGlobalVault?: boolean;
  onUseGlobalVaultChange?: (value: boolean) => void;
};

function fieldClass() {
  return "min-h-10 w-full rounded-lg border border-border/40 bg-background/70 px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50";
}

export default function NodeVaultSection({
  nodeType,
  nodeKey,
  ownerWallet,
  destination,
  swapFromAsset,
  swapToAsset,
  transferAsset,
  amountHint,
  useGlobalVault = false,
  onUseGlobalVaultChange,
}: Props) {
  const wallet = useWallet();
  const { publicKey } = wallet;
  const cluster = useCluster();
  const [snapshot, setSnapshot] = useState<VaultSnapshot | null>(null);
  const [globalSnapshot, setGlobalSnapshot] = useState<VaultSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [depositAmount, setDepositAmount] = useState(String(amountHint || (nodeType === "swap" ? "1" : "0.01")));
  const [selectedAsset, setSelectedAsset] = useState<VaultAssetSymbol>(
    nodeType === "swap"
      ? ((swapFromAsset?.toUpperCase() as VaultAssetSymbol) || "USDC")
      : (((transferAsset?.toUpperCase() as VaultAssetSymbol) || "USDC")),
  );
  const [maxPerRun, setMaxPerRun] = useState(String(amountHint || (nodeType === "swap" ? "1" : "0.01")));
  const [maxTotal, setMaxTotal] = useState(String((Number(amountHint || 1) * 10) || 10));
  const [intervalMinutes, setIntervalMinutes] = useState("15");

  const workflowId = getWorkflowId();
  const vaultNodeKey = useGlobalVault ? undefined : nodeKey;
  const scopedId = vaultScopeId(workflowId, vaultNodeKey);
  const policy: VaultPolicy | null = snapshot?.policyData || null;
  const policyAsset = policy ? findVaultAssetByMint(policy.assetMint) : null;
  const isSwap = nodeType === "swap";

  // For swap vaults destination is the owner's own wallet (funds return to owner for swap execution flow)
  // For transfer vaults destination is the node's configured recipient.
  const effectiveDestination = isSwap ? ownerWallet : destination.trim();
  const destinationLocked = isSwap;

  useEffect(() => {
    const sym = (isSwap ? swapFromAsset : transferAsset)?.toUpperCase() as VaultAssetSymbol;
    if (sym && VAULT_ASSETS[sym] && !policy) setSelectedAsset(sym);
  }, [isSwap, swapFromAsset, transferAsset, policy]);

  const refresh = useCallback(async () => {
    if (!publicKey || !workflowId || (!useGlobalVault && !nodeKey)) {
      setSnapshot(null);
      return;
    }
    setBusy("refresh");
    setError(null);
    try {
      const next = await fetchVaultSnapshot(publicKey, workflowId, undefined, vaultNodeKey);
      setSnapshot(next);
      setGlobalSnapshot(
        !useGlobalVault && !next.policyData
          ? await fetchVaultSnapshot(publicKey, workflowId).catch(() => null)
          : null,
      );
      if (next.policyData) {
        const pa = findVaultAssetByMint(next.policyData.assetMint);
        if (pa) {
          setSelectedAsset(pa.symbol);
          setMaxPerRun(baseUnitsToAmount(pa.symbol, next.policyData.maxPerRun));
          setMaxTotal(baseUnitsToAmount(pa.symbol, next.policyData.maxTotal));
        }
        setIntervalMinutes(String(Math.max(0, Math.round(Number(next.policyData.minIntervalSeconds) / 60))));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo leer la bóveda");
      setSnapshot(null);
    } finally {
      setBusy(null);
    }
  }, [publicKey, workflowId, nodeKey, useGlobalVault]);

  useEffect(() => { void refresh(); }, [refresh]);

  const requireWallet = (): VaultWallet => {
    if (!publicKey) throw new Error("Conecta tu wallet");
    return wallet as unknown as VaultWallet;
  };

  const ensureCompatible = () => {
    if (!policy) return;
    if (!effectiveDestination) throw new Error("Configura el destino antes de usar la bóveda.");
    if (policy.destination !== effectiveDestination) {
      throw new Error(
        "Esta bóveda ya existe pero su destino no coincide con este nodo. Usa otro nodo o cambia el destino para que coincida."
      );
    }
    const wantMint = VAULT_ASSETS[selectedAsset].mint;
    if (policy.assetMint !== wantMint) {
      throw new Error(
        `Esta bóveda ya existe para otro activo (${policyAsset?.symbol || "desconocido"}). Cada nodo necesita una bóveda con el mismo activo.`
      );
    }
  };

  const handleSavePolicy = async () => {
    if (!publicKey) return setError("Conecta tu wallet");
    if (!workflowId) return setError("Guarda/publica el workflow para obtener un ID");
    if (!useGlobalVault && !nodeKey) return setError("Falta la clave del nodo");
    if (!effectiveDestination) return setError(isSwap ? "Conecta tu wallet para definir el destino del swap." : "Indica el destino del transfer.");
    if (!isAssetSupportedOnCluster(selectedAsset, cluster)) return setError(`${selectedAsset} no está disponible en ${cluster}.`);

    let destPk: PublicKey;
    try { destPk = new PublicKey(effectiveDestination); } catch { return setError("Destino inválido"); }
    if (snapshot && destPk.equals(snapshot.vault)) return setError("El destino no puede ser la propia bóveda");

    // Compatibility check before reusing existing policy
    if (policy) {
      try { ensureCompatible(); } catch (e) { return setError(e instanceof Error ? e.message : String(e)); }
    }

    setBusy("save");
    setError(null);
    try {
      const maxPerRunBaseUnits = assetToBaseUnits(selectedAsset, maxPerRun);
      const maxTotalBaseUnits = assetToBaseUnits(selectedAsset, maxTotal);
      if (maxPerRunBaseUnits <= 0) throw new Error("El máximo por ejecución debe ser mayor que cero");
      if (maxTotalBaseUnits < maxPerRunBaseUnits) throw new Error("El máximo total no puede ser menor que el máximo por ejecución");

      // Obtener keeper desde la misma fuente que el VaultPanel global.
      const { data: keeperData, error: keeperErr } = await supabase.functions.invoke("vault-config");
      if (keeperErr) throw keeperErr;
      const keeper = keeperData?.keeper ? String(keeperData.keeper) : null;
      if (!keeper) throw new Error("No se pudo obtener el ejecutor (keeper) de la bóveda.");

      const args = {
        wallet: requireWallet(),
        owner: publicKey,
        workflowId,
        nodeKey: vaultNodeKey,
        destination: effectiveDestination,
        maxPerRunLamports: maxPerRunBaseUnits,
        maxTotalLamports: maxTotalBaseUnits,
        assetMint: VAULT_ASSETS[selectedAsset].mint,
        minIntervalSeconds: Math.max(0, Math.round(Number(intervalMinutes) * 60)),
        expiresAt: 0,
        keeper,
      };
      const signature = policy ? await updateVaultPolicy(args) : await initializeVaultPolicy(args);
      notifyTxSuccess(policy ? "Bóveda del nodo actualizada" : "Bóveda del nodo creada", signature);
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo guardar la bóveda";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(null);
    }
  };

  const handleDeposit = async () => {
    if (!publicKey) return;
    setBusy("deposit");
    setError(null);
    try {
      ensureCompatible();
      const amountBaseUnits = assetToBaseUnits(selectedAsset, depositAmount);
      const signature = selectedAsset === "SOL"
        ? await depositVaultSol({ wallet: requireWallet(), owner: publicKey, workflowId, nodeKey: vaultNodeKey, amountLamports: amountBaseUnits })
        : await depositVaultSpl({ wallet: requireWallet(), owner: publicKey, workflowId, nodeKey: vaultNodeKey, mint: VAULT_ASSETS[selectedAsset].mint, amountBaseUnits });
      notifyTxSuccess(`${depositAmount} ${selectedAsset} depositados`, signature);
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo depositar";
      setError(msg); toast.error(msg);
    } finally { setBusy(null); }
  };

  const handleWithdraw = async () => {
    if (!publicKey || !snapshot) return;
    setBusy("withdraw");
    setError(null);
    try {
      const amount = selectedAsset === "SOL"
        ? snapshot.balanceLamports - snapshot.rentExemptionLamports
        : Number(snapshot.tokenBalanceBaseUnits ?? BigInt(0));
      if (amount <= 0) throw new Error("No hay fondos disponibles para retirar");
      const signature = selectedAsset === "SOL"
        ? await withdrawVaultSol({ wallet: requireWallet(), owner: publicKey, workflowId, nodeKey: vaultNodeKey, amountLamports: amount })
        : await withdrawVaultSpl({ wallet: requireWallet(), owner: publicKey, workflowId, nodeKey: vaultNodeKey, mint: VAULT_ASSETS[selectedAsset].mint, amountBaseUnits: amount });
      notifyTxSuccess(`Fondos retirados (${selectedAsset})`, signature);
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo retirar";
      setError(msg); toast.error(msg);
    } finally { setBusy(null); }
  };

  const handlePrepareSwapAccounts = async () => {
    if (!publicKey) return;
    setBusy("prepare");
    setError(null);
    try {
      const outSymbol = (swapToAsset || "SOL").toUpperCase();
      const outputIsNative = outSymbol === "SOL";
      const inputIsNative = selectedAsset === "SOL";
      const outputMint = outputIsNative
        ? "So11111111111111111111111111111111111111112"
        : VAULT_ASSETS[outSymbol as VaultAssetSymbol]?.mint;
      if (!outputMint) throw new Error(`Token de salida no soportado: ${outSymbol}`);
      if (!effectiveDestination) throw new Error("Falta la dirección de destino para preparar las cuentas.");

      const result = await prepareVaultSwapAccounts({
        wallet: requireWallet(),
        owner: publicKey,
        workflowId,
        nodeKey: vaultNodeKey,
        outputMint,
        destination: effectiveDestination,
        inputIsNative,
        outputIsNative,
      });

      if (!result.signature) {
        toast.success("Las cuentas de swap ya están preparadas.");
      } else {
        notifyTxSuccess("Cuentas de swap preparadas", result.signature, {
          description: `Se crearon ${result.created.length} cuenta(s) ATA. Rent pagado por tu wallet.`,
        });
      }
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudieron preparar las cuentas";
      setError(msg); toast.error(msg);
    } finally { setBusy(null); }
  };

  const handleDepositSolBuffer = async () => {
    if (!publicKey) return;
    setBusy("buffer");
    setError(null);
    try {
      ensureCompatible();
      const signature = await depositVaultSol({
        wallet: requireWallet(),
        owner: publicKey,
        workflowId,
        nodeKey: vaultNodeKey,
        amountLamports: 10_000_000, // 0.01 SOL
      });
      notifyTxSuccess("Buffer de ejecución depositado (0.01 SOL)", signature, {
        description: "Este SOL se usa para cubrir el costo de ejecución automática de la bóveda.",
      });
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo depositar el buffer";
      setError(msg); toast.error(msg);
    } finally { setBusy(null); }
  };

  const handlePause = async () => {
    if (!publicKey || !policy) return;
    setBusy("pause"); setError(null);
    try {
      const signature = await setVaultPaused({ wallet: requireWallet(), owner: publicKey, workflowId, nodeKey: vaultNodeKey, paused: !policy.paused });
      notifyTxSuccess(policy.paused ? "Bóveda reactivada" : "Bóveda pausada", signature);
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo cambiar estado";
      setError(msg); toast.error(msg);
    } finally { setBusy(null); }
  };

  const available = selectedAsset === "SOL"
    ? Math.max(0, (snapshot?.balanceLamports || 0) - (snapshot?.rentExemptionLamports || 0))
    : Number(snapshot?.tokenBalanceBaseUnits ?? BigInt(0));

  const mismatchReason = useMemo(() => {
    if (!policy) return null;
    if (effectiveDestination && policy.destination !== effectiveDestination) {
      return `La política existente apunta a otro destino (${shortAddr(policy.destination, 6)}). Esta bóveda no se reutiliza automáticamente.`;
    }
    const wantMint = VAULT_ASSETS[selectedAsset]?.mint;
    if (wantMint && policy.assetMint !== wantMint) {
      return `La política existente usa otro activo (${policyAsset?.symbol || "desconocido"}). Se requiere una bóveda separada para este activo.`;
    }
    return null;
  }, [policy, effectiveDestination, selectedAsset, policyAsset]);

  const globalPolicyAsset = globalSnapshot?.policyData
    ? findVaultAssetByMint(globalSnapshot.policyData.assetMint)
    : null;
  const globalBalanceLabel = globalSnapshot?.policyData && globalPolicyAsset
    ? `${baseUnitsToAmount(globalPolicyAsset.symbol, globalSnapshot.tokenBalanceBaseUnits ?? BigInt(0))} ${globalPolicyAsset.symbol}`
    : null;
  const globalHasFunds = Boolean(
    globalSnapshot?.policyData &&
    ((globalSnapshot.tokenBalanceBaseUnits ?? BigInt(0)) > BigInt(0) ||
      globalSnapshot.balanceLamports - globalSnapshot.rentExemptionLamports > 0),
  );

  return (
    <section id="node-vault-section" className="mt-5 space-y-3 rounded-xl border border-primary/20 bg-primary/5 p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
            <Landmark className="h-3.5 w-3.5" />
            {isSwap
              ? "Depósito para swap (bóveda del nodo)"
              : useGlobalVault
                ? "Bóveda global del workflow"
                : "Bóveda del nodo (transferencia)"}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {isSwap
              ? "Deposita aquí el token que se usará cuando el precio cumpla la condición. Esta bóveda es independiente por nodo."
              : useGlobalVault
                ? "Este nodo comparte la bóveda global del workflow. Destino, activo y límites quedan fijados por esa política on-chain."
                : "Cada nodo de transferencia usa su propia bóveda. El destino queda fijado al destinatario del nodo."}
          </p>
        </div>
        <button type="button" onClick={() => void refresh()} className="rounded-md p-1.5 hover:bg-muted" aria-label="Actualizar bóveda">
          <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
        </button>
      </div>

      {!isSwap && onUseGlobalVaultChange && (
        <div className="flex items-center justify-between gap-3 rounded-lg bg-background/50 px-3 py-2">
          <div className="min-w-0">
            <p className="text-xs font-medium">Usar bóveda global</p>
            <p className="text-[10px] text-muted-foreground">
              Comparte la bóveda del workflow en vez de crear una propia para este nodo.
            </p>
          </div>
          <Switch
            checked={useGlobalVault}
            onCheckedChange={onUseGlobalVaultChange}
            aria-label="Usar bóveda global del workflow"
          />
        </div>
      )}

      {!workflowId && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
          Publica/guarda el workflow para obtener un ID antes de crear la bóveda.
        </div>
      )}

      {!useGlobalVault && !policy && globalHasFunds && (
        <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 p-2 text-[11px] text-sky-200">
          Ya tienes fondos en la bóveda global{globalBalanceLabel ? ` (${globalBalanceLabel})` : ""}.
          Puedes activar <span className="font-medium">«Usar bóveda global»</span> arriba para
          usarlos en este nodo, o crear una bóveda propia abajo.
        </div>
      )}

      {error && <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-2 text-[11px] text-red-300">{error}</div>}
      {mismatchReason && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
          <div className="flex items-start gap-2"><AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" /><span>{mismatchReason}</span></div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 text-[11px]">
        <div className="rounded-lg bg-background/50 p-2">
          <div className="text-muted-foreground">Scope</div>
          <div className="font-mono truncate" title={scopedId}>{shortAddr(scopedId, 10)}</div>
        </div>
        <div className="rounded-lg bg-background/50 p-2">
          <div className="text-muted-foreground">Estado</div>
          <div className={policy ? (policy.paused ? "text-red-300" : "text-emerald-300") : "text-muted-foreground"}>
            {policy ? (policy.paused ? "Pausada" : "Activa") : "Sin configurar"}
          </div>
        </div>
      </div>

      {snapshot && (
        <div className="rounded-lg bg-background/50 p-2 text-[11px]">
          <div className="flex justify-between gap-2"><span className="text-muted-foreground">Saldo bóveda</span><span className="font-mono">{selectedAsset === "SOL" ? `${lamportsToSol(snapshot.balanceLamports)} SOL` : `${baseUnitsToAmount(selectedAsset, snapshot.tokenBalanceBaseUnits ?? BigInt(0))} ${selectedAsset}`}</span></div>
          <div className="flex justify-between gap-2 mt-1"><span className="text-muted-foreground">Disponible</span><span className="font-mono">{baseUnitsToAmount(selectedAsset, available)} {selectedAsset}</span></div>
          {policy && <div className="flex justify-between gap-2 mt-1"><span className="text-muted-foreground">Destino</span><span className="font-mono" title={policy.destination}>{shortAddr(policy.destination, 6)}</span></div>}
          {policy && <div className="flex justify-between gap-2 mt-1"><span className="text-muted-foreground">Gastado</span><span className="font-mono">{baseUnitsToAmount(policyAsset?.symbol || selectedAsset, policy.totalSpent)} {policyAsset?.symbol || selectedAsset}</span></div>}
        </div>
      )}

      <div className="space-y-2">
        <label className="block text-xs font-medium">Activo de la bóveda</label>
        <select className={fieldClass()} value={selectedAsset} onChange={(e) => setSelectedAsset(e.target.value as VaultAssetSymbol)} disabled={Boolean(policy)}>
          {VAULT_ASSET_LIST.map((a) => (
            <option key={a.symbol} value={a.symbol} disabled={!isAssetSupportedOnCluster(a.symbol, cluster)}>
              {a.symbol} {!isAssetSupportedOnCluster(a.symbol, cluster) ? "(no disponible)" : ""}
            </option>
          ))}
        </select>
        {policy && <p className="text-[10px] text-muted-foreground">El activo queda fijo al crear la política. Para cambiarlo usa otro nodo/vault.</p>}
      </div>

      {!destinationLocked && (
        <div className="space-y-1">
          <label className="block text-xs font-medium">Destino (del nodo)</label>
          <input className={fieldClass()} value={effectiveDestination} readOnly disabled />
          <p className="text-[10px] text-muted-foreground">El destino se toma del campo "Recipient Wallet" del nodo.</p>
        </div>
      )}
      {destinationLocked && (
        <div className="rounded-lg border border-border/40 bg-background/40 p-2 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground">Destino:</span> tu wallet ({shortAddr(ownerWallet || "...", 6)}). Los swaps se preparan depositando el activo de origen en esta bóveda.
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="block text-xs font-medium mb-1">Máx. por ejecución</label>
          <input className={fieldClass()} value={maxPerRun} onChange={(e) => setMaxPerRun(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs font-medium mb-1">Máx. total</label>
          <input className={fieldClass()} value={maxTotal} onChange={(e) => setMaxTotal(e.target.value)} />
        </div>
      </div>
      <div>
        <label className="block text-xs font-medium mb-1">Intervalo mínimo (min)</label>
        <input className={fieldClass()} value={intervalMinutes} onChange={(e) => setIntervalMinutes(e.target.value)} />
      </div>

      <button type="button" onClick={handleSavePolicy} disabled={busy === "save" || !publicKey} className="w-full min-h-10 rounded-lg bg-primary/15 border border-primary/30 px-3 py-2 text-xs font-medium text-primary hover:bg-primary/20 disabled:opacity-60">
        {busy === "save" ? <span className="inline-flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />Guardando…</span> : (policy ? "Actualizar límites de la bóveda" : "Crear bóveda para este nodo")}
      </button>

      {policy && (
        <div className="space-y-2 border-t border-border/30 pt-3">
          <label className="block text-xs font-medium">Depositar {selectedAsset}</label>
          <div className="flex gap-2">
            <input className={fieldClass()} value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
            <button type="button" onClick={handleDeposit} disabled={busy === "deposit"} className="shrink-0 rounded-lg bg-emerald-500/15 border border-emerald-500/30 px-3 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-60">
              {busy === "deposit" ? "…" : "Depositar"}
            </button>
          </div>

          {isSwap && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 p-2 space-y-2">
              <p className="text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">Preparación de swap (una sola vez):</span> crea las cuentas de token (ATAs) que la ruta pueda necesitar. El rent lo paga tu wallet al prepararlas.
              </p>
              <button
                type="button"
                onClick={handlePrepareSwapAccounts}
                disabled={busy === "prepare" || !publicKey}
                className="w-full rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-700 dark:text-sky-300 hover:bg-sky-500/15 disabled:opacity-60"
              >
                {busy === "prepare" ? "Preparando cuentas…" : `Preparar cuentas para swap → ${String(swapToAsset || "SOL").toUpperCase()}`}
              </button>
            </div>
          )}

          {selectedAsset !== "SOL" && (
            <div className="rounded-lg border border-border/40 bg-background/40 p-2 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-muted-foreground">Buffer SOL de ejecución</span>
                <span className="font-mono text-foreground">{lamportsToSol(snapshot?.balanceLamports ?? 0)} SOL</span>
              </div>
              <p className="text-[10px] text-muted-foreground">
                Cubre el costo de red de las ejecuciones automáticas. Se descuenta de la bóveda (no lo paga el operador).
              </p>
              <button
                type="button"
                onClick={handleDepositSolBuffer}
                disabled={busy === "buffer" || !publicKey}
                className="w-full rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/15 disabled:opacity-60"
              >
                {busy === "buffer" ? "Depositando…" : "Depositar 0.01 SOL de buffer"}
              </button>
            </div>
          )}

          <div className="flex gap-2">
            <button type="button" onClick={handleWithdraw} disabled={busy === "withdraw"} className="flex-1 rounded-lg border border-border/50 px-3 py-2 text-xs hover:bg-muted disabled:opacity-60">
              {busy === "withdraw" ? "Retirando…" : "Retirar disponible"}
            </button>
            <button type="button" onClick={handlePause} disabled={busy === "pause"} className="flex-1 rounded-lg border border-border/50 px-3 py-2 text-xs hover:bg-muted disabled:opacity-60">
              {busy === "pause" ? "…" : (policy.paused ? "Reactivar" : "Pausar")}
            </button>
          </div>
          <p className="text-[10px] text-muted-foreground">
            Compatibilidad: se reutiliza solo si el activo y destino coinciden. Si cambias destino/activo, crea otro nodo (vault separada).
          </p>
        </div>
      )}
    </section>
  );
}
