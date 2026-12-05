import { Link } from "@tanstack/react-router";
import { GlobeIcon } from "lucide-react";

/** A globe on the row of whoever holds an open page; it opens the page's live view. */
export function GlobeLink({ seat, site }: { seat: string; site: string }) {
  return (
    <Link
      to="/browser/$seat/$site"
      params={{ seat, site }}
      title="Has a page open"
      aria-label={`Has a page open: ${site}`}
      onPointerDown={(event) => event.stopPropagation()}
      className="mr-1 shrink-0 rounded p-1 text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <GlobeIcon className="size-3.5" />
    </Link>
  );
}
