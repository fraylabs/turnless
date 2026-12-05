import { useState } from "react";
import { TURNLESS_DOMAINS, type TurnlessNoticeId } from "@t3tools/contracts";
import licence from "../../../../LICENSE?raw";
import ChatMarkdown from "../components/ChatMarkdown";
import { Button } from "../components/ui/button";
const message = (error: unknown) => (error instanceof Error ? error.message : "Please try again.");
const legalBridge = () => window.desktopBridge?.turnlessLegal;

function LicenceText() {
  return <ChatMarkdown text={licence} cwd={undefined} className="text-sm leading-relaxed" />;
}

const noticeIds: readonly TurnlessNoticeId[] = [
  "NOTICE",
  "T3-LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "npm-inventory.json",
  "LICENSES.chromium.html",
];

export function TurnlessLegalSettings() {
  const bridge = legalBridge();
  const [view, setView] = useState<"licence" | TurnlessNoticeId | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  if (!bridge) return null;
  const show = async (id: TurnlessNoticeId) => {
    setView(id);
    setText(null);
    setError(null);
    setLoading(true);
    try {
      setText(await bridge.readNotice(id));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="space-y-3 rounded-lg border p-4">
      <h3 className="font-medium">Licences</h3>
      <p className="text-sm text-muted-foreground">
        Turnless's licence and the notices for its open-source components.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setView("licence");
            setError(null);
            setText(null);
          }}
        >
          Apache-2.0 Licence
        </Button>
        {noticeIds.map((id) => (
          <Button
            key={id}
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void show(id)}
          >
            {id}
          </Button>
        ))}
      </div>
      {view ? (
        <section aria-label={view} className="max-h-[65vh] overflow-auto rounded border p-4">
          <h4 className="mb-3 font-medium">{view === "licence" ? "Apache-2.0 Licence" : view}</h4>
          {view === "licence" ? (
            <LicenceText />
          ) : loading ? (
            <p>Loading notice…</p>
          ) : text !== null ? (
            view === "LICENSES.chromium.html" ? (
              <iframe
                title="Chromium licences"
                sandbox=""
                srcDoc={text}
                className="h-[55vh] w-full bg-white"
              />
            ) : (
              <pre className="whitespace-pre-wrap break-words text-xs">{text}</pre>
            )
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}{" "}
              <Button
                size="sm"
                variant="outline"
                onClick={() => view !== "licence" && void show(view)}
              >
                Retry
              </Button>
            </p>
          ) : null}
        </section>
      ) : null}
      {TURNLESS_DOMAINS.site ? (
        <a
          className="text-sm underline"
          href={`https://${TURNLESS_DOMAINS.site}/privacy`}
          target="_blank"
          rel="noreferrer"
        >
          Hosted services Privacy Policy
        </a>
      ) : null}
    </div>
  );
}
