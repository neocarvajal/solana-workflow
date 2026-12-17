import { createClient } from "npm:@supabase/supabase-js@2";

export type AlertChannel = "app" | "telegram" | "discord" | "email" | "whatsapp";

export interface AlertPayload {
  channel?: string;
  message?: string;
  title?: string;
  email?: string;
  chatId?: string;
  webhookUrl?: string;
  phone?: string;
  ownerWallet?: string;
  /** Stable identifier of the Alert node that owns this delivery. */
  nodeId?: string;
  /** Trigger data used to resolve {{price}}, {{asset}}, etc. */
  variables?: Record<string, unknown>;
  /** Set to false when the price that fired the trigger is not useful context. */
  appendPriceContext?: boolean;
}

export interface AlertResult {
  ok: boolean;
  channel: AlertChannel;
  provider?: string;
  message: string;
  status?: number;
}

const MAX_MESSAGE_LENGTH = 4000;
const MAX_TITLE_LENGTH = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+[1-9]\d{7,14}$/;
const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);

const env = (name: string) => (Deno.env.get(name) || "").trim();
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const EMAIL_PROVIDER_LABELS: Record<string, string> = {
  resend: "Resend",
  sendgrid: "SendGrid",
  postmark: "Postmark",
};
const EMAIL_PROVIDER_IDS = new Set(Object.keys(EMAIL_PROVIDER_LABELS));

type EmailProviderConfig = {
  provider: string;
  api_key: string;
  from_email: string;
};

type EmailProviderStatus = {
  provider: string;
  from_email: string;
  configured: boolean;
  updated_at?: string;
};

type TelegramConfig = {
  bot_token: string;
  chat_id: string;
};

type TelegramStatus = {
  chat_id: string;
  configured: boolean;
  updated_at?: string;
};

function emailProviderId(value: unknown): string {
  const id = text(value).toLowerCase();
  return EMAIL_PROVIDER_IDS.has(id) ? id : "resend";
}

function emailProviderLabel(value: unknown): string {
  return EMAIL_PROVIDER_LABELS[emailProviderId(value)];
}

function parseFromAddress(value: string): { email: string; name: string } {
  const match = value.match(/^(.*?)<([^>]+)>$/);
  if (!match) return { email: value.trim(), name: "" };
  return {
    email: match[2].trim(),
    name: match[1].trim().replace(/^"|"$/g, ""),
  };
}

function emailProviderError(response: Response): string {
  const status = response.status ? ` (HTTP ${response.status})` : "";
  return `El proveedor de email no aceptó el mensaje${status}. Revisa la configuración en el nodo.`;
}

function supabaseAdmin() {
  const url = env("SUPABASE_URL") || env("NEXT_PUBLIC_SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY") || env("SUPABASE_SECRET_KEY");
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

async function readEmailConfig(
  ownerWallet: string,
  nodeId: string,
): Promise<EmailProviderConfig | null> {
  if (!ownerWallet || !nodeId) return null;
  const sb = supabaseAdmin();
  if (!sb) return null;
  try {
    const { data, error } = await sb.rpc("get_alert_provider_config", {
      p_owner_wallet: ownerWallet,
      p_node_id: nodeId,
    });
    if (error) {
      console.error("alert provider config:", error.message);
      return null;
    }
    const row = (data as EmailProviderConfig[] | null)?.[0];
    return row?.api_key ? row : null;
  } catch (error) {
    console.error("alert provider config:", error instanceof Error ? error.message : error);
    return null;
  }
}

async function readEmailStatus(
  ownerWallet: string,
  nodeId: string,
): Promise<EmailProviderStatus | null> {
  if (!ownerWallet || !nodeId) return null;
  const sb = supabaseAdmin();
  if (!sb) return null;
  try {
    const { data, error } = await sb.rpc("get_alert_provider_status", {
      p_owner_wallet: ownerWallet,
      p_node_id: nodeId,
    });
    if (error) {
      console.error("alert provider status:", error.message);
      return null;
    }
    return (data as EmailProviderStatus[] | null)?.[0] ?? null;
  } catch (error) {
    console.error("alert provider status:", error instanceof Error ? error.message : error);
    return null;
  }
}

async function readTelegramConfig(
  ownerWallet: string,
  nodeId: string,
): Promise<TelegramConfig | null> {
  if (!ownerWallet || !nodeId) return null;
  const sb = supabaseAdmin();
  if (!sb) return null;
  try {
    const { data, error } = await sb.rpc("get_alert_telegram_config", {
      p_owner_wallet: ownerWallet,
      p_node_id: nodeId,
    });
    if (error) {
      console.error("telegram config:", error.message);
      return null;
    }
    return (data as TelegramConfig[] | null)?.[0] ?? null;
  } catch (error) {
    console.error("telegram config:", error instanceof Error ? error.message : error);
    return null;
  }
}

async function readTelegramStatus(
  ownerWallet: string,
  nodeId: string,
): Promise<TelegramStatus | null> {
  if (!ownerWallet || !nodeId) return null;
  const sb = supabaseAdmin();
  if (!sb) return null;
  try {
    const { data, error } = await sb.rpc("get_alert_telegram_status", {
      p_owner_wallet: ownerWallet,
      p_node_id: nodeId,
    });
    if (error) {
      console.error("telegram status:", error.message);
      return null;
    }
    return (data as TelegramStatus[] | null)?.[0] ?? null;
  } catch (error) {
    console.error("telegram status:", error instanceof Error ? error.message : error);
    return null;
  }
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

function success(
  channel: AlertChannel,
  provider: string,
  message: string,
  status = 200,
): AlertResult {
  return { ok: true, channel, provider, message, status };
}

function fail(
  channel: AlertChannel,
  message: string,
  status = 400,
  provider?: string,
): AlertResult {
  return { ok: false, channel, provider, message, status };
}

export function normalizeAlertChannel(value: unknown): AlertChannel | null {
  const channel = text(value).toLowerCase();
  if (channel === "app" || channel === "telegram" || channel === "discord" || channel === "email" || channel === "whatsapp") {
    return channel;
  }
  return null;
}

function composeText(title: string, message: string) {
  return title ? `${title}\n\n${message}` : message;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizePhone(value: string) {
  let phone = value.replace(/[\s\-().]/g, "");
  if (phone.startsWith("00")) phone = `+${phone.slice(2)}`;
  if (!phone.startsWith("+")) phone = `+${phone}`;
  return phone;
}

async function providerError(response: Response, fallback: string) {
  try {
    const body = await response.json();
    const message =
      body?.error?.message ||
      body?.error ||
      body?.message ||
      body?.description ||
      body?.detail;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    /* ignore non-JSON provider responses */
  }
  return `${fallback} (HTTP ${response.status})`;
}

async function sendTelegram(
  payload: AlertPayload,
  body: string,
  fetchImpl: typeof fetch,
): Promise<AlertResult> {
  const saved = await readTelegramConfig(text(payload.ownerWallet), text(payload.nodeId));
  const token = text(saved?.bot_token);
  const chatId = text(saved?.chat_id) || text(payload.chatId);

  if (!token) {
    return fail(
      "telegram",
      "Configura el bot de Telegram en este nodo antes de enviar alertas.",
      503,
      "telegram",
    );
  }
  if (!chatId) {
    return fail(
      "telegram",
      "Falta el Chat ID de Telegram. Configúralo en este nodo.",
      400,
      "telegram",
    );
  }

  const response = await fetchImpl(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: body,
        disable_web_page_preview: true,
      }),
    },
  );

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    /* ignore */
  }

  if (!response.ok || data?.ok === false) {
    const description = text(data?.description) || `HTTP ${response.status}`;
    if (/can't send messages to the bot/i.test(description)) {
      return fail(
        "telegram",
        "Ese Chat ID pertenece a un bot. Usa tu ID de usuario o @tu_canal.",
        400,
        "telegram",
      );
    }
    if (/chat not found/i.test(description)) {
      return fail(
        "telegram",
        "No encontré ese chat. Envía /start a tu bot y vuelve a guardar el Chat ID.",
        400,
        "telegram",
      );
    }
    if (/blocked by the user/i.test(description)) {
      return fail(
        "telegram",
        "El bot está bloqueado por ese usuario. Desbloquéalo y vuelve a intentar.",
        400,
        "telegram",
      );
    }
    return fail(
      "telegram",
      `Telegram rechazó el mensaje: ${description}`,
      502,
      "telegram",
    );
  }

  return success("telegram", "telegram", "Alerta enviada por Telegram.", response.status);
}

async function sendDiscord(
  payload: AlertPayload,
  body: string,
  fetchImpl: typeof fetch,
): Promise<AlertResult> {
  const rawUrl = text(payload.webhookUrl) || env("DISCORD_WEBHOOK_URL");

  if (!rawUrl) {
    return fail(
      "discord",
      "Falta el webhook de Discord. Configúralo en el nodo.",
      503,
      "discord",
    );
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return fail("discord", "La URL del webhook de Discord no es válida.", 400, "discord");
  }

  if (
    url.protocol !== "https:" ||
    !DISCORD_HOSTS.has(url.hostname.toLowerCase()) ||
    !url.pathname.startsWith("/api/webhooks/")
  ) {
    return fail(
      "discord",
      "La URL debe ser un webhook oficial de Discord (https://discord.com/api/webhooks/…).",
      400,
      "discord",
    );
  }

  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: body.slice(0, 2000),
      username: "Solana Workflow",
      allowed_mentions: { parse: [] },
    }),
  });

  if (!response.ok) {
    return fail(
      "discord",
      `Discord rechazó el mensaje: ${await providerError(response, "Error de Discord")}`,
      502,
      "discord",
    );
  }

  return success("discord", "discord", "Alerta enviada por Discord.", response.status);
}

async function sendEmail(
  payload: AlertPayload,
  title: string,
  body: string,
  fetchImpl: typeof fetch,
): Promise<AlertResult> {
  const saved = await readEmailConfig(text(payload.ownerWallet), text(payload.nodeId));
  const provider = emailProviderId(saved?.provider || "resend");
  const label = emailProviderLabel(provider);
  const apiKey = text(saved?.api_key);
  const fromRaw = text(saved?.from_email);
  const from = parseFromAddress(fromRaw);
  const to = text(payload.email);

  if (!apiKey) {
    return fail(
      "email",
      `Configura ${label} en este nodo antes de enviar alertas.`,
      503,
      provider,
    );
  }
  if (!from.email) {
    return fail(
      "email",
      "Configura el remitente de email en este nodo antes de enviar alertas.",
      503,
      provider,
    );
  }
  if (!EMAIL_RE.test(from.email)) {
    return fail("email", "El remitente configurado en este nodo no es válido.", 400, provider);
  }
  if (!to) {
    return fail(
      "email",
      "Configura un email destinatario válido en el nodo.",
      400,
      provider,
    );
  }
  if (!EMAIL_RE.test(to)) {
    return fail("email", "El email destinatario no es válido.", 400, provider);
  }

  const subject = (title || "Alerta de Solana Workflow").slice(0, MAX_TITLE_LENGTH);
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#0b0b12;color:#f5f5f5;font-family:system-ui,-apple-system,'Segoe UI',sans-serif"><div style="max-width:560px;margin:0 auto;background:#15151f;border:1px solid #2a2a3a;border-radius:16px;padding:24px"><h1 style="margin:0 0 16px;font-size:20px;color:#ffffff">${escapeHtml(subject)}</h1><p style="margin:0;white-space:pre-wrap;line-height:1.6;color:#d4d4e0">${escapeHtml(body)}</p><p style="margin:24px 0 0;font-size:12px;color:#8b8b9e">Enviado por Solana Workflow</p></div></body></html>`;

  let response: Response;

  if (provider === "sendgrid") {
    response = await fetchImpl("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: from.email, ...(from.name ? { name: from.name } : {}) },
        subject,
        content: [
          { type: "text/plain", value: body },
          { type: "text/html", value: html },
        ],
      }),
    });
  } else if (provider === "postmark") {
    response = await fetchImpl("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        "X-Postmark-Server-Token": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        From: fromRaw,
        To: to,
        Subject: subject,
        TextBody: body,
        HtmlBody: html,
      }),
    });
  } else {
    response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromRaw,
        to: [to],
        subject,
        text: body,
        html,
      }),
    });
  }

  if (!response.ok) {
    return fail("email", emailProviderError(response), 502, provider);
  }

  return success("email", provider, `Alerta enviada por email a ${to}.`, response.status);
}

async function sendWhatsApp(
  payload: AlertPayload,
  body: string,
  fetchImpl: typeof fetch,
): Promise<AlertResult> {
  const rawPhone = text(payload.phone) || env("WHATSAPP_TO");
  if (!rawPhone) {
    return fail(
      "whatsapp",
      "Falta el número de WhatsApp. Configúralo en el nodo.",
      400,
      "whatsapp",
    );
  }

  const phone = normalizePhone(rawPhone);
  if (!PHONE_RE.test(phone)) {
    return fail(
      "whatsapp",
      "El número de WhatsApp no es válido. Usa el formato internacional, por ejemplo +5215512345678.",
      400,
      "whatsapp",
    );
  }

  const metaToken = env("WHATSAPP_ACCESS_TOKEN");
  const metaPhoneId = env("WHATSAPP_PHONE_NUMBER_ID");

  if (metaToken && metaPhoneId) {
    const templateName = env("WHATSAPP_TEMPLATE_NAME");
    const metaPayload = templateName
      ? {
          messaging_product: "whatsapp",
          to: phone.replace(/^\+/, ""),
          type: "template",
          template: {
            name: templateName,
            language: { code: env("WHATSAPP_TEMPLATE_LANGUAGE") || "es" },
            components: [
              {
                type: "body",
                parameters: [{ type: "text", text: body.slice(0, 1024) }],
              },
            ],
          },
        }
      : {
          messaging_product: "whatsapp",
          to: phone.replace(/^\+/, ""),
          type: "text",
          text: { preview_url: false, body: body.slice(0, 4096) },
        };

    const response = await fetchImpl(
      `https://graph.facebook.com/v20.0/${metaPhoneId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${metaToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(metaPayload),
      },
    );

    if (!response.ok) {
      return fail(
        "whatsapp",
        `WhatsApp rechazó el mensaje: ${await providerError(response, "Error de Meta")}`,
        502,
        "meta",
      );
    }

    return success(
      "whatsapp",
      "meta",
      `Alerta enviada por WhatsApp a ${phone}.`,
      response.status,
    );
  }

  const twilioSid = env("TWILIO_ACCOUNT_SID");
  const twilioToken = env("TWILIO_AUTH_TOKEN");
  const twilioFrom = env("TWILIO_WHATSAPP_FROM");

  if (twilioSid && twilioToken && twilioFrom) {
    const from = twilioFrom.startsWith("whatsapp:") ? twilioFrom : `whatsapp:${twilioFrom}`;
    const form = new URLSearchParams({
      From: from,
      To: `whatsapp:${phone}`,
      Body: body.slice(0, 1600),
    });

    const response = await fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`${twilioSid}:${twilioToken}`)}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      },
    );

    if (!response.ok) {
      return fail(
        "whatsapp",
        `WhatsApp rechazó el mensaje: ${await providerError(response, "Error de Twilio")}`,
        502,
        "twilio",
      );
    }

    return success(
      "whatsapp",
      "twilio",
      `Alerta enviada por WhatsApp a ${phone}.`,
      response.status,
    );
  }

  return fail(
    "whatsapp",
    "Falta configurar WhatsApp en el servidor (Meta o Twilio).",
    503,
    "whatsapp",
  );
}

export async function deliverAlert(
  payload: AlertPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<AlertResult> {
  const channel = normalizeAlertChannel(payload?.channel);
  if (!channel) {
    return fail("app", "Canal de alerta no válido.", 400);
  }

  const variables = payload?.variables;
  const message = resolveAlertMessage(text(payload?.message), variables, {
    appendPriceContext: payload?.appendPriceContext,
  }).slice(0, MAX_MESSAGE_LENGTH);
  if (!message) {
    return fail(channel, "El mensaje de la alerta está vacío.", 400);
  }

  const title = resolveAlertMessage(text(payload?.title), variables, {
    appendPriceContext: false,
    appendTransactionContext: false,
  }).slice(0, MAX_TITLE_LENGTH);
  // Telegram sendMessage only has a text body. Older workflows still carry a
  // title, so ignore it for this channel instead of prepending it to the text.
  const body = channel === "telegram" ? message : composeText(title, message);

  switch (channel) {
    case "app":
      return success("app", "in-app", "Notificación in-app creada.");
    case "telegram":
      return sendTelegram(payload, body, fetchImpl);
    case "discord":
      return sendDiscord(payload, body, fetchImpl);
    case "email":
      return sendEmail(payload, title, body, fetchImpl);
    case "whatsapp":
      return sendWhatsApp(payload, body, fetchImpl);
    default:
      return fail("app", "Canal de alerta no válido.", 400);
  }
}

export async function alertChannelHealth(ownerWallet?: string, nodeId?: string) {
  const metaWhatsApp = Boolean(env("WHATSAPP_ACCESS_TOKEN") && env("WHATSAPP_PHONE_NUMBER_ID"));
  const twilioWhatsApp = Boolean(
    env("TWILIO_ACCOUNT_SID") && env("TWILIO_AUTH_TOKEN") && env("TWILIO_WHATSAPP_FROM"),
  );

  const status = ownerWallet && nodeId
    ? await readEmailStatus(ownerWallet, nodeId)
    : null;
  const savedFrom = parseFromAddress(text(status?.from_email));
  const savedReady = Boolean(
    status?.configured && EMAIL_RE.test(savedFrom.email),
  );

  const telegramStatus = ownerWallet && nodeId
    ? await readTelegramStatus(ownerWallet, nodeId)
    : null;
  const telegramReady = Boolean(
    telegramStatus?.configured && text(telegramStatus?.chat_id),
  );

  return {
    app: true,
    telegram: telegramReady,
    telegramConfiguredInApp: Boolean(telegramStatus?.configured),
    discord: Boolean(env("DISCORD_WEBHOOK_URL")),
    email: savedReady,
    emailProvider: status ? emailProviderId(status.provider) : null,
    emailConfiguredInApp: Boolean(status?.configured),
    whatsapp: metaWhatsApp || twilioWhatsApp,
    whatsappProvider: metaWhatsApp ? "meta" : twilioWhatsApp ? "twilio" : null,
    whatsappTemplate: Boolean(env("WHATSAPP_TEMPLATE_NAME")),
  };
}
