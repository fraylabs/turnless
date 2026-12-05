import type { TurnlessHandoff } from "@t3tools/contracts";
import { Linking, Pressable, View } from "react-native";
import { useState } from "react";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { StatusPill } from "../../components/StatusPill";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { relativeAge, todoChoices, type HumanInboxItem } from "./model";
import type { AnswerOutcome } from "./useTurnlessHuman";

export function ActionButton(props: {
  readonly label: string;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "rounded-full px-4 py-2.5 active:opacity-70",
        props.primary ? "bg-primary" : "border border-border bg-secondary",
        props.disabled && "opacity-50",
      )}
    >
      <Text
        className={cn(
          "font-t3-bold text-sm",
          props.primary ? "text-primary-foreground" : "text-secondary-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function Detail(props: {
  readonly label: string;
  readonly text: string | null | undefined;
}) {
  if (!props.text) return null;
  return (
    <Text className="text-sm leading-snug text-foreground-secondary">
      <Text className="font-t3-bold text-foreground">{props.label} </Text>
      {props.text}
    </Text>
  );
}

const HUMAN_STEP_LABEL = {
  sign_up: "Sign up",
  phone_check: "Phone check",
  captcha: "Captcha",
  id_check: "ID check",
  other: "Your step",
} as const;

/** The account step an agent cannot finish: where to go, what to do, and what to copy. */
function HandoffDetails(props: { readonly handoff: TurnlessHandoff }) {
  const { handoff } = props;
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground-secondary">
        <Text className="font-t3-bold text-foreground">
          {HUMAN_STEP_LABEL[handoff.humanStep]}: {handoff.service}
        </Text>
        {` · ${handoff.account}`}
      </Text>
      {handoff.steps.map((step, index) => (
        <Text key={step} className="text-sm leading-snug text-foreground-secondary">
          {`${index + 1}. ${step}`}
        </Text>
      ))}
      {handoff.passwordPath ? <Detail label="Password is in:" text={handoff.passwordPath} /> : null}
      {handoff.codeInbox ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Copy code inbox address"
          onPress={() => copyTextWithHaptic(handoff.codeInbox!.address, { target: "code-inbox" })}
          className="self-start active:opacity-70"
        >
          <Text className="text-sm text-md-link">
            Code inbox: {handoff.codeInbox.address} (copy)
          </Text>
        </Pressable>
      ) : null}
      {Object.entries(handoff.prefill ?? {}).map(([field, value]) => (
        <Pressable
          key={field}
          accessibilityRole="button"
          accessibilityLabel={`Copy ${field}`}
          onPress={() => copyTextWithHaptic(value, { target: "prefill" })}
          className="self-start active:opacity-70"
        >
          <Text className="text-sm text-foreground-secondary">
            <Text className="font-t3-bold text-foreground">{field}: </Text>
            {value} (copy)
          </Text>
        </Pressable>
      ))}
      <ActionButton
        label={`Open ${handoff.service}`}
        onPress={() => void Linking.openURL(handoff.url)}
      />
    </View>
  );
}

/** A delivery problem: when its quota resets and the one fix the server offers. */
function ProblemDetails(props: {
  readonly item: HumanInboxItem;
  readonly sending: string | null;
  readonly onFix: (actionId: string) => void;
}) {
  const { item } = props;
  const recovery = item.kind === "problem" ? item.recovery : undefined;
  const resetAt = item.kind === "problem" ? item.resetAt : undefined;
  return (
    <View className="gap-2">
      {resetAt ? (
        <Text className="text-sm text-foreground-secondary">
          Quota resets {new Date(resetAt).toLocaleString()}
        </Text>
      ) : null}
      {recovery?.kind === "instruction" ? (
        <Text className="text-sm text-foreground-secondary">{recovery.text}</Text>
      ) : null}
      {recovery?.kind === "action" ? (
        <View className="flex-row flex-wrap gap-2">
          <ActionButton
            label={props.sending === recovery.id ? "Working…" : recovery.label}
            primary
            disabled={props.sending !== null}
            onPress={() => props.onFix(recovery.id)}
          />
        </View>
      ) : null}
    </View>
  );
}

/** One thing waiting on the person: a decision, an action or a problem, with its answers. */
export function NeedsYouCard(props: {
  readonly item: HumanInboxItem;
  readonly nowMs: number;
  readonly send: (item: HumanInboxItem, answer: string) => Promise<AnswerOutcome>;
  readonly fix: (item: HumanInboxItem, actionId: string) => Promise<AnswerOutcome>;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const { item } = props;
  const todo = item.kind === "question" ? item.todo : undefined;
  const [expanded, setExpanded] = useState(false);
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<AnswerOutcome | null>(null);

  const send = async (label: string, answer: string) => {
    setSending(label);
    setOutcome(null);
    const result = await props.send(item, answer);
    setSending(null);
    setOutcome(result);
    if (result.ok) setReplying(false);
  };
  const runFix = async (actionId: string) => {
    setSending(actionId);
    setOutcome(null);
    const result = await props.fix(item, actionId);
    setSending(null);
    setOutcome(result);
  };
  const handoff = todo?.handoff;
  const done = outcome?.ok === true;
  const kindLabel =
    item.kind === "problem" ? "Problem" : todo?.kind === "action" ? "Action" : "Decision";

  return (
    <View
      className={cn(
        "mx-4 mt-3 gap-2.5 rounded-[20px] border bg-card p-4",
        todo?.userOnly || todo?.blocked ? "border-warning-border" : "border-border",
      )}
    >
      <View className="flex-row flex-wrap items-center gap-1.5">
        <StatusPill
          label={kindLabel}
          size="compact"
          pillClassName={item.kind === "problem" ? "bg-danger" : "bg-primary/10"}
          textClassName={item.kind === "problem" ? "text-danger-foreground" : "text-foreground"}
        />
        {todo?.userOnly ? (
          <StatusPill
            label="Only you"
            size="compact"
            pillClassName="bg-warning"
            textClassName="text-warning-foreground"
          />
        ) : null}
        {todo?.blocked ? (
          <StatusPill
            label="Blocked"
            size="compact"
            pillClassName="bg-danger"
            textClassName="text-danger-foreground"
          />
        ) : null}
        {todo?.unblocks ? (
          <Text className="text-xs text-foreground-muted">
            Unblocks {todo.unblocks} {todo.unblocks === 1 ? "task" : "tasks"}
          </Text>
        ) : null}
      </View>
      <Text className="font-t3-bold text-base leading-snug text-foreground">{item.title}</Text>
      <Text className="text-xs text-foreground-muted">
        From {item.askedBy} · {relativeAge(item.createdAt, props.nowMs)}
      </Text>
      {item.context ? (
        <Pressable onPress={() => setExpanded((value) => !value)}>
          <Text
            numberOfLines={expanded || todo?.choices ? undefined : 5}
            className="text-sm leading-snug text-foreground-secondary"
          >
            {item.context}
          </Text>
        </Pressable>
      ) : null}
      <Detail label="Why:" text={todo?.why} />
      <Detail label="Where:" text={todo?.where} />
      <Detail label="Recommended:" text={todo?.recommendation} />

      {item.kind === "question" && !done ? (
        <View className="flex-row flex-wrap gap-2 pt-1">
          {todoChoices(todo).map((choice) => (
            <ActionButton
              key={choice.label}
              label={sending === choice.label ? "Sending…" : choice.label}
              primary={choice.recommended}
              disabled={sending !== null}
              onPress={() => void send(choice.label, choice.answer)}
            />
          ))}
          {!todo?.choices && (
            <ActionButton
              label="Reply"
              disabled={sending !== null}
              onPress={() => setReplying((value) => !value)}
            />
          )}
        </View>
      ) : null}
      {handoff ? <HandoffDetails handoff={handoff} /> : null}
      {item.kind === "problem" ? (
        <ProblemDetails item={item} sending={sending} onFix={(actionId) => void runFix(actionId)} />
      ) : null}
      {replying && !done ? (
        <View className="gap-2">
          <TextInput
            accessibilityLabel="Your reply"
            className="min-h-20 rounded-2xl border border-input-border bg-input px-3 py-2.5 text-base text-foreground"
            multiline
            autoFocus
            placeholder="Write your answer"
            value={reply}
            onChangeText={setReply}
            textAlignVertical="top"
          />
          <View className="flex-row gap-2">
            <ActionButton
              label={sending === "Reply" ? "Sending…" : "Send reply"}
              primary
              disabled={sending !== null || reply.trim().length === 0}
              onPress={() => void send("Reply", reply.trim())}
            />
            <ActionButton label="Cancel" onPress={() => setReplying(false)} />
          </View>
        </View>
      ) : null}
      {outcome ? (
        <Text
          accessibilityRole={outcome.ok ? undefined : "alert"}
          className={cn(
            "text-sm",
            outcome.ok ? "text-adaptive-emerald-700-300" : "text-danger-foreground",
          )}
        >
          {outcome.message}
        </Text>
      ) : null}
      {item.threadId ? (
        <Pressable
          accessibilityRole="link"
          onPress={() => props.onOpenThread(item.threadId!)}
          className="self-start active:opacity-70"
        >
          <Text className="text-sm text-md-link">Open {item.askedBy}'s chat</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
