import {
  createPathConfigForStaticNavigation,
  getPathFromState,
  NavigationState,
  type PrivateValueStore,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import { createBottomTabNavigator, createBottomTabScreen } from "@react-navigation/bottom-tabs";
import {
  createNativeStackNavigator,
  createNativeStackScreen,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import Constants from "expo-constants";
import { useEffect, useRef } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "./components/AppSymbol";
import { AppText as Text } from "./components/AppText";
import { getCompactBrandHeaderOptions } from "./components/CompactBrandTitle";
import { ArchivedThreadsRouteScreen } from "./features/archive/ArchivedThreadsRouteScreen";
import { useAgentNotificationNavigation } from "./features/agent-awareness/notificationNavigation";
import { CompanyWorkspaceProvider } from "./features/turnless/CompanyWorkspace";
import { AdaptiveWorkspaceLayout } from "./features/layout/AdaptiveWorkspaceLayout";
import { HardwareKeyboardCommandProvider } from "./features/keyboard/HardwareKeyboardCommandProvider";
import { ThreadRouteScreen } from "./features/threads/ThreadRouteScreen";
import { ConnectionsNewRouteScreen } from "./features/connection/ConnectionsNewRouteScreen";
import { HomeRouteScreen } from "./features/home/HomeRouteScreen";
import { BoardRouteScreen } from "./features/board/BoardRouteScreen";
import { TodoRouteScreen } from "./features/turnless/TodoRouteScreen";
import { AddSecretRouteScreen } from "./features/turnless/AddSecretRouteScreen";
import { OutcomesRouteScreen } from "./features/turnless/OutcomesRouteScreen";
import { MeetingsRouteScreen, MeetingChatRouteScreen } from "./features/turnless/MeetingsRouteScreen";
import { TurnlessHomeRouteScreen } from "./features/turnless/NeedsYouRouteScreen";
import { TurnlessInboxWatcher } from "./features/turnless/TurnlessInboxWatcher";
import { ExtensionScreenRouteScreen } from "./features/turnless/ExtensionScreenRouteScreen";
import { ActAsRouteScreen } from "./features/turnless/ActAsRouteScreen";
import { ChatTabScreen, openChatTab } from "./features/turnless/ChatTabScreen";
import { CompanyPageRouteScreen } from "./features/turnless/CompanyPageRouteScreen";
import { CompanyRouteScreen } from "./features/turnless/CompanyRouteScreen";
import { IssuesRouteScreen } from "./features/turnless/IssuesRouteScreen";
import { TurnlessChatTracker } from "./features/turnless/lastChat";
import { TURNLESS_SCREEN_PATHS as ROUTE, TURNLESS_TAB_PATHS } from "./features/turnless/turnlessRoutes";
import { RulesRouteScreen } from "./features/turnless/RulesRouteScreen";
import { SearchRouteScreen } from "./features/turnless/SearchRouteScreen";
import { SkillsRouteScreen } from "./features/turnless/SkillsRouteScreen";
import { MobilePlansRouteScreen } from "./features/turnless/MobilePlansRouteScreen";
import { AddProjectDestinationRoute } from "./features/projects/AddProjectDestinationRoute";
import { AddProjectLocalRoute } from "./features/projects/AddProjectLocalRoute";
import { AddProjectRepositoryRoute } from "./features/projects/AddProjectRepositoryRoute";
import { AddProjectSourceRoute } from "./features/projects/AddProjectSourceRoute";
import { NewTaskDraftRouteScreen } from "./features/threads/NewTaskDraftRouteScreen";
import {
  NewTaskBranchPickerRouteScreen,
  NewTaskEnvironmentPickerRouteScreen,
} from "./features/threads/NewTaskContextPickerScreens";
import {
  ExistingThreadSettingsRouteProvider,
  ExistingThreadSettingsRouteScreen,
  NewTaskThreadSettingsRouteScreen,
} from "./features/threads/ThreadSettingsSheet";
import { NewTaskFlowProvider } from "./features/threads/new-task-flow-provider";
import { NewTaskRouteScreen } from "./features/threads/NewTaskRouteScreen";
import { SettingsAppearanceRouteScreen } from "./features/settings/SettingsAppearanceRouteScreen";
import { SettingsClientStorageRouteScreen } from "./features/settings/SettingsClientStorageRouteScreen";
import { SettingsAuthRouteScreen } from "./features/settings/SettingsAuthRouteScreen";
import { SettingsEnvironmentsRouteScreen } from "./features/settings/SettingsEnvironmentsRouteScreen";
import { SettingsLegalRouteScreen } from "./features/settings/SettingsLegalRouteScreen";
import { SettingsProjectGroupingRouteScreen } from "./features/settings/SettingsProjectGroupingRouteScreen";
import { UsageLimitAccountScreen } from "./features/usage/UsageLimitsPooled";
import { UsageRouteScreen } from "./features/usage/UsageRouteScreen";
import { SettingsRouteScreen } from "./features/settings/SettingsRouteScreen";
import { ShowcaseCaptureCoordinator } from "./features/showcase/ShowcaseCaptureCoordinator";
import {
  SettingsLegalDocumentCloseHeaderButton,
  SettingsLegalDocumentExternalHeaderButton,
} from "./features/settings/components/SettingsLegalDocumentRouteScreen";
import { useAppShortcuts } from "./features/shortcuts/useAppShortcuts";
import { useIncomingShare } from "./features/sharing/IncomingShareProvider";
import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  transitionIncomingSharePresentation,
} from "./features/sharing/incoming-share-presentation";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "./native/native-glass";
import { nativeHeaderScrollEdgeEffects } from "./native/StackHeader";
import { FORM_SHEET_PRESENTATION_OPTIONS } from "./native/sheet-surface";
import { useThreadOutboxDrain } from "./state/use-thread-outbox-drain";
import { useComposerAttachmentUploadWorker } from "./state/composer-attachment-uploads";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);
const TURNLESS_BUILD = Constants.expoConfig?.extra?.turnlessBuild === true;

type AppScreenOptions = NativeStackNavigationOptions & {
  readonly unstable_navigationItemStyle?: "editor";
};

// Shared header presets. Screens only override genuinely dynamic values (titles,
// subtitles, toolbar items, search callbacks) via NativeStackScreenOptions.
//
// GLASS: transparent header over the screen's primary scroll view on supported
// iOS versions. Pre-glass iOS gets the same solid material as internal-scroll
// surfaces so content is laid out below the bar instead of underlapping it.
const GLASS_HEADER_OPTIONS: AppScreenOptions = {
  headerBackButtonDisplayMode: "minimal",
  headerBackTitle: "",
  headerLargeTitle: false,
  headerShadowVisible: false,
  headerShown: true,
  headerStyle: NATIVE_LIQUID_GLASS_SUPPORTED ? { backgroundColor: "transparent" } : undefined,
  headerTitleStyle: { fontSize: 18, fontWeight: "800" },
  headerTransparent: NATIVE_LIQUID_GLASS_SUPPORTED,
  scrollEdgeEffects: NATIVE_LIQUID_GLASS_SUPPORTED ? HEADER_SCROLL_EDGE_EFFECTS : undefined,
  unstable_navigationItemStyle: NATIVE_LIQUID_GLASS_SUPPORTED ? "editor" : undefined,
};

// SOLID: opaque sheet-colored header for surfaces whose content scrolls internally
// (file viewer, terminal, review) — there is nothing for glass to sample there.
const SOLID_HEADER_OPTIONS: AppScreenOptions = {
  headerBackButtonDisplayMode: "minimal",
  headerBackTitle: "",
  headerLargeTitle: false,
  headerShadowVisible: false,
  headerShown: true,
  headerTitleStyle: { fontSize: 18, fontWeight: "800" },
  headerTransparent: false,
  unstable_navigationItemStyle: Platform.OS === "ios" ? "editor" : undefined,
};

// Solid header variant for screens inside sheets (centered title, no editor style).
const SHEET_SOLID_HEADER_OPTIONS: AppScreenOptions = {
  ...SOLID_HEADER_OPTIONS,
  unstable_navigationItemStyle: undefined,
};

// A native glass header for a sheet screen whose primary child is a scroll
// view. The centered sheet title stays stable while UIKit supplies scroll-edge
// fading from that child.
const SHEET_GLASS_HEADER_OPTIONS: AppScreenOptions = {
  ...GLASS_HEADER_OPTIONS,
  unstable_navigationItemStyle: undefined,
};

const LEGAL_DOCUMENT_HEADER_OPTIONS: AppScreenOptions = {
  ...SHEET_SOLID_HEADER_OPTIONS,
  headerBackVisible: false,
  headerLeft: SettingsLegalDocumentCloseHeaderButton,
  headerRight: () => <SettingsLegalDocumentExternalHeaderButton />,
  presentation: "fullScreenModal",
};

const SettingsContentStack = createNativeStackNavigator({
  initialRouteName: "Settings",
  screenOptions: {
    ...GLASS_HEADER_OPTIONS,
    // Sheets read better with the iOS-default centered title (no editor style).
    unstable_navigationItemStyle: undefined,
  },
  screens: {
    Settings: createNativeStackScreen({
      screen: SettingsRouteScreen,
      linking: "",
      options: {
        title: "Settings",
      },
    }),
    SettingsEnvironments: createNativeStackScreen({
      screen: SettingsEnvironmentsRouteScreen,
      linking: "environments",
      options: {
        title: "Environments",
      },
    }),
    SettingsEnvironmentNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreen,
      linking: "environment-new",
      options: {
        title: "Add Environment",
      },
    }),
    SettingsArchive: createNativeStackScreen({
      screen: ArchivedThreadsRouteScreen,
      linking: "archive",
      options: {
        title: "Archived Threads",
      },
    }),
    SettingsMobile: createNativeStackScreen({
      screen: MobilePlansRouteScreen,
      linking: "mobile",
      options: {
        title: "Turnless Mobile",
      },
    }),
    SettingsActAs: createNativeStackScreen({
      screen: ActAsRouteScreen,
      linking: ROUTE.SettingsActAs.path,
      options: {
        title: "ActAs",
      },
    }),
    ExtensionScreen: createNativeStackScreen({
      screen: ExtensionScreenRouteScreen,
      linking: ROUTE.SettingsActAsScreen.path,
      options: SOLID_HEADER_OPTIONS,
    }),
    SettingsAppearance: createNativeStackScreen({
      screen: SettingsAppearanceRouteScreen,
      linking: "appearance",
      options: {
        title: "Appearance",
      },
    }),
    SettingsProjectGrouping: createNativeStackScreen({
      screen: SettingsProjectGroupingRouteScreen,
      linking: "project-grouping",
      options: {
        title: "Project Grouping",
      },
    }),
    SettingsClientStorage: createNativeStackScreen({
      screen: SettingsClientStorageRouteScreen,
      linking: "client-storage",
      options: {
        title: "Client Storage",
      },
    }),
    SettingsUsageAccount: createNativeStackScreen({
      screen: UsageLimitAccountScreen,
      options: { title: "Account" },
    }),
    SettingsUsage: createNativeStackScreen({
      screen: UsageRouteScreen,
      linking: "usage",
      options: {
        title: "Usage",
      },
    }),
  },
});

// The outer stack never owns visible chrome. Settings routes render inside a
// nested stack whose native header remains mounted, while Clerk owns auth chrome.
// Keeping bar visibility invariant avoids iOS 26's headerless-to-headered jump.
const SettingsSheetStack = createNativeStackNavigator({
  initialRouteName: "SettingsContent",
  screenOptions: {
    headerShown: false,
  },
  screens: {
    SettingsContent: createNativeStackScreen({
      screen: SettingsContentStack,
      linking: "",
    }),
    SettingsAuth: createNativeStackScreen({
      screen: SettingsAuthRouteScreen,
      linking: "auth",
    }),
  },
});

// Thread routes live FLAT in the root stack (not in a nested navigator). A nested
// stack means a second UINavigationController with its own UINavigationBar, which
// breaks iOS 26's shared-header morphing between Home and Thread (each pair inside
// one bar morphs; across two bars the whole screen slides). Flat linking paths keep
// the same deep-link URLs the nested config produced.
const THREAD_LINKING_PREFIX = "threads/:environmentId/:threadId";

// New-task / add-project flow: nested navigator inside the formSheet (Settings-sheet
// pattern — a plain formSheet screen cannot render a stack header; the header and
// in-sheet pushes come from this nested stack).
const NewTaskSheetStack = createNativeStackNavigator({
  initialRouteName: "NewTask",
  screenOptions: {
    ...SHEET_GLASS_HEADER_OPTIONS,
    // The form-sheet host owns the one opaque adaptive surface. Child screens
    // and the navigation bar stay transparent over it, avoiding visible color
    // slabs as view controllers move horizontally.
    contentStyle: Platform.OS === "ios" ? { backgroundColor: "transparent" } : undefined,
    // UIKit's default push adds a dimming shadow and independently transitions
    // the navigation bar. Both read as mismatched sheet backgrounds here.
    // simple_push retains native push/pop gestures without either artifact.
    animation: Platform.OS === "ios" ? "simple_push" : undefined,
    animationDuration: Platform.OS === "ios" ? 350 : undefined,
  },
  screens: {
    NewTask: createNativeStackScreen({
      screen: NewTaskRouteScreen,
      linking: "",
      options: {
        title: "Choose project",
      },
    }),
    NewTaskDraft: createNativeStackScreen({
      screen: NewTaskDraftRouteScreen,
      linking: "draft",
      options: {
        headerBackVisible: false,
        title: "",
      },
    }),
    NewTaskEnvironment: createNativeStackScreen({
      screen: NewTaskEnvironmentPickerRouteScreen,
      linking: "draft/environment",
      options: {
        title: "Environment",
      },
    }),
    NewTaskBranch: createNativeStackScreen({
      screen: NewTaskBranchPickerRouteScreen,
      linking: "draft/branch",
      options: {
        title: "Branch",
      },
    }),
    ThreadSettings: createNativeStackScreen({
      screen: NewTaskThreadSettingsRouteScreen,
      linking: "draft/settings",
      options: {
        gestureEnabled: true,
        headerShown: false,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    AddProject: createNativeStackScreen({
      screen: AddProjectSourceRoute,
      linking: "add-project",
      options: {
        title: "Add Project",
      },
    }),
    AddProjectRepository: createNativeStackScreen({
      screen: AddProjectRepositoryRoute,
      linking: "add-project/repository",
    }),
    AddProjectDestination: createNativeStackScreen({
      screen: AddProjectDestinationRoute,
      linking: "add-project/destination",
    }),
    AddProjectLocal: createNativeStackScreen({
      screen: AddProjectLocalRoute,
      linking: "add-project/local",
    }),
  },
});

// Routes presented as sheets/overlays ON TOP of the workspace. They must not
// influence the adaptive workspace layout: opening Settings over Home should
// not flip the sidebar in or change the active thread.
const WORKSPACE_OVERLAY_ROUTES = new Set([
  "NewTaskSheet",
  "SettingsLegal",
  "SettingsSheet",
  "ThreadSettingsSheet",
]);

/**
 * Pathname of the topmost NON-overlay route — the screen the workspace is
 * actually "on", regardless of any sheets floating above it.
 */
function workspacePathFromState(state: NavigationState): string {
  const routes = state.routes.filter((route) => !WORKSPACE_OVERLAY_ROUTES.has(route.name));
  const effectiveState =
    routes.length > 0 && routes.length !== state.routes.length
      ? ({ ...state, routes, index: routes.length - 1 } as NavigationState)
      : state;
  const path = getPathFromState(effectiveState, navigationPathConfig);
  return path.startsWith("/") ? path : `/${path}`;
}

// The drain hook subscribes to the outbox, all thread shells, projects, and
// connection statuses. Hosting it in a null-rendering leaf keeps those
// updates from re-rendering RootStackLayout (and with it every screen) on
// each enqueue, shell change, or reconnect.
function ThreadOutboxDrainWorker() {
  useThreadOutboxDrain();
  useComposerAttachmentUploadWorker();
  return null;
}

function RootStackLayout(props: {
  readonly children: React.ReactNode;
  readonly state: NavigationState;
}) {
  const navigation = useNavigation();
  const { pendingShare } = useIncomingShare();
  const sharePresentationRef = useRef(EMPTY_INCOMING_SHARE_PRESENTATION_STATE);
  useAgentNotificationNavigation();
  // Launcher app shortcuts: routes shortcut taps and tracks opened threads.
  useAppShortcuts(props.state);
  useEffect(() => {
    const topRouteName = props.state.routes[props.state.index]?.name;
    const transition = transitionIncomingSharePresentation(sharePresentationRef.current, {
      isShareSheetPresented: topRouteName === "NewTaskSheet",
      pendingShareId: pendingShare?.id ?? null,
    });
    sharePresentationRef.current = transition.state;
    if (!transition.shareIdToPresent) {
      return;
    }
    navigation.navigate("NewTaskSheet", {
      screen: "NewTask",
      params: { incomingShareId: transition.shareIdToPresent },
    });
  }, [navigation, pendingShare, props.state]);
  // Full pathname (sheets included) for keyboard-command scoping; the
  // workspace layout only reacts to the underlying non-overlay route.
  const path = getPathFromState(props.state, navigationPathConfig);
  const pathname = path.startsWith("/") ? path : `/${path}`;
  const workspacePathname = workspacePathFromState(props.state);

  const workspace = (
    <AdaptiveWorkspaceLayout
      pathname={workspacePathname}
      preserveHome={TURNLESS_BUILD && props.state.routes.findLast(
        (route) => !WORKSPACE_OVERLAY_ROUTES.has(route.name),
      )?.name === "Home"}
    >
      {props.children}
    </AdaptiveWorkspaceLayout>
  );

  return (
    <HardwareKeyboardCommandProvider pathname={pathname}>
      <ThreadOutboxDrainWorker />
      <TurnlessInboxWatcher />
      {TURNLESS_BUILD ? <TurnlessChatTracker state={props.state} /> : null}
      <ShowcaseCaptureCoordinator pathname={pathname} />
      <ExistingThreadSettingsRouteProvider>
        {TURNLESS_BUILD ? <CompanyWorkspaceProvider>{workspace}</CompanyWorkspaceProvider> : workspace}
      </ExistingThreadSettingsRouteProvider>
    </HardwareKeyboardCommandProvider>
  );
}

function NotFoundScreen() {
  const navigation = useNavigation();
  const screenBgStyle = StyleSheet.flatten(useResolveClassNames("bg-screen"));
  const primaryBgStyle = StyleSheet.flatten(useResolveClassNames("bg-primary"));
  const returnHomeButtonStyle = StyleSheet.flatten([
    {
      borderRadius: 999,
      paddingHorizontal: 20,
      paddingVertical: 14,
    },
    primaryBgStyle,
  ]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        paddingHorizontal: 24,
        paddingVertical: 32,
      }}
      style={[{ flex: 1 }, screenBgStyle]}
    >
      <Text className="text-3xl font-t3-bold text-foreground" selectable>
        Route not found
      </Text>
      <Pressable
        style={returnHomeButtonStyle}
        onPress={() => navigation.dispatch(StackActions.replace("Home"))}
      >
        <Text className="text-base font-t3-bold text-primary-foreground">Return home</Text>
      </Pressable>
    </ScrollView>
  );
}

// The Turnless build's bottom bar (the #88 plan): Inbox, Issues, Company and Chat. Pages reached
// from a tab push on its stack, so each has a back button.
const TURNLESS_PAGE_OPTIONS: AppScreenOptions = SOLID_HEADER_OPTIONS;
const TURNLESS_TAB_ROOT_OPTIONS: AppScreenOptions = { ...GLASS_HEADER_OPTIONS, headerBackVisible: false };

const InboxStack = createNativeStackNavigator({
  initialRouteName: "InboxHome",
  screens: {
    InboxHome: createNativeStackScreen({
      screen: TurnlessHomeRouteScreen,
      linking: ROUTE.InboxHome.path,
      options: { ...TURNLESS_TAB_ROOT_OPTIONS, title: "Inbox" },
    }),
  },
});

const IssuesStack = createNativeStackNavigator({
  initialRouteName: "IssuesList",
  screens: {
    IssuesList: createNativeStackScreen({
      screen: IssuesRouteScreen,
      linking: ROUTE.IssuesList.path,
      options: { ...TURNLESS_TAB_ROOT_OPTIONS, title: "Issues" },
    }),
    Todo: createNativeStackScreen({
      screen: TodoRouteScreen,
      linking: ROUTE.Todo.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "To-dos" },
    }),
    Outcomes: createNativeStackScreen({
      screen: OutcomesRouteScreen,
      linking: ROUTE.Outcomes.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Outcomes" },
    }),
  },
});

const CompanyStack = createNativeStackNavigator({
  initialRouteName: "CompanyHome",
  screens: {
    CompanyHome: createNativeStackScreen({
      screen: CompanyRouteScreen,
      linking: ROUTE.CompanyHome.path,
      options: {
        ...TURNLESS_TAB_ROOT_OPTIONS,
        contentStyle: { backgroundColor: "transparent" },
        title: "Company",
      },
    }),
    CompanyPage: createNativeStackScreen({
      screen: CompanyPageRouteScreen,
      linking: ROUTE.CompanyPage.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Company" },
    }),
    Rules: createNativeStackScreen({
      screen: RulesRouteScreen,
      linking: ROUTE.Rules.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Rules the company follows" },
    }),
    Search: createNativeStackScreen({
      screen: SearchRouteScreen,
      linking: ROUTE.Search.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Search" },
    }),
    Skills: createNativeStackScreen({
      screen: SkillsRouteScreen,
      linking: ROUTE.Skills.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Skills" },
    }),
    Meetings: createNativeStackScreen({
      screen: MeetingsRouteScreen,
      linking: ROUTE.Meetings.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Meetings" },
    }),
    MeetingChat: createNativeStackScreen({
      screen: MeetingChatRouteScreen,
      linking: ROUTE.MeetingChat.path,
      options: { ...SOLID_HEADER_OPTIONS, title: "Meeting" },
    }),
    Board: createNativeStackScreen({
      screen: BoardRouteScreen,
      linking: ROUTE.Board.path,
      options: { ...TURNLESS_PAGE_OPTIONS, title: "Messages" },
    }),
    ExtensionScreen: createNativeStackScreen({
      screen: ExtensionScreenRouteScreen,
      linking: ROUTE.ExtensionScreen.path,
      options: SOLID_HEADER_OPTIONS,
    }),
  },
});

const tabIcon =
  (name: "bell.badge" | "ticket" | "square.grid.2x2" | "text.bubble") =>
  ({ color, size }: { readonly color: string; readonly size: number }) => (
    <SymbolView name={name} size={size} tintColor={color} type="monochrome" />
  );

/** The Turnless build's bottom tabs: Inbox, Issues, Company and Chat. */
const TurnlessTabs = createBottomTabNavigator({
  initialRouteName: "Inbox",
  screenOptions: { headerShown: false },
  screens: {
    Inbox: createBottomTabScreen({
      screen: InboxStack,
      linking: TURNLESS_TAB_PATHS.Inbox,
      options: { title: "Inbox", tabBarIcon: tabIcon("bell.badge") },
    }),
    Issues: createBottomTabScreen({
      screen: IssuesStack,
      linking: TURNLESS_TAB_PATHS.Issues,
      options: { title: "Issues", tabBarIcon: tabIcon("ticket") },
    }),
    Company: createBottomTabScreen({
      screen: CompanyStack,
      linking: TURNLESS_TAB_PATHS.Company,
      options: { title: "Company", tabBarIcon: tabIcon("square.grid.2x2") },
    }),
    Chat: createBottomTabScreen({
      screen: ChatTabScreen,
      linking: TURNLESS_TAB_PATHS.Chat,
      options: { title: "Chat", tabBarIcon: tabIcon("text.bubble") },
      listeners: ({ navigation }) => ({
        tabPress: (event) => {
          // Chat goes back to the chat last open; it is a button, not a page.
          event.preventDefault();
          openChatTab(navigation);
        },
      }),
    }),
  },
});

export const RootStack = createNativeStackNavigator({
  initialRouteName: "Home",
  layout: RootStackLayout,
  screenOptions: {
    headerShown: false,
  },
  screens: {
    Home: createNativeStackScreen({
      // The Turnless build's Home is its four tabs; the cast keeps their nested routes typed.
      screen: (TURNLESS_BUILD ? TurnlessTabs : HomeRouteScreen) as typeof TurnlessTabs,
      linking: "",
      options: TURNLESS_BUILD
        ? { headerShown: false }
        : {
            ...GLASS_HEADER_OPTIONS,
            contentStyle: { backgroundColor: "transparent" },
            headerBackVisible: false,
            ...getCompactBrandHeaderOptions(),
          },
    }),
    Thread: createNativeStackScreen({
      screen: ThreadRouteScreen,
      linking: THREAD_LINKING_PREFIX,
      options: GLASS_HEADER_OPTIONS,
    }),
    ThreadSettingsSheet: createNativeStackScreen({
      screen: ExistingThreadSettingsRouteScreen,
      options: {
        gestureEnabled: true,
        headerShown: false,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    SettingsSheet: createNativeStackScreen({
      screen: SettingsSheetStack,
      linking: "settings",
      options: {
        gestureEnabled: true,
        headerShown: false,
        // Android pushes settings as a regular full page with an in-screen
        // back header; iOS keeps the detented form sheet.
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.7, 0.92],
              sheetGrabberVisible: true,
            }),
      },
    }),
    SettingsLegal: createNativeStackScreen({
      screen: SettingsLegalRouteScreen,
      linking: "settings/legal",
      options: {
        ...LEGAL_DOCUMENT_HEADER_OPTIONS,
        title: "Legal",
      },
    }),
    AddSecret: createNativeStackScreen({
      screen: AddSecretRouteScreen,
      linking: "secret/:environmentId",
      options: { ...SOLID_HEADER_OPTIONS, title: "Add secret" },
    }),
    NewTaskSheet: createNativeStackScreen({
      screen: NewTaskSheetStack,
      linking: "new",
      // The whole new-task flow (choose project → draft → add project) shares
      // draft state via NewTaskFlowProvider. The expo-router era mounted it in
      // app/new/_layout.tsx; this layout wrapper is the native-stack equivalent.
      layout: ({ children }) => (
        <NewTaskFlowProvider>
          <View className="flex-1 bg-sheet-solid">{children}</View>
        </NewTaskFlowProvider>
      ),
      options: {
        gestureEnabled: true,
        headerShown: false,
        // Android pushes the flow as a regular full page — the draft should
        // read like a thread that just doesn't exist yet; iOS keeps the sheet.
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.92],
              sheetGrabberVisible: true,
            }),
      },
    }),
    NotFound: createNativeStackScreen({
      screen: NotFoundScreen,
      linking: "*",
    }),
  },
});
type RootStackType = typeof RootStack;
type RootStackParamList =
  RootStackType extends PrivateValueStore<infer NavigationTypes> ? NavigationTypes[0] : never;

const navigationPathConfig = {
  screens: createPathConfigForStaticNavigation(RootStack) ?? {},
};

declare global {
  namespace ReactNavigation {
    interface RootParamList extends RootStackParamList {}
  }
}
