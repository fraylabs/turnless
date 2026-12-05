# Turnless inventory

## What Turnless is made of

- **Chat** — A conversation where a person works directly with a model on messages, files and changes.
- **Agent** — A worker started for a specific job. It receives a brief and returns a result to whoever started it.
- **Character** — A continuing member of the company with its own brief, heartbeat, notes, memory folder, model and account.
- **Company** — The team’s shared workspace for people, rules, integrations and installed packs.
- **Project** — The workspace for files, branches, terminals and reviews.
- **Board and meetings** — Members exchange messages, follow assignments and meet in a shared discussion.
- **Issues** — Track a piece of work, its owner, discussion and review.
- **Tasks** — Assign a job, follow its progress, transfer it or record how it ended.
- **Work methods and steps** — Follow a repeatable sequence, hand in work and ask a person to approve a step.
- **Schedules and heartbeat** — Set work for a future time or have a character check periodically for work that needs attention.
- **Inbox and To-dos** — See what needs a person’s answer, action or private input.
- **Outcomes** — Record what the company wants to achieve and follow the work toward it.
- **Notes and memory** — Keep notes and decisions, search past work and open the messages behind a summary.
- **Skills and runs** — Reuse versioned instructions and inspect the jobs that followed them.
- **Seat browser** — A worker’s browser can navigate sites, fill forms, upload files and sign in privately.
- **Project preview** — Open a local web app beside a conversation to inspect, operate or record it.
- **Mac windows** — Read and operate permitted controls in running Mac apps.
- **Local Chrome profile** — Browse public sites through the ChatGPT extension or use Turnless controls for private sign-in.
- **Boat** — An optional remote Linux machine (boat.dev, on your own account) runs jobs and reviews. Its desktop can visit sites, sign in and transfer files.
- **ActAs access** — Give a seat limited access to a connected account and manage who can supply credentials.
- **Phone** — Link a phone, receive alerts and work from the mobile app.
- **Models and accounts** — Choose a model, sign in to providers and decide which accounts handle work.
- **Updates** — Check for a desktop release, choose a channel and download or install it.
- **What runs by itself** — The app delivers work, wakes workers, recovers interrupted jobs and maintains the workspace.

## Detailed reference

Each row names its audience and origin. T3 denotes the base at `09e8de9c655a`. Turnless denotes a feature added by the app.

The mobile screen list is in `apps/mobile/src/Stack.tsx`. Character memory is selected in `apps/server/src/provider/Layers/ClaudeAdapter.ts`. Roster and skill ownership checks are in `turnless/modules/coordination/{roster,skills}.mjs`.

A seat is the identity under which a worker uses the app. A new chat can see public preview tools when enabled. A character has Board membership. An agent run inherits its character’s identity and can use only the Board commands allowed for runs. Project permissions and service availability also apply. See `apps/server/src/mcp/McpHttpServer.ts` and `apps/server/src/mcp/toolkits/board/agentRunCommands.ts`.

- **Agent commands** — `apps/server/src/skills/turnlessHelp.ts`, `turnless/modules/coordination/commands.mjs`, and the seat-specific tools in `apps/server/src/mcp/toolkits/` and `apps/server/src/mcp/McpHttpServer.ts`.
- **Screens and panels** — `apps/web/src/routeTree.gen.ts` and `apps/web/src/rightPanelStore.ts`.
- **Settings and shortcuts** — `packages/contracts/src/{settings,keybindings}.ts` and `apps/web/src/components/settings/SettingsSidebarNav.tsx`.
- **Automatic work** — start at `apps/server/src/coordination/TaskDelivery.ts` and `turnless/modules/coordination/`. Other jobs live with the services listed below.
- **App interfaces** — `packages/contracts/src/rpc.ts`, `apps/server/src/ws.ts`, `apps/desktop/src/ipc/{channels,DesktopIpcHandlers}.ts` and `apps/server/src/provider/builtInDrivers.ts`.
- **Stored and bundled features** — `apps/server/src/persistence/Migrations.ts`, `turnless/modules/coordination/{source-schema,work-schema}.mjs` and `turnless/modules/{runtime-files,bundled-starter}.json`.

### Chat

- Chat with a model in a conversation — person · T3
- Inspect changed lines in the diff panel — person · T3
- Browse the project file tree — person · T3
- Open a project file alongside the conversation — person · T3
- Run shell commands in the terminal panel — person · T3
- Inspect a pull request alongside the conversation — person · T3
- See agents alongside the conversation — person · T3
- Adjust interface contrast — person · T3
- Set panel animation speed — person · T3
- Adjust translucent panel opacity — person · T3
- Set interface text size — person · T3
- Set prompt text size — person · T3
- Set code text size — person · T3
- Set terminal text size — person · T3
- Choose the code font — person · T3
- Choose the message editor font — person · T3
- Choose the interface font — person · T3
- Choose the terminal font — person · T3
- Smooth font edges — person · T3
- Choose a default theme — person · T3
- Choose how timestamps appear — person · T3
- Wrap long lines — person · T3
- Choose how the app marks connections so you can tell environments apart — person · T3
- Choose an icon for a connection — person · T3
- Ask before quitting the app — person · T3
- Ask before archiving a conversation — person · T3
- Ask before deleting a conversation — person · T3
- Ask before unpinning a conversation — person · T3
- Keep favorites — person · T3
- Enable planning mode — person · T3
- Collapse the message editor when scrolling — person · T3
- Let panels open automatically — person · T3
- Use the older sidebar — person · T3
- Choose how conversations are sorted — person · T3
- Choose how many conversations appear under a project — person · T3
- Choose how many inactive days pass before a conversation moves to sidebar history — person · T3
- Move a conversation to sidebar history when its pull request merges — person · T3
- Rename a conversation — character · Turnless
- Archive a conversation — character · Turnless
- Purge images from a conversation — character · Turnless
- Resume a draft conversation — person · T3
- Manage archived conversations — person · T3
- Import earlier agent conversations — person · T3
- Attach files to a conversation — person · T3
- Set custom keyboard shortcuts — person · T3
- Open the command palette or search for a file from the keyboard — person · T3
- Pin, settle or switch conversations from the keyboard — person · T3
- Stash a draft prompt — person · T3
- List conversations available to the seat — agent · Turnless

### Agent

- Give a job to an agent that can work independently — person · Turnless
- Browse available agent types — character or agent run · Turnless
- Create an agent — character · Turnless
- Start an agent on a job — character · Turnless
- Wait for an agent’s result — character or agent run · Turnless
- Report a finished agent job — agent run · Turnless
- Answer a running agent — character · Turnless
- Set an agent’s work budget — character · Turnless
- Interrupt an agent — character · Turnless
- Archive an agent — character · Turnless
- Restore an archived agent — character · Turnless
- Restart an agent’s seat — character · Turnless
- Set where an agent may write — character · Turnless
- Open an agent handoff on the desktop — person · Turnless

### Character

- Open a continuing company member’s conversation with its own instructions and memory — person · Turnless
- Talk to the person through a character conversation — character · Turnless
- See who belongs to the roster — character or agent run · Turnless
- Change a roster entry — roster administrator · Turnless
- See who administers the roster — character or agent run · Turnless
- Choose roster administrators — roster administrator · Turnless

### Company

- Open a company workspace — person · Turnless
- Choose roster administrators — person · Turnless
- Browse company packs — person · Turnless
- Register an integration — character · Turnless
- See registered integrations — character or agent run · Turnless
- Deliver a private value to its intended recipient — character · Turnless
- Check the format of a private value — character · Turnless
- Read company instructions — character or agent run · Turnless
- Update company instructions — administrator · Turnless
- Create a first team with the bundled Coordinator and Maker — person · Turnless
- Choose folders the company may write to — person · Turnless
- Preview a company pack before installation — person · Turnless
- Install a company pack and follow its setup checklist — person · Turnless
- Open installed extension screens, including Northwind — person · Turnless
- Use a company integration — person · Turnless
- Read the app’s legal notice — person · Turnless
- Open the welcome screen — person · T3
- Choose the recovery, vault and Render sign-in check seats in `service-seats.json` — administrator · Turnless (`turnless/modules/company-seat-settings.mjs`)
- Set meeting names and aliases in `meeting-profile.json` — administrator · Turnless (`turnless/modules/company-seat-settings.mjs`)
- Choose the mailbox connection and inbox for codes in `mail-code-connection.json` — administrator · Turnless (`turnless/modules/company-seat-settings.mjs`)

### Project

- Open a project workspace — person · T3
- Group projects in the sidebar — person · T3
- Override grouping for individual projects — person · T3
- Choose how projects are sorted — person · T3
- Choose projects eligible for cross-project contact — person · Turnless
- Link conversations across projects — person · Turnless
- Ignore whitespace when viewing changes — person · T3
- Choose how diffs are laid out — person · T3
- Pull project changes automatically by default — person · T3
- Override automatic pulls for a project — person · T3
- Set default project scripts — person · T3
- Override scripts for a project — person · T3
- Choose the default workspace mode for a new conversation — person · T3
- Start new worktrees from the remote branch — person · T3
- Choose the base directory for new projects — person · T3
- Follow repository templates when drafting change requests — person · T3
- Customize instructions for generated source-control text — person · T3
- Set the writing style for source-control messages — person · T3
- Create a project — owner or roster administrator · Turnless
- Create a scratch project — character · Turnless
- Connect or pair a client with a server — person · T3
- Find, read and edit project files — person · T3
- Open a project file in an external editor — person · T3
- Clone or publish a repository — person · T3
- Create and switch branches or worktrees — person · T3
- Browse pull requests across projects — person · T3
- Review changed files, comment, resolve discussions and request reviewers — person · T3
- Split a terminal horizontally or vertically — person · T3
- Import a theme or choose a project icon — person · T3
- Connect a remote workspace over SSH — person · T3
- Choose a Windows Subsystem for Linux distribution — person · T3
- Inspect process activity and diagnostic traces — person · T3

### Board and meetings

- Follow shared messages and assignments on a project Board — person · Turnless
- Browse meetings and open a meeting discussion — person · Turnless
- Send a Board message — character · Turnless
- Announce news on the Board — character · Turnless
- Read a summary of Board activity — character or agent run · Turnless
- Browse Board entries — character or agent run · Turnless
- Read a Board entry — character or agent run · Turnless
- Start a meeting — character · Turnless
- Speak in a meeting — character · Turnless
- Read a meeting discussion — character or agent run · Turnless
- Close a meeting — character · Turnless
- Look up available Board commands by topic — character or agent run · Turnless

### Issues

- Browse issues and open an issue’s discussion — person · Turnless
- Draft an issue — character · Turnless
- Read an issue draft — character or agent run · Turnless
- Revise an issue draft — character · Turnless
- Discard an issue draft — character · Turnless
- Publish an issue draft — character · Turnless
- Read a pull request — character · Turnless
- Open a pull request — character · Turnless
- Ask someone to review a pull request — character · Turnless
- Merge a pull request — character · Turnless
- Browse issues — character or agent run · Turnless
- Read an issue and its discussion — character or agent run · Turnless
- Open an issue — character · Turnless
- Comment on an issue — character or agent run · Turnless
- Assign an issue owner — character · Turnless
- Close an issue — character · Turnless
- Reopen an issue — character · Turnless
- Edit an issue — character · Turnless

### Tasks

- Follow assigned work on the work screen — person · Turnless
- Assign a task — character · Turnless
- Look up a task — character or agent run · Turnless
- Record what happened to a task — character · Turnless
- Transfer a task to another worker — character · Turnless
- Cancel an assigned task — character · Turnless

### Work methods and steps

- Browse work methods — character or agent run · Turnless
- Read the steps of a work method — character or agent run · Turnless
- Propose a work method — character · Turnless
- Attach the source link for a work step — character · Turnless
- Hand in a completed work step — character · Turnless
- Answer yes or no on the approval card for the current work-method step — person · Turnless (`turnless/modules/coordination/workflow-actions.mjs`)

### Schedules and heartbeat

- Check which work needs attention — character · Turnless
- Schedule one-time or recurring work — character · Turnless
- Read a schedule — character or agent run · Turnless
- Browse schedules — character or agent run · Turnless
- Change a schedule — schedule creator, owner or roster administrator · Turnless

### Inbox and To-dos

- Read incoming requests in the Inbox — person · Turnless
- Choose who can handle Inbox requests — person · Turnless
- Read incoming Board work — character or agent run · Turnless
- Add a request to the person’s to-do list — character · Turnless
- Answer a task question — character · Turnless
- Answer, reply to or repair a request from the Inbox — person · Turnless
- Receive a desktop alert for new Inbox items — person · Turnless
- Copy a delivered secret and hide it again — person · Turnless
- Jump to Inbox, work, outcomes or memory with a keyboard shortcut — person · Turnless

### Outcomes

- See the results a company wants on the Outcomes screen — person · Turnless
- Define a desired outcome — character · Turnless
- Update a desired outcome — character · Turnless
- Browse outcomes — character or agent run · Turnless
- Read the details of an outcome — character or agent run · Turnless

### Notes and memory

- Read company memory — person · Turnless
- Search past work — character or agent run · Turnless
- Read a history entry — character or agent run · Turnless
- Inspect a history entry in more detail — character or agent run · Turnless
- Browse recorded decisions — character or agent run · Turnless
- Record a decision — owner or administrator · Turnless
- Read saved notes — character or agent run · Turnless
- Replace saved notes — character · Turnless
- Append a note — character · Turnless
- Remove a note — character · Turnless
- Browse earlier versions of notes — character or agent run · Turnless
- Restore an earlier version of notes — character · Turnless
- Build a history tree for selected seats by summarizing messages and tool results in pairs. After a reset or compaction, the seat can open a summary and drill down to the original message — background · Turnless (`apps/server/src/turnless/historyTree.ts`)
- Select participating seats in `history-tree-seats.json` and set how many recent days must be summarized before showing a partial tree in `history-tree-config.json` — administrator · Turnless (`apps/server/src/turnless/historyTreeSeats.ts`)

### Skills and runs

- Browse reusable skills — person · Turnless
- Show skills in the slash-command menu — person · T3
- Configure the available skills — person · Turnless
- Browse reusable skills — character or agent run · Turnless
- Read skill instructions — character or agent run · Turnless
- Create a skill — skill owner or roster administrator · Turnless
- Import a skill — skill owner or roster administrator · Turnless
- Revise a skill — skill owner or roster administrator · Turnless
- Restore an earlier skill version — skill owner or roster administrator · Turnless
- Propose a skill change — character or agent run · Turnless
- Read a proposed skill change — character or agent run · Turnless
- Accept a skill change — skill owner or roster administrator · Turnless
- Decline a skill change — skill owner or roster administrator · Turnless
- Inspect runs of a skill — character or agent run · Turnless

### Seat browser

- Open the browser for a particular seat and site — person · Turnless
- Allow agents to use a browser — person · T3
- Override agent browser access for a project — person · T3
- Open a browser window — character or agent run · Turnless
- Close a browser window — character or agent run · Turnless
- See open browser windows — character or agent run · Turnless
- Open the seat browser — agent · Turnless
- Capture a screenshot of the seat browser — agent · Turnless
- Click an item in the seat browser — agent · Turnless
- Upload a file in the seat browser — agent · Turnless
- Choose a list option in the seat browser — agent · Turnless
- Send a keystroke in the seat browser — agent · Turnless
- Scroll in the seat browser — agent · Turnless
- Drag an item in the seat browser — agent · Turnless
- Type text in the seat browser — agent · Turnless
- Request a one-use credential handle for the seat browser — agent · Turnless
- Fill a credential field in the seat browser — agent · Turnless
- Prepare to capture a newly issued key in the seat browser — agent · Turnless
- Capture a newly issued key privately in the seat browser — agent · Turnless
- Open a private sign-in link in the seat browser — agent · Turnless
- Close a tab in the seat browser — agent · Turnless
- Save a password from the seat browser — agent · Turnless

### Project preview

- View a browser preview alongside the conversation — person · T3
- Set the default browser viewport — person · T3
- Set the default browser zoom — person · T3
- Choose the browser’s default appearance — person · T3
- Set the frame rate for browser recordings — person · T3
- Choose where links open — person · T3
- Show the floating browser preview automatically — person · T3
- Manage browser profiles — person · T3
- Choose a default browser profile — person · T3
- Navigate, reload or resize a preview — person · T3
- Mute preview audio — person · T3
- Inspect a page with developer tools — person · T3
- Manage preview cookies and cache — person · T3
- Pick and annotate a page element — person · T3
- Capture a screenshot — person · T3
- Record a preview and save the recording — person · T3
- Detach a preview into a picture-in-picture window — person · T3
- Check the status of the project preview — agent · T3
- Open the project preview — agent · T3
- Close the project preview — agent · Turnless
- Navigate to a page in the project preview — agent · T3
- Resize the project preview — agent · T3
- Choose the appearance of the project preview — agent · T3
- Read the visible page structure in the project preview — agent · T3
- Click an item in the project preview — agent · T3
- Type text in the project preview — agent · T3
- Press a key in the project preview — agent · T3
- Scroll in the project preview — agent · T3
- Evaluate a page expression in the project preview — agent · T3
- Wait for a page condition in the project preview — agent · T3
- Start recording the project preview — agent · T3
- Stop recording the project preview — agent · T3

### Mac windows

- List permitted running Mac apps and their windows — agent · Turnless
- Read accessible controls in a permitted Mac window — agent · Turnless
- Click, select, edit or wait for a Mac window control — agent · Turnless

### Local Chrome profile

- Choose the Chrome profile used for agent browsing in `agent-browser-profile.json` — person · Turnless (`packages/shared/src/agentBrowserProfile.ts`)

- Request a one-use credential handle for the local Chrome profile — agent · Turnless
- Open a configured site in the local Chrome profile (currently disabled) — agent · Turnless
- Enter a stored credential privately in the local Chrome profile — agent · Turnless
- Prepare to capture a newly issued key in the local Chrome profile — agent · Turnless
- Capture a newly issued key privately in the local Chrome profile — agent · Turnless
- Use the ChatGPT extension for public browsing in the designated agent profile. Signed-in work uses Turnless browser, Boat or local Chrome sign-in controls — Codex seat · Turnless (`apps/server/src/provider/CodexChromeRuntime.ts`)

### Boat

- Start a remote job on Boat — character or agent run · Turnless
- Check a remote job — character or agent run · Turnless
- Cancel a remote job — character or agent run · Turnless
- Check whether a remote job finished when its result did not arrive — character or agent run · Turnless
- Run a remote review — character · Turnless
- Register a site for desktop access — character · Turnless
- Browse registered desktop sites — character or agent run · Turnless
- Remove a registered desktop site — character · Turnless
- Check whether the configured Render sign-in identifier matches, with a yes or no result — designated probe seat · Turnless
- Check the outcome of a worker’s interrupted desktop action before repeating it — character or agent run for its own action, administrator for a machine · Turnless
- Start the remote desktop — agent · Turnless
- Capture a screenshot of the remote desktop — agent · Turnless
- Click an item in the remote desktop — agent · Turnless
- Move the pointer in the remote desktop — agent · Turnless
- Drag an item in the remote desktop — agent · Turnless
- Type text in the remote desktop — agent · Turnless
- Request a one-use credential handle for the remote desktop — agent · Turnless
- Enter a stored credential privately in the remote desktop — agent · Turnless
- Submit a private sign-in form in the remote desktop — agent · Turnless
- Open a private sign-in link in the remote desktop — agent · Turnless
- Send a keystroke in the remote desktop — agent · Turnless
- Scroll in the remote desktop — agent · Turnless
- Select a file for upload in the remote desktop — agent · Turnless
- Drop a file onto the remote desktop — agent · Turnless
- Open a web address in the remote desktop — agent · Turnless
- Stop the remote desktop — agent · Turnless
- Copy a workspace file to the remote desktop — agent · Turnless

### ActAs access

- Connect a delegated account — character or agent run · Turnless
- Import delegated account management settings — administrator · Turnless
- Check whether ActAs account management settings have loaded — administrator · Turnless
- Inspect current ActAs access by seat — administrator · Turnless
- Check that ActAs rejects a seat outside the roster — administrator · Turnless
- Manage which programs can receive short-lived ActAs credentials and which connection each may use — designated ActAs custodian · Turnless
- Issue or manage the credentials a seat uses to request ActAs access — designated ActAs custodian · Turnless
- Choose who manages delegated credentials — administrator · Turnless
- Request an ActAs account management action — designated ActAs custodian · Turnless

### Phone

- Pair a phone with the app — person · Turnless
- Sign in and register or unlink a phone for remote access — person · Turnless
- Receive Board notifications on a linked phone — person · Turnless
- Open Inbox, Issues, Company or Chat from the phone tabs. From company screens, open To-dos, Outcomes, rules, search, skills, meetings, the Board or installed extensions — person · Turnless (`apps/mobile/src/Stack.tsx`)
- Open a conversation, start a task, choose a project or branch, manage connections and view settings and usage on the phone — person · T3 (`apps/mobile/src/Stack.tsx`)

### Models and accounts

- Choose preferred models for a provider — person · T3
- Display how much of the model’s context window is in use — person · T3
- Distribute work across model accounts — person · T3
- Choose weights for distributing model work — person · T3
- Choose how Codex subscriptions may be used — person · Turnless
- Manage AI account presets — person · Turnless
- Enable legacy streaming of model output — person · T3
- Check for provider updates — person · T3
- Choose the default conversation model — person · T3
- Choose the model for generated text — person · T3
- Choose the model for source-control messages — person · T3
- Configure model providers — person · T3
- Configure individual provider connections — person · T3
- Choose sources for model usage limits — person · T3
- Override model prices used for usage estimates — person · T3
- Set how often model providers are checked — person · T3
- See which model a conversation uses — character or agent run · Turnless
- Choose a model for a conversation — character · Turnless
- Choose a runtime for a conversation — character · Turnless
- See the available model accounts — character or agent run · Turnless
- View model usage and estimated costs — person · T3
- Manage provider sign-in, installation and updates — person · T3
- Run conversations with Codex — person · T3
- Run conversations with Claude — person · T3
- Run conversations with Cursor — person · T3
- Run conversations with Grok — person · T3
- Run conversations with OpenCode — person · T3
- Run conversations with Antigravity — person · T3
- Browse available model accounts and their pools — person · Turnless
- Prioritize project and personal accounts for Codex work — person · Turnless
- Set when Claude or Codex summarizes a seat’s conversation in `seat-compaction.json` — administrator · Turnless (`apps/server/src/provider/seatCompaction.ts` and `seatCompactionPolicy.ts`)
- Use a 200,000-token context window for Claude Board members — background · Turnless (`apps/server/src/provider/Drivers/ClaudeHome.ts` and `apps/server/src/provider/ClaudeModelCatalog.ts`)

### Updates

- Continue conversations after a server update — person · T3
- Check for a desktop update — person · T3
- Choose an update channel — person · T3
- Download and install a desktop update — person · T3
- Cancel an update download — person · Turnless
- Switch automatic updates on or off — person · Turnless
- Check for desktop updates at startup and periodically — background · T3

### What runs by itself

- Choose a background activity profile — person · T3
- Override background activity preferences — person · T3
- Set how often Git fetches changes — person · T3
- Configure diagnostic reporting — person · T3
`apps/server/src/coordination/TaskDelivery.ts` · `apps/server/src/coordination/WorkflowHeartbeat.ts`
- Wake seats for incoming tasks, messages and meetings — background · Turnless
- Start scheduled tasks when due — background · Turnless
- Check for work waiting on a heartbeat — background · Turnless
- Recover undelivered work — background · Turnless
- Steer urgent messages to busy seats — background · Turnless
- Settle interrupted or hung turns — background · Turnless
- Finish expired agent runs and retire workers — background · Turnless
- Report signed-out accounts — background · Turnless
- Refresh daily seat usage — background · Turnless
- Carry replies between linked projects — background · Turnless
- Check scratch space and hold new work when disk space is low — background · Turnless
- Check pull requests for changes that advance workflow steps — background · Turnless
`apps/server/src/coordination/RemoteRun.ts` · `apps/server/src/coordination/RemoteJobCleanup.ts` · `apps/server/src/coordination/ActAsVaultNewWake.ts` · `apps/server/src/coordination/ActAsRosterKeepalive.ts` · `apps/server/src/coordination/EventLoopMonitor.ts` · `apps/server/src/coordination/LoopFreezeProfiler.ts` · `apps/server/src/agentBrowser/AgentBrowserManager.ts` · `apps/server/src/agentBrowser/leftoverBrowsers.ts` · `apps/server/src/turnless/TurnlessMobileService.ts` · `apps/server/src/turnless/relayConnector.ts` · `apps/desktop/src/turnless/alerts/coordinationMonitor.ts` · `apps/desktop/src/window/RendererRecovery.ts`
- Track remote Boat jobs — background · Turnless
- Stop Boat after three idle minutes — background · Turnless
- Clean up old remote jobs — background · Turnless
- Wake seats when a delegated credential becomes available — background · Turnless
- Keep delegated roster access alive — background · Turnless
- Detect server freezes and collect a profile — background · Turnless
- Track open agent tabs and watch for the owning process to quit — background · Turnless
- Close idle agent browsers and clean up stray browsers — background · Turnless
- Maintain the phone account link and relay connection — background · Turnless
- Watch for Board alerts — background · Turnless
- Recover a frozen desktop window — background · Turnless
`apps/server/src/background/BackgroundPolicy.ts` · `apps/server/src/background/HostPowerMonitor.ts` · `apps/server/src/provider/Layers/ProviderSessionReaper.ts` · `apps/server/src/provider/OpenCodeServerOwner.ts` · `apps/server/src/orchestration/ThreadPullRequestReactor.ts` · `apps/server/src/orchestration/ThreadSettlementReactor.ts` · `apps/server/src/preview/PortScanner.ts` · `apps/server/src/vcs/VcsStatusBroadcaster.ts` · `apps/desktop/src/updates/DesktopUpdates.ts`
- Adjust background work to host power and activity — background · T3
- Stop idle provider sessions — background · T3
- Close an idle OpenCode server — background · T3
- Refresh pull requests linked to conversations — background · T3
- Settle inactive or merged conversations according to preferences — background · T3
- Discover local preview servers — background · T3
- Broadcast changes to Git status — background · T3
