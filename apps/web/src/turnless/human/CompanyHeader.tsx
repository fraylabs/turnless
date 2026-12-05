import { useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderOpenIcon,
  Link2Icon,
  PlugIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { resolveTeamSwitcherCollapsed, useUiStateStore } from "../../uiStateStore";
import { SidebarHeader, SidebarTrigger } from "../../components/ui/sidebar";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { Collapsible, CollapsiblePanel } from "../../components/ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useCompanyScope } from "./CompanyScope";
import { useMeetingFeed } from "./MeetingFeed";

/** The company's name (it opens the company page) with an arrow beside it for today's company menu. */
export function CompanyHeader({
  onTeamSettings,
}: {
  onTeamSettings?: (team: {
    name: string;
    folder: string;
    threadIds: ReadonlyArray<string>;
  }) => void;
} = {}) {
  const scope = useCompanyScope();
  const company = scope?.current;
  const navigate = useNavigate();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const nameRowRef = useRef<HTMLDivElement>(null);
  // A grey dot on the company's picture while a meeting is unread.
  const unreadMeeting = useMeetingFeed().meetings.some((room) => room.unread);
  const collapsedByCompanyId = useUiStateStore((state) => state.teamSwitcherCollapsedByCompanyId);
  const setTeamSwitcherCollapsed = useUiStateStore((state) => state.setTeamSwitcherCollapsed);
  const teamsCollapsed = company
    ? resolveTeamSwitcherCollapsed(collapsedByCompanyId, company.id, company.teams.length)
    : false;
  return (
    <SidebarHeader
      className="drag-region flex shrink-0 flex-row items-center gap-1 px-3"
      style={{
        height: "calc(var(--workspace-topbar-height) + var(--turnless-company-header-inset, 0px))",
        paddingTop: "calc(0.5rem + var(--turnless-company-header-inset, 0px))",
      }}
    >
      <div ref={nameRowRef} className="no-drag flex min-w-0 flex-1 items-center">
        <Link
          to="/company"
          aria-label={`${company?.name ?? "Company"} page`}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="relative shrink-0">
            <CompanyMark name={company?.name ?? "Turnless"} />
            {unreadMeeting ? (
              <span
                role="img"
                aria-label="Unread meeting"
                className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-muted-foreground ring-2 ring-sidebar"
              />
            ) : null}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">
            {company?.name ?? (scope?.loading ? "Loading…" : null)}
          </span>
        </Link>
        <Popover open={switcherOpen} onOpenChange={setSwitcherOpen}>
          <Tooltip>
            <TooltipTrigger
              render={
                <PopoverTrigger
                  aria-label="Switch company"
                  className="shrink-0 rounded-md p-1.5 text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <ChevronDownIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="bottom">Switch company</TooltipPopup>
          </Tooltip>
          <PopoverPopup
            align="start"
            anchor={nameRowRef}
            className="w-72"
            viewportClassName="p-1.5"
          >
            <p className="px-2.5 pb-2 pt-2 text-[11px] font-medium text-muted-foreground">
              Companies
            </p>
            {scope?.companies.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={item.id === company?.id ? "true" : undefined}
                className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted"
                onClick={() => {
                  scope.select(item.id);
                  setSwitcherOpen(false);
                  void navigate({ to: "/inbox" });
                }}
              >
                <CompanyMark name={item.name} />
                <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                {item.id === company?.id ? <CheckIcon className="size-4 text-primary" /> : null}
              </button>
            ))}
            {onTeamSettings && company?.teams.length ? (
              <>
                <div className="my-1 border-t" />
                <Collapsible open={!teamsCollapsed}>
                  <button
                    type="button"
                    aria-expanded={!teamsCollapsed}
                    className="flex w-full items-center gap-1 rounded-md px-2.5 py-2 text-left text-[11px] font-medium text-muted-foreground hover:bg-muted"
                    onClick={() => company && setTeamSwitcherCollapsed(company.id, !teamsCollapsed)}
                  >
                    <ChevronDownIcon
                      className={cn("size-3 transition-transform", teamsCollapsed && "-rotate-90")}
                    />
                    Teams
                  </button>
                  <CollapsiblePanel>
                    {company.teams.map((team) => (
                      <div
                        key={team.id}
                        className="group flex w-full items-center rounded-md text-sm hover:bg-muted focus-within:bg-muted"
                      >
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate rounded-md px-2.5 py-2.5 text-left outline-none"
                          onClick={() => {
                            setSwitcherOpen(false);
                            onTeamSettings(team);
                          }}
                        >
                          {team.name}
                        </button>
                        <button
                          type="button"
                          aria-label={`${team.name} team settings`}
                          title="Team settings"
                          className="mr-1 shrink-0 rounded p-1.5 text-muted-foreground opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                          onClick={() => {
                            setSwitcherOpen(false);
                            onTeamSettings(team);
                          }}
                        >
                          <Settings2Icon className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </CollapsiblePanel>
                </Collapsible>
              </>
            ) : null}
            <div className="my-1 border-t" />
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/welcome", search: { pack: false } });
              }}
            >
              <PlusIcon className="size-4" />
              New company…
            </button>
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/welcome", search: { pack: true } });
              }}
            >
              <PlusIcon className="size-4" />
              Add a pack…
            </button>
            <div className="my-1 border-t" />
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/settings/company-folders" });
              }}
            >
              <FolderOpenIcon className="size-4" />
              Company folders
            </button>
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/settings/connections" });
              }}
            >
              <Link2Icon className="size-4" />
              Accounts & connections
            </button>
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/settings/company-integrations" });
              }}
            >
              <PlugIcon className="size-4" />
              Integrations
            </button>
            <button
              type="button"
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left text-sm hover:bg-muted"
              onClick={() => {
                setSwitcherOpen(false);
                void navigate({ to: "/settings/general" });
              }}
            >
              <Settings2Icon className="size-4" />
              App settings
            </button>
          </PopoverPopup>
        </Popover>
      </div>
      <SidebarTrigger className="no-drag shrink-0" aria-label="Toggle main sidebar" />
    </SidebarHeader>
  );
}

function CompanyMark({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-xs font-semibold text-primary"
    >
      {name.trim().slice(0, 1).toUpperCase()}
    </span>
  );
}
