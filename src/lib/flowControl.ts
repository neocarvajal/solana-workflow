/**
 * Linear flow control used by both runners (canvas + cron).
 *
 * This module is deliberately dependency-free: the same source is mirrored in
 * `supabase/functions/_shared/flowControl.ts` so conditions, repeaters,
 * iterators and aggregators behave identically in the browser and in cron.
 */

export const MAX_REPEAT_ITERATIONS = 50;
export const MAX_REPEAT_BLOCK_STEPS = 50;
export const MAX_ITERATOR_ITEMS = 50;
export const MAX_ITERATOR_BLOCK_STEPS = 50;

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
  /** Total configured iterations or items. */
  count: number;
}

export type IteratorOnInvalidInput = "skip" | "error";
export type IteratorScopeMode = "aggregator" | "fixed" | "until_end";

export interface IteratorInputResult {
  valid: boolean;
  items: unknown[];
  originalCount: number;
  count: number;
  truncated: boolean;
  onInvalidInput: IteratorOnInvalidInput;
  warnings: string[];
  reason: "empty_or_missing" | "not_array" | "empty_array" | null;
}

export interface IteratorBlockSetup {
  start: number;
  end: number;
  blockLength: number;
  aggregatorIndex: number | null;
  scopeMode: IteratorScopeMode;
  warnings: string[];
}

export type IteratorEntryStatus =
  | "entered"
  | "empty_block"
  | "skipped_empty"
  | "skipped_invalid"
  | "error_invalid";

export interface IteratorEntryResult extends IteratorInputResult {
  status: IteratorEntryStatus;
  block: IteratorBlockSetup | null;
}

export interface AggregatorConfig {
  outputKey: string;
  skipEmpty: boolean;
  warnings: string[];
}

export interface FlowStepDescriptor {
  type: string;
  params?: Record<string, any>;
}

interface LoopFrame {
  kind: "repeat" | "iterator";
  start: number;
  end: number;
  iteration: number;
  count: number;
  items?: unknown[];
  aggregatorIndex?: number | null;
  aggregations: Record<number, unknown[]>;
}

const RESERVED_CONTEXT_KEYS = new Set([
  "trigger",
  "http",
  "steps",
  "last",
  "loop",
  "item",
  "workflow",
]);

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

export function normalizeIteratorInput(
  rawValue: unknown,
  params: Record<string, any> = {},
): IteratorInputResult {
  const onInvalidInput: IteratorOnInvalidInput = params.onInvalidInput === "error" ? "error" : "skip";
  const maxItems = normalizePositiveInteger(params.maxItems, MAX_ITERATOR_ITEMS, MAX_ITERATOR_ITEMS);
  const warnings: string[] = [];
  if (maxItems.warning) warnings.push(maxItems.warning);

  let parsedItems: unknown[] | null = null;
  if (Array.isArray(rawValue)) {
    parsedItems = rawValue;
  } else if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) parsedItems = parsed;
      } catch {
        parsedItems = null;
      }
    }
  }

  if (!parsedItems) {
    const isMissing =
      rawValue === undefined ||
      rawValue === null ||
      (typeof rawValue === "string" && rawValue.trim() === "");
    return {
      valid: false,
      items: [],
      originalCount: 0,
      count: 0,
      truncated: false,
      onInvalidInput,
      warnings,
      reason: isMissing ? "empty_or_missing" : "not_array",
    };
  }

  const originalCount = parsedItems.length;
  const truncated = originalCount > maxItems.value;
  const items = truncated ? parsedItems.slice(0, maxItems.value) : [...parsedItems];
  if (truncated) {
    warnings.push(`Lista de ${originalCount} elementos truncada al máximo de seguridad ${maxItems.value}.`);
  }

  return {
    valid: true,
    items,
    originalCount,
    count: items.length,
    truncated,
    onInvalidInput,
    warnings,
    reason: items.length === 0 ? "empty_array" : null,
  };
}

function findMatchingAggregatorIndex(
  steps: FlowStepDescriptor[],
  start: number,
  hardEnd: number,
): number | null {
  let depth = 0;
  for (let k = start; k <= hardEnd; k++) {
    const step = steps[k];
    if (!step) continue;
    const isAutoInnerIterator =
      step.type === "iterator" && !(Number(step.params?.blockSteps) > 0);
    if (isAutoInnerIterator) {
      depth += 1;
    } else if (step.type === "array_aggregator") {
      if (depth === 0) return k;
      depth -= 1;
    }
  }
  return null;
}

/**
 * Computes the loop body boundaries `[start, end]` for an Iterator step.
 * When `blockSteps` is 0 or unset, the block runs until its matching
 * `array_aggregator` (tracking nested iterators) or until `hardEnd`.
 */
export function resolveIteratorBlock(
  steps: FlowStepDescriptor[],
  currentIndex: number,
  params: Record<string, any> = {},
  maxEndIndex?: number,
): IteratorBlockSetup | null {
  const start = currentIndex + 1;
  const hardEnd = maxEndIndex !== undefined
    ? Math.min(maxEndIndex, steps.length - 1)
    : steps.length - 1;
  if (start > hardEnd) return null;

  const rawBlockSteps = params.blockSteps;
  const hasExplicitBlock =
    rawBlockSteps !== undefined &&
    rawBlockSteps !== null &&
    rawBlockSteps !== "" &&
    Number(rawBlockSteps) > 0;

  if (hasExplicitBlock) {
    const block = normalizePositiveInteger(rawBlockSteps, 1, MAX_ITERATOR_BLOCK_STEPS);
    const end = Math.min(currentIndex + block.value, hardEnd);
    const aggregatorIndex = findMatchingAggregatorIndex(steps, start, end);
    return {
      start,
      end,
      blockLength: end - start + 1,
      aggregatorIndex,
      scopeMode: "fixed",
      warnings: block.warning ? [block.warning] : [],
    };
  }

  const aggregatorIndex = findMatchingAggregatorIndex(steps, start, hardEnd);
  if (aggregatorIndex !== null) {
    return {
      start,
      end: aggregatorIndex,
      blockLength: aggregatorIndex - start + 1,
      aggregatorIndex,
      scopeMode: "aggregator",
      warnings: [],
    };
  }

  return {
    start,
    end: hardEnd,
    blockLength: hardEnd - start + 1,
    aggregatorIndex: null,
    scopeMode: "until_end",
    warnings: [],
  };
}

export function normalizeAggregatorParams(params: Record<string, any> = {}): AggregatorConfig {
  const rawKey = typeof params.outputKey === "string" ? params.outputKey.trim() : "";
  const warnings: string[] = [];
  let outputKey = rawKey || "aggregated";
  if (RESERVED_CONTEXT_KEYS.has(outputKey)) {
    warnings.push(`Nombre "${outputKey}" es reservado; se usó "aggregated".`);
    outputKey = "aggregated";
  }
  return {
    outputKey,
    skipEmpty: Boolean(params.skipEmpty),
    warnings,
  };
}

function isEmptyAggregateValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value === "");
}

/**
 * Mutable cursor for a linear sequence of steps. It owns the dynamic index,
 * nested repeat/iterator frames, `loop`, `item`, and per-loop aggregations.
 */
export class FlowCursor {
  readonly length: number;
  index = 0;
  stop = false;
  loop: LoopState | null = null;
  item: unknown = undefined;
  hasItem = false;
  private frames: LoopFrame[] = [];

  constructor(length: number) {
    this.length = Number.isFinite(length) ? Math.max(0, Math.floor(length)) : 0;
  }

  get done(): boolean {
    return this.stop || this.index >= this.length;
  }

  private syncContext(): void {
    const top = this.frames[this.frames.length - 1];
    this.loop = top ? { index: top.iteration, count: top.count } : null;

    for (let idx = this.frames.length - 1; idx >= 0; idx--) {
      const frame = this.frames[idx];
      if (frame.kind === "iterator" && frame.items) {
        this.item = frame.items[frame.iteration];
        this.hasItem = true;
        return;
      }
    }
    this.item = undefined;
    this.hasItem = false;
  }

  /** Registers a repeater at the current index; the block starts on the next step. */
  enterRepeat(params: Record<string, any> = {}): RepeatSetup | null {
    const config = normalizeRepeaterParams(params);
    const start = this.index + 1;
    const end = Math.min(this.index + config.blockSteps, this.length - 1);
    if (end < start) return null;
    const frame: LoopFrame = {
      kind: "repeat",
      start,
      end,
      iteration: 0,
      count: config.count,
      aggregations: {},
    };
    this.frames.push(frame);
    this.syncContext();
    return { ...config, start, end, blockLength: end - start + 1 };
  }

  /** Registers an iterator over an array input at the current index. */
  enterIterator(
    steps: FlowStepDescriptor[],
    rawInput: unknown,
    params: Record<string, any> = {},
  ): IteratorEntryResult {
    const input = normalizeIteratorInput(rawInput, params);
    const parentFrame = this.frames[this.frames.length - 1];
    const block = resolveIteratorBlock(
      steps,
      this.index,
      params,
      parentFrame ? parentFrame.end : undefined,
    );

    if (!block) {
      if (!input.valid && input.onInvalidInput === "error") {
        this.stop = true;
        return { ...input, status: "error_invalid", block: null };
      }
      return { ...input, status: "empty_block", block: null };
    }

    if (!input.valid) {
      if (input.onInvalidInput === "error") {
        this.stop = true;
        return { ...input, status: "error_invalid", block };
      }
      this.index = block.end;
      return { ...input, status: "skipped_invalid", block };
    }

    if (input.count === 0) {
      this.index = block.end;
      return { ...input, status: "skipped_empty", block };
    }

    const frame: LoopFrame = {
      kind: "iterator",
      start: block.start,
      end: block.end,
      iteration: 0,
      count: input.count,
      items: input.items,
      aggregatorIndex: block.aggregatorIndex,
      aggregations: {},
    };
    this.frames.push(frame);
    this.syncContext();
    return { ...input, status: "entered", block };
  }

  /** Records an item in the active loop frame's aggregator buffer. */
  recordAggregate(
    stepIndex: number,
    value: unknown,
    options?: { skipEmpty?: boolean },
  ): unknown[] {
    const frame = this.frames[this.frames.length - 1];
    const skip = Boolean(options?.skipEmpty) && isEmptyAggregateValue(value);
    if (!frame) {
      return skip ? [] : [value];
    }
    if (!frame.aggregations[stepIndex]) {
      frame.aggregations[stepIndex] = [];
    }
    if (!skip) {
      frame.aggregations[stepIndex].push(value);
    }
    return [...frame.aggregations[stepIndex]];
  }

  /** Moves to the next step, replaying loop blocks when needed. */
  advance(): void {
    if (this.stop) return;
    let justPopped = false;
    // Un bloque anidado puede terminar antes o exactamente donde acaba su
    // padre; al desapilar hay que conservar `inner.end + 1` si sigue dentro
    // del padre, o reintentar/desapilar también al padre si ya llegó a su fin.
    for (;;) {
      const frame = this.frames[this.frames.length - 1];
      if (!frame) {
        if (!justPopped && this.index < this.length) this.index += 1;
        this.syncContext();
        return;
      }
      if (justPopped) {
        if (this.index <= frame.end && this.index < this.length) {
          this.syncContext();
          return;
        }
      } else if (this.index < frame.end) {
        if (this.index < this.length) this.index += 1;
        this.syncContext();
        return;
      }
      if (frame.iteration + 1 < frame.count) {
        frame.iteration += 1;
        this.index = frame.start;
        this.syncContext();
        return;
      }
      this.frames.pop();
      this.index = frame.end + 1;
      justPopped = true;
    }
  }

  /**
   * Applies a failed condition. `stop` ends the whole run; `skip` jumps to the
   * end of the enclosing loop block (next iteration continues) or ends the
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
