import { getCluster, type SolanaCluster } from "@/lib/network";

export type RaydiumPoolMetric = "price" | "tvl" | "volume24h" | "fee24h" | "apr";

export interface RaydiumPoolMetrics {
  poolId: string;
  pair: string;
  mintA: string;
  mintB: string;
  symbolA: string;
  symbolB: string;
  price: number | null;
  tvl: number | null;
  volume24h: number | null;
  fee24h: number | null;
  apr: number | null;
}

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function raydiumPoolMetrics(pool: any): RaydiumPoolMetrics | null {
  if (!pool || typeof pool !== "object") return null;
  const symbolA = String(pool?.mintA?.symbol || "TOKEN_A");
  const symbolB = String(pool?.mintB?.symbol || "TOKEN_B");
  return {
    poolId: String(pool.id || ""),
    pair: `${symbolA}/${symbolB}`,
    mintA: String(pool?.mintA?.address || ""),
    mintB: String(pool?.mintB?.address || ""),
    symbolA,
    symbolB,
    price: num(pool.price),
    tvl: num(pool.tvl),
    volume24h: num(pool?.day?.volumeQuote ?? pool?.day?.volume),
    fee24h: num(pool?.day?.volumeFee),
    apr: num(pool?.day?.apr),
  };
}

export function raydiumMetricValue(
  metrics: RaydiumPoolMetrics | null,
  metric: RaydiumPoolMetric | string,
): number | null {
  if (!metrics) return null;
  switch (metric) {
    case "tvl":
      return metrics.tvl;
    case "volume24h":
      return metrics.volume24h;
    case "fee24h":
      return metrics.fee24h;
    case "apr":
      return metrics.apr;
    case "price":
    default:
      return metrics.price;
  }
}

export function raydiumMetricLabel(metric: RaydiumPoolMetric | string): string {
  switch (metric) {
    case "tvl":
      return "Liquidez (TVL)";
    case "volume24h":
      return "Volumen 24h";
    case "fee24h":
      return "Fees 24h";
    case "apr":
      return "APR 24h";
    case "price":
    default:
      return "Precio";
  }
}

export interface FetchRaydiumPoolOptions {
  poolId?: string;
  mintA?: string;
  mintB?: string;
  cluster?: SolanaCluster;
}

/**
 * Fetches a Raydium pool through our own API route so the browser never talks
 * to the Raydium hosts directly (CORS/geo) and the cluster host is selected
 * server-side.
 */
export async function fetchRaydiumPool(
  options: FetchRaydiumPoolOptions,
): Promise<any | null> {
  const cluster = options.cluster || getCluster();
  const params = new URLSearchParams({ cluster });
  const poolId = String(options.poolId || "").trim();
  if (poolId) {
    params.set("id", poolId);
  } else if (options.mintA && options.mintB) {
    params.set("list", "1");
    params.set("size", "1");
    params.set("mint1", options.mintA);
    params.set("mint2", options.mintB);
  } else {
    return null;
  }

  const res = await fetch(`/api/raydium/pool?${params.toString()}`);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `No se pudo consultar el pool de Raydium (HTTP ${res.status})`);
  }
  const body = await res.json();
  const data = Array.isArray(body?.data) ? body.data : body?.data?.data;
  return Array.isArray(data) ? data[0] || null : null;
}

export async function fetchRaydiumPosition(
  positionId: string,
  cluster: SolanaCluster = getCluster(),
): Promise<any | null> {
  const id = String(positionId || "").trim();
  if (!id) return null;
  const res = await fetch(
    `/api/raydium/position?cluster=${encodeURIComponent(cluster)}&id=${encodeURIComponent(id)}`,
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `No se pudo consultar la posición CLMM (HTTP ${res.status})`);
  }
  return await res.json();
}
