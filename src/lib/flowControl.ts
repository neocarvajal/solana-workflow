/**
 * Linear flow control used by both runners (canvas + cron).
 *
 * This module is deliberately dependency-free: the same source is mirrored in
 * `supabase/functions/_shared/flowControl.ts` so conditions and loops behave
 * identically in the browser and in the scheduled runner.
 */

export const MAX_REPEAT_ITERATIONS = 50;
export const MAX_REPEAT_BLOCK_STEPS = 50;

export type ConditionOperator = "==" | "!=" | ">" | "<" | "contains" | "exists" | "truthy";
export type ConditionOnFail = "stop" | "skip";

export const CONDITION_OPERATORS: ConditionOperator[] = [
  "==", "!=", ">", "<", "contains", "exists", "truthy",
];

export interface ConditionParams {
  left?: unknown;
  right?: unknown;
  operator?: string;
  onFail?: string;
}

export interface NormalizedConditionParams {
  left: unknown;
  right: unknown;
  operator: ConditionOperator;
  onFail: ConditionOnFail;
}

export interface ConditionEvaluation extends NormalizedConditionParams {
  conditionMet: boolean;
  reason: string;
}

export interface RepeaterConfig {
  count: number;
  blockSteps: number;
  warnings: string[];
}

export interface RepeatSetup extends RepeaterConfig {
  start: number;
  end: number;
  /** Real number of steps inside the block (may be smaller than blockSteps). */
  blockLength: number;
}

export interface LoopState {
  /** 0-based iteration currently running. */
  index: number;
  /** Total configured iterations. */
  count: number;
}

interface RepeatFrame {
  start: number;
  end: number;
  iteration: number;
  count: number;
}

export function normalizeConditionParams(params: ConditionParams = {}): NormalizedConditionParams {
  const operator = CONDITION_OPERATORS.includes(params.operator as ConditionOperator)
    ? (params.operator as ConditionOperator)
    : "==";
  return {
    left: params.left ?? "",
    right: params.right ?? "",
    operator,
    onFail: params.onFail === "skip" ? "skip" : "stop",
  };
}

function displayValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value);
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isTruthy(value: unknown): boolean {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["", "0", "false", "null", "undefined"].includes(normalized)) return false;
    return true;
  }
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function compare(operator: ConditionOperator, left: unknown, right: unknown): { met: boolean; reason: string } {
  const leftText = displayValue(left);
  const rightText = displayValue(right);
  switch (operator) {
    case "==":
    case "!=": {
      const leftNumber = numericValue(left);
      const rightNumber = numericValue(right);
      const equal = leftNumber !== null && rightNumber !== null
        ? leftNumber === rightNumber
        : leftText === rightText;
      const met = operator === "==" ? equal : !equal;
      return { met, reason: `${leftText || "(vacío)"} ${operator} ${rightText || "(vacío)"}` };
    }
    case ">":
    case "<": {
      const leftNumber = numericValue(left);
      const rightNumber = numericValue(right);
      const met = leftNumber !== null && rightNumber !== null
        ? operator === ">" ? leftNumber > rightNumber : leftNumber < rightNumber
        : false;
      return {
        met,
        reason: met
          ? `${leftText} ${operator} ${rightText}`
          : `${leftText || "(vacío)"} ${operator} ${rightText || "(vacío)"} (requiere valores numéricos)`,
      };
    }
    case "contains": {
      const met = Array.isArray(left)
        ? left.some((item) => displayValue(item) === rightText)
        : rightText !== "" && leftText.includes(rightText);
      return { met, reason: `${leftText || "(vacío)"} contiene ${rightText || "(vacío)"}` };
    }
    case "exists": {
      const met = left !== undefined && left !== null && !(typeof left === "string" && left.trim() === "");
      return { met, reason: `${leftText || "(vacío)"} ${met ? "existe" : "no existe"}` };
    }
    case "truthy": {
      const met = isTruthy(left);
      return { met, reason: `${leftText || "(vacío)"} es ${met ? "verdadero" : "falso"}` };
    }
  }
}

/**
 * Evaluates an already template-resolved condition. Missing/unknown values are
 * normalized to safe defaults so a bad config never throws inside a runner.
 */
export function evaluateCondition(input: ConditionParams = {}): ConditionEvaluation {
  const config = normalizeConditionParams(input);
  const { met, reason } = compare(config.operator, config.left, config.right);
  return { ...config, conditionMet: met, reason };
}

function normalizePositiveInteger(value: unknown, fallback: number, maximum: number): { value: number; warning: string | null } {
  const parsed = Number(value ?? fallback);
  let normalized = Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
  if (normalized < 1) normalized = 1;
  let warning: string | null = null;
  if (normalized > maximum) {
    warning = `Valor ${normalized} reducido al máximo de seguridad ${maximum}.`;
    normalized = maximum;
  }
  return { value: normalized, warning };
}

export function normalizeRepeaterParams(params: Record<string, any> = {}): RepeaterConfig {
  const iterations = normalizePositiveInteger(params.count, 1, MAX_REPEAT_ITERATIONS);
  const block = normalizePositiveInteger(params.blockSteps, 1, MAX_REPEAT_BLOCK_STEPS);
  return {
    count: iterations.value,
    blockSteps: block.value,
    warnings: [iterations.warning, block.warning].filter((w): w is string => Boolean(w)),
  };
}

/**
 * Mutable cursor for a linear sequence of steps. It owns the dynamic index,
 * nested repeat frames and the `loop` context exposed to templates.
 */
export class FlowCursor {
  readonly length: number;
  index = 0;
  stop = false;
  loop: LoopState | null = null;
  private frames: RepeatFrame[] = [];

  constructor(length: number) {
    this.length = Number.isFinite(length) ? Math.max(0, Math.floor(length)) : 0;
  }

  get done(): boolean {
    return this.stop || this.index >= this.length;
  }

  /** Registers a repeater at the current index; the block starts on the next step. */
  enterRepeat(params: Record<string, any> = {}): RepeatSetup | null {
    const config = normalizeRepeaterParams(params);
    const start = this.index + 1;
    const end = Math.min(this.index + config.blockSteps, this.length - 1);
    if (end < start) return null;
    const frame: RepeatFrame = { start, end, iteration: 0, count: config.count };
    this.frames.push(frame);
    this.loop = { index: frame.iteration, count: frame.count };
    return { ...config, start, end, blockLength: end - start + 1 };
  }

  /** Moves to the next step, replaying repeat blocks when needed. */
  advance(): void {
    if (this.stop) return;
    // Un nested block can finish exactly where its parent ends, so frames may
    // need to be unwound (and the parent replayed) before returning a step.
    for (;;) {
      const frame = this.frames[this.frames.length - 1];
      if (!frame) {
        if (this.index < this.length) this.index += 1;
        return;
      }
      if (this.index < frame.end) {
        if (this.index < this.length) this.index += 1;
        return;
      }
      if (frame.iteration + 1 < frame.count) {
        frame.iteration += 1;
        this.index = frame.start;
        this.loop = { index: frame.iteration, count: frame.count };
        return;
      }
      this.frames.pop();
      this.index = frame.end + 1;
      const parent = this.frames[this.frames.length - 1];
      this.loop = parent ? { index: parent.iteration, count: parent.count } : null;
    }
  }

  /**
   * Applies a failed condition. `stop` ends the whole run; `skip` jumps to the
   * end of the enclosing repeat block (next iteration continues) or ends the
   * run when there is no block.
   */
  onConditionFail(mode: ConditionOnFail): void {
    if (mode === "stop" || this.frames.length === 0) {
      this.stop = true;
      return;
    }
    const frame = this.frames[this.frames.length - 1];
    this.index = Math.min(frame.end + 1, this.length);
  }
}
