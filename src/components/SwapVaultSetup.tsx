import React, { useCallback, useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { Check, Loader2, Wallet } from "lucide-react";
import { toast } from "sonner";
import { useCluster } from "@/lib/network";
import { getWorkflowId } from "@/lib/workflowStore";
import { notifyTxSuccess } from "@/lib/tx-toast";
import { supabase } from "@/integrations/supabase/client";
import { fetchVaultSnapshot, setupVaultSwap, type VaultWallet } from "@/lib/vault";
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
  nodeKey: string;
  from?: string;
  to?: string;
  amount?: string | number;
  /** Guarda el nodo con los parámetros ya configurados en la bóveda. */
  onSaved: (params: Record<string, any>) => void;
};

const fieldClass =
  "min-h-10 w-full rounded-lg border border-border/40 bg-background/70 px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50";

const WSOL_MINT = "So11111111111111111111111111111111111111112";

type QuotePreview = {
  outputAmount: string;
  priceImpactPct: number | string | null;
};

/** Raydium trades native SOL through WSOL, so the quote uses the wrapped mint. */
function quoteMint(symbol: VaultAssetSymbol): string {
  return symbol === "SOL" ? WSOL_MINT : VAULT_ASSETS[symbol].mint;
}

export default function SwapVaultSetup({ nodeKey, from, to, amount, onSaved }: Props) {
  const wallet = useWallet();
  const { publicKey } = wallet;
  const cluster = useCluster();
  const workflowId = getWorkflowId();

  const [fromAsset, setFromAsset] = useState<VaultAssetSymbol>(
    (String(from || "USDC").toUpperCase() as VaultAssetSymbol) in VAULT_ASSETS
      ? (String(from || "USDC").toUpperCase() as VaultAssetSymbol)
      : "USDC",
  );
  const [toAsset, setToAsset] = useState<VaultAssetSymbol>(
    (String(to || "SOL").toUpperCase() as VaultAssetSymbol) in VAULT_ASSETS
      ? (String(to || "SOL").toUpperCase() as VaultAssetSymbol)
      : "SOL",
  );
  const [amountInput, setAmountInput] = useState(String(amount ?? "1"));
  const [maxPerRun, setMaxPerRun] = useState("");
  const [maxTotal, setMaxTotal] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState("");
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof fetchVaultSnapshot>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuotePreview | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!publicKey || !workflowId || !nodeKey) {
      setSnapshot(null);
      return;
    }
    try {
      setSnapshot(await fetchVaultSnapshot(publicKey, workflowId, undefined, nodeKey));
    } catch {
      setSnapshot(null);
    }
  }, [publicKey, workflowId, nodeKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (busy) return;
    if (from && VAULT_ASSETS[String(from).toUpperCase() as VaultAssetSymbol]) {
      setFromAsset(String(from).toUpperCase() as VaultAssetSymbol);
    }
    if (to && VAULT_ASSETS[String(to).toUpperCase() as VaultAssetSymbol]) {
      setToAsset(String(to).toUpperCase() as VaultAssetSymbol);
    }
    if (amount !== undefined && amount !== null && String(amount) !== "") {
      setAmountInput(String(amount));
    }
  }, [from, to, amount, busy]);

  // Vista previa: muestra cuánto devolvería la ruta antes de pedir la firma.
  // En devnet los pools de prueba pueden dar precios muy distintos a los reales.
  useEffect(() => {
    if (busy || fromAsset === toAsset) {
      setQuote(null);
      return;
    }
    let baseUnits: number;
    try {
      baseUnits = assetToBaseUnits(fromAsset, amountInput);
    } catch {
      setQuote(null);
      return;
    }
    if (!Number.isSafeInteger(baseUnits) || baseUnits <= 0) {
      setQuote(null);
      return;
    }

    const controller = new AbortController();
    setQuoteLoading(true);
    const params = new URLSearchParams({
      cluster,
      inputMint: quoteMint(fromAsset),
      outputMint: quoteMint(toAsset),
      amount: String(baseUnits),
    });
    fetch(`/api/raydium/quote?${params.toString()}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((data) => setQuote(data?.ok ? data : null))
      .catch(() => setQuote(null))
      .finally(() => setQuoteLoading(false));
    return () => controller.abort();
  }, [fromAsset, toAsset, amountInput, cluster, busy]);

  const policyAsset = snapshot?.policyData
    ? findVaultAssetByMint(snapshot.policyData.assetMint)
    : null;
  const quoteImpact = Number(quote?.priceImpactPct);
  const highPriceImpact = Number.isFinite(quoteImpact) && quoteImpact > 5;

  const handleSetup = async () => {
    if (!publicKey) return setError("Conecta tu wallet");
    if (!workflowId) return setError("Guarda/publica el workflow para obtener un ID");
    if (!nodeKey) return setError("Falta la clave del nodo");
    if (fromAsset === toAsset) return setError("Elige activos de origen y destino distintos.");
    if (!isAssetSupportedOnCluster(fromAsset, cluster)) {
      return setError(`${fromAsset} no está disponible en ${cluster}.`);
    }
    if (!isAssetSupportedOnCluster(toAsset, cluster)) {
      return setError(`${toAsset} no está disponible en ${cluster}.`);
    }

    let amountBaseUnits: number;
    let maxRunBaseUnits: number;
    let maxTotalBaseUnits: number;
    try {
      amountBaseUnits = assetToBaseUnits(fromAsset, amountInput);
      if (amountBaseUnits <= 0) throw new Error("El monto debe ser mayor que cero");
      maxRunBaseUnits = assetToBaseUnits(fromAsset, maxPerRun.trim() || amountInput);
      maxTotalBaseUnits = assetToBaseUnits(
        fromAsset,
        maxTotal.trim() || String(Number(amountInput) * 10),
      );
      if (maxTotalBaseUnits < maxRunBaseUnits) {
        throw new Error("El máximo total no puede ser menor que el máximo por ejecución");
      }
    } catch (e) {
      return setError(e instanceof Error ? e.message : "Revisa los importes");
    }

    setBusy(true);
    setError(null);
    try {
      setStep("Obteniendo el ejecutor autorizado…");
      const { data: keeperData, error: keeperErr } = await supabase.functions.invoke("vault-config");
      if (keeperErr) throw keeperErr;
      const keeper = keeperData?.keeper ? String(keeperData.keeper) : "";
      if (!keeper) throw new Error("No se pudo obtener el ejecutor autorizado de la bóveda.");

      setStep("Firma una transacción para dejar todo listo…");
      const { signature, created } = await setupVaultSwap({
        wallet: wallet as unknown as VaultWallet,
        owner: publicKey,
        workflowId,
        nodeKey,
        fromMint: VAULT_ASSETS[fromAsset].mint,
        toMint: VAULT_ASSETS[toAsset].mint,
        amountBaseUnits,
        maxPerRunBaseUnits: maxRunBaseUnits,
        maxTotalBaseUnits: maxTotalBaseUnits,
        minIntervalSeconds: Math.max(0, Math.round(Number(intervalMinutes || 1) * 60)),
        keeper,
        existingPolicy: Boolean(snapshot?.policyData),
      });

      notifyTxSuccess("Swap configurado y bóveda lista", signature, {
        description: `${amountInput} ${fromAsset} depositados → ${toAsset}. ${created.length} cuenta(s) preparada(s) y gas cubierto.`,
      });
      setStep("Guardando el nodo…");
      onSaved({
        from: fromAsset,
        to: toAsset,
        amount: Number(amountInput),
        vaultNodeKey: nodeKey,
      });
      await refresh();
      toast.success("Listo. El swap ya puede ejecutarse automáticamente.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo configurar el swap";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
      setStep("");
    }
  };

  const statusLabel = snapshot
    ? snapshot.policyData
      ? snapshot.policyData.paused
        ? "Pausada"
        : "Activa"
      : "Sin configurar"
    : "Consultando…";

  return (
    <section className="mt-5 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3 space-y-3">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
          Depósito para swap (bóveda del nodo)
        </p>
        <p className="mt-1 text-[11px] text-muted-foreground">
          Deposita aquí el token que se usará cuando se cumpla la condición. Cada nodo tiene su propia bóveda.
        </p>
      </div>

      {snapshot?.policyData && (
        <div className="flex flex-wrap gap-2 text-[11px]">
          <span className="rounded-full bg-background/70 px-2 py-1">
            Estado: <span className="font-medium text-foreground">{statusLabel}</span>
          </span>
          <span className="rounded-full bg-background/70 px-2 py-1">
            Saldo:{" "}
            <span className="font-medium text-foreground">
              {policyAsset
                ? `${baseUnitsToAmount(policyAsset.symbol, snapshot.tokenBalanceBaseUnits ?? BigInt(0))} ${policyAsset.symbol}`
                : `${(snapshot.balanceLamports / 1e9).toFixed(4)} SOL`}
            </span>
          </span>
          <span className="rounded-full bg-background/70 px-2 py-1">
            Gas: <span className="font-medium text-foreground">{(snapshot.balanceLamports / 1e9).toFixed(4)} SOL</span>
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="mb-1 block text-xs font-medium">Desde</label>
          <select
            className={fieldClass}
            value={fromAsset}
            onChange={(e) => setFromAsset(e.target.value as VaultAssetSymbol)}
            disabled={busy}
          >
            {VAULT_ASSET_LIST.map((asset) => (
              <option
                key={asset.symbol}
                value={asset.symbol}
                disabled={!isAssetSupportedOnCluster(asset.symbol, cluster)}
              >
                {asset.symbol}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium">Hacia</label>
          <select
            className={fieldClass}
            value={toAsset}
            onChange={(e) => setToAsset(e.target.value as VaultAssetSymbol)}
            disabled={busy}
          >
            {VAULT_ASSET_LIST.map((asset) => (
              <option
                key={asset.symbol}
                value={asset.symbol}
                disabled={!isAssetSupportedOnCluster(asset.symbol, cluster)}
              >
                {asset.symbol}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium">Monto a depositar</label>
        <input
          className={fieldClass}
          inputMode="decimal"
          value={amountInput}
          onChange={(e) => setAmountInput(e.target.value)}
          disabled={busy}
          placeholder="1"
        />
      </div>

      {fromAsset !== toAsset && (
        <div className="rounded-lg border border-sky-500/25 bg-sky-500/5 p-2.5 text-[11px]">
          {quoteLoading ? (
            <p className="text-muted-foreground">Consultando cuánto recibirías…</p>
          ) : quote ? (
            <>
              <p className="text-foreground">
                Recibirías aprox.{" "}
                <span className="font-semibold">
                  {baseUnitsToAmount(toAsset, BigInt(quote.outputAmount))} {toAsset}
                </span>{" "}
                por {amountInput || "0"} {fromAsset}.
              </p>
              <p
                className={`mt-1 ${highPriceImpact ? "text-red-600 dark:text-red-300" : "text-muted-foreground"}`}
              >
                {highPriceImpact
                  ? `Impacto de precio alto: ${quoteImpact.toFixed(2)}%. El ejecutor bloqueará esta ruta.`
                  : cluster === "devnet"
                    ? "Devnet: los pools de prueba pueden mostrar precios irreales. Verifica esta estimación antes de continuar."
                    : `Impacto estimado: ${quote.priceImpactPct ?? "n/d"}%. El resultado final puede variar.`}
              </p>
            </>
          ) : (
            <p className="text-muted-foreground">
              No hay cotización disponible para este par en {cluster}.
            </p>
          )}
        </div>
      )}

      <details className="rounded-lg border border-border/40 bg-background/40 p-2 text-[11px]">
        <summary className="cursor-pointer font-medium text-muted-foreground">
          Límites y frecuencia (opcional)
        </summary>
        <div className="mt-2 grid grid-cols-3 gap-2">
          <div>
            <label className="mb-1 block">Por ejecución</label>
            <input
              className={fieldClass}
              value={maxPerRun}
              onChange={(e) => setMaxPerRun(e.target.value)}
              disabled={busy}
              placeholder={amountInput}
            />
          </div>
          <div>
            <label className="mb-1 block">Total</label>
            <input
              className={fieldClass}
              value={maxTotal}
              onChange={(e) => setMaxTotal(e.target.value)}
              disabled={busy}
              placeholder={String(Number(amountInput) * 10)}
            />
          </div>
          <div>
            <label className="mb-1 block">Minutos</label>
            <input
              className={fieldClass}
              value={intervalMinutes}
              onChange={(e) => setIntervalMinutes(e.target.value)}
              disabled={busy}
              placeholder="1"
            />
          </div>
        </div>
      </details>

      <button
        type="button"
        onClick={handleSetup}
        disabled={busy || !publicKey}
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-emerald-500/15 px-3 py-2 text-sm font-medium text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-60 dark:text-emerald-300"
      >
        {busy ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" /> {step || "Preparando…"}
          </>
        ) : (
          <>
            <Wallet className="h-4 w-4" /> Configurar swap y guardar
          </>
        )}
      </button>

      <p className="flex items-start gap-1.5 text-[10px] text-muted-foreground">
        <Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" />
        Una sola firma: crea/actualiza la bóveda, deposita el token, prepara las cuentas de destino y añade 0.01 SOL de gas.
      </p>

      {error && (
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
    </section>
  );
}
