import type { NextApiRequest, NextApiResponse } from "next";

/**
 * Server-side proxy for the Raydium API v3 pool read endpoints.
 * Keeps the browser free of CORS/geo issues and picks the cluster host.
 *
 * GET /api/raydium/pool?cluster=devnet&id=<poolId>
 * GET /api/raydium/pool?cluster=devnet&list=1&size=10&poolType=Standard
 */
const HOSTS: Record<string, string> = {
  "mainnet-beta": "https://api-v3.raydium.io",
  mainnet: "https://api-v3.raydium.io",
  devnet: "https://api-v3-devnet.raydium.io",
  testnet: "https://api-v3-devnet.raydium.io",
};

function hostFor(cluster: string | undefined) {
  return HOSTS[String(cluster || "mainnet-beta")] || HOSTS["mainnet-beta"];
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed. Use GET." });
  }

  try {
    const cluster = typeof req.query.cluster === "string" ? req.query.cluster : "mainnet-beta";
    const host = hostFor(cluster);
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";

    if (id) {
      const url = `${host}/pools/info/ids?ids=${encodeURIComponent(id)}`;
      const response = await fetch(url);
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return res.status(response.status).json({ error: data?.msg || `Raydium HTTP ${response.status}` });
      }
      return res.status(200).json(data);
    }

    if (req.query.list) {
      const params = new URLSearchParams();
      params.set("size", String(Math.min(100, Math.max(1, Number(req.query.size) || 10))));
      if (typeof req.query.poolType === "string") params.set("poolType", req.query.poolType);
      if (typeof req.query.mint1 === "string") params.set("mint1", req.query.mint1);
      if (typeof req.query.mint2 === "string") params.set("mint2", req.query.mint2);
      const url = `${host}/pools/info/list-v2?${params.toString()}`;
      const response = await fetch(url);
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return res.status(response.status).json({ error: data?.msg || `Raydium HTTP ${response.status}` });
      }
      return res.status(200).json(data);
    }

    return res.status(400).json({ error: "Indica ?id=<poolId> o ?list=1" });
  } catch (error: any) {
    console.error("raydium/pool error:", error);
    return res.status(500).json({ error: error?.message || "Error consultando Raydium" });
  }
}
