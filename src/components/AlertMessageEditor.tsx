import React, { useRef } from "react";
import { Braces } from "lucide-react";

export type AlertVariable = { token: string; label: string; group: "trigger" | "tx" | "general" };

/** Variables available in Alert messages. */
export const ALERT_MESSAGE_VARIABLES: AlertVariable[] = [
  { token: "asset", label: "Activo", group: "trigger" },
  { token: "price", label: "Precio del trigger", group: "trigger" },
  { token: "priceChange24h", label: "Cambio 24 h", group: "trigger" },
  { token: "condition", label: "Condición del trigger", group: "trigger" },
  { token: "value", label: "Umbral configurado", group: "trigger" },
  { token: "pair", label: "Par del pool (Raydium)", group: "trigger" },
  { token: "poolId", label: "ID del pool (Raydium)", group: "trigger" },
  { token: "tvl", label: "Liquidez del pool", group: "trigger" },
  { token: "volume24h", label: "Volumen 24 h del pool", group: "trigger" },
  { token: "fee24h", label: "Fees 24 h del pool", group: "trigger" },
  { token: "apr", label: "APR 24 h del pool", group: "trigger" },
  { token: "txUrl", label: "Enlace de la transacción", group: "tx" },
  { token: "txSignature", label: "Firma de la transacción", group: "tx" },
  { token: "explorerUrl", label: "Alias de txUrl", group: "tx" },
  { token: "workflow", label: "Nombre del workflow", group: "general" },
  { token: "timestamp", label: "Fecha y hora", group: "general" },
  { token: "http.status", label: "HTTP status", group: "general" },
  { token: "http.json", label: "HTTP JSON (body)", group: "general" },
  { token: "item", label: "Item actual (iterator)", group: "general" },
  { token: "loop.index", label: "Índice de iteración", group: "general" },
  { token: "aggregated", label: "Resultado agregado", group: "general" },
];

const TOKEN_SPLIT = /(\{\{\s*[\w.]+\s*\}\})/g;
const TOKEN_ONLY = /^\{\{\s*[\w.]+\s*\}\}$/;

function HighlightedMessage({
  value,
  onTokenClick,
  knownTokens,
}: {
  value: string;
  onTokenClick: (position: number) => void;
  knownTokens: Set<string>;
}) {
  const parts = value.split(TOKEN_SPLIT);
  let offset = 0;

  return (
    <>
      {parts.map((part, index) => {
        const start = offset;
        offset += part.length;
        if (!TOKEN_ONLY.test(part)) {
          return <React.Fragment key={index}>{part}</React.Fragment>;
        }
        const name = part.replace(/^\{\{\s*|\s*\}\}$/g, "");
        const known = knownTokens.has(name);
        const label =
          ALERT_MESSAGE_VARIABLES.find((item) => item.token === name)?.label ||
          (known ? "Variable del mensaje" : "Variable no disponible en este flujo");
        return (
          <span
            key={index}
            role="button"
            tabIndex={-1}
            title={`${label} · clic para colocar el cursor al final`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onTokenClick(start + part.length)}
            className={known
              ? "pointer-events-auto cursor-pointer rounded bg-solana-purple/30 font-semibold text-solana-purple ring-1 ring-inset ring-solana-purple/40 transition-colors duration-150 hover:bg-solana-purple/50 hover:text-[#c084fc] hover:ring-solana-purple/70"
              : "pointer-events-auto cursor-pointer rounded bg-destructive/15 font-semibold text-destructive/80 ring-1 ring-inset ring-destructive/30 transition-colors duration-150 hover:bg-destructive/25"}
          >
            {part}
          </span>
        );
      })}
      {"\n"}
    </>
  );
}

type AlertMessageEditorProps = {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  availableVariables?: AlertVariable[];
};

/**
 * Textarea with a mirrored layer that paints `{{variables}}` in purple while
 * typing, plus chips that insert a variable at the cursor position.
 */
export default function AlertMessageEditor({
  id,
  value,
  onChange,
  placeholder,
  availableVariables,
}: AlertMessageEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const variables = availableVariables && availableVariables.length > 0 ? availableVariables : ALERT_MESSAGE_VARIABLES;
  const knownTokens = new Set(variables.map((v) => v.token));

  const focusCaret = (position: number) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(position, position);
  };

  const insertVariable = (token: string) => {
    const textarea = textareaRef.current;
    const tokenText = `{{${token}}}`;
    const start = textarea?.selectionStart ?? value.length;
    const end = textarea?.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}${tokenText}${value.slice(end)}`;
    onChange(next);
    requestAnimationFrame(() => focusCaret(start + tokenText.length));
  };

  const groups: { key: AlertVariable["group"]; label: string }[] = [
    { key: "trigger", label: "Trigger" },
    { key: "tx", label: "Transacción" },
    { key: "general", label: "General" },
  ];

  return (
    <div className="overflow-hidden rounded-lg border border-border/40 bg-muted/50 transition-all focus-within:ring-2 focus-within:ring-primary/50">
      <div className="relative">
        <div
          ref={overlayRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-3 font-mono text-base leading-6 sm:py-2.5 sm:text-sm"
        >
          <HighlightedMessage value={value} onTokenClick={focusCaret} knownTokens={knownTokens} />
        </div>
        <textarea
          ref={textareaRef}
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onScroll={(event) => {
            if (overlayRef.current) {
              overlayRef.current.scrollTop = event.currentTarget.scrollTop;
            }
          }}
          placeholder={placeholder}
          rows={4}
          spellCheck={false}
          className="relative z-10 block w-full resize-none bg-transparent px-3 py-3 font-mono text-base leading-6 text-transparent caret-foreground placeholder:text-muted-foreground focus:outline-none sm:py-2.5 sm:text-sm"
        />
      </div>

      <div className="border-t border-border/40 bg-background/40 px-3 py-2.5">
        <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Braces className="h-3.5 w-3.5 text-solana-purple" />
          Variables del mensaje
          <span className="font-normal">· compatibles con los nodos anteriores</span>
        </div>
        <div className="space-y-2">
          {groups.map((group) => {
            const items = variables.filter((v) => v.group === group.key);
            if (items.length === 0) return null;
            return (
              <div key={group.key} className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[10px] uppercase tracking-wide text-muted-foreground/70">{group.label}</span>
                {items.map((variable) => (
                  <button
                    key={variable.token}
                    type="button"
                    title={variable.label}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertVariable(variable.token)}
                    className="inline-flex items-center gap-0.5 rounded-full border border-solana-purple/30 bg-solana-purple/15 px-2 py-1 font-mono text-[11px] text-solana-purple transition-colors duration-150 hover:border-solana-purple/60 hover:bg-solana-purple/30 focus:outline-none focus:ring-2 focus:ring-solana-purple/50"
                  >
                    {`{{${variable.token}}}`}
                  </button>
                ))}
              </div>
            );
          })}
        </div>
        {variables.every((v) => v.group !== "tx") && (
          <p className="mt-2 text-[11px] text-muted-foreground">
            Las variables de transacción aparecen cuando esta alerta va después de un nodo de Transferencia o Swap.
          </p>
        )}
      </div>
    </div>
  );
}
