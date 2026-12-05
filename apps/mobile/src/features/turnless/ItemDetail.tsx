// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  workflowMergeLabel,
  workflowPassLabel,
  workflowStepLabel,
  workflowWarningsWithKeys,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { useAtomCommand } from "../../state/use-atom-command";
import { Detail } from "./NeedsYouCards";
import { turnlessHumanEnvironment } from "./useTurnlessHuman";
import { itemFacts, storyLines, workLines, type WorkItemDetail } from "./workItems";

/** One item's fields, linked work and timeline: read from the Board that listed it. */
export function ItemDetail({
  environmentId,
  projectId,
  issueId,
  nowMs,
}: {
  environmentId: EnvironmentId;
  projectId: string;
  issueId: string;
  nowMs: number;
}) {
  const read = useAtomCommand(turnlessHumanEnvironment.issueRead, { reportFailure: false });
  const [item, setItem] = useState<WorkItemDetail | null | "loading">("loading");
  useEffect(() => {
    let live = true;
    void read({ environmentId, input: { projectId, issue: issueId } }).then((result) => {
      if (live)
        setItem(
          result._tag === "Success" && result.value.status === "ready" ? result.value.issue : null,
        );
    });
    return () => {
      live = false;
    };
  }, [environmentId, issueId, projectId, read]);
  if (item === "loading") return <ActivityIndicator className="p-2" />;
  if (item === null)
    return <Text className="text-xs text-foreground-muted">This item is unavailable.</Text>;
  const work = workLines(item);
  const timeline = item.timeline?.filter((entry) => entry.kind !== "opened");
  const story = storyLines(item, nowMs).map((line, offset) => {
    const entry = timeline?.[offset];
    return {
      line,
      id: entry ? `${entry.ref}:${entry.kind}:${entry.at}` : (item.events[offset]?.id ?? line),
    };
  });
  return (
    <View className="gap-1.5 pt-1">
      {item.step ? (
        <View className="gap-1.5 rounded-xl border border-border p-3">
          <Text className="font-t3-bold text-sm text-foreground">{item.workflow?.name}</Text>
          <Text className="text-xs text-foreground-muted">{workflowStepLabel(item.step)}</Text>
          <Text className="text-xs text-foreground-muted">
            {item.step.reason ?? item.step.movesWhen}
          </Text>
          {item.step.merge && (
            <Text className="text-xs text-foreground">
              {workflowMergeLabel(item.step.merge)}
              {item.step.merge.reason ? ` · ${item.step.merge.reason}` : ""}
            </Text>
          )}
          {item.steps?.map((step) => (
            <Text key={step.index} className="text-xs text-foreground">
              {step.index}. {step.name}
              {step.passed ? ` · ${workflowPassLabel(step.passed) ?? step.passed}` : ""}
            </Text>
          ))}
          {workflowWarningsWithKeys(item.workflowWarnings)?.map(({ key, warning }) => (
            <Text key={key} className="text-xs text-danger-foreground">
              {warning}
            </Text>
          ))}
        </View>
      ) : null}
      {itemFacts(item).map(([label, text]) => (
        <Detail key={label} label={label} text={text} />
      ))}
      {work.length > 0 ? <Detail label="Work:" text={work.join("\n")} /> : null}
      {story.map(({ line, id }) => (
        <Text key={id} className="text-xs leading-snug text-foreground-muted">
          {line}
        </Text>
      ))}
    </View>
  );
}
