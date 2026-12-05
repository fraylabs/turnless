import {
  derivePendingRequests,
  type PendingApproval,
  type PendingUserInput,
} from "@t3tools/client-runtime/pending-requests";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ApprovalRequestId, ProviderApprovalDecision } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { ComposerPendingApprovalPanel } from "../../components/chat/ComposerPendingApprovalPanel";
import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { Textarea } from "../../components/ui/textarea";
import {
  buildPendingUserInputAnswers,
  derivePendingUserInputProgress,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { useProject, useThread } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { nativeAnchor } from "./Inbox.logic";
import { InboxByline } from "./InboxCard";
import { TeamCharacter } from "./TeamCharacter";

const EMPTY_ACTIVITIES: never[] = [];

const failureText = (result: unknown, fallback: string): string | null => {
  const outcome = result as { _tag?: string } | undefined;
  if (outcome?._tag !== "Failure" || isAtomCommandInterrupted(outcome as never)) return null;
  const error = squashAtomCommandFailure(outcome as never);
  return error instanceof Error && error.message ? error.message : fallback;
};

/**
 * One thread's pending tool approval or question, answered exactly as the chat
 * composer would: same components, same respond commands, same request ids.
 */
export function NativeInboxCard({
  thread,
  now,
  questionOpen,
  onOpenQuestion,
  showProject = false,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly now: number;
  /** Only one question listens for number-key shortcuts at a time. */
  readonly questionOpen: boolean;
  readonly showProject?: boolean;
  readonly onOpenQuestion: () => void;
}) {
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const detail = useThread(threadRef);
  const project = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const activities = detail?.activities ?? EMPTY_ACTIVITIES;
  const { approvals, userInputs } = useMemo(() => derivePendingRequests(activities), [activities]);
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const scope = { environmentId: thread.environmentId };
  return (
    <NativeInboxCardView
      anchorId={nativeAnchor(thread.environmentId, thread.id)}
      title={thread.title}
      projectName={showProject ? (project?.title ?? "") : ""}
      favicon={
        <TeamCharacter
          id={thread.id}
          size={20}
          className="-my-1"
          fallback={
            project ? (
              <ProjectFavicon
                environmentId={thread.environmentId}
                cwd={project.workspaceRoot}
                projectName={project.title}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                className="size-4 shrink-0"
              />
            ) : null
          }
        />
      }
      updatedAt={thread.updatedAt}
      now={now}
      loaded={detail !== null}
      waitingOnApproval={thread.hasPendingApprovals}
      approvals={approvals}
      userInputs={userInputs}
      questionOpen={questionOpen}
      onOpenQuestion={onOpenQuestion}
      chat={{ environmentId: thread.environmentId, threadId: thread.id }}
      chatLink={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(threadRef)}
          className={chatLinkClassName}
        >
          Open chat
        </Link>
      }
      onRespondToApproval={(requestId, decision) =>
        respondToApproval({ ...scope, input: { threadId: thread.id, requestId, decision } })
      }
      onRespondToUserInput={(requestId, answers) =>
        respondToUserInput({ ...scope, input: { threadId: thread.id, requestId, answers } })
      }
      onDismissUserInput={(requestId) =>
        dismissUserInput({ ...scope, input: { threadId: thread.id, requestId } })
      }
    />
  );
}

export const chatLinkClassName =
  "rounded-sm font-medium text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring";

/** The card itself, data-free so it can be tested and previewed. */
export function NativeInboxCardView(props: {
  readonly anchorId: string;
  readonly title: string;
  readonly projectName: string;
  readonly favicon?: ReactNode;
  readonly updatedAt: string;
  readonly now: number;
  /** False until the thread's activity has loaded. */
  readonly loaded: boolean;
  readonly waitingOnApproval: boolean;
  readonly approvals: ReadonlyArray<PendingApproval>;
  readonly userInputs: ReadonlyArray<PendingUserInput>;
  readonly questionOpen: boolean;
  readonly onOpenQuestion: () => void;
  readonly chatLink: ReactNode;
  readonly chat?: { readonly environmentId: string; readonly threadId: string };
  readonly onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onRespondToUserInput: (
    requestId: ApprovalRequestId,
    answers: Record<string, string | string[]>,
  ) => Promise<unknown>;
  readonly onDismissUserInput: (requestId: ApprovalRequestId) => Promise<unknown>;
}) {
  const { approvals, userInputs, questionOpen, onOpenQuestion, chatLink } = props;
  const [responding, setResponding] = useState<ReadonlyArray<ApprovalRequestId>>([]);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, PendingUserInputDraftAnswer>>>(
    {},
  );
  const [questionIndexes, setQuestionIndexes] = useState<Record<string, number>>({});

  // One answer per request. The latch is set synchronously, so a second click, an
  // auto-advance racing Send, or a fast success before T3 removes the request can't
  // answer again. Only a failure releases it; a request that disappears clears it.
  const sent = useRef(new Set<string>());
  const pendingIds = [...approvals, ...userInputs].map((request) => request.requestId);
  const pendingKey = JSON.stringify(pendingIds);
  useEffect(() => {
    const still = new Set(JSON.parse(pendingKey) as string[]);
    for (const id of sent.current) if (!still.has(id)) sent.current.delete(id);
  }, [pendingKey]);
  const track = useCallback(
    async (requestId: ApprovalRequestId, run: () => Promise<unknown>, fallback: string) => {
      if (sent.current.has(requestId)) return;
      sent.current.add(requestId);
      setError(null);
      setResponding((ids) => (ids.includes(requestId) ? ids : [...ids, requestId]));
      let failure: string | null;
      try {
        failure = failureText(await run(), fallback);
      } catch {
        failure = fallback;
      }
      setError(failure);
      if (failure !== null) {
        sent.current.delete(requestId);
        setResponding((ids) => ids.filter((id) => id !== requestId));
      }
    },
    [],
  );
  const onRespondToApproval = (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) =>
    track(
      requestId,
      () => props.onRespondToApproval(requestId, decision),
      "Couldn’t send your decision. Try again.",
    );

  const prompt = userInputs[0] ?? null;
  const draft = prompt ? (drafts[prompt.requestId] ?? {}) : {};
  const questionIndex = prompt ? (questionIndexes[prompt.requestId] ?? 0) : 0;
  const progress = prompt
    ? derivePendingUserInputProgress(prompt.questions, draft, questionIndex)
    : null;
  const setDraft = (questionId: string, next: PendingUserInputDraftAnswer) => {
    if (!prompt) return;
    setDrafts((all) => ({
      ...all,
      [prompt.requestId]: { ...all[prompt.requestId], [questionId]: next },
    }));
  };
  const onAdvance = () => {
    if (!prompt || !progress) return;
    if (!progress.isLastQuestion) {
      setQuestionIndexes((all) => ({ ...all, [prompt.requestId]: progress.questionIndex + 1 }));
      return;
    }
    // T3's panel advances 200 ms after a click, after this render has the new draft.
    const answers = buildPendingUserInputAnswers(prompt.questions, draft);
    if (!answers) return;
    void track(
      prompt.requestId,
      () => props.onRespondToUserInput(prompt.requestId, answers),
      "Couldn’t send your answer. Try again.",
    );
  };

  const header = (
    <InboxByline
      character={props.favicon}
      who={props.title}
      projectName={props.projectName || null}
      at={props.updatedAt}
      now={props.now}
      chat={props.chat ?? null}
    />
  );

  let body: ReactNode;
  const approval = approvals[0];
  if (!props.loaded) {
    body = <Skeleton className="h-10 w-full rounded-xl" />;
  } else if (approval) {
    body = (
      <ComposerBanner.Root placement="floating" variant="warning">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon />
          <ComposerBanner.Content>
            <ComposerPendingApprovalPanel approval={approval} pendingCount={approvals.length} />
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerPendingApprovalActions
              requestId={approval.requestId}
              isResponding={responding.includes(approval.requestId)}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    );
  } else if (prompt && progress?.activeQuestion && !questionOpen) {
    body = (
      <ComposerBanner.Root placement="floating" variant="info">
        <ComposerBanner.Row render={<button type="button" onClick={onOpenQuestion} />}>
          <ComposerBanner.Icon>
            <MessageCircleQuestionIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="shrink-0 font-medium text-muted-foreground">
              {progress.activeQuestion.header}
            </span>
            <span className="min-w-0 flex-1 truncate text-foreground/85">
              {progress.activeQuestion.question}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <span className="px-1.5 font-medium text-foreground">Answer</span>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    );
  } else if (prompt && progress?.activeQuestion) {
    const question = progress.activeQuestion;
    const allowsText = question.allowCustomAnswer !== false;
    const isResponding = responding.includes(prompt.requestId);
    body = (
      <ComposerBanner.Root placement="floating" variant="info">
        <ComposerPendingUserInputPanel
          pendingUserInputs={[prompt]}
          respondingRequestIds={[...responding]}
          answers={draft}
          questionIndex={progress.questionIndex}
          onToggleOption={(questionId, optionValue) => {
            const target = prompt.questions.find((entry) => entry.id === questionId);
            if (target) {
              setDraft(
                questionId,
                togglePendingUserInputOptionSelection(target, draft[questionId], optionValue),
              );
            }
          }}
          onAdvance={onAdvance}
          onDismiss={(requestId) =>
            void track(
              requestId,
              () => props.onDismissUserInput(requestId),
              "Couldn’t dismiss the question. Try again.",
            )
          }
        />
        {allowsText || question.multiSelect ? (
          <ComposerBanner.Body className="flex items-end gap-2 pe-1 pb-1">
            {allowsText ? (
              <Textarea
                size="sm"
                aria-label={`Your answer to: ${question.question}`}
                placeholder={question.options.length > 0 ? "Or write your own answer" : "Answer"}
                value={progress.customAnswer}
                disabled={isResponding}
                onChange={(event) =>
                  setDraft(
                    question.id,
                    setPendingUserInputCustomAnswer(draft[question.id], event.target.value),
                  )
                }
              />
            ) : (
              <span className="flex-1" />
            )}
            <Button size="xs" disabled={!progress.canAdvance || isResponding} onClick={onAdvance}>
              {progress.isLastQuestion ? "Send" : "Next"}
            </Button>
          </ComposerBanner.Body>
        ) : null}
      </ComposerBanner.Root>
    );
  } else {
    // The request is older than the loaded part of the chat, or just resolved.
    body = (
      <ComposerBanner.Root placement="floating">
        <ComposerBanner.Row>
          <ComposerBanner.Content>
            <span className="text-foreground/85">
              {props.waitingOnApproval
                ? "This chat is waiting for your approval."
                : "This chat has a question for you."}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>{chatLink}</ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    );
  }

  return (
    <section
      id={props.anchorId}
      tabIndex={-1}
      aria-label={`${props.title}: ${props.waitingOnApproval ? "approval" : "question"}`}
      className="group/inbox-card scroll-mt-5 rounded-lg border border-border bg-card p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {header}
      <p className="mt-3 text-xs text-muted-foreground">
        {props.waitingOnApproval ? "Approval" : "Question"}
      </p>
      <div className="mt-1.5">{body}</div>
      {error ? (
        <p role="alert" className="mt-1 px-1 text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </section>
  );
}
