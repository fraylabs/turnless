// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { avatarColor, characterInitial, STATUS_DOT_COLOR } from "./turnlessShell";
import type { AgentStatus, HumanAgent } from "./model";

/** A character's round picture: its first letter, with its state's dot at the corner. */
export function CharacterAvatar(props: {
  readonly character: Pick<HumanAgent, "name" | "look">;
  readonly status?: AgentStatus;
  readonly size?: number;
}) {
  const size = props.size ?? 40;
  const dot = props.status ? STATUS_DOT_COLOR[props.status] : null;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: avatarColor(props.character),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: "#fff", fontSize: size * 0.42, fontWeight: "700" }}>
          {characterInitial(props.character.name)}
        </Text>
      </View>
      {dot ? (
        <View
          testID="status-dot"
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: size * 0.3,
            height: size * 0.3,
            borderRadius: size * 0.15,
            backgroundColor: dot,
            borderWidth: 2,
            borderColor: "#fff",
          }}
        />
      ) : null}
    </View>
  );
}
