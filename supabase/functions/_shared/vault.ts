import { Buffer } from "node:buffer";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "npm:@solana/web3.js@1.99.0";
import bs58 from "npm:bs58@6.0.0";
import {
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "npm:@solana/spl-token@0.4.9";

export const VAULT_PROGRAM_ID = new PublicKey(
  Deno.env.get("VAULT_PROGRAM_ID") ||
    "dB4W6X19PphXLpSPZfe6ZjQkpBHpfHFDDeUddEGdqQA",
);

export const POLICY_SEED = "vault-policy";
export const VAULT_SEED = "vault";
const MAX_WORKFLOW_ID_BYTES = 64;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type VaultPolicy = {
  owner: PublicKey;
  workflowId: string;
  workflowHash: Uint8Array;
  destination: PublicKey;
  assetMint: PublicKey;
  maxPerRun: bigint;
  maxTotal: bigint;
  minIntervalSeconds: bigint;
  totalSpent: bigint;
  lastExecutionAt: bigint;
  expiresAt: bigint;
  paused: boolean;
  keeper: PublicKey | null;
};

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "authorization, x-client-info, apikey, content-type, x-cron-secret",
      "Content-Type": "application/json",
    },
  });
}

export function loadCrank(): Keypair {
  const raw = Deno.env.get("VAULT_CRANK_SECRET_KEY");
  if (!raw) throw new Error("VAULT_CRANK_SECRET_KEY is not configured");
  const value = raw.trim();
  if (value.startsWith("[")) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(value)));
  }
  return Keypair.fromSecretKey(bs58.decode(value));
}

export async function sha256(value: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof value === "string" ? textEncoder.encode(value) : value;
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
}

export async function getVaultAddresses(
  owner: PublicKey,
  workflowId: string,
): Promise<{ policy: PublicKey; vault: PublicKey; workflowHash: Uint8Array }> {
  const workflowHash = await sha256(workflowId);
  const policy = PublicKey.findProgramAddressSync(
    [Buffer.from(POLICY_SEED), owner.toBuffer(), Buffer.from(workflowHash)],
    VAULT_PROGRAM_ID,
  )[0];
  const vault = PublicKey.findProgramAddressSync(
    [Buffer.from(VAULT_SEED), owner.toBuffer(), Buffer.from(workflowHash)],
    VAULT_PROGRAM_ID,
  )[0];
  return { policy, vault, workflowHash };
}

/**
 * Builds the per-node workflow id. Over-long ids (UUID + "#" + UUID) are
 * compacted deterministically to fit the on-chain 64-byte limit. Keep this in
 * sync with src/lib/vault.ts.
 */
export function vaultScopeId(workflowId: string, nodeKey?: string | null): string {
  const base = String(workflowId || "").trim();
  const key = String(nodeKey || "").trim();
  if (!base) return base;
  const scoped = key ? `${base}#${key}` : base;
  if (Buffer.byteLength(scoped, "utf8") <= MAX_WORKFLOW_ID_BYTES) return scoped;
  return compactVaultScopeId(scoped);
}

export function compactVaultScopeId(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  const a = h1.toString(16).padStart(8, "0");
  const b = h2.toString(16).padStart(8, "0");
  return `wf${a}${b}`;
}

function readPubkey(data: Uint8Array, offset: number): PublicKey {
  return new PublicKey(data.subarray(offset, offset + 32));
}

export async function decodeVaultPolicy(
  data: Uint8Array,
): Promise<VaultPolicy | null> {
  const fixedLength = 8 + 32 + 4 + 32 + 32 + 32 + 8 * 6 + 1 + 1 + 1 + 1;
  if (data.length < fixedLength) return null;

  const expectedDiscriminator = await sha256("account:VaultPolicy");
  for (let index = 0; index < 8; index += 1) {
    if (data[index] !== expectedDiscriminator[index]) return null;
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 8;
  const owner = readPubkey(data, offset);
  offset += 32;
  const workflowIdLength = view.getUint32(offset, true);
  offset += 4;
  if (
    workflowIdLength > MAX_WORKFLOW_ID_BYTES ||
    offset + workflowIdLength > data.length
  ) {
    return null;
  }
  const workflowId = textDecoder.decode(
    data.subarray(offset, offset + workflowIdLength),
  );
  offset += workflowIdLength;
  const workflowHash = Uint8Array.from(data.subarray(offset, offset + 32));
  offset += 32;
  const destination = readPubkey(data, offset);
  offset += 32;
  const assetMint = readPubkey(data, offset);
  offset += 32;
  const maxPerRun = view.getBigUint64(offset, true);
  offset += 8;
  const maxTotal = view.getBigUint64(offset, true);
  offset += 8;
  const minIntervalSeconds = view.getBigInt64(offset, true);
  offset += 8;
  const totalSpent = view.getBigUint64(offset, true);
  offset += 8;
  const lastExecutionAt = view.getBigInt64(offset, true);
  offset += 8;
  const expiresAt = view.getBigInt64(offset, true);
  offset += 8;
  const paused = data[offset] === 1;
  offset += 1;
  const hasKeeper = data[offset] === 1;
  offset += 1;
  if (offset + (hasKeeper ? 32 : 0) + 2 > data.length) return null;
  const keeper = hasKeeper ? readPubkey(data, offset) : null;
  if (hasKeeper) offset += 32;

  return {
    owner,
    workflowId,
    workflowHash,
    destination,
    assetMint,
    maxPerRun,
    maxTotal,
    minIntervalSeconds,
    totalSpent,
    lastExecutionAt,
    expiresAt,
    paused,
    keeper,
  };
}

function encodeU64(value: number | bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value), 0);
  return buffer;
}

export async function buildExecuteTransferSolInstruction(args: {
  policy: PublicKey;
  vault: PublicKey;
  destination: PublicKey;
  crank: PublicKey;
  amountLamports: number | bigint;
}): Promise<TransactionInstruction> {
  const discriminator = (await sha256("global:execute_transfer_sol")).subarray(
    0,
    8,
  );
  return new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.policy, isSigner: false, isWritable: true },
      { pubkey: args.vault, isSigner: false, isWritable: true },
      { pubkey: args.destination, isSigner: false, isWritable: true },
      { pubkey: args.crank, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(discriminator),
      encodeU64(args.amountLamports),
    ]),
  });
}

export function getVaultTokenAccounts(
  mint: PublicKey,
  vault: PublicKey,
  destination: PublicKey,
) {
  return {
    vaultAta: getAssociatedTokenAddressSync(mint, vault, true),
    destinationAta: getAssociatedTokenAddressSync(mint, destination, true),
  };
}

export function buildCreateAtaInstruction(args: {
  payer: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
  ata: PublicKey;
}): TransactionInstruction {
  return createAssociatedTokenAccountInstruction(
    args.payer,
    args.ata,
    args.owner,
    args.mint,
    TOKEN_PROGRAM_ID,
  );
}

export async function buildExecuteTransferSplInstruction(args: {
  policy: PublicKey;
  vault: PublicKey;
  assetMint: PublicKey;
  vaultAta: PublicKey;
  destination: PublicKey;
  destinationAta: PublicKey;
  crank: PublicKey;
  amountBaseUnits: number | bigint;
}): Promise<TransactionInstruction> {
  const discriminator = (await sha256("global:execute_transfer_spl")).subarray(
    0,
    8,
  );
  return new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.policy, isSigner: false, isWritable: true },
      { pubkey: args.vault, isSigner: false, isWritable: true },
      { pubkey: args.assetMint, isSigner: false, isWritable: false },
      { pubkey: args.vaultAta, isSigner: false, isWritable: true },
      { pubkey: args.destination, isSigner: false, isWritable: false },
      { pubkey: args.destinationAta, isSigner: false, isWritable: true },
      { pubkey: args.crank, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(discriminator),
      encodeU64(args.amountBaseUnits),
    ]),
  });
}

export type SwapCpiPayload = {
  /** Indexes into the remaining accounts of the parent instruction. */
  accountIndexes: number[];
  /** Raw instruction data forwarded to the Raydium router. */
  data: Uint8Array;
};

function encodeBytes(values: Uint8Array): Buffer {
  const out = Buffer.alloc(4 + values.length);
  out.writeUInt32LE(values.length, 0);
  Buffer.from(values).copy(out, 4);
  return out;
}

/**
 * Builds `execute_swap`. The Raydium route is forwarded as CPI payloads and
 * the vault PDA is the only signer the program grants.
 */
export async function buildExecuteSwapInstruction(args: {
  policy: PublicKey;
  vault: PublicKey;
  destination: PublicKey;
  vaultInputAta: PublicKey;
  vaultOutputAta: PublicKey;
  destinationOutputAta: PublicKey;
  outputMint: PublicKey;
  swapProgram: PublicKey;
  crank: PublicKey;
  amountIn: number | bigint;
  minAmountOut: number | bigint;
  inputIsNative: boolean;
  outputIsNative: boolean;
  cpis: SwapCpiPayload[];
  remainingAccounts: { pubkey: PublicKey; isWritable: boolean }[];
}): Promise<TransactionInstruction> {
  const discriminator = (await sha256("global:execute_swap")).subarray(0, 8);
  const cpiBuffers: Buffer[] = [];
  for (const cpi of args.cpis) {
    cpiBuffers.push(encodeBytes(Uint8Array.from(cpi.accountIndexes)));
    cpiBuffers.push(encodeBytes(cpi.data));
  }
  const cpiCount = Buffer.alloc(4);
  cpiCount.writeUInt32LE(args.cpis.length, 0);

  const data = Buffer.concat([
    Buffer.from(discriminator),
    encodeU64(args.amountIn),
    encodeU64(args.minAmountOut),
    Buffer.from([args.inputIsNative ? 1 : 0, args.outputIsNative ? 1 : 0]),
    cpiCount,
    ...cpiBuffers,
  ]);

  const keys = [
    { pubkey: args.policy, isSigner: false, isWritable: true },
    { pubkey: args.vault, isSigner: false, isWritable: true },
    { pubkey: args.destination, isSigner: false, isWritable: true },
    { pubkey: args.vaultInputAta, isSigner: false, isWritable: true },
    { pubkey: args.vaultOutputAta, isSigner: false, isWritable: true },
    { pubkey: args.destinationOutputAta, isSigner: false, isWritable: true },
    { pubkey: args.outputMint, isSigner: false, isWritable: false },
    { pubkey: args.swapProgram, isSigner: false, isWritable: false },
    { pubkey: args.crank, isSigner: true, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ...args.remainingAccounts.map((account) => ({
      pubkey: account.pubkey,
      isSigner: false,
      isWritable: account.isWritable,
    })),
  ];

  return new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys,
    data,
  });
}
