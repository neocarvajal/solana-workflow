import { Buffer } from "buffer";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { connection as appConnection } from "@/lib/solana";
import {
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

export const VAULT_PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_VAULT_PROGRAM_ID ||
    "dB4W6X19PphXLpSPZfe6ZjQkpBHpfHFDDeUddEGdqQA",
);

const POLICY_SEED = "vault-policy";
const VAULT_SEED = "vault";
const MAX_WORKFLOW_ID_BYTES = 64;
const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Unique marker so a landed transaction can be recognised after a wallet/RPC error. */
function makeTxReference(): string {
  const uuid = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  return `solflows-vault:${uuid}`;
}

export type VaultPolicy = {
  owner: string;
  workflowId: string;
  workflowHash: Uint8Array;
  destination: string;
  assetMint: string;
  maxPerRun: bigint;
  maxTotal: bigint;
  minIntervalSeconds: bigint;
  totalSpent: bigint;
  lastExecutionAt: bigint;
  expiresAt: bigint;
  paused: boolean;
  keeper: string | null;
  vaultBump: number;
  bump: number;
};

export type VaultAddresses = {
  policy: PublicKey;
  vault: PublicKey;
  workflowHash: Uint8Array;
};

export type VaultSnapshot = VaultAddresses & {
  policyData: VaultPolicy | null;
  balanceLamports: number;
  rentExemptionLamports: number;
  /** Vault ATA balance in the policy's smallest token unit; null for SOL. */
  tokenBalanceBaseUnits: bigint | null;
};

export type VaultWallet = {
  publicKey: PublicKey | null;
  sendTransaction: (
    transaction: Transaction,
    connection: Connection,
    options?: { skipPreflight?: boolean; preflightCommitment?: string },
  ) => Promise<string>;
};

async function sha256(value: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof value === "string" ? textEncoder.encode(value) : value;
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return new Uint8Array(digest);
}

export function vaultScopeId(workflowId: string, nodeKey?: string | null): string {
  const base = String(workflowId || "").trim();
  const key = String(nodeKey || "").trim();
  if (!base) return base;
  const scoped = key ? `${base}#${key}` : base;
  // The on-chain program stores this id as a string and rejects more than 64
  // bytes. UUID workflow ids + UUID node keys (36 + 1 + 36) exceed that, so we
  // derive a compact, deterministic id only for the over-long cases. Short ids
  // (e.g. "#alert-1") are returned unchanged so existing policies stay valid.
  if (Buffer.byteLength(scoped, "utf8") <= MAX_WORKFLOW_ID_BYTES) return scoped;
  return compactVaultScopeId(scoped);
}

/**
 * Deterministic short identifier for scoped ids that exceed the on-chain
 * 64-byte limit. Must stay byte-for-byte in sync with the Deno copy in
 * supabase/functions/_shared/vault.ts (both sides derive the same PDA).
 */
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

export function vaultScopeLabel(nodeKey?: string | null): string {
  const key = String(nodeKey || "").trim();
  return key ? `nodo ${key}` : "workflow";
}

export async function getVaultAddresses(
  owner: PublicKey,
  workflowId: string,
  nodeKey?: string | null,
): Promise<VaultAddresses> {
  const scopedId = vaultScopeId(workflowId, nodeKey);
  const workflowHash = await sha256(scopedId);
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

function encodeU32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);
  return buffer;
}

function encodeU64(value: number | bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value), 0);
  return buffer;
}

function encodeI64(value: number | bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigInt64LE(BigInt(value), 0);
  return buffer;
}

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([encodeU32(bytes.length), bytes]);
}

function encodeOptionPubkey(value: PublicKey | null | undefined): Buffer {
  return value
    ? Buffer.concat([Buffer.from([1]), value.toBuffer()])
    : Buffer.from([0]);
}

async function discriminator(name: string): Promise<Buffer> {
  const hash = await sha256(`global:${name}`);
  return Buffer.from(hash.subarray(0, 8));
}

export function solToLamports(value: string | number): number {
  const raw = String(value).trim();
  if (!/^\d*(\.\d*)?$/.test(raw) || raw === "" || raw === ".") {
    throw new Error("Importe SOL inválido");
  }
  const [whole, fraction = ""] = raw.split(".");
  const padded = (fraction + "000000000").slice(0, 9);
  const lamports = Number(whole || "0") * 1_000_000_000 + Number(padded || "0");
  if (!Number.isSafeInteger(lamports)) {
    throw new Error("El importe SOL es demasiado grande");
  }
  return lamports;
}

export function lamportsToSol(lamports: number | bigint, digits = 6): string {
  const value = Number(lamports) / 1_000_000_000;
  return value.toFixed(digits).replace(/\.?0+$/, "");
}

function readPubkey(data: Uint8Array, offset: number): PublicKey {
  return new PublicKey(data.subarray(offset, offset + 32));
}

export function decodeVaultPolicy(data: Uint8Array): VaultPolicy | null {
  const fixedLength = 8 + 32 + 4 + 32 + 32 + 32 + 8 * 6 + 1 + 1 + 1 + 1;
  if (data.length < fixedLength) {
    return null;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 8;
  const owner = readPubkey(data, offset);
  offset += 32;
  const workflowIdLength = view.getUint32(offset, true);
  offset += 4;
  if (workflowIdLength > MAX_WORKFLOW_ID_BYTES || offset + workflowIdLength > data.length) {
    return null;
  }
  const workflowId = textDecoder.decode(data.subarray(offset, offset + workflowIdLength));
  offset += workflowIdLength;
  const workflowHash = data.subarray(offset, offset + 32);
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
  const keeper = hasKeeper ? readPubkey(data, offset).toBase58() : null;
  if (hasKeeper) offset += 32;
  const vaultBump = data[offset];
  offset += 1;
  const bump = data[offset];

  return {
    owner: owner.toBase58(),
    workflowId,
    workflowHash,
    destination: destination.toBase58(),
    assetMint: assetMint.toBase58(),
    maxPerRun,
    maxTotal,
    minIntervalSeconds,
    totalSpent,
    lastExecutionAt,
    expiresAt,
    paused,
    keeper,
    vaultBump,
    bump,
  };
}

export type VaultActivity = {
  signature: string;
  blockTime: number | null;
  err: unknown | null;
};

export async function fetchVaultActivity(
  vault: PublicKey,
  limit = 5,
  connection: Connection = appConnection,
): Promise<VaultActivity[]> {
  const signatures = await connection.getSignaturesForAddress(vault, { limit });
  return signatures.map((entry) => ({
    signature: entry.signature,
    blockTime: entry.blockTime ?? null,
    err: entry.err ?? null,
  }));
}

export async function fetchVaultSnapshot(
  owner: PublicKey,
  workflowId: string,
  connection?: Connection,
  nodeKey?: string | null,
): Promise<VaultSnapshot> {
  const conn = connection || appConnection;
  const addresses = await getVaultAddresses(owner, workflowId, nodeKey);
  const [account, balanceLamports, rentExemptionLamports] = await Promise.all([
    conn.getAccountInfo(addresses.policy),
    conn.getBalance(addresses.vault),
    conn.getMinimumBalanceForRentExemption(0),
  ]);

  if (account && !account.owner.equals(VAULT_PROGRAM_ID)) {
    throw new Error("La cuenta de política no pertenece al programa de bóveda");
  }
  const policyData = account ? decodeVaultPolicy(account.data) : null;
  if (account && !policyData) {
    throw new Error("No se pudo leer la política de la bóveda");
  }

  let tokenBalanceBaseUnits: bigint | null = null;
  if (policyData && policyData.assetMint !== PublicKey.default.toBase58()) {
    const mint = new PublicKey(policyData.assetMint);
    const vaultAta = getAssociatedTokenAddressSync(mint, addresses.vault, true);
    const ataAccount = await conn.getAccountInfo(vaultAta);
    tokenBalanceBaseUnits = ataAccount
      ? BigInt((await conn.getTokenAccountBalance(vaultAta)).value.amount)
      : BigInt(0);
  }

  return {
    ...addresses,
    policyData,
    balanceLamports,
    rentExemptionLamports,
    tokenBalanceBaseUnits,
  };
}

/** True when an on-chain policy already exists for this workflow. */
export async function isVaultConfigured(
  owner: PublicKey,
  workflowId: string,
  connection: Connection = appConnection,
  nodeKey?: string | null,
): Promise<boolean> {
  const snapshot = await fetchVaultSnapshot(owner, workflowId, connection, nodeKey);
  return Boolean(snapshot.policyData);
}

export type VaultRequirement = {
  /** True when the vault used by this node (global or node-scoped) has a policy. */
  configured: boolean;
  /** True when the workflow global vault has a policy with available balance. */
  globalFunded: boolean;
};

/**
 * Resolves what a transfer/swap node needs, honoring its `useGlobalVault` switch.
 * When a node-scoped vault is missing, also reports whether the global vault
 * already has funds so the UI can suggest enabling the switch.
 */
export async function getVaultRequirement(
  owner: PublicKey,
  workflowId: string,
  nodeKey?: string | null,
  useGlobalVault = false,
  connection: Connection = appConnection,
): Promise<VaultRequirement> {
  const effective = await fetchVaultSnapshot(
    owner,
    workflowId,
    connection,
    useGlobalVault ? null : nodeKey,
  );
  if (useGlobalVault || effective.policyData) {
    return { configured: Boolean(effective.policyData), globalFunded: false };
  }
  const global = await fetchVaultSnapshot(owner, workflowId, connection);
  const hasFunds =
    (global.tokenBalanceBaseUnits ?? BigInt(0)) > BigInt(0) ||
    global.balanceLamports - global.rentExemptionLamports > 0;
  return { configured: false, globalFunded: Boolean(global.policyData) && hasFunds };
}

/**
 * Waits for a signature using HTTP signature statuses only.
 *
 * Wallet adapters such as Phantom broadcast through their own RPC and may use a
 * fresher blockhash than the one attached here. `connection.confirmTransaction`
 * with a blockhash strategy then throws `TransactionExpiredBlockheightExceededError`
 * (or its devnet WebSocket subscription drops) even though the transaction
 * already landed. Polling `getSignatureStatuses` avoids both false failures.
 */
async function confirmVaultSignature(
  connection: Connection,
  signature: string,
): Promise<void> {
  const POLL_INTERVAL_MS = 1_000;
  const TIMEOUT_MS = 60_000;
  const startedAt = Date.now();

  while (Date.now() - startedAt < TIMEOUT_MS) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const status = value[0];
    if (status) {
      if (status.err) {
        throw new Error(
          `La transacción falló en la red: ${JSON.stringify(status.err)}`,
        );
      }
      if (
        status.confirmationStatus === "confirmed" ||
        status.confirmationStatus === "finalized"
      ) {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  // The signature may be known without an explicit commitment level. If there
  // is no error the transaction landed, so do not report a false failure.
  const { value } = await connection.getSignatureStatuses([signature], {
    searchTransactionHistory: true,
  });
  if (value[0] && !value[0].err) return;
  throw new Error(
    "La transacción fue enviada pero no se pudo confirmar a tiempo. Revisa el explorer antes de reintentar.",
  );
}

/**
 * Best-effort lookup of a transaction that reached the cluster even when the
 * wallet or RPC reported an error. The memo reference attached to every vault
 * transaction makes the match unambiguous.
 */
async function findLandedReference(
  connection: Connection,
  owner: PublicKey,
  reference: string,
): Promise<string | null> {
  try {
    const signatures = await connection.getSignaturesForAddress(owner, { limit: 25 });
    const transactions = await connection.getTransactions(
      signatures.map((entry) => entry.signature),
      { commitment: "confirmed", maxSupportedTransactionVersion: 1 },
    );
    for (let i = 0; i < transactions.length; i++) {
      const meta = transactions[i]?.meta;
      if (!meta || meta.err) continue;
      if ((meta.logMessages || []).some((line) => line.includes(reference))) {
        return signatures[i].signature;
      }
    }
  } catch {
    // Reconciliation is opportunistic; the original error is still reported.
  }
  return null;
}

async function sendVaultTransaction(
  wallet: VaultWallet,
  instructions: TransactionInstruction[],
  connection: Connection,
): Promise<string> {
  if (!wallet.publicKey) throw new Error("Conecta tu wallet para firmar");
  const reference = makeTxReference();
  const transaction = new Transaction()
    .add(...instructions)
    .add(new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: wallet.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from(reference, "utf8"),
    }));
  transaction.feePayer = wallet.publicKey;
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = blockhash;

  try {
    const signature = await wallet.sendTransaction(transaction, connection, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    await confirmVaultSignature(connection, signature);
    return signature;
  } catch (error) {
    // A wallet may broadcast through its own RPC and then fail while waiting
    // for its own confirmation, and an RPC can return a transient "Internal
    // error" for a transaction that already landed. Never report a false
    // failure when the memo shows the operation succeeded on chain.
    const landed = await findLandedReference(connection, wallet.publicKey, reference);
    if (landed) return landed;
    throw error;
  }
}

async function initializeInstruction(args: {
  owner: PublicKey;
  policy: PublicKey;
  vault: PublicKey;
  workflowId: string;
  workflowHash: Uint8Array;
  destination: PublicKey;
  assetMint: PublicKey;
  maxPerRun: number;
  maxTotal: number;
  minIntervalSeconds: number;
  expiresAt: number;
  keeper: PublicKey | null;
}): Promise<TransactionInstruction> {
  if (!args.workflowId || Buffer.byteLength(args.workflowId) > MAX_WORKFLOW_ID_BYTES) {
    throw new Error("El workflow no tiene un identificador válido");
  }
  const data = Buffer.concat([
    await discriminator("initialize_policy"),
    encodeString(args.workflowId),
    Buffer.from(args.workflowHash),
    args.destination.toBuffer(),
    args.assetMint.toBuffer(),
    encodeU64(args.maxPerRun),
    encodeU64(args.maxTotal),
    encodeI64(args.minIntervalSeconds),
    encodeI64(args.expiresAt),
    encodeOptionPubkey(args.keeper),
  ]);

  return new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: true },
      { pubkey: args.policy, isSigner: false, isWritable: true },
      { pubkey: args.vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export async function initializeVaultPolicy(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  destination: string;
  maxPerRunLamports: number;
  maxTotalLamports: number;
  minIntervalSeconds: number;
  expiresAt: number;
  keeper?: string | null;
  assetMint?: string;
  connection?: Connection;
}): Promise<string> {
  const connection = args.connection || appConnection;
  const destination = new PublicKey(args.destination);
  const assetMint = args.assetMint?.trim()
    ? new PublicKey(args.assetMint.trim())
    : PublicKey.default;
  const keeper = args.keeper?.trim() ? new PublicKey(args.keeper.trim()) : null;
  if (!keeper) throw new Error("La política requiere un ejecutor autorizado");
  const scopedWorkflowId = vaultScopeId(args.workflowId, args.nodeKey);
  const addresses = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  if (destination.equals(addresses.vault)) {
    throw new Error("El destino no puede ser la propia bóveda");
  }
  if (destination.equals(addresses.policy)) {
    throw new Error("El destino no puede ser la cuenta de política");
  }
  const instruction = await initializeInstruction({
    owner: args.owner,
    policy: addresses.policy,
    vault: addresses.vault,
    workflowId: scopedWorkflowId,
    workflowHash: addresses.workflowHash,
    destination,
    assetMint,
    maxPerRun: args.maxPerRunLamports,
    maxTotal: args.maxTotalLamports,
    minIntervalSeconds: args.minIntervalSeconds,
    expiresAt: args.expiresAt,
    keeper,
  });
  return sendVaultTransaction(args.wallet, [instruction], connection);
}

export async function updateVaultPolicy(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  destination: string;
  maxPerRunLamports: number;
  maxTotalLamports: number;
  minIntervalSeconds: number;
  expiresAt: number;
  keeper?: string | null;
  assetMint?: string;
  connection?: Connection;
}): Promise<string> {
  const connection = args.connection || appConnection;
  const destination = new PublicKey(args.destination);
  const assetMint = args.assetMint?.trim()
    ? new PublicKey(args.assetMint.trim())
    : PublicKey.default;
  const keeper = args.keeper?.trim() ? new PublicKey(args.keeper.trim()) : null;
  if (!keeper) throw new Error("La política requiere un ejecutor autorizado");
  const { policy, vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  if (destination.equals(vault)) {
    throw new Error("El destino no puede ser la propia bóveda");
  }
  if (destination.equals(policy)) {
    throw new Error("El destino no puede ser la cuenta de política");
  }
  const data = Buffer.concat([
    await discriminator("update_policy"),
    destination.toBuffer(),
    encodeU64(args.maxPerRunLamports),
    encodeU64(args.maxTotalLamports),
    encodeI64(args.minIntervalSeconds),
    encodeI64(args.expiresAt),
    encodeOptionPubkey(keeper),
    assetMint.toBuffer(),
  ]);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: false },
      { pubkey: policy, isSigner: false, isWritable: true },
    ],
    data,
  });
  return sendVaultTransaction(args.wallet, [instruction], connection);
}

export async function depositVaultSol(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  amountLamports: number;
  connection?: Connection;
}): Promise<string> {
  if (args.amountLamports <= 0) throw new Error("El depósito debe ser mayor que cero");
  const connection = args.connection || appConnection;
  const { policy, vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: true },
      { pubkey: policy, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([await discriminator("deposit_sol"), encodeU64(args.amountLamports)]),
  });
  return sendVaultTransaction(args.wallet, [instruction], connection);
}

export async function withdrawVaultSol(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  amountLamports: number;
  connection?: Connection;
}): Promise<string> {
  if (args.amountLamports <= 0) throw new Error("No hay fondos disponibles para retirar");
  const connection = args.connection || appConnection;
  const { policy, vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: true },
      { pubkey: policy, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([await discriminator("withdraw_sol"), encodeU64(args.amountLamports)]),
  });
  return sendVaultTransaction(args.wallet, [instruction], connection);
}

export async function setVaultPaused(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  paused: boolean;
  connection?: Connection;
}): Promise<string> {
  const connection = args.connection || appConnection;
  const { policy } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: false },
      { pubkey: policy, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([await discriminator("set_paused"), Buffer.from([args.paused ? 1 : 0])]),
  });
  return sendVaultTransaction(args.wallet, [instruction], connection);
}

async function ensureTokenAccounts(args: {
  owner: PublicKey;
  vault: PublicKey;
  mint: PublicKey;
  connection: Connection;
}): Promise<TransactionInstruction[]> {
  const ownerAta = getAssociatedTokenAddressSync(args.mint, args.owner, true);
  const vaultAta = getAssociatedTokenAddressSync(args.mint, args.vault, true);
  const [ownerAtaAccount, vaultAtaAccount] = await Promise.all([
    args.connection.getAccountInfo(ownerAta),
    args.connection.getAccountInfo(vaultAta),
  ]);
  const instructions: TransactionInstruction[] = [];
  if (!ownerAtaAccount) {
    instructions.push(
      createAssociatedTokenAccountInstruction(
        args.owner,
        ownerAta,
        args.owner,
        args.mint,
      ),
    );
  }
  if (!vaultAtaAccount) {
    instructions.push(
      createAssociatedTokenAccountInstruction(
        args.owner,
        vaultAta,
        args.vault,
        args.mint,
      ),
    );
  }
  return instructions;
}

export async function depositVaultSpl(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  mint: string;
  amountBaseUnits: number;
  connection?: Connection;
}): Promise<string> {
  if (args.amountBaseUnits <= 0) {
    throw new Error("El depósito debe ser mayor que cero");
  }
  const connection = args.connection || appConnection;
  const mint = new PublicKey(args.mint);
  if (mint.equals(PublicKey.default)) {
    throw new Error("Usa depositVaultSol para depositar SOL");
  }
  const { policy, vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const setup = await ensureTokenAccounts({
    owner: args.owner,
    vault,
    mint,
    connection,
  });
  const vaultAta = getAssociatedTokenAddressSync(mint, vault, true);
  const ownerAta = getAssociatedTokenAddressSync(mint, args.owner, true);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: true },
      { pubkey: policy, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: ownerAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      await discriminator("deposit_spl"),
      encodeU64(args.amountBaseUnits),
    ]),
  });
  return sendVaultTransaction(args.wallet, [...setup, instruction], connection);
}

export async function withdrawVaultSpl(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  mint: string;
  amountBaseUnits: number;
  connection?: Connection;
}): Promise<string> {
  if (args.amountBaseUnits <= 0) {
    throw new Error("No hay fondos disponibles para retirar");
  }
  const connection = args.connection || appConnection;
  const mint = new PublicKey(args.mint);
  if (mint.equals(PublicKey.default)) {
    throw new Error("Usa withdrawVaultSol para retirar SOL");
  }
  const { policy, vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const setup = await ensureTokenAccounts({
    owner: args.owner,
    vault,
    mint,
    connection,
  });
  const vaultAta = getAssociatedTokenAddressSync(mint, vault, true);
  const ownerAta = getAssociatedTokenAddressSync(mint, args.owner, true);
  const instruction = new TransactionInstruction({
    programId: VAULT_PROGRAM_ID,
    keys: [
      { pubkey: args.owner, isSigner: true, isWritable: false },
      { pubkey: policy, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: ownerAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      await discriminator("withdraw_spl"),
      encodeU64(args.amountBaseUnits),
    ]),
  });
  return sendVaultTransaction(args.wallet, [...setup, instruction], connection);
}

const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");

async function buildPrepareSwapAccountInstructions(args: {
  owner: PublicKey;
  vault: PublicKey;
  destination: PublicKey;
  outputMint: PublicKey;
  inputIsNative: boolean;
  outputIsNative: boolean;
  connection: Connection;
}): Promise<{ instructions: TransactionInstruction[]; created: string[] }> {
  const instructions: TransactionInstruction[] = [];
  const created: string[] = [];

  const maybeCreateAta = async (mint: PublicKey, ataOwner: PublicKey, label: string) => {
    const ata = getAssociatedTokenAddressSync(mint, ataOwner, true);
    const info = await args.connection.getAccountInfo(ata);
    if (!info) {
      instructions.push(
        createAssociatedTokenAccountInstruction(args.owner, ata, ataOwner, mint),
      );
      created.push(`${label}:${ata.toBase58()}`);
    }
  };

  if (!args.outputIsNative) {
    await maybeCreateAta(args.outputMint, args.vault, "vault_output");
    await maybeCreateAta(args.outputMint, args.destination, "destination_output");
  }
  // El router de Raydium crea y cierra su propia cuenta WSOL temporal cuando
  // hay SOL nativo. Crear una ATA WSOL permanente aquí es contraproducente:
  // el primer swap la cerraría y las ejecuciones siguientes fallarían.
  return { instructions, created };
}

/**
 * Crea por adelantado las ATAs que el swap del vault puede necesitar.
 * El pagador es el usuario (owner), no el ejecutor. Es idempotente.
 */
export async function prepareVaultSwapAccounts(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey?: string | null;
  outputMint: string; // mint SPL de salida; usa la mint de SOL para salida nativa
  destination: string;
  inputIsNative: boolean;
  outputIsNative: boolean;
  connection?: Connection;
}): Promise<{ signature: string | null; created: string[] }> {
  const connection = args.connection || appConnection;
  const { vault } = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const built = await buildPrepareSwapAccountInstructions({
    owner: args.owner,
    vault,
    destination: new PublicKey(args.destination),
    outputMint: new PublicKey(args.outputMint),
    inputIsNative: args.inputIsNative,
    outputIsNative: args.outputIsNative,
    connection,
  });
  if (built.instructions.length === 0) return { signature: null, created: [] };
  const signature = await sendVaultTransaction(args.wallet, built.instructions, connection);
  return { signature, created: built.created };
}

/**
 * Configura por completo un swap de bóveda en UNA sola transacción:
 * política, depósito del activo de origen, ATAs de salida y buffer SOL de gas.
 * El usuario firma una sola vez y el nodo queda listo para ejecutarse.
 */
export async function setupVaultSwap(args: {
  wallet: VaultWallet;
  owner: PublicKey;
  workflowId: string;
  nodeKey: string;
  fromMint: string;
  toMint: string;
  amountBaseUnits: number;
  maxPerRunBaseUnits: number;
  maxTotalBaseUnits: number;
  minIntervalSeconds: number;
  keeper: string;
  existingPolicy: boolean;
  bufferLamports?: number;
  connection?: Connection;
}): Promise<{ signature: string; created: string[] }> {
  const connection = args.connection || appConnection;
  const fromMint = new PublicKey(args.fromMint);
  const toMint = new PublicKey(args.toMint);
  const inputIsNative = fromMint.equals(PublicKey.default);
  const outputIsNative = toMint.equals(PublicKey.default);
  const outputTradeMint = outputIsNative ? WSOL_MINT : toMint;
  const destination = args.owner; // en swaps el destino final es la propia wallet
  const addresses = await getVaultAddresses(args.owner, args.workflowId, args.nodeKey);
  const keeper = new PublicKey(args.keeper);
  if (destination.equals(addresses.vault)) {
    throw new Error("El destino no puede ser la propia bóveda");
  }

  const instructions: TransactionInstruction[] = [];

  if (args.existingPolicy) {
    instructions.push(
      new TransactionInstruction({
        programId: VAULT_PROGRAM_ID,
        keys: [
          { pubkey: args.owner, isSigner: true, isWritable: false },
          { pubkey: addresses.policy, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([
          await discriminator("update_policy"),
          destination.toBuffer(),
          encodeU64(args.maxPerRunBaseUnits),
          encodeU64(args.maxTotalBaseUnits),
          encodeI64(args.minIntervalSeconds),
          encodeI64(0),
          Buffer.concat([Buffer.from([1]), keeper.toBuffer()]),
          fromMint.toBuffer(),
        ]),
      }),
    );
  } else {
    instructions.push(
      await initializeInstruction({
        owner: args.owner,
        policy: addresses.policy,
        vault: addresses.vault,
        workflowId: vaultScopeId(args.workflowId, args.nodeKey),
        workflowHash: addresses.workflowHash,
        destination,
        assetMint: fromMint,
        maxPerRun: args.maxPerRunBaseUnits,
        maxTotal: args.maxTotalBaseUnits,
        minIntervalSeconds: args.minIntervalSeconds,
        expiresAt: 0,
        keeper,
      }),
    );
  }

  if (!inputIsNative) {
    instructions.push(
      ...await ensureTokenAccounts({
        owner: args.owner,
        vault: addresses.vault,
        mint: fromMint,
        connection,
      }),
    );
  }

  const prepared = await buildPrepareSwapAccountInstructions({
    owner: args.owner,
    vault: addresses.vault,
    destination,
    outputMint: outputTradeMint,
    inputIsNative,
    outputIsNative,
    connection,
  });
  instructions.push(...prepared.instructions);

  if (inputIsNative) {
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: args.owner,
        toPubkey: addresses.vault,
        lamports: args.amountBaseUnits,
      }),
    );
  } else {
    const vaultAta = getAssociatedTokenAddressSync(fromMint, addresses.vault, true);
    const ownerAta = getAssociatedTokenAddressSync(fromMint, args.owner, true);
    instructions.push(
      new TransactionInstruction({
        programId: VAULT_PROGRAM_ID,
        keys: [
          { pubkey: args.owner, isSigner: true, isWritable: true },
          { pubkey: addresses.policy, isSigner: false, isWritable: false },
          { pubkey: addresses.vault, isSigner: false, isWritable: false },
          { pubkey: fromMint, isSigner: false, isWritable: false },
          { pubkey: ownerAta, isSigner: false, isWritable: true },
          { pubkey: vaultAta, isSigner: false, isWritable: true },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([
          await discriminator("deposit_spl"),
          encodeU64(args.amountBaseUnits),
        ]),
      }),
    );
  }

  const bufferLamports = args.bufferLamports ?? 10_000_000;
  if (bufferLamports > 0) {
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: args.owner,
        toPubkey: addresses.vault,
        lamports: bufferLamports,
      }),
    );
  }

  const signature = await sendVaultTransaction(args.wallet, instructions, connection);
  return { signature, created: prepared.created };
}
