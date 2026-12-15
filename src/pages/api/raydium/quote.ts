import type { NextApiRequest, NextApiResponse } from "next";

/**
 * Server-side proxy for Raydium's Route V2 quote endpoint.
 * Returns only the fields the swap setup preview needs.
 *
 * GET /api/raydium/quote?cluster=devnet&inputMint=<mint>&outputMint=<mint>&amount=<atomic>
 */
const HOSTS: Record<string, string> = {
  "mainnet-beta": "https://transaction-v1.raydium.io",
  mainnet: "https://transaction-v1.raydium.io",
  devnet: "https://transaction-v1-devnet.raydium.io",
  testnet: "https://transaction-v1-devnet.raydium.io",
};

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed. Use GET." });
  }

  try {
    const cluster = typeof req.query.cluster === "string" ? req.query.cluster : "devnet";
    const host = HOSTS[cluster] || HOSTS.devnet;
    const inputMint = String(req.query.inputMint || "");
    const outputMint = String(req.query.outputMint || "");
    const amount = String(req.query.amount || "");

    if (!MINT_RE.test(inputMint) || !MINT_RE.test(outputMint) || !/^\d+$/.test(amount)) {
      return res.status(400).json({ ok: false, error: "Parámetros de cotización inválidos." });
    }

    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount,
      slippageBps: "100",
      txVersion: "V0",
    });
    const response = await fetch(`${host}/compute/swap-base-in?${params.toString()}`);
    const data = await response.json().catch(() => null);

    if (!response.ok || !data?.success || !data?.data) {
      return res.status(400).json({
        ok: false,
        error: String(data?.msg || data?.error || data?.message || `Raydium HTTP ${response.status}`),
      });
    }

    const quote = data.data;
    if (!quote.outputAmount || BigInt(quote.outputAmount) <= BigInt(0)) {
      return res.status(400).json({ ok: false, error: "Raydium no devolvió una salida válida." });
    }

    return res.status(200).json({
      ok: true,
      outputAmount: String(quote.outputAmount),
      otherAmountThreshold: String(quote.otherAmountThreshold || quote.outputAmount),
      priceImpactPct: quote.priceImpactPct ?? null,
    });
  } catch (error) {
    console.error("raydium/quote error:", error);
    return res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo cotizar el swap",
    });
  }
}
