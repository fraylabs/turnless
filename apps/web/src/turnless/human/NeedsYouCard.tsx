import { Fragment, useState, useSyncExternalStore } from "react";
import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import type { TurnlessHandoff } from "@t3tools/contracts";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ActionButton } from "./ActionButton";
import { feedAnchor } from "./Inbox.logic";
import type { HumanActions } from "./actions";
import type { HumanInboxItem, HumanMutation } from "./ports";

/** Any open question; one with no to-do gets the approve/decline or reply controls. */
export type UserOnlyQuestion = Extract<HumanInboxItem, { kind: "question" }>;

const handoffStep: Record<TurnlessHandoff["humanStep"], string> = {
  sign_up: "Create an account",
  phone_check: "Verify your phone",
  captcha: "Complete the CAPTCHA",
  id_check: "Verify your identity",
  other: "Complete the next step",
};

export function needsYouSentence(item: UserOnlyQuestion): string {
  const handoff = item.todo?.handoff;
  const source = handoff
    ? `${handoffStep[handoff.humanStep]} for ${handoff.service}`
    : item.title.trim() || item.context.trim();
  const sentence = source.replace(/\s+/g, " ").trim();
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

const noSubscription = () => () => {};

/** A question waiting on the user, with the context for explicit choices. */
export function NeedsYouCard({
  item,
  current,
  offeredAt,
  actions,
  onRefresh,
}: {
  readonly item: UserOnlyQuestion;
  readonly current: boolean;
  readonly offeredAt: string;
  readonly actions: HumanActions | undefined;
  readonly onRefresh: () => void;
}) {
  const [reply, setReply] = useState("");
  const question = (answer: string): HumanMutation => ({
    kind: "answer-question",
    target: item.target,
    questionId: item.questionId,
    answer,
  });
  const fixedChoices = item.todo?.choices !== undefined;
  const progress = useSyncExternalStore(
    actions?.subscribe ?? noSubscription,
    () => (fixedChoices && actions ? actions.get(question("")) : null),
    () => null,
  );
  const chosen =
    progress?.input.kind === "answer-question" && progress.receipt.status !== "rejected"
      ? progress.input.answer
      : null;
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "to-do context" });

  const action = (answer: string, label: string, primary: boolean, incomplete = false) =>
    actions ? (
      <ActionButton
        input={question(answer)}
        actions={actions}
        label={label}
        primary={primary}
        size="xs"
        disabled={!current || incomplete}
        offeredAt={offeredAt}
        onRefresh={onRefresh}
        singleControl
      />
    ) : (
      <Button size="xs" variant={primary ? "default" : "outline"} disabled>
        {label}
      </Button>
    );

  const controls = fixedChoices ? (
    chosen !== null && !item.choices.some((choice) => choice.answer === chosen) ? (
      action(chosen, chosen, true)
    ) : (
      item.choices
        .filter((choice) => chosen === null || choice.answer === chosen)
        .map((choice) => (
          <Fragment key={choice.answer}>
            {action(choice.answer, choice.label, choice.recommended === true)}
          </Fragment>
        ))
    )
  ) : item.todo?.kind === "action" ? (
    action(item.choices.find((choice) => choice.label === "Done")?.answer ?? "Done", "Done", true)
  ) : item.choices.some((choice) => choice.label === "Approve") ? (
    <div className="flex items-center gap-2">
      {item.choices
        .filter((choice) => choice.label === "Approve" || choice.label === "Decline")
        .map((choice) => (
          <Fragment key={choice.answer}>
            {action(choice.answer, choice.label, choice.label === "Approve")}
          </Fragment>
        ))}
    </div>
  ) : item.allowReply ? (
    <div className="flex min-w-0 items-start gap-2 sm:w-80">
      <Textarea
        size="sm"
        aria-label={`Your reply to: ${item.title}`}
        placeholder="Reply"
        className="[&_textarea]:max-h-20 [&_textarea]:min-h-8 [&_textarea]:resize-none"
        value={reply}
        disabled={!current || !actions}
        onChange={(event) => setReply(event.target.value)}
      />
      {action(reply, "Reply", true, !reply.trim())}
    </div>
  ) : null;

  const sentence = needsYouSentence(item);
  const handoff = item.todo?.handoff;
  const context = item.context.trim();
  const preview = item.approvalPreview;
  const showContext = context && !preview?.markdown && context !== preview?.link?.href;
  const sameAsTitle =
    context.toLowerCase().replace(/[?.!\s]+$/, "") ===
    item.title
      .trim()
      .toLowerCase()
      .replace(/[?.!\s]+$/, "");
  const details = fixedChoices
    ? (
        [
          ["Recommended", item.todo?.recommendation],
          ["Why", item.todo?.why],
          ["Where", item.todo?.where],
        ] as const
      ).filter(([, value]) => value)
    : [];
  return (
    <article
      id={feedAnchor(item.target)}
      tabIndex={-1}
      className={`flex flex-col gap-2 rounded-lg border border-border bg-card p-3 ${fixedChoices ? "items-start" : "sm:flex-row sm:items-center"}`}
    >
      {item.side ? (
        <span className="shrink-0 rounded border border-border px-1.5 text-xs text-muted-foreground">
          {item.side}
        </span>
      ) : null}
      <p className="min-w-0 max-w-full flex-1 wrap-anywhere text-sm text-foreground">
        {handoff ? (
          <a
            href={handoff.url}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            {sentence}
          </a>
        ) : (
          sentence
        )}
      </p>
      {fixedChoices && (preview || (context && !sameAsTitle)) ? (
        <div className="min-w-0 max-w-full space-y-2">
          {showContext && (
            <p className="whitespace-pre-wrap wrap-anywhere text-sm text-foreground/85">
              {context}
            </p>
          )}
          {preview?.markdown && (
            <ChatMarkdown text={preview.markdown} cwd={undefined} lineBreaks omitEmbeddedContent />
          )}
          {preview?.link && (
            <a
              href={preview.link.href}
              target="_blank"
              rel="noreferrer"
              className="block text-sm text-primary underline underline-offset-2"
            >
              {preview.link.label}
            </a>
          )}
          <Button
            size="xs"
            variant="outline"
            onClick={() => copyToClipboard(preview?.copyText ?? item.context)}
          >
            {isCopied ? "Copied" : "Copy"}
          </Button>
        </div>
      ) : null}
      {details.length ? (
        <dl className="grid min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          {details.map(([label, value]) => (
            <Fragment key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="whitespace-pre-wrap break-words text-foreground/85">{value}</dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
      {controls ? <div className="flex flex-wrap items-center gap-2">{controls}</div> : null}
    </article>
  );
}
