import { Platform, Pressable } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import type { Bookmark } from "./bookmarks";
import { useBookmarks } from "./useBookmarks";

/** The one pin button in a chat, project or vault screen's header. */
export function PinHeaderButton(props: { readonly bookmark: Bookmark | null }) {
  const { loaded, pinned, toggle } = useBookmarks();
  if (!loaded || !props.bookmark) return null;
  const bookmark = props.bookmark;
  const on = pinned(bookmark);
  const label = on ? "Unpin" : "Pin";
  if (Platform.OS === "android")
    return (
      <NativeStackScreenOptions
        optionsVersion={on}
        options={{
          headerRight: () => (
            <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={10} onPress={() => toggle(bookmark)}>
              <SymbolView name={on ? "pin.slash" : "pin"} size={20} tintColorClassName="accent-icon" type="monochrome" />
            </Pressable>
          ),
        }}
      />
    );
  return (
    <NativeHeaderToolbar placement="right">
      <NativeHeaderToolbar.Button
        accessibilityLabel={label}
        icon={on ? "pin.fill" : "pin"}
        onPress={() => toggle(bookmark)}
      />
    </NativeHeaderToolbar>
  );
}
