import type { ReactNode } from "react";
import { ActivityFeedProvider } from "./ActivityFeed";
import { HumanFeedProvider } from "./HumanFeed";
import { InboxDockBadge } from "./InboxCount";

/** Turnless data around T3's layout: one team/Inbox feed, Work/Outcomes reads and the Dock badge. */
export function TurnlessProviders({ children }: { readonly children: ReactNode }) {
  return (
    <HumanFeedProvider>
      <ActivityFeedProvider>
        <InboxDockBadge />
        {children}
      </ActivityFeedProvider>
    </HumanFeedProvider>
  );
}
