import type { ReactNode } from "react";
import { CircleAlertIcon, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { SidebarInset } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { cn } from "../../lib/utils";
import { Mascot } from "./AgentCharacter";
import { formatWhen } from "./time";

/**
 * The frame every Turnless page shares: T3's page header with the title (and any
 * header controls), then one scrolling column that shares the title's left edge.
 * Work spreads its board across the full width.
 */
export function TurnlessPage({
  title,
  header,
  wide = false,
  children,
}: {
  readonly title: string;
  readonly header?: ReactNode;
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden bg-background text-foreground">
      <WorkspacePageHeader className="border-b border-border">
        <span className="text-sm font-medium">{title}</span>
        {header}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={cn(
            "@container/page flex w-full min-w-0 flex-col gap-4 px-6 py-5",
            !wide && "max-w-[760px]",
          )}
        >
          {children}
        </div>
      </div>
    </SidebarInset>
  );
}

/** Filters and a short status, in one line above a page's content. */
export function PageToolbar({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-h-7 flex-wrap items-center gap-2">{children}</div>;
}

/** Quiet secondary line. */
export function PageHint({
  children,
  className,
  live = false,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly live?: boolean;
}) {
  return (
    <span
      className={cn("text-xs text-muted-foreground", className)}
      {...(live ? { "aria-live": "polite" as const } : {})}
    >
      {children}
    </span>
  );
}

/**
 * Pages update on their own; this one amber line appears only when what's shown
 * may be out of date, with the one control that fixes it.
 */
export function StaleLine({
  updatedAt,
  now,
  onRefresh,
  children,
}: {
  readonly updatedAt: string | null;
  readonly now: number;
  readonly onRefresh: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <p
      role="status"
      className="flex flex-wrap items-center gap-x-1.5 text-xs text-amber-700 dark:text-amber-400"
    >
      <span>{children ?? "Out of date"}</span>
      {updatedAt ? (
        <>
          <span aria-hidden>·</span>
          <span>updated {formatWhen(updatedAt, now)}</span>
        </>
      ) : null}
      <span aria-hidden>·</span>
      <Button
        size="xs"
        variant="link"
        className="h-auto p-0 text-xs text-amber-700 dark:text-amber-400"
        onClick={onRefresh}
      >
        Refresh
      </Button>
    </p>
  );
}

/** A page-level problem: the read failed. */
export function PageNotice({
  tone = "error",
  children,
  onRefresh,
}: {
  readonly tone?: "error" | "warning";
  readonly children: ReactNode;
  /** A failed read can be retried in place; the message stays until the next read succeeds. */
  readonly onRefresh?: () => void;
}) {
  return (
    <Alert variant={tone}>
      {tone === "error" ? <CircleAlertIcon /> : <TriangleAlertIcon />}
      <AlertDescription>
        {children}
        {onRefresh ? (
          <Button size="sm" variant="outline" className="mt-2" onClick={onRefresh}>
            Refresh
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Nothing to show. Whole pages get the Turnless mascot and a sentence on what
 * will appear here; a single column or list gets the compact form.
 */
export function PageEmpty({
  title,
  description,
  compact = false,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly compact?: boolean;
}) {
  if (compact)
    return (
      <p className="rounded-lg bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground">
        {title}
      </p>
    );
  return (
    <Empty className="rounded-xl bg-muted/30 py-12 md:py-14">
      <EmptyHeader>
        <EmptyMedia className="mb-4">
          <Mascot size={44} />
        </EmptyMedia>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
    </Empty>
  );
}
