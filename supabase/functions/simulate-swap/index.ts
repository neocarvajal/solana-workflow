import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { PublicKey } from "npm:@solana/web3.js@1.99.0";
import { getAssociatedTokenAddressSync } from "npm:@solana/spl-token@0.4.9";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/**
 * Token maps are mainnet mints. On devnet Raydium has its own test mints, so
 * symbols only resolve for SOL; everything else must be passed as a raw mint.
 */
const MAINNET_TOKENS: Record<string, { mint: string; decimals: number }> = {
  SOL: {
    mint: "So11111111111111111111111111111111111111112",
    decimals: 9,
  },
  USDC: {
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    decimals: 6,
  },
  USDT: {
    mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    decimals: 6,
  },
  JUP: {
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    decimals: 6,
  },
  BONK: {
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    decimals: 5,
  },
};

const WRAPPED_SOL = "So11111111111111111111111111111111111111112";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isPublicKey(value: string): boolean {
  return BASE58_RE.test(value);
}

function normalizeCluster(value: unknown): "mainnet-beta" | "devnet" | "testnet" {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "devnet") return "devnet";
  if (raw === "testnet") return "testnet";
  return "mainnet-beta";
}

function resolveToken(
  value: unknown,
  cluster: "mainnet-beta" | "devnet" | "testnet",
): { mint: string; decimals: number | null } | null {
  if (typeof value !== "string" || value.trim() === "") return null;

  const raw = value.trim();
  const symbol = raw.toUpperCase();

  if (cluster === "mainnet-beta") {
    const known = MAINNET_TOKENS[symbol];
    if (known) return known;
  } else if (symbol === "SOL" || symbol === "WSOL") {
    return { mint: WRAPPED_SOL, decimals: 9 };
  } else if (symbol === "USDC") {
    // Devnet test USDC mint used by the vault registry and Raydium test pools.
    return {
      mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      decimals: 6,
    };
  }

  // Si ya es un mint con formato base58 válido, no conocemos sus decimales.
  return isPublicKey(raw) ? { mint: raw, decimals: null } : null;
}

type Cluster = "mainnet-beta" | "devnet" | "testnet";

function raydiumHost(cluster: Cluster): string {
  return cluster === "mainnet-beta"
    ? "https://transaction-v1.raydium.io"
    : "https://transaction-v1-devnet.raydium.io";
}

async function quoteAndBuildRaydium(args: {
  cluster: Cluster;
  owner: string;
  inputMint: string;
  outputMint: string;
  amountAtomic: number;
  slippageBps: number;
  inputAccount?: string;
  outputAccount?: string;
}) {
  const { cluster, owner, inputMint, outputMint, amountAtomic, slippageBps } = args;
  const host = raydiumHost(cluster);
  const inputIsNative = inputMint === WRAPPED_SOL;
  const outputIsNative = outputMint === WRAPPED_SOL;

  const quoteUrl = `${host}/compute/swap-base-in?` + new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountAtomic),
    slippageBps: String(slippageBps),
    txVersion: "V0",
  }).toString();

  const quoteRes = await fetch(quoteUrl);
  const quote = await quoteRes.json().catch(() => null);

  if (!quoteRes.ok || !quote?.success || !quote?.data) {
    const detail =
      quote?.msg || quote?.error || quote?.message || `HTTP ${quoteRes.status}`;
    return {
      ok: false as const,
      status: quoteRes.status,
      detail: `Raydium: ${detail}`,
      noRoute: !quoteRes.ok || /no route|insufficient/i.test(String(detail)),
    };
  }

  const buildRes = await fetch(`${host}/transaction/swap-base-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      computeUnitPriceMicroLamports: "100000",
      // Raydium expects the whole compute envelope, not just `.data`.
      swapResponse: quote,
      txVersion: "V0",
      wallet: owner,
      wrapSol: inputIsNative,
      unwrapSol: outputIsNative,
      ...(inputIsNative || !args.inputAccount
        ? {}
        : { inputAccount: args.inputAccount }),
      ...(outputIsNative || !args.outputAccount
        ? {}
        : { outputAccount: args.outputAccount }),
    }),
  });

  const built = await buildRes.json().catch(() => null);
  const transactions: string[] = Array.isArray(built?.data)
    ? built.data
        .map((entry: any) => (typeof entry?.transaction === "string" ? entry.transaction : ""))
        .filter(Boolean)
    : [];

  if (!buildRes.ok || !built?.success || transactions.length === 0) {
    const detail =
      built?.msg || built?.error || built?.message || `HTTP ${buildRes.status}`;
    return {
      ok: false as const,
      status: buildRes.status,
      detail: `Raydium: ${detail}`,
      noRoute: /no route|insufficient/i.test(String(detail)),
    };
  }

  return {
    ok: true as const,
    host,
    quote: quote.data,
    transactions,
    requestId: String(quote.id || ""),
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { owner, params, cluster: rawCluster } = await req.json();
    const cluster = normalizeCluster(rawCluster || Deno.env.get("SOLANA_CLUSTER"));

    if (!owner || !params) {
      return json({ error: "Faltan owner o params" }, 400);
    }

    if (typeof owner !== "string" || !isPublicKey(owner)) {
      return json({ error: "Dirección de wallet inválida" }, 400);
    }

    const input = resolveToken(params.fromMint ?? params.from, cluster);
    const output = resolveToken(params.toMint ?? params.to, cluster);

    if (!input || !output) {
      const hint = cluster === "mainnet-beta"
        ? "Usa SOL, USDC, USDT, JUP, BONK o un mint válido."
        : "En devnet usa SOL o el mint exacto del pool de Raydium.";
      return json({ error: `Token inválido. ${hint}` }, 400);
    }

    if (input.mint === output.mint) {
      return json({ error: "Los tokens de entrada y salida son iguales" }, 400);
    }

    const amount = Number(params.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return json({ error: "Monto inválido" }, 400);
    }

    let amountAtomic: number;

    if (params.amountAtomic !== undefined) {
      amountAtomic = Math.round(Number(params.amountAtomic));
    } else if (input.decimals === null) {
      // Si el cliente manda un mint, asumimos que ya viene en unidades atómicas.
      amountAtomic = Math.round(amount);
    } else {
      amountAtomic = Math.round(amount * Math.pow(10, input.decimals));
    }

    if (!Number.isSafeInteger(amountAtomic) || amountAtomic <= 0) {
      return json({ error: "Monto inválido para el token de entrada" }, 400);
    }

    const slippageBps = Number.isFinite(Number(params.slippageBps))
      ? Math.max(1, Math.min(5000, Math.round(Number(params.slippageBps))))
      : 50;

    const requestedProvider = String(params.provider || "auto").trim().toLowerCase();
    // En mainnet, el proveedor por defecto sigue siendo Jupiter; en devnet,
    // Raydium es el único con pools de prueba.
    const provider = requestedProvider === "jupiter" || requestedProvider === "raydium"
      ? requestedProvider
      : cluster === "mainnet-beta"
        ? "jupiter"
        : "raydium";

    if (provider === "jupiter") {
      if (cluster !== "mainnet-beta") {
        return json({
          simulated: true,
          provider: "jupiter",
          reason: "Jupiter solo opera en mainnet; en devnet se simula el swap.",
          cluster,
        });
      }

      const apiKey = Deno.env.get("JUPITER_API_KEY");
      const headers: Record<string, string> = { "Content-Type": "application/json" };

      // No mandamos el header vacío: Jupiter responde 401 Unauthorized.
      if (apiKey) headers["x-api-key"] = apiKey;

      const orderUrl =
        "https://api.jup.ag/swap/v2/order?" +
        new URLSearchParams({
          inputMint: input.mint,
          outputMint: output.mint,
          amount: amountAtomic.toString(),
          taker: owner,
          slippageBps: slippageBps.toString(),
        }).toString();

      const response = await fetch(orderUrl, { headers });
      const rawBody = await response.text();

      let order: Record<string, unknown> = {};

      try {
        order = rawBody ? JSON.parse(rawBody) : {};
      } catch (_e) {
        order = {};
      }

      if (!response.ok) {
        const detail =
          (order.error as string) ||
          (order.errorMessage as string) ||
          (order.message as string) ||
          rawBody.slice(0, 200) ||
          `HTTP ${response.status}`;

        console.error("Jupiter order failed:", response.status, detail);

        return json(
          {
            error: `Jupiter: ${detail}`,
            status: response.status,
          },
          response.status === 401 ? 502 : response.status
        );
      }

      // Jupiter puede responder 200 con un error de negocio (p. ej. saldo).
      const businessError =
        (order.error as string) || (order.errorMessage as string);

      if (businessError) {
        return json(
          {
            error: `Jupiter: ${businessError}`,
            code: order.errorCode,
          },
          400
        );
      }

      if (!order.transaction || !order.requestId) {
        return json({ error: "Jupiter no devolvió una transacción válida" }, 502);
      }

      return json({
        provider: "jupiter",
        transaction: order.transaction,
        transactions: [order.transaction],
        requestId: order.requestId,
        inputMint: input.mint,
        outputMint: output.mint,
        inAmount: order.inAmount ?? amountAtomic.toString(),
        outAmount: order.outAmount,
        priceImpactPct: order.priceImpactPct,
        cluster,
      });
    }

    // Raydium Trade API (mainnet o devnet). Non-native inputs/outputs need the
    // wallet's associated token account; the Trade API rejects routes without it.
    let inputAccount: string | undefined;
    let outputAccount: string | undefined;
    try {
      if (input.mint !== WRAPPED_SOL) {
        inputAccount = params.inputAccount ||
          getAssociatedTokenAddressSync(
            new PublicKey(input.mint),
            new PublicKey(owner),
            true,
          ).toBase58();
      }
      if (output.mint !== WRAPPED_SOL) {
        outputAccount = params.outputAccount ||
          getAssociatedTokenAddressSync(
            new PublicKey(output.mint),
            new PublicKey(owner),
            true,
          ).toBase58();
      }
    } catch {
      // Invalid mint/owner combinations fall through to the API error.
    }

    const built = await quoteAndBuildRaydium({
      cluster,
      owner,
      inputMint: input.mint,
      outputMint: output.mint,
      amountAtomic,
      slippageBps,
      inputAccount,
      outputAccount,
    });

    if (!built.ok) {
      if (cluster !== "mainnet-beta" && built.noRoute) {
        return json({
          simulated: true,
          provider: "raydium",
          reason:
            "Raydium no encontró ruta/liquidez para este par en devnet; se simula el swap.",
          cluster,
          detail: built.detail,
        });
      }
      return json({ error: built.detail, status: built.status }, built.status === 200 ? 502 : built.status);
    }

    return json({
      provider: "raydium",
      transaction: built.transactions[0],
      transactions: built.transactions,
      requestId: built.requestId,
      inputMint: input.mint,
      outputMint: output.mint,
      inAmount: built.quote?.inputAmount ?? String(amountAtomic),
      outAmount: built.quote?.outputAmount,
      priceImpactPct: built.quote?.priceImpactPct,
      cluster,
    });
  } catch (e) {
    console.error("EDGE ERROR:", e);
    return json(
      { error: e instanceof Error ? e.message : "Error desconocido" },
      500
    );
  }
});
