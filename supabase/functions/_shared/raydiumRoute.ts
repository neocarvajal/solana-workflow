import { Buffer } from "node:buffer";
import {
  AddressLookupTableAccount,
  Connection,
  PublicKey,
  VersionedTransaction,
} from "npm:@solana/web3.js@1.99.0";

/** Canonical wrapped SOL mint used by Raydium for native SOL routes. */
export const WSOL_MINT = new PublicKey(
  "So11111111111111111111111111111111111111112",
);

const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey(
  "ComputeBudget111111111111111111111111111111",
);

/**
 * Raydium Route V2 router IDs. These must match the on-chain allowlist in
 * `programs/solana-flows-vault/src/constants.rs`.
 */
export const RAYDIUM_ROUTER_MAINNET = new PublicKey(
  "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS",
);
export const RAYDIUM_ROUTER_DEVNET = new PublicKey(
  "DRaybByLpbUL57LJARs3j8BitTxVfzBg351EaMr5UTCd",
);

export function raydiumTradeHost(cluster: string): string {
  return cluster === "mainnet-beta"
    ? "https://transaction-v1.raydium.io"
    : "https://transaction-v1-devnet.raydium.io";
}

export function raydiumRouterForCluster(cluster: string): PublicKey {
  return cluster === "mainnet-beta"
    ? RAYDIUM_ROUTER_MAINNET
    : RAYDIUM_ROUTER_DEVNET;
}

export type RaydiumQuote = {
  id?: string;
  data: {
    inputMint: string;
    outputMint: string;
    inputAmount: string;
    outputAmount: string;
    otherAmountThreshold: string;
    slippageBps?: number;
    priceImpactPct?: number | string;
    routePlan?: unknown[];
  };
};

export type RaydiumSwapBuild = {
  transaction: VersionedTransaction;
  addressLookupTables: AddressLookupTableAccount[];
};

export type RaydiumFailure = {
  ok: false;
  status: number;
  code: string;
  detail: string;
};

const LOOKUP_TABLE_META_SIZE = 56;

/**
 * Decodes an address lookup table without web3.js's BufferLayout path, which
 * fails with a DataView range error inside Deno's Edge runtime. Only the
 * `addresses` field is needed to resolve a v0 message's account keys.
 */
function decodeLookupTable(
  key: PublicKey,
  data: Uint8Array,
): AddressLookupTableAccount {
  if (
    data.length < LOOKUP_TABLE_META_SIZE ||
    (data.length - LOOKUP_TABLE_META_SIZE) % 32 !== 0
  ) {
    throw new Error(`invalid lookup table data (${data.length} bytes)`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const addresses: PublicKey[] = [];
  for (let offset = LOOKUP_TABLE_META_SIZE; offset < data.length; offset += 32) {
    addresses.push(new PublicKey(data.subarray(offset, offset + 32)));
  }
  return new AddressLookupTableAccount({
    key,
    state: {
      deactivationSlot: view.getBigUint64(4, true),
      lastExtendedSlot: view.getBigUint64(12, true),
      lastExtendedSlotStartIndex: data[20],
      authority: data[22] === 1 ? new PublicKey(data.subarray(23, 55)) : undefined,
      addresses,
    },
  });
}

function clampSlippage(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.max(1, Math.min(5000, Math.round(value)));
}

async function readJson(response: Response): Promise<any> {
  return await response.json().catch(() => null);
}

function errorDetail(body: any, status: number): string {
  return String(
    body?.msg || body?.error || body?.message || `HTTP ${status}`,
  );
}

export async function fetchRaydiumQuote(args: {
  cluster: string;
  inputMint: string;
  outputMint: string;
  amountAtomic: number | bigint;
  slippageBps: number;
}): Promise<{ ok: true; quote: RaydiumQuote } | RaydiumFailure> {
  const host = raydiumTradeHost(args.cluster);
  const url =
    `${host}/compute/swap-base-in?` +
    new URLSearchParams({
      inputMint: args.inputMint,
      outputMint: args.outputMint,
      amount: String(args.amountAtomic),
      slippageBps: String(clampSlippage(args.slippageBps)),
      txVersion: "V0",
    }).toString();

  const response = await fetch(url);
  const body = await readJson(response);

  if (!response.ok || !body?.success || !body?.data) {
    const detail = errorDetail(body, response.status);
    return {
      ok: false,
      status: response.status,
      code: /ROUTE_NOT_FOUND|NO_ROUTE|INSUFFICIENT/i.test(detail)
        ? "swap_route_not_found"
        : "swap_quote_failed",
      detail,
    };
  }

  return { ok: true, quote: body as RaydiumQuote };
}

/**
 * Builds the Raydium route transaction for `wallet`. When the vault is the
 * wallet it does not sign this transaction directly: the caller re-uses the
 * router instructions as CPI payloads for `execute_swap`.
 */
export async function buildRaydiumSwap(args: {
  cluster: string;
  connection: Connection;
  quote: RaydiumQuote;
  wallet: PublicKey;
  inputIsNative: boolean;
  outputIsNative: boolean;
  inputAccount?: PublicKey;
  outputAccount?: PublicKey;
  computeUnitPriceMicroLamports?: string;
}): Promise<
  { ok: true; build: RaydiumSwapBuild } | RaydiumFailure
> {
  const host = raydiumTradeHost(args.cluster);
  const payload: Record<string, unknown> = {
    computeUnitPriceMicroLamports:
      args.computeUnitPriceMicroLamports || "100000",
    // Raydium's builder expects the complete compute envelope, not `.data`.
    swapResponse: args.quote,
    txVersion: "V0",
    wallet: args.wallet.toBase58(),
    wrapSol: args.inputIsNative,
    unwrapSol: args.outputIsNative,
  };
  if (!args.inputIsNative && args.inputAccount) {
    payload.inputAccount = args.inputAccount.toBase58();
  }
  if (!args.outputIsNative && args.outputAccount) {
    payload.outputAccount = args.outputAccount.toBase58();
  }

  const response = await fetch(`${host}/transaction/swap-base-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await readJson(response);
  const encoded = Array.isArray(body?.data)
    ? body.data.find((entry: any) => typeof entry?.transaction === "string")
      ?.transaction
    : typeof body?.data?.transaction === "string"
      ? body.data.transaction
      : null;

  if (!response.ok || !body?.success || !encoded) {
    const detail = errorDetail(body, response.status);
    let code = "swap_build_failed";
    if (detail === "REQ_INPUT_ACCOUT_ERROR") {
      code = "swap_input_account_missing";
    } else if (detail === "REQ_OUTPUT_ACCOUT_ERROR") {
      code = "swap_output_account_missing";
    } else if (/ROUTE_NOT_FOUND|NO_ROUTE/i.test(detail)) {
      code = "swap_route_not_found";
    } else if (/SLIPPAGE/i.test(detail)) {
      code = "swap_invalid_slippage";
    }
    return { ok: false, status: response.status, code, detail };
  }

  const transaction = VersionedTransaction.deserialize(
    Buffer.from(encoded, "base64"),
  );

  const lookupKeys =
    "addressTableLookups" in transaction.message
      ? transaction.message.addressTableLookups.map((lookup) => lookup.accountKey)
      : [];

  const addressLookupTables: AddressLookupTableAccount[] = [];
  for (const lookupKey of lookupKeys) {
    const raw = await args.connection.getAccountInfo(lookupKey);
    if (!raw) {
      return {
        ok: false,
        status: 502,
        code: "swap_lookup_table_missing",
        detail: `Address lookup table ${lookupKey.toBase58()} is not available on this RPC.`,
      };
    }
    try {
      addressLookupTables.push(decodeLookupTable(lookupKey, raw.data));
    } catch (error) {
      return {
        ok: false,
        status: 502,
        code: "swap_lookup_table_invalid",
        detail: `Address lookup table ${lookupKey.toBase58()} could not be decoded (${raw.data.length} bytes): ${String(error)}`,
      };
    }
  }

  return { ok: true, build: { transaction, addressLookupTables } };
}

export type RouterAccountRef = {
  pubkey: PublicKey;
  isWritable: boolean;
};

export type RouterCpi = {
  data: Uint8Array;
  accounts: RouterAccountRef[];
};

/**
 * Resolves the Raydium-built route into the exact account list and data buffers
 * that `execute_swap` will forward as CPIs. The vault must be the only signer;
 * any other signer would be un-signable from the crank transaction.
 */
export function extractRouterCpis(args: {
  transaction: VersionedTransaction;
  addressLookupTables: AddressLookupTableAccount[];
  expectedRouter: PublicKey;
  expectedSigner: PublicKey;
}):
  | { ok: true; program: PublicKey; cpis: RouterCpi[] }
  | { ok: false; code: string; detail: string } {
  const { transaction, addressLookupTables, expectedRouter, expectedSigner } =
    args;
  const message = transaction.message;
  const keys = message.getAccountKeys({
    addressLookupTableAccounts: addressLookupTables,
  });

  let program: PublicKey | null = null;
  const cpis: RouterCpi[] = [];

  for (const instruction of message.compiledInstructions) {
    const instructionProgram = keys.get(instruction.programIdIndex);
    if (instructionProgram.equals(COMPUTE_BUDGET_PROGRAM_ID)) continue;

    if (!program) program = instructionProgram;
    if (!instructionProgram.equals(program)) {
      return {
        ok: false,
        code: "swap_unsupported_route",
        detail: `The route uses multiple programs (${program.toBase58()}, ${instructionProgram.toBase58()}).`,
      };
    }

    const accounts: RouterAccountRef[] = [];
    for (const index of instruction.accountKeyIndexes) {
      const pubkey = keys.get(index);
      const isSigner = message.isAccountSigner(index);
      if (pubkey.equals(expectedSigner) && !isSigner) {
        return {
          ok: false,
          code: "swap_route_signer_mismatch",
          detail: "The vault is not a signer in the Raydium route.",
        };
      }
      if (!pubkey.equals(expectedSigner) && isSigner) {
        return {
          ok: false,
          code: "swap_unexpected_signer",
          detail: `The route requires an extra signer: ${pubkey.toBase58()}`,
        };
      }
      accounts.push({ pubkey, isWritable: message.isAccountWritable(index) });
    }

    cpis.push({ data: instruction.data, accounts });
  }

  if (!program) {
    return {
      ok: false,
      code: "swap_unsupported_route",
      detail: "The Raydium route did not contain any swap instructions.",
    };
  }
  if (!program.equals(expectedRouter)) {
    return {
      ok: false,
      code: "swap_invalid_router",
      detail: `Unexpected router ${program.toBase58()}; expected ${expectedRouter.toBase58()}.`,
    };
  }

  return { ok: true, program, cpis };
}
