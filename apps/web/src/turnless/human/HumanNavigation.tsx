import { useAtomValue } from "@effect/atom-react";
import type { KeybindingCommand } from "@t3tools/contracts";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { BellIcon, BookOpenIcon, CircleDotIcon, SquareKanbanIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../../components/ui/sidebar";
import { DeliveryHealth } from "./DeliveryHealth";
import { useInboxCount } from "./InboxCount";
import { needYou } from "./Outcomes";
import { useIssueList } from "./IssueFeed";

// Saved configurations use the original command IDs for the third and fourth slots.
type Place = "/inbox" | "/work" | "/issues" | "/skills";
const PLACE_COMMAND: Record<Place, KeybindingCommand> = {
  "/inbox": "turnless.inbox",
  "/work": "turnless.work",
  "/issues": "turnless.outcomes",
  "/skills": "turnless.memory",
};

/** The place a shortcut command opens, if it is one of the menu's. */
export function placeForShortcut(command: KeybindingCommand | null): Place | null {
  return (
    (Object.keys(PLACE_COMMAND) as Place[]).find((key) => PLACE_COMMAND[key] === command) ?? null
  );
}

function NavItem({
  to,
  icon,
  label,
  badge,
}: {
  readonly to: Place;
  readonly icon: ReactNode;
  readonly label: string;
  readonly badge?: ReactNode;
}) {
  const { pathname } = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const command = PLACE_COMMAND[to];
  const shortcut = command ? shortcutLabelForCommand(keybindings, command) : null;
  return (
    <SidebarMenuItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              size="sm"
              isActive={pathname === to || pathname.startsWith(`${to}/`)}
              className="h-7 text-[13px] font-medium [&_svg]:size-4"
              onClick={() => {
                if (isMobile) setOpenMobile(false);
              }}
              render={<Link to={to} />}
            >
              {icon}
              <span>{label}</span>
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="right">
          {label}
          {shortcut ? <span className="ms-2 text-muted-foreground">{shortcut}</span> : null}
        </TooltipPopup>
      </Tooltip>
      {badge}
    </SidebarMenuItem>
  );
}

/** The four places a person works in, labelled, above the list of characters, agents and chats. */
export function HumanNavigation() {
  const { count, stale } = useInboxCount();
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const openIssues = useIssueList("open").open;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const place = placeForShortcut(resolveShortcutCommand(event, keybindings));
      if (!place) return;
      event.preventDefault();
      void navigate({ to: place });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings, navigate]);
  return (
    <nav aria-label="Turnless" className="px-2 pb-2">
      <SidebarMenu className="gap-0.5">
        <NavItem
          to="/inbox"
          icon={<BellIcon />}
          label="Inbox"
          badge={
            count > 0 || stale ? (
              <SidebarMenuBadge
                aria-live="polite"
                aria-label={stale ? `${needYou(count)}, may be out of date` : needYou(count)}
                className={
                  stale
                    ? "rounded-full px-1.5 text-muted-foreground"
                    : "rounded-full bg-amber-500/15 px-1.5 text-amber-700 dark:text-amber-400"
                }
              >
                {count}
                {stale ? "?" : ""}
              </SidebarMenuBadge>
            ) : null
          }
        />
        <NavItem to="/work" icon={<SquareKanbanIcon />} label="Work" />
        <NavItem
          to="/issues"
          icon={<CircleDotIcon />}
          label="Issues"
          badge={
            openIssues > 0 ? (
              <SidebarMenuBadge
                aria-label={`${openIssues} open issues`}
                className="rounded-full px-1.5 text-muted-foreground"
              >
                {openIssues}
              </SidebarMenuBadge>
            ) : null
          }
        />
        <NavItem to="/skills" icon={<BookOpenIcon />} label="Skills" />
      </SidebarMenu>
      <DeliveryHealth />
    </nav>
  );
}
