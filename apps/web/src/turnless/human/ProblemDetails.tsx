// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { cn } from "../../lib/utils";

/** The recorded code and text behind a problem's sentence, folded away under Details. */
export function ProblemDetails({
  raw,
  className,
}: {
  readonly raw: string | null;
  readonly className?: string;
}) {
  if (!raw) return null;
  return (
    <details className={cn("text-muted-foreground text-xs", className)}>
      <summary className="w-fit cursor-pointer select-none hover:text-foreground">Details</summary>
      <pre className="mt-1 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
        {raw}
      </pre>
    </details>
  );
}
