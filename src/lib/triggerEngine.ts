import { getPriceData } from "@/lib/price";
import {
  fetchRaydiumPool,
  raydiumMetricValue,
  raydiumPoolMetrics,
  type RaydiumPoolMetrics,
} from "@/lib/raydium";
import type { FlowNode } from "@/lib/workflow";

export interface TriggerEvaluation {
  triggered: boolean;
  data: Record<string, unknown>;
}

export class TriggerEngine {
  /**
   * Main entry point to validate any trigger node.
   * Kept for callers that only need the boolean result.
   */
  async validateTrigger(node: FlowNode): Promise<boolean> {
    return (await this.evaluateTrigger(node)).triggered;
  }

  /**
   * Evaluate a trigger and return the data that caused it to fire.
   * Alert steps use this data to render `{{price}}`, `{{asset}}`, etc.
   */
  async evaluateTrigger(node: FlowNode): Promise<TriggerEvaluation> {
    const { params } = node;

    switch (node.module.type) {
      case "price_monitor":
        return await this.evaluatePriceMonitor(params);
      case "dexscreener_pair":
        return await this.evaluateDexScreenerPair(params);
      case "raydium_pool":
        return await this.evaluateRaydiumPool(params);
      case "schedule":
        return await this.evaluateSchedule(params);
      case "webhook":
        return await this.evaluateWebhook(params);
      default:
        console.warn(`Unknown trigger type: ${node.module.type}`);
        return { triggered: false, data: {} };
    }
  }

  private async evaluatePriceMonitor(params: any): Promise<TriggerEvaluation> {
    const { asset, condition, value } = params;

    if (!asset || typeof asset !== "string") {
      console.error("Trigger failed: 'asset' is missing or invalid", asset);
      return { triggered: false, data: { asset } };
    }

    const needsValue = condition === "above" || condition === "below" || condition === "change_pct";
    if (!condition || (needsValue && (value === undefined || value === null || value === ""))) {
      console.error("Price Monitor configuration is missing required fields:", params);
      return { triggered: false, data: { asset, condition, value } };
    }

    const snapshot = await getPriceData(asset);
    const currentPrice = snapshot.price;
    const priceChange24h = snapshot.priceChange24h;
    const numericValue = Number(value);

    const data = {
      asset: asset.toUpperCase(),
      price: currentPrice,
      priceChange24h,
      condition,
      value: Number.isFinite(numericValue) ? numericValue : null,
      threshold: Number.isFinite(numericValue) ? numericValue : null,
    };

    switch (condition) {
      case "price":
        return { triggered: true, data };
      case "above":
        return { triggered: currentPrice > numericValue, data };
      case "below":
        return { triggered: currentPrice < numericValue, data };
      case "change_pct":
        return {
          triggered:
            priceChange24h !== null &&
            Math.abs(priceChange24h) >= Math.abs(numericValue),
          data,
        };
      default:
        return { triggered: false, data };
    }
  }

  private async evaluateDexScreenerPair(params: any): Promise<TriggerEvaluation> {
    const pairAddress = String(params?.pairAddress || "").trim();
    if (!pairAddress) {
      return { triggered: false, data: { pairAddress } };
    }

    const res = await fetch(`https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`);
    const data = res.ok ? await res.json() : null;
    const pair = data?.pairs?.[0];

    if (!pair) {
      return { triggered: false, data: { pairAddress } };
    }

    const metric = String(params?.metric || "price");
    const value =
      metric === "price"
        ? Number(pair.priceUsd)
        : metric === "volume"
          ? Number(pair?.volume?.h24)
          : Number(pair?.liquidity?.usd);
    const threshold = Number(params?.value);
    const condition = String(params?.condition || "above");
    const finite = Number.isFinite(value);

    const evaluationData = {
      asset: String(pair?.baseToken?.symbol || "").toUpperCase(),
      pairAddress,
      pair: `${pair?.baseToken?.symbol || "?"}/${pair?.quoteToken?.symbol || "?"}`,
      price: metric === "price" && finite ? value : undefined,
      metric,
      value: finite ? value : null,
      condition,
      threshold: Number.isFinite(threshold) ? threshold : null,
    };

    if (condition === "price") {
      return { triggered: finite, data: evaluationData };
    }
    return {
      triggered: finite && (condition === "above" ? value > threshold : value < threshold),
      data: evaluationData,
    };
  }

  private async evaluateRaydiumPool(params: any): Promise<TriggerEvaluation> {
    const poolId = String(params?.poolId || "").trim();
    const mintA = String(params?.mintA || "").trim();
    const mintB = String(params?.mintB || "").trim();
    const metric = String(params?.metric || "price");
    const condition = String(params?.condition || "below");
    const threshold = Number(params?.value);

    if (!poolId && !(mintA && mintB)) {
      return { triggered: false, data: { poolId, metric, condition, threshold } };
    }

    let pool: any = null;
    try {
      pool = await fetchRaydiumPool({ poolId: poolId || undefined, mintA: mintA || undefined, mintB: mintB || undefined });
    } catch (error) {
      console.error("Raydium pool trigger error:", error);
      return { triggered: false, data: { poolId, metric, condition, threshold } };
    }

    const metrics: RaydiumPoolMetrics | null = raydiumPoolMetrics(pool);
    const value = raydiumMetricValue(metrics, metric);
    const finite = value !== null && Number.isFinite(value);

    const data = {
      asset: metrics?.pair || "",
      poolId: metrics?.poolId || poolId,
      pair: metrics?.pair || "",
      metric,
      price: metrics?.price ?? null,
      tvl: metrics?.tvl ?? null,
      volume24h: metrics?.volume24h ?? null,
      fee24h: metrics?.fee24h ?? null,
      apr: metrics?.apr ?? null,
      value: finite ? value : null,
      condition,
      threshold: Number.isFinite(threshold) ? threshold : null,
    };

    if (condition === "price") {
      return { triggered: finite, data };
    }
    return {
      triggered: finite && (condition === "above" ? value > threshold : value < threshold),
      data,
    };
  }

  private async evaluateSchedule(_params: any): Promise<TriggerEvaluation> {
    return {
      triggered: true,
      data: {
        // Cadence comes from the global scheduler, not from node params.
        schedule: "global",
      },
    };
  }

  private async evaluateWebhook(_params: any): Promise<TriggerEvaluation> {
    return { triggered: false, data: {} };
  }
}
