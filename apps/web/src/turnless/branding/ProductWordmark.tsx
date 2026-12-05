import { APP_BASE_NAME } from "../../branding";
import { T3Wordmark } from "../../components/T3Wordmark";

export function ProductWordmark() {
  return APP_BASE_NAME === "Turnless" ? (
    <span
      className="inline-flex items-center gap-1.5 font-semibold tracking-tight"
      aria-label={APP_BASE_NAME}
    >
      <img src="/favicon-32x32.png" alt="" className="size-4 shrink-0" />
      {APP_BASE_NAME}
    </span>
  ) : (
    <span className="inline-flex items-baseline gap-1" aria-label={APP_BASE_NAME}>
      <T3Wordmark className="h-2.5 w-auto shrink-0" aria-hidden />
      <span className="font-medium text-muted-foreground">Code</span>
    </span>
  );
}
