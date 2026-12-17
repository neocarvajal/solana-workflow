import { supabase } from "@/integrations/supabase/client";
import { getSettings } from "@/lib/workflowStore";
import { addNotification } from "@/lib/notificationStore";

export type AlertChannel = "app" | "telegram" | "discord" | "email" | "whatsapp";

export const ALERT_CHANNEL_OPTIONS: { value: AlertChannel; label: string }[] = [
  { value: "app", label: "In-App Notification" },
  { value: "telegram", label: "Telegram" },
  { value: "discord", label: "Discord Webhook" },
  { value: "email", label: "Email" },
  { value: "whatsapp", label: "WhatsApp" },
];

export interface AlertInput {
  channel?: string;
  message: string;
  title?: string;
  email?: string;
  chatId?: string;
  webhookUrl?: string;
  phone?: string;
  ownerWallet?: string;
  /** Stable identifier of the Alert node that owns this delivery. */
  nodeId?: string;
  /** Data from the trigger, used to resolve {{price}}, {{asset}}, etc. */
  variables?: Record<string, unknown>;
}

export interface AlertResult {
  ok: boolean;
  channel: AlertChannel;
  provider?: string;
  message: string;
  status?: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidAlertEmail(value: unknown): boolean {
  return EMAIL_RE.test(String(value || "").trim());
}

/** Which channels have their provider credentials configured in Supabase. */
export async function fetchAlertChannelHealth(
  ownerWallet?: string,
  nodeId?: string,
): Promise<Record<string, unknown> | null> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key =
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return null;

    const params = new URLSearchParams();
    if (ownerWallet) params.set("ownerWallet", ownerWallet);
    if (nodeId) params.set("nodeId", nodeId);
    const query = params.toString();
    const response = await fetch(`${url}/functions/v1/send-alert${query ? `?${query}` : ""}`, {
      method: "GET",
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!response.ok) return null;
    const data = await response.json();
    const channels = data?.channels ?? data;
    return channels && typeof channels === "object"
      ? (channels as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function normalizeAlertChannel(value: unknown): AlertChannel {
  const channel = String(value || "").trim().toLowerCase();
  if (channel === "telegram" || channel === "discord" || channel === "email" || channel === "whatsapp") {
    return channel;
  }
  return "app";
}

export function alertChannelLabel(channel: unknown): string {
  const value = normalizeAlertChannel(channel);
  return ALERT_CHANNEL_OPTIONS.find((item) => item.value === value)?.label || "In-App Notification";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function getPath(source: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      if (key === "length") return current.length;
      const index = Number(key);
      return Number.isInteger(index) ? current[index] : undefined;
    }
    if (typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, source);
}

export function formatAlertPrice(value: number): string {
  if (!Number.isFinite(value)) return "";
  const absolute = Math.abs(value);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: absolute > 0 && absolute < 1 ? 8 : 2,
  }).format(value);
}

function formatAlertValue(key: string, value: unknown, variables: Record<string, unknown>): string {
  const normalizedKey = key.split(".").pop()?.toLowerCase() || "";
  const condition = String(variables.condition || "").toLowerCase();
  const numericValue = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : Number.NaN;

  if (
    Number.isFinite(numericValue) &&
    (normalizedKey === "price" || normalizedKey === "priceusd")
  ) {
    return formatAlertPrice(numericValue);
  }

  if (
    Number.isFinite(numericValue) &&
    (normalizedKey === "value" || normalizedKey === "threshold")
  ) {
    return condition === "change_pct" ? `${numericValue}%` : formatAlertPrice(numericValue);
  }

  if (normalizedKey === "pricechange24h") {
    if (!Number.isFinite(numericValue)) return String(value);
    return `${numericValue >= 0 ? "+" : ""}${numericValue.toFixed(2)}%`;
  }

  if (normalizedKey === "asset") return String(value).toUpperCase();
  if (normalizedKey === "timestamp") {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("es");
  }

  if (typeof value === "object" && value !== null) {
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value);
}

/**
 * Replaces `{{price}}`, `{{asset}}`, `{{condition}}`, `{{value}}`, etc. in an
 * alert title/message. If the message doesn't reference the price but the
 * trigger provides one, a compact price line is appended automatically.
 */
export function resolveAlertMessage(
  template: string,
  variables?: Record<string, unknown>,
  options?: { appendPriceContext?: boolean; appendTransactionContext?: boolean },
): string {
  const input = String(template || "");
  const source = asRecord(variables);
  const trigger = asRecord(source.trigger);
  const flat: Record<string, unknown> = {
    ...trigger,
    ...source,
    trigger: source.trigger ?? trigger,
    timestamp: source.timestamp ?? new Date().toISOString(),
  };

  let resolved = input.replace(/\{\{\s*([\w.[\]]+)\s*\}\}/g, (_token, path: string) => {
    const normalizedPath = path.replace(/\[(\d+)\]/g, ".$1");
    const value = getPath(flat, normalizedPath);
    if (value === undefined || value === null || value === "") return "";
    return formatAlertValue(normalizedPath, value, flat);
  });

  // Limpia placeholders no resueltos y espacios sobrantes.
  resolved = resolved
    .replace(/\{\{\s*[\w.[\]]+\s*\}\}/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (options?.appendPriceContext !== false && input.trim()) {
    const rawPrice = flat.price;
    const price = typeof rawPrice === "number"
      ? rawPrice
      : rawPrice === null || rawPrice === undefined || rawPrice === ""
        ? Number.NaN
        : Number(rawPrice);
    if (Number.isFinite(price)) {
      const priceText = formatAlertPrice(price);
      if (priceText && !resolved.includes(priceText) && !resolved.includes(String(price))) {
        const asset = String(flat.asset || "Token").toUpperCase();
        const change24h = typeof flat.priceChange24h === "number"
          ? flat.priceChange24h
          : flat.priceChange24h === null || flat.priceChange24h === undefined || flat.priceChange24h === ""
            ? Number.NaN
            : Number(flat.priceChange24h);
        const changeText = Number.isFinite(change24h)
          ? ` (24h ${change24h >= 0 ? "+" : ""}${change24h.toFixed(2)}%)`
          : "";
        resolved = `${resolved}\n\n${asset}: ${priceText}${changeText}`;
      }
    }
  }

  // When an Alert follows a successful wallet transfer, run-workflow passes
  // the explorer URL. Include the link even if the template doesn't name it.
  const rawTxUrl = flat.txUrl ?? flat.explorerUrl ?? flat.transactionUrl;
  const txUrl = typeof rawTxUrl === "string" ? rawTxUrl.trim() : "";
  if (
    options?.appendTransactionContext !== false &&
    txUrl &&
    input.trim() &&
    !resolved.includes(txUrl)
  ) {
    resolved = `${resolved}\n\nVer transacción: ${txUrl}`;
  }

  return resolved.trim();
}

function resolvePayload(input: AlertInput) {
  const settings = getSettings();
  const variables = input.variables || {};
  return {
    channel: normalizeAlertChannel(input.channel),
    message: resolveAlertMessage(String(input.message || "").trim(), variables),
    title: resolveAlertMessage(
      String(input.title || "").trim() || "Alerta de Solana Workflow",
      variables,
      { appendPriceContext: false, appendTransactionContext: false },
    ),
    email: String(input.email || "").trim(),
    chatId: String(input.chatId || "").trim(),
    webhookUrl: String(input.webhookUrl || "").trim(),
    phone: String(input.phone || "").trim(),
    ownerWallet: input.ownerWallet || settings.recipientWallet.trim(),
    nodeId: String(input.nodeId || "").trim(),
  };
}

async function readFunctionError(error: unknown): Promise<string> {
  const candidate = error as { message?: string; context?: Response };
  const context = candidate?.context;
  if (context && typeof context.json === "function") {
    try {
      const body = await context.json();
      if (typeof body?.error === "string" && body.error.trim()) return body.error;
      if (typeof body?.message === "string" && body.message.trim()) return body.message;
    } catch {
      /* ignore non-JSON error bodies */
    }
  }
  return candidate?.message || "No se pudo enviar la alerta.";
}

export async function sendAlert(input: AlertInput): Promise<AlertResult> {
  const payload = resolvePayload(input);
  const channel = payload.channel;
  const channelName = alertChannelLabel(channel);

  if (!payload.message) {
    const message = "El mensaje de la alerta está vacío.";
    addNotification({
      title: `No se pudo enviar por ${channelName}`,
      message,
      channel,
      status: "error",
    });
    return { ok: false, channel, message };
  }

  if (channel === "email" && !isValidAlertEmail(payload.email)) {
    const message = "Configura un email destinatario válido en el nodo.";
    addNotification({
      title: "No se pudo enviar por Email",
      message: `${payload.message}\n\n${message}`,
      channel,
      status: "error",
    });
    return { ok: false, channel, message };
  }

  if (channel === "app") {
    addNotification({
      title: payload.title,
      message: payload.message,
      channel,
      status: "success",
    });
    return {
      ok: true,
      channel,
      provider: "in-app",
      message: "Notificación in-app creada.",
    };
  }

  try {
    const { data, error } = await supabase.functions.invoke("send-alert", {
      body: payload,
    });

    if (error) {
      const message = await readFunctionError(error);
      addNotification({
        title: `No se pudo enviar por ${channelName}`,
        message: `${payload.message}\n\n${message}`,
        channel,
        status: "error",
      });
      return { ok: false, channel, message };
    }

    const result = data as AlertResult | null;
    if (!result || result.ok !== true) {
      const message = result?.message || `El canal ${channelName} no confirmó el envío.`;
      addNotification({
        title: `No se pudo enviar por ${channelName}`,
        message: `${payload.message}\n\n${message}`,
        channel,
        status: "error",
      });
      return { ok: false, channel, message };
    }

    addNotification({
      title: `${channelName}: alerta enviada`,
      message: payload.message,
      channel,
      status: "success",
    });
    return {
      ...result,
      ok: true,
      channel,
      message: result.message || `Alerta enviada por ${channelName}.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error de red al enviar la alerta.";
    addNotification({
      title: `No se pudo enviar por ${channelName}`,
      message: `${payload.message}\n\n${message}`,
      channel,
      status: "error",
    });
    return { ok: false, channel, message };
  }
}
