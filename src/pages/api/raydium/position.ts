import type { NextApiRequest, NextApiResponse } from "next";

/**
 * Server-side proxy for Raydium CLMM position metadata (dynamic IPFS v1).
 *
 * GET /api/raydium/position?cluster=devnet&id=<positionNftAccountOrPositionId>
 */
const HOSTS: Record<string, string> = {
  "mainnet-beta": "https://dynamic-ipfs.raydium.io",
  mainnet: "https://dynamic-ipfs.raydium.io",
  devnet: "https://dynamic-ipfs-devnet.raydium.io",
  testnet: "https://dynamic-ipfs-devnet.raydium.io",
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
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id) {
      return res.status(400).json({ error: "Falta ?id=<positionId>" });
    }

    const response = await fetch(
      `${hostFor(cluster)}/clmm/position?id=${encodeURIComponent(id)}`,
    );
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text.slice(0, 300) };
    }
    if (!response.ok) {
      return res.status(response.status).json({
        error: (data as any)?.error || `Raydium HTTP ${response.status}`,
      });
    }
    return res.status(200).json(data);
  } catch (error: any) {
    console.error("raydium/position error:", error);
    return res.status(500).json({ error: error?.message || "Error consultando la posición CLMM" });
  }
}
