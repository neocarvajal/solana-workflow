import React, { useEffect, useState } from "react";
import { Clock, ShieldCheck } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  getExecutionFrequency,
  getExecutionMode,
  setExecutionFrequency,
  setExecutionMode,
  subscribeExecutionFrequency,
  subscribeExecutionMode,
} from "@/lib/workflowStore";
import {
  CALENDAR_FREQUENCIES,
  CALENDAR_FREQUENCY_LABELS,
  EXECUTION_MODE_OPTIONS,
  INTERVAL_FREQUENCIES,
  INTERVAL_FREQUENCY_LABELS,
  formatOneOffSchedule,
  formatSpecificDays,
  isOneOffSchedule,
  isSpecificDaysFrequency,
  parseOneOffSchedule,
  parseSpecificDays,
  scheduleLabel,
  type ExecutionMode,
  type ScheduleFrequency,
} from "@/lib/schedule";

const SELECTABLE_EXECUTION_MODE_OPTIONS = EXECUTION_MODE_OPTIONS.filter(
  (option) => option.value !== "manual" && option.value !== "subscription",
);

const WEEKDAY_OPTIONS = [
  { day: 1, label: "L" },
  { day: 2, label: "M" },
  { day: 3, label: "X" },
  { day: 4, label: "J" },
  { day: 5, label: "V" },
  { day: 6, label: "S" },
  { day: 7, label: "D" },
];

/** `datetime-local` expects local wall-clock time, not a UTC ISO string. */
function toDateTimeLocalValue(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const fieldClass =
  "h-10 w-full rounded-lg border border-border/40 bg-muted/50 px-3 text-sm text-foreground transition-all focus:outline-none focus:ring-2 focus:ring-primary/50";

interface ExecutionSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

/** Global cadence + execution mode. Kept in a modal so the nav never reflows. */
const ExecutionSettingsModal: React.FC<ExecutionSettingsModalProps> = ({
  open,
  onClose,
}) => {
  const [frequency, setFrequency] = useState<ScheduleFrequency>(() =>
    getExecutionFrequency(),
  );
  const [mode, setMode] = useState<ExecutionMode>(() => getExecutionMode());

  useEffect(() => {
    const unsubscribeFrequency = subscribeExecutionFrequency(setFrequency);
    const unsubscribeMode = subscribeExecutionMode(setMode);
    return () => {
      unsubscribeFrequency();
      unsubscribeMode();
    };
  }, []);

  const oneOffRange = parseOneOffSchedule(frequency);
  const selectedMode =
    SELECTABLE_EXECUTION_MODE_OPTIONS.find((option) => option.value === mode) ||
    EXECUTION_MODE_OPTIONS.find((option) => option.value === mode) ||
    SELECTABLE_EXECUTION_MODE_OPTIONS[0];

  const updateOneOffDate = (field: "start" | "end", value: string) => {
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms)) return;
    let start = oneOffRange?.start ?? Date.now() + 3_600_000;
    let end = oneOffRange?.end ?? start + 3_600_000;
    if (field === "start") {
      start = ms;
      if (end <= start) end = start + 3_600_000;
    } else {
      end = ms;
      if (end <= start) start = end - 3_600_000;
    }
    setExecutionFrequency(formatOneOffSchedule(start, end));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        onInteractOutside={(event) => event.preventDefault()}
        className="max-h-[90dvh] max-w-[calc(100%-1rem)] overflow-y-auto p-4 sm:max-w-[520px] sm:p-6"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <Clock className="h-5 w-5 text-primary" />
            Ejecución del workflow
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            La frecuencia y el modo se aplican a todos los nodos. Cámbialos aquí sin alterar la barra inferior.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <section className="space-y-2">
            <label htmlFor="execution-frequency" className="block text-sm font-medium">
              Frecuencia de ejecución
            </label>
            <select
              id="execution-frequency"
              value={frequency}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "manual") {
                  const start = Date.now() + 3_600_000;
                  setExecutionFrequency(formatOneOffSchedule(start, start + 3_600_000));
                  return;
                }
                setExecutionFrequency(value);
              }}
              className={fieldClass}
            >
              <optgroup label="Intervalos regulares">
                {INTERVAL_FREQUENCIES.map((value) => (
                  <option key={value} value={value}>
                    {INTERVAL_FREQUENCY_LABELS[value]}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Calendario">
                {CALENDAR_FREQUENCIES.map((value) => (
                  <option key={value} value={value}>
                    {CALENDAR_FREQUENCY_LABELS[value]}
                  </option>
                ))}
                <option
                  value={
                    isSpecificDaysFrequency(frequency) ? frequency : "days:1"
                  }
                >
                  Días específicos (09:00 UTC)
                </option>
              </optgroup>
              <option value={isOneOffSchedule(frequency) ? frequency : "manual"}>
                Manual (elegir desde/hasta)
              </option>
            </select>

            {isSpecificDaysFrequency(frequency) && (
              <div
                className="flex flex-wrap gap-1.5 rounded-lg border border-border/40 bg-muted/30 p-2"
                aria-label="Días específicos de ejecución"
              >
                {WEEKDAY_OPTIONS.map(({ day, label }) => {
                  const selected = parseSpecificDays(frequency).includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        const current = parseSpecificDays(frequency);
                        const next = selected
                          ? current.filter((value) => value !== day)
                          : [...current, day];
                        setExecutionFrequency(formatSpecificDays(next));
                      }}
                      className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-colors ${
                        selected
                          ? "bg-primary text-primary-foreground"
                          : "border border-border/40 text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}

            {oneOffRange && (
              <div className="space-y-2 rounded-lg border border-border/40 bg-muted/30 p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Desde
                    <input
                      type="datetime-local"
                      value={toDateTimeLocalValue(oneOffRange.start)}
                      onChange={(event) => updateOneOffDate("start", event.target.value)}
                      className={fieldClass}
                      aria-label="Fecha y hora de inicio"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Hasta
                    <input
                      type="datetime-local"
                      value={toDateTimeLocalValue(oneOffRange.end)}
                      onChange={(event) => updateOneOffDate("end", event.target.value)}
                      className={fieldClass}
                      aria-label="Fecha y hora de fin"
                    />
                  </label>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  Horas en tu zona local. Se ejecutará una sola vez dentro del rango; no se repetirá.
                  El botón <b>Ejecutar</b> sigue disponible para lanzarlo al momento.
                </p>
              </div>
            )}

            <p className="text-[11px] text-muted-foreground">
              Selección actual: <span className="font-medium text-foreground">{scheduleLabel(frequency)}</span>
            </p>
          </section>

          <section className="space-y-2">
            <label htmlFor="execution-mode" className="block text-sm font-medium">
              Modo de ejecución
            </label>
            <select
              id="execution-mode"
              value={mode}
              onChange={(event) => setExecutionMode(event.target.value)}
              className={fieldClass}
            >
              {SELECTABLE_EXECUTION_MODE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <div className="flex gap-2 rounded-lg border border-primary/20 bg-primary/5 p-2.5 text-[11px] text-muted-foreground">
              <ShieldCheck className="h-4 w-4 shrink-0 text-primary" />
              <span>{selectedMode.description}</span>
            </div>
          </section>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 rounded-lg bg-gradient-purple-cyan px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            Listo
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default ExecutionSettingsModal;
