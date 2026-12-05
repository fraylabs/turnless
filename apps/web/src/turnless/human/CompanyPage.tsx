import { useLocation } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useCompanyScope } from "./CompanyScope";
import { MeetingsSection } from "./Meetings";
import { CompanyMessages, CompanyRules, CompanySearch } from "./Memory";
import { PageHint, TurnlessPage } from "./TurnlessPage";

function Section({
  id,
  title,
  children,
}: {
  readonly id?: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section {...(id ? { id } : {})} aria-label={title} className="flex scroll-mt-4 flex-col gap-3">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/**
 * The company's own page, behind its name in the list: a search over everything written,
 * the rules the company follows, every meeting and the latest messages.
 */
export function CompanyPage() {
  const environmentId = usePrimaryEnvironmentId();
  const company = useCompanyScope()?.current;
  const { hash } = useLocation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // A link such as /meetings lands on its section.
  useEffect(() => {
    if (hash) document.getElementById(hash)?.scrollIntoView({ block: "start" });
  }, [hash]);
  return (
    <TurnlessPage title={company?.name ?? "Company"}>
      {!environmentId ? (
        <PageHint>Starting up…</PageHint>
      ) : (
        <>
          <CompanySearch environmentId={environmentId} now={now} showRecent={false} />
          <Section id="rules" title="Rules the company follows">
            <CompanyRules environmentId={environmentId} now={now} />
          </Section>
          <MeetingsSection />
          <Section id="messages" title="Messages">
            <CompanyMessages environmentId={environmentId} now={now} />
          </Section>
        </>
      )}
    </TurnlessPage>
  );
}
