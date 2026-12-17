export type ExecutionMode =
  | "manual"
  | "notify"
  | "vault_transfer"
  | "vault_dca"
  | "subscription";

export const DEFAULT_EXECUTION_MODE: ExecutionMode = "notify";

export const EXECUTION_MODE_OPTIONS: {
  value: ExecutionMode;
  label: string;
  description: string;
}[] = [
  {
    value: "manual",
    label: "Manual",
    description: "Solo se ejecuta cuando tú lo lanzas desde la app.",
  },
  {
    value: "notify",
    label: "Solo avisar",
    description: "El cron evalúa el workflow y envía las alertas, sin mover fondos.",
  },
  {
    value: "vault_transfer",
    label: "Bóveda: transferencia",
    description: "Transferencia recurrente desde la bóveda, dentro de los límites que autorices.",
  },
  {
    value: "vault_dca",
    label: "Bóveda: DCA",
    description: "Compra recurrente con salida mínima protegida por la bóveda.",
  },
  {
    value: "subscription",
    label: "Suscripción",
    description: "Pago recurrente SPL/Token-2022 mediante Solana Subscriptions.",
  },
];

export const INTERVAL_FREQUENCIES = [
  "30s", "1m", "2m", "5m", "15m", "30m", "1h", "6h", "24h",
] as const;

export const CALENDAR_FREQUENCIES = [
  "daily", "weekdays", "weekly", "monthly",
] as const;

export const INTERVAL_FREQUENCY_LABELS: Record<string, string> = {
  "30s": "Cada 30 segundos",
  "1m": "Cada minuto",
  "2m": "Cada 2 minutos",
  "5m": "Cada 5 minutos",
  "15m": "Cada 15 minutos",
  "30m": "Cada 30 minutos",
  "1h": "Cada hora",
  "6h": "Cada 6 horas",
  "24h": "Cada 24 horas",
};

export const CALENDAR_FREQUENCY_LABELS: Record<string, string> = {
  daily: "Cada día (09:00 UTC)",
  weekdays: "Lunes a viernes (09:00 UTC)",
  weekly: "Cada semana (lunes 09:00 UTC)",
  monthly: "Cada mes (día 1, 09:00 UTC)",
};

export type OneOffSchedule = `once:${number}:${number}`;

export type ScheduleFrequency =
  | (typeof INTERVAL_FREQUENCIES)[number]
  | (typeof CALENDAR_FREQUENCIES)[number]
  | `days:${string}`
  | OneOffSchedule
  | "manual";

/** One-off range: `once:<startEpochMs>:<endEpochMs>`. */
export function isOneOffSchedule(
  value: string | undefined | null,
): value is OneOffSchedule {
  return typeof value === "string" && /^once:\d+:\d+$/.test(value);
}

export function parseOneOffSchedule(
  value: string | undefined | null,
): { start: number; end: number } | null {
  if (!isOneOffSchedule(value)) return null;
  const [start, end] = value.slice("once:".length).split(":").map(Number);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end };
}

export function formatOneOffSchedule(
  start: Date | number,
  end: Date | number,
): OneOffSchedule {
  const startMs = start instanceof Date ? start.getTime() : start;
  const endMs = end instanceof Date ? end.getTime() : end;
  const safeStart = Number.isFinite(startMs) ? startMs : Date.now();
  const safeEnd = Number.isFinite(endMs) && endMs > safeStart ? endMs : safeStart + 3_600_000;
  return `once:${safeStart}:${safeEnd}`;
}

export function isOneOffExpired(
  schedule: string | undefined | null,
  at: Date = new Date(),
): boolean {
  const range = parseOneOffSchedule(schedule);
  return !!range && Number.isFinite(at.getTime()) && at.getTime() > range.end;
}

const SCHEDULE_SECONDS: Record<string, number> = {
  "30s": 30,
  "1m": 60,
  "2m": 120,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "6h": 21600,
  "24h": 86400,
};

/** Calendar schedules run at 09:00 UTC. Labeled in the UI so it is explicit. */
export const CALENDAR_HOUR_UTC = 9;

export function isSpecificDaysFrequency(
  value: string | undefined | null,
): value is `days:${string}` {
  return typeof value === "string" && /^days:[1-7](,[1-7])*$/.test(value);
}

export function parseSpecificDays(value: string | undefined | null): number[] {
  if (!isSpecificDaysFrequency(value)) return [];
  return value
    .slice("days:".length)
    .split(",")
    .map(Number)
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7);
}

export function formatSpecificDays(days: number[]): `days:${string}` {
  const unique = Array.from(
    new Set(days.filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)),
  ).sort((a, b) => a - b);
  return `days:${(unique.length ? unique : [1]).join(",")}`;
}

export function isCalendarFrequency(
  value: string | undefined | null,
): boolean {
  return (
    !!value &&
    ((CALENDAR_FREQUENCIES as readonly string[]).includes(value) ||
      isSpecificDaysFrequency(value))
  );
}

export function normalizeScheduleFrequency(value: unknown): ScheduleFrequency {
  if (typeof value !== "string") return "15m";
  if (
    (INTERVAL_FREQUENCIES as readonly string[]).includes(value) ||
    (CALENDAR_FREQUENCIES as readonly string[]).includes(value) ||
    value === "manual"
  ) {
    return value as ScheduleFrequency;
  }
  if (isSpecificDaysFrequency(value) || isOneOffSchedule(value)) return value;
  return "15m";
}

export function scheduleToSeconds(schedule: string | undefined | null): number {
  if (!schedule || schedule === "manual" || isOneOffSchedule(schedule)) return 0;
  // Calendar schedules use next_run_at for the exact moment. This value is
  // only the polling fallback used by the database when claiming due rows.
  if (isCalendarFrequency(schedule)) return 86400;
  return SCHEDULE_SECONDS[schedule] ?? 900;
}

/** Converts a JavaScript UTC weekday (0=Sun) to ISO weekday (1=Mon..7=Sun). */
function isoWeekday(date: Date): number {
  return ((date.getUTCDay() + 6) % 7) + 1;
}

function allowedWeekdays(schedule: string): number[] | null {
  switch (schedule) {
    case "daily":
      return [1, 2, 3, 4, 5, 6, 7];
    case "weekdays":
      return [1, 2, 3, 4, 5];
    case "weekly":
      return [1];
    default:
      return isSpecificDaysFrequency(schedule) ? parseSpecificDays(schedule) : null;
  }
}

function atCalendarTime(date: Date): Date {
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      CALENDAR_HOUR_UTC,
      0,
      0,
      0,
    ),
  );
}

function nextWeeklySlot(from: Date, days: number[]): Date {
  const candidate = atCalendarTime(from);
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(candidate.getTime());
    day.setUTCDate(candidate.getUTCDate() + offset);
    if (days.includes(isoWeekday(day)) && day.getTime() > from.getTime()) {
      return day;
    }
  }
  const fallback = new Date(candidate.getTime());
  fallback.setUTCDate(candidate.getUTCDate() + 7);
  return fallback;
}

/** Exact next execution time for calendar schedules. */
export function nextRunForSchedule(
  schedule: string | undefined | null,
  from: Date = new Date(),
): Date {
  const reference = Number.isFinite(from.getTime()) ? from : new Date();
  const oneOff = parseOneOffSchedule(schedule);
  if (oneOff) {
    if (reference.getTime() < oneOff.start) return new Date(oneOff.start);
    if (reference.getTime() <= oneOff.end) {
      return new Date(Math.max(reference.getTime(), oneOff.start));
    }
    // Expired range: let the dispatcher expire the row instead of looping.
    return new Date(oneOff.end);
  }
  if (schedule === "monthly") {
    const first = new Date(
      Date.UTC(
        reference.getUTCFullYear(),
        reference.getUTCMonth() + 1,
        1,
        CALENDAR_HOUR_UTC,
      ),
    );
    const sameMonth = new Date(
      Date.UTC(
        reference.getUTCFullYear(),
        reference.getUTCMonth(),
        1,
        CALENDAR_HOUR_UTC,
      ),
    );
    return sameMonth.getTime() > reference.getTime() ? sameMonth : first;
  }
  const days = allowedWeekdays(schedule || "");
  if (days) return nextWeeklySlot(reference, days);
  return new Date(
    reference.getTime() + Math.max(scheduleToSeconds(schedule), 30) * 1000,
  );
}

/** True when `when` is a valid execution slot for the given schedule. */
export function scheduleMatches(
  schedule: string | undefined | null,
  when: Date,
): boolean {
  const oneOff = parseOneOffSchedule(schedule);
  if (oneOff) {
    return when.getTime() >= oneOff.start && when.getTime() <= oneOff.end;
  }
  if (!isCalendarFrequency(schedule)) return true;
  if (
    when.getUTCHours() !== CALENDAR_HOUR_UTC ||
    when.getUTCMinutes() !== 0 ||
    when.getUTCSeconds() !== 0
  ) {
    return false;
  }
  if (schedule === "monthly") return when.getUTCDate() === 1;
  const days = allowedWeekdays(schedule || "");
  return !!days && days.includes(isoWeekday(when));
}

function formatUtcShort(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function scheduleLabel(schedule: string | undefined | null): string {
  if (!schedule) return "Sin frecuencia";
  if (schedule === "manual") return "Manual";
  const oneOff = parseOneOffSchedule(schedule);
  if (oneOff) {
    return `Manual: ${formatUtcShort(oneOff.start)} – ${formatUtcShort(oneOff.end)} (una vez)`;
  }
  if (schedule === "daily") return "Cada día (09:00 UTC)";
  if (schedule === "weekdays") return "Lunes a viernes (09:00 UTC)";
  if (schedule === "weekly") return "Cada semana (lunes 09:00 UTC)";
  if (schedule === "monthly") return "Cada mes (día 1, 09:00 UTC)";
  if (isSpecificDaysFrequency(schedule)) {
    const names = ["L", "M", "X", "J", "V", "S", "D"];
    return `Días específicos (${parseSpecificDays(schedule).map((d) => names[d - 1]).join(", ")}) 09:00 UTC`;
  }
  return INTERVAL_FREQUENCY_LABELS[schedule] || schedule;
}

export function normalizeExecutionMode(value: unknown): ExecutionMode {
  return EXECUTION_MODE_OPTIONS.some((option) => option.value === value)
    ? (value as ExecutionMode)
    : DEFAULT_EXECUTION_MODE;
}

export function executionModeLabel(value: string | undefined | null): string {
  return (
    EXECUTION_MODE_OPTIONS.find((option) => option.value === value)?.label ||
    "Solo avisar"
  );
}

export function isFinancialExecutionMode(value: string | undefined | null): boolean {
  return value === "vault_transfer" || value === "vault_dca" || value === "subscription";
}
