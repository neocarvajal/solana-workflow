import { Buffer } from "node:buffer";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  Transaction,
  TransactionMessage,
  TransactionInstruction,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "npm:@solana/web3.js@1.99.0";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "npm:@solana/spl-token@0.4.9";
import {
  buildCreateAtaInstruction,
  buildExecuteSwapInstruction,
  buildExecuteTransferSolInstruction,
  buildExecuteTransferSplInstruction,
  decodeVaultPolicy,
  getVaultAddresses,
  getVaultTokenAccounts,
  json,
  loadCrank,
  VAULT_PROGRAM_ID,
  type SwapCpiPayload,
} from "../_shared/vault.ts";
import {
  buildRaydiumSwap,
  extractRouterCpis,
  fetchRaydiumQuote,
  raydiumRouterForCluster,
  WSOL_MINT,
} from "../_shared/raydiumRoute.ts";
import {
  isAssetSupportedOnCluster,
  normalizeVaultAsset,
  VAULT_ASSETS,
} from "../_shared/vaultTokens.ts";

function unauthorized() {
  return json({ error: "Unauthorized" }, 401);
}

/**
 * The Supabase gateway verifies the JWT signature before invoking this function
 * (default verify_jwt). Read the role from the already-verified token so the
 * function also works when the platform injects a rotated service key.
 */
function jwtRole(token: string): string | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded =
      normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return typeof payload.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  if (Deno.env.get("VAULT_EXECUTION_ENABLED") !== "true") {
    return json(
      {
        error: "Vault execution is disabled",
        code: "VAULT_EXECUTION_DISABLED",
        note: "Kill switch operativo: la ejecución de la bóveda está en pausa en el servidor.",
      },
      503,
    );
  }

  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const cronSecret = Deno.env.get("CRON_SECRET");
  const authorization = req.headers.get("authorization") || "";
  const bearer = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const authorized =
    (serviceKey && authorization === `Bearer ${serviceKey}`) ||
    (bearer && jwtRole(bearer) === "service_role") ||
    (cronSecret && req.headers.get("x-cron-secret") === cronSecret);
  if (!authorized) return unauthorized();

  try {
    const body = await req.json();
    const ownerWallet = String(body.owner_wallet || "");
    const workflowId = String(body.workflow_id || "");
    const assetSymbol = normalizeVaultAsset(body.asset || "SOL");
    const cluster = Deno.env.get("SOLANA_CLUSTER") || "devnet";
    const rawAmount = body.amount_base_units ?? body.amount_lamports;
    const amountBaseUnits = Number(rawAmount);
    const requestedDestination = body.destination
      ? String(body.destination)
      : null;

    if (!ownerWallet) throw new Error("owner_wallet is required");
    if (!workflowId || workflowId.length > 64) {
      throw new Error("workflow_id is required and must be at most 64 bytes");
    }
    if (!assetSymbol) {
      return json(
        {
          error: "unsupported_asset",
          note: "Activos compatibles: SOL, USDC, JUP, BONK.",
        },
        400,
      );
    }
    if (!isAssetSupportedOnCluster(assetSymbol, cluster)) {
      return json(
        {
          error: "asset_not_available_on_network",
          asset: assetSymbol,
          cluster,
          note: `${assetSymbol} no tiene un mint SPL válido en ${cluster}.`,
        },
        400,
      );
    }
    if (
      !Number.isSafeInteger(amountBaseUnits) ||
      amountBaseUnits <= 0
    ) {
      throw new Error("amount_base_units must be a positive safe integer");
    }

    const asset = VAULT_ASSETS[assetSymbol];
    const assetMint = new PublicKey(asset.mint);
    const owner = new PublicKey(ownerWallet);
    const addresses = await getVaultAddresses(owner, workflowId);
    const rpcUrl =
      Deno.env.get("SOLANA_RPC_URL") || "https://api.devnet.solana.com";
    const connection = new Connection(rpcUrl, "confirmed");

    const policyAccount = await connection.getAccountInfo(addresses.policy);
    if (!policyAccount) {
      return json({ error: "Vault policy not found", code: "POLICY_NOT_FOUND" }, 404);
    }
    if (!policyAccount.owner.equals(VAULT_PROGRAM_ID)) {
      return json({ error: "Policy belongs to another program" }, 400);
    }
    const policy = await decodeVaultPolicy(policyAccount.data);
    if (!policy) return json({ error: "Invalid vault policy" }, 400);

    if (!policy.owner.equals(owner)) {
      return json({ error: "Policy owner mismatch" }, 400);
    }
    if (!Buffer.from(policy.workflowHash).equals(Buffer.from(addresses.workflowHash))) {
      return json({ error: "Workflow hash mismatch" }, 400);
    }
    if (!policy.assetMint.equals(assetMint)) {
      return json(
        {
          error: "asset_mint_mismatch",
          note: "El activo solicitado no coincide con el mint autorizado por la política.",
          policyAssetMint: policy.assetMint.toBase58(),
          requestedAssetMint: assetMint.toBase58(),
        },
        400,
      );
    }

    const destination = requestedDestination
      ? new PublicKey(requestedDestination)
      : policy.destination;
    if (!destination.equals(policy.destination)) {
      return json({ error: "Destination is not authorized by the policy" }, 400);
    }

    const crank = loadCrank();
    if (policy.keeper && !policy.keeper.equals(crank.publicKey)) {
      return json({ error: "Crank is not the authorized keeper" }, 403);
    }
    if (policy.paused) {
      return json({ error: "Vault policy is paused", code: "POLICY_PAUSED" }, 409);
    }

    const now = BigInt(Math.floor(Date.now() / 1000));
    if (policy.expiresAt > 0n && policy.expiresAt <= now) {
      return json({ error: "Vault policy has expired" }, 409);
    }
    if (
      policy.minIntervalSeconds > 0n &&
      policy.lastExecutionAt > 0n &&
      policy.lastExecutionAt + policy.minIntervalSeconds > now
    ) {
      return json({ error: "Vault minimum interval has not elapsed" }, 429);
    }

    const amount = BigInt(amountBaseUnits);
    if (amount > policy.maxPerRun) {
      return json({ error: "Amount exceeds max_per_run" }, 400);
    }
    if (policy.totalSpent + amount > policy.maxTotal) {
      return json({ error: "Amount exceeds max_total" }, 400);
    }

    const crankBalance = await connection.getBalance(crank.publicKey);
    const MIN_CRANK_LAMPORTS = 10_000_000; // 0.01 SOL: margen para fees de red
    if (crankBalance < MIN_CRANK_LAMPORTS) {
      return json(
        {
          error: "execution_infrastructure_unavailable",
          code: "execution_infrastructure_unavailable",
          note:
            "El servicio de ejecución automática no está disponible temporalmente. Intenta de nuevo en unos minutos.",
          balanceLamports: crankBalance,
          minLamports: MIN_CRANK_LAMPORTS,
        },
        503,
      );
    }

    const action = String(body.action || "transfer").toLowerCase();

    if (action === "swap") {
      const targetRaw = String(body.to || body.output_mint || "").trim();
      if (!targetRaw) {
        return json(
          {
            error: "swap_target_required",
            code: "swap_target_required",
            note: "Indica el activo de destino del swap.",
          },
          400,
        );
      }

      const targetSymbol = normalizeVaultAsset(targetRaw);
      let outputMint: PublicKey;
      let outputLabel = targetRaw.toUpperCase();
      if (targetSymbol) {
        if (!isAssetSupportedOnCluster(targetSymbol, cluster)) {
          return json(
            {
              error: "target_not_available_on_network",
              code: "target_not_available_on_network",
              asset: targetSymbol,
              cluster,
              note: `${targetSymbol} no tiene un mint SPL válido en ${cluster}.`,
            },
            400,
          );
        }
        outputMint = new PublicKey(VAULT_ASSETS[targetSymbol].mint);
        outputLabel = targetSymbol;
      } else {
        let parsed: PublicKey | null = null;
        try {
          parsed = new PublicKey(targetRaw);
        } catch {
          parsed = null;
        }
        if (!parsed) {
          return json(
            {
              error: "unsupported_target_asset",
              code: "unsupported_target_asset",
              note: "Usa SOL, USDC, JUP, BONK o un mint SPL válido.",
            },
            400,
          );
        }
        outputMint = parsed;
      }

      if (outputMint.equals(assetMint)) {
        return json(
          {
            error: "swap_same_asset",
            code: "swap_same_asset",
            note: "El activo de origen y el de destino deben ser distintos.",
          },
          400,
        );
      }

      const inputIsNative = assetMint.equals(PublicKey.default);
      const outputIsNative = outputMint.equals(PublicKey.default);
      const inputTradeMint = inputIsNative ? WSOL_MINT : assetMint;
      const outputTradeMint = outputIsNative ? WSOL_MINT : outputMint;

      if (!outputIsNative) {
        const outputMintAccount = await connection.getAccountInfo(outputMint);
        if (
          !outputMintAccount ||
          !outputMintAccount.owner.equals(TOKEN_PROGRAM_ID) ||
          outputMintAccount.data.length !== 82
        ) {
          return json(
            {
              error: "target_not_available_on_network",
              code: "target_not_available_on_network",
              asset: outputLabel,
              cluster,
              note: `${outputLabel} no es un mint SPL inicializado en ${cluster}.`,
            },
            400,
          );
        }
      }

      const instructions: TransactionInstruction[] = [];

      // The vault must already hold the input. Native SOL is checked against the
      // vault lamports, SPL against its existing input ATA.
      let vaultInputAta = addresses.vault;
      if (!inputIsNative) {
        const inputAccounts = getVaultTokenAccounts(
          assetMint,
          addresses.vault,
          destination,
        );
        vaultInputAta = inputAccounts.vaultAta;
        const inputAccount = await connection.getAccountInfo(vaultInputAta);
        if (!inputAccount) {
          return json(
            {
              error: "vault_token_account_missing",
              code: "vault_token_account_missing",
              note: "La bóveda no tiene un ATA para el activo de origen. Deposita tokens primero.",
            },
            400,
          );
        }
        const inputBalance = await connection.getTokenAccountBalance(
          vaultInputAta,
        );
        if (BigInt(inputBalance.value.amount) < amount) {
          return json(
            {
              error: "insufficient_vault_balance",
              code: "insufficient_vault_balance",
              note: "La bóveda no tiene saldo suficiente del activo de origen.",
            },
            400,
          );
        }
      } else {
        const [vaultBalance, rentExemption] = await Promise.all([
          connection.getBalance(addresses.vault),
          connection.getMinimumBalanceForRentExemption(0),
        ]);
        if (vaultBalance - amountBaseUnits < rentExemption) {
          return json(
            { error: "Vault would fall below rent exemption" },
            400,
          );
        }
      }

      // Las ATAs necesarias deben prepararse por adelantado (pagadas por el
      // usuario). No las crea el crank: evita subsidiar rent y que el flujo
      // falle cuando el crank se queda sin SOL.
      const missingAtas: Array<{ mint: string; owner: string; ata: string; role: string }> = [];
      const checkedAtas = new Set<string>();
      const ensureAta = async (
        mint: PublicKey,
        ataOwner: PublicKey,
        role: string,
      ): Promise<PublicKey> => {
        const ata = getAssociatedTokenAddressSync(mint, ataOwner, true);
        const key = ata.toBase58();
        if (checkedAtas.has(key)) return ata;
        checkedAtas.add(key);
        const info = await connection.getAccountInfo(ata);
        if (!info) {
          missingAtas.push({
            mint: mint.toBase58(),
            owner: ataOwner.toBase58(),
            ata: key,
            role,
          });
        }
        return ata;
      };

      let vaultOutputAta = addresses.vault;
      let destinationOutputAta = destination;
      if (!outputIsNative) {
        vaultOutputAta = await ensureAta(outputMint, addresses.vault, "vault_output");
        destinationOutputAta = await ensureAta(outputMint, destination, "destination_output");
      }
      // Para SOL nativo el router crea y cierra por sí mismo una cuenta WSOL
      // temporal, pagada con el buffer SOL de la bóveda. No exigimos una ATA
      // WSOL permanente: el router la cerraría en la primera ejecución y las
      // ejecuciones siguientes quedarían bloqueadas por "swap_accounts_not_prepared".

      if (missingAtas.length > 0) {
        return json(
          {
            error: "swap_accounts_not_prepared",
            code: "swap_accounts_not_prepared",
            missingAtas,
            note:
              "Faltan cuentas de token (ATA) necesarias para el swap. Prepáralas una sola vez desde la configuración del vault (el usuario paga el rent).",
          },
          400,
        );
      }

      const slippageBps = Number(body.slippage_bps ?? 100);
      const quoteResult = await fetchRaydiumQuote({
        cluster,
        inputMint: inputTradeMint.toBase58(),
        outputMint: outputTradeMint.toBase58(),
        amountAtomic: amount,
        slippageBps,
      });
      if (!quoteResult.ok) {
        return json(
          {
            error: quoteResult.code,
            code: quoteResult.code,
            detail: quoteResult.detail,
            provider: "raydium",
            cluster,
            note:
              quoteResult.code === "swap_route_not_found"
                ? "Raydium no encontró una ruta de liquidez para este par en la red actual."
                : "No se pudo cotizar el swap en Raydium.",
          },
          quoteResult.status === 200 ? 502 : quoteResult.status,
        );
      }

      const quote = quoteResult.quote;
      const quoteData = quote.data;
      if (
        !quoteData?.outputAmount ||
        !quoteData?.otherAmountThreshold ||
        BigInt(quoteData.outputAmount) <= 0n
      ) {
        return json(
          {
            error: "swap_route_not_found",
            code: "swap_route_not_found",
            provider: "raydium",
            cluster,
          },
          400,
        );
      }

      // Rechaza rutas con impacto de precio anómalo (típico de pools de devnet
      // desbalanceados) antes de firmar cualquier transacción.
      const maxPriceImpactPct = Number(
        Deno.env.get("MAX_SWAP_PRICE_IMPACT_PCT") ?? 5,
      );
      if (Number.isFinite(maxPriceImpactPct) && maxPriceImpactPct > 0) {
        const priceImpactPct = Number(quoteData.priceImpactPct);
        if (
          Number.isFinite(priceImpactPct) &&
          priceImpactPct > maxPriceImpactPct
        ) {
          return json(
            {
              error: "swap_price_impact_too_high",
              code: "swap_price_impact_too_high",
              priceImpactPct,
              maxPriceImpactPct,
              note: `La ruta tiene un impacto de precio de ${priceImpactPct.toFixed(2)}%, por encima del límite de ${maxPriceImpactPct}%. No se ejecutó el swap para proteger tu saldo.`,
            },
            400,
          );
        }
      }

      const minAmountOut =
        body.min_amount_out !== undefined && body.min_amount_out !== null
          ? BigInt(String(body.min_amount_out))
          : BigInt(quoteData.otherAmountThreshold);

      const buildResult = await buildRaydiumSwap({
        cluster,
        connection,
        quote,
        wallet: addresses.vault,
        inputIsNative,
        outputIsNative,
        inputAccount: inputIsNative ? undefined : vaultInputAta,
        outputAccount: outputIsNative ? undefined : vaultOutputAta,
      });
      if (!buildResult.ok) {
        return json(
          {
            error: buildResult.code,
            code: buildResult.code,
            detail: buildResult.detail,
            provider: "raydium",
            cluster,
          },
          buildResult.status === 200 ? 502 : buildResult.status,
        );
      }

      const expectedRouter = raydiumRouterForCluster(cluster);
      const extracted = extractRouterCpis({
        transaction: buildResult.build.transaction,
        addressLookupTables: buildResult.build.addressLookupTables,
        expectedRouter,
        expectedSigner: addresses.vault,
      });
      if (!extracted.ok) {
        return json(
          {
            error: extracted.code,
            code: extracted.code,
            detail: extracted.detail,
            provider: "raydium",
            cluster,
          },
          400,
        );
      }

      const remainingAccounts: { pubkey: PublicKey; isWritable: boolean }[] =
        [];
      const indexByKey = new Map<string, number>();
      const cpis: SwapCpiPayload[] = [];
      for (const cpi of extracted.cpis) {
        const accountIndexes: number[] = [];
        for (const account of cpi.accounts) {
          const key = account.pubkey.toBase58();
          let index = indexByKey.get(key);
          if (index === undefined) {
            index = remainingAccounts.length;
            indexByKey.set(key, index);
            remainingAccounts.push({
              pubkey: account.pubkey,
              isWritable: account.isWritable,
            });
          } else if (account.isWritable) {
            remainingAccounts[index].isWritable = true;
          }
          accountIndexes.push(index);
        }
        cpis.push({ accountIndexes, data: cpi.data });
      }

      instructions.push(
        await buildExecuteSwapInstruction({
          policy: addresses.policy,
          vault: addresses.vault,
          destination,
          vaultInputAta,
          vaultOutputAta,
          destinationOutputAta,
          outputMint: outputTradeMint,
          swapProgram: extracted.program,
          crank: crank.publicKey,
          amountIn: amount,
          minAmountOut,
          inputIsNative,
          outputIsNative,
          cpis,
          remainingAccounts,
        }),
      );

      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      const message = new TransactionMessage({
        payerKey: crank.publicKey,
        recentBlockhash: blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
          ...instructions,
        ],
      }).compileToV0Message(buildResult.build.addressLookupTables);
      const transaction = new VersionedTransaction(message);
      const serialized = transaction.serialize();
      if (serialized.length > 1232) {
        return json(
          {
            error: "swap_transaction_too_large",
            code: "swap_transaction_too_large",
            size: serialized.length,
            note: "La ruta necesita demasiadas cuentas para una transacción atómica. Prueba otro par o reduce el slippage.",
          },
          400,
        );
      }
      transaction.sign([crank]);
      const signature = await connection.sendRawTransaction(
        transaction.serialize(),
        { skipPreflight: false, maxRetries: 5 },
      );
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        "confirmed",
      );

      return json({
        ok: true,
        action: "swap",
        provider: "raydium",
        signature,
        policy: addresses.policy.toBase58(),
        vault: addresses.vault.toBase58(),
        destination: destination.toBase58(),
        asset: assetSymbol,
        to: outputLabel,
        input_mint: inputTradeMint.toBase58(),
        output_mint: outputTradeMint.toBase58(),
        amount_in_base_units: amount.toString(),
        amount_base_units: amount.toString(),
        expected_amount_out: quoteData.outputAmount,
        min_amount_out: minAmountOut.toString(),
        input_is_native: inputIsNative,
        output_is_native: outputIsNative,
        price_impact_pct: quoteData.priceImpactPct ?? null,
        transaction_size: serialized.length,
      });
    }

    const instructions = [];
    let programAmount = amountBaseUnits;

    if (assetSymbol === "SOL") {
      const [vaultBalance, rentExemption] = await Promise.all([
        connection.getBalance(addresses.vault),
        connection.getMinimumBalanceForRentExemption(0),
      ]);
      if (vaultBalance - amountBaseUnits < rentExemption) {
        return json({ error: "Vault would fall below rent exemption" }, 400);
      }
      instructions.push(
        await buildExecuteTransferSolInstruction({
          policy: addresses.policy,
          vault: addresses.vault,
          destination,
          crank: crank.publicKey,
          amountLamports: amountBaseUnits,
        }),
      );
    } else {
      const mintAccount = await connection.getAccountInfo(assetMint);
      if (
        !mintAccount ||
        !mintAccount.owner.equals(TOKEN_PROGRAM_ID) ||
        mintAccount.data.length !== 82
      ) {
        return json(
          {
            error: "asset_not_available_on_network",
            asset: assetSymbol,
            cluster,
            note: `${assetSymbol} no es un mint SPL inicializado en ${cluster}.`,
          },
          400,
        );
      }

      const { vaultAta, destinationAta } = getVaultTokenAccounts(
        assetMint,
        addresses.vault,
        destination,
      );
      const [vaultAtaAccount, destinationAtaAccount, vaultTokenBalance] =
        await Promise.all([
          connection.getAccountInfo(vaultAta),
          connection.getAccountInfo(destinationAta),
          connection.getTokenAccountBalance(vaultAta),
        ]);
      if (!vaultAtaAccount) {
        return json(
          {
            error: "vault_token_account_missing",
            note: "La bóveda no tiene un ATA para este activo. Deposita tokens primero.",
          },
          400,
        );
      }
      if (BigInt(vaultTokenBalance.value.amount) < amount) {
        return json({ error: "Insufficient token balance in vault" }, 400);
      }
      if (!destinationAtaAccount) {
        instructions.push(
          buildCreateAtaInstruction({
            payer: crank.publicKey,
            owner: destination,
            mint: assetMint,
            ata: destinationAta,
          }),
        );
      }
      instructions.push(
        await buildExecuteTransferSplInstruction({
          policy: addresses.policy,
          vault: addresses.vault,
          assetMint,
          vaultAta,
          destination,
          destinationAta,
          crank: crank.publicKey,
          amountBaseUnits,
        }),
      );
    }

    const transaction = new Transaction().add(...instructions);
    const signature = await sendAndConfirmTransaction(
      connection,
      transaction,
      [crank],
      { commitment: "confirmed", maxRetries: 5 },
    );

    return json({
      ok: true,
      signature,
      policy: addresses.policy.toBase58(),
      vault: addresses.vault.toBase58(),
      destination: destination.toBase58(),
      asset: assetSymbol,
      amount_base_units: programAmount,
      amount_lamports: assetSymbol === "SOL" ? programAmount : undefined,
    });
  } catch (error) {
    console.error("execute-vault failed", error);
    const logs =
      error && typeof error === "object" && "logs" in error
        ? (error as { logs?: unknown }).logs
        : undefined;
    return json(
      {
        error: error instanceof Error ? error.message : String(error),
        logs,
      },
      500,
    );
  }
});
