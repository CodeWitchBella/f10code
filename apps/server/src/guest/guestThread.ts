// What a guest gets of the thread shared with it. Every path (snapshot, live events, history, one
// item) goes through here, so nothing the owner kept to themselves shows on one of them only.
import {
  missingWorkspacePath,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

type ItemType = OrchestrationV2TurnItem["type"];
type ItemOf<Type extends ItemType> = Extract<OrchestrationV2TurnItem, { readonly type: Type }>;
type SharedField = keyof OrchestrationV2TurnItem;

/** `true` shows a field, a function shows a part of it. Only a field that may be absent can be left out. */
type Fields<Of> = {
  readonly [Key in keyof Of]-?:
    | true
    | ((value: Exclude<Of[Key], undefined>) => Of[Key])
    | ({} extends Pick<Of, Key> ? false : never);
};

const SHARED_FIELDS: Fields<Pick<ItemOf<"reasoning">, SharedField>> = {
  type: true,
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  providerThreadId: true,
  providerTurnId: true,
  nativeItemRef: true,
  parentItemId: true,
  ordinal: true,
  status: true,
  title: true,
  startedAt: true,
  completedAt: true,
  updatedAt: true,
  deferredWork: true,
  toolNonExecutionKind: true,
  toolSurface: true,
  toolIcon: true,
  toolSource: true,
};

/** The folder it names is the owner's; the rest of the message says what happened. */
const withoutMissingFolder = (message: string) =>
  missingWorkspacePath(message) === undefined
    ? message
    : "This thread's workspace folder no longer exists or is not a directory.";

/**
 * Every field of every item, so a new one doesn't compile until someone decides whether guests see
 * it, and one this server doesn't know stays hidden. Hosts, credentials and limits of the owner's,
 * other threads and the text of file changes are not part of the conversation.
 */
const ITEM_FIELDS: {
  readonly [Type in ItemType]: Fields<Omit<ItemOf<Type>, SharedField>> | "hidden";
} = {
  notification: {
    source: true,
    sourceRunId: true,
    outcome: true,
    summary: true,
    detail: true,
    detailTruncated: true,
  },
  user_message: {
    createdBy: true,
    creationSource: true,
    messageId: true,
    scheduledTaskId: true,
    senderThreadId: true,
    linkedSender: true,
    idleCompaction: true,
    workflowScript: true,
    freshContext: true,
    inputIntent: true,
    text: true,
    textOmitted: true,
    context: true,
    attachments: true,
    modelSwitch: true,
  },
  assistant_message: {
    phase: true,
    delivery: true,
    messageId: true,
    text: true,
    textOmitted: true,
    attachments: true,
    mediaSizes: true,
    streaming: true,
  },
  reasoning: { text: true, textOmitted: true, streaming: true },
  proposed_plan: { planId: true, markdown: true, streaming: true },
  todo_list: { planId: true, steps: true, explanation: true },
  user_input_request: {
    requestId: true,
    questions: true,
    questionAnswer: true,
    responseMode: true,
  },
  file_change: {
    fileName: true,
    additions: true,
    deletions: true,
    diffStr: false,
    oldStr: false,
    newStr: false,
    operation: true,
    changes: true,
  },
  command_execution: {
    input: true,
    description: true,
    output: true,
    outputOmitted: true,
    outputIndicatesFailure: true,
    exitCode: true,
    monitor: true,
    completionWake: true,
  },
  file_search: { pattern: true, results: true },
  web_search: { patterns: true, results: true },
  approval_request: {
    requestId: true,
    requestKind: true,
    prompt: true,
    reason: true,
    fullAccessOverride: true,
    appName: true,
    options: true,
  },
  checkpoint: {
    checkpointId: true,
    scopeId: true,
    files: true,
    filesTotal: true,
    filesOmitted: true,
  },
  run_interrupt_request: { message: true, unresponsiveAt: true },
  run_interrupt_result: { message: true },
  system_notice: {
    message: true,
    level: true,
    mcpSignIn: true,
    networkBlocked: false,
    vmSetupMissing: ({ reason, exitCode, madeLater }) => ({
      reason,
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(madeLater === undefined ? {} : { madeLater }),
    }),
    vmWorktreeKept: false,
  },
  error: {
    failure: (failure) => ({ ...failure, message: withoutMissingFolder(failure.message) }),
    retry: true,
  },
  compaction: { driver: true, summary: true, beforeTokenCount: true, afterTokenCount: true },
  handoff: {
    contextHandoffId: true,
    fromProviderThreadIds: true,
    toProviderThreadId: true,
    fromProviderInstanceIds: true,
    toProviderInstanceId: true,
    fromModelSelections: true,
    toModel: true,
    strategy: true,
    summary: true,
  },
  fork: { source: true, targetThreadId: true },
  thread_created: {
    targetThreadId: true,
    targetRunId: true,
    targetProviderInstanceId: true,
    targetModel: true,
  },
  secret_request: {
    label: true,
    reason: true,
    url: true,
    placeholder: true,
    delivery: true,
    fields: true,
    vmCredential: false,
    secretStatus: true,
  },
  vm_task_limit_request: "hidden",
  link_request: {
    url: true,
    reason: true,
    environmentId: true,
    label: true,
    hint: true,
    requestedAccess: true,
    linkStatus: true,
    linkedEnvironmentId: true,
    linkedLabel: true,
    linkedAccess: true,
    failure: true,
  },
  feedback_request: { preview: true, conversationTrace: true, feedbackStatus: true },
  handoff_request: {
    environmentId: true,
    label: true,
    projectId: true,
    continuationPrompt: true,
    handoffStatus: true,
    acceptedEnvironmentId: true,
    acceptedLabel: true,
    acceptedHandoffId: true,
    failure: true,
  },
  subagent: {
    subagentId: true,
    origin: true,
    driver: true,
    providerInstanceId: true,
    childThreadId: true,
    remoteChild: true,
    prompt: true,
    progress: true,
    result: true,
    promptOmitted: true,
    resultOmitted: true,
  },
  dynamic_tool: {
    toolName: true,
    viewedImagePath: true,
    input: true,
    output: true,
    outputOmitted: true,
  },
};

/** Their titles and texts say the same as the field, so without it nothing is left to show. */
const saysWhatIsHidden = (item: OrchestrationV2TurnItem) =>
  item.type === "system_notice"
    ? item.networkBlocked !== undefined || item.vmWorktreeKept !== undefined
    : item.type === "secret_request" && item.vmCredential !== undefined;

const shownItems = new WeakMap<OrchestrationV2TurnItem, OrchestrationV2TurnItem | null>();

/**
 * The item as a guest sees it, or null when it isn't the guest's to see. The same item always gives
 * the same object: snapshot compaction relies on shared identity.
 */
export function guestItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem | null {
  const known = shownItems.get(item);
  if (known !== undefined) return known;
  const shown = showItem(item);
  shownItems.set(item, shown);
  return shown;
}

function showItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem | null {
  const own = ITEM_FIELDS[item.type] as (typeof ITEM_FIELDS)[ItemType] | undefined;
  if (own === undefined || own === "hidden" || saysWhatIsHidden(item)) return null;
  const fields = { ...SHARED_FIELDS, ...own } as Readonly<
    Record<string, boolean | ((value: unknown) => unknown) | undefined>
  >;
  let changed = false;
  const shown: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(item)) {
    const field = fields[name];
    if (field === true || (typeof field === "function" && value === undefined)) {
      shown[name] = value;
      continue;
    }
    changed = true;
    if (typeof field === "function") shown[name] = field(value);
  }
  // Every required field has a rule that keeps it.
  return changed ? (shown as unknown as OrchestrationV2TurnItem) : item;
}

/** Positions stay as they are: clients number the rows they show, and cursors name items. */
const guestRows = <Row extends { readonly item: OrchestrationV2TurnItem }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> =>
  rows.flatMap((row) => {
    const item = guestItem(row.item);
    return item === null ? [] : [item === row.item ? row : { ...row, item }];
  });

/** Folders of the owner's computer usually hold their user name. Where one is required, this is it. */
const HIDDEN_FOLDER = ".";

const guestThread = ({
  vmId: _vmId,
  vmWorktreePath: _vmWorktreePath,
  vmAccess: _vmAccess,
  toolOverrides: _toolOverrides,
  ...shown
}: OrchestrationV2AppThread): OrchestrationV2AppThread => ({ ...shown, worktreePath: null });

const guestRun = (run: OrchestrationV2Run): OrchestrationV2Run => {
  const { workspacePreparation, ...shown } = run;
  if (workspacePreparation === undefined) return run;
  if (workspacePreparation.type === "existing_worktree") return shown;
  if (workspacePreparation.type === "root") return run;
  const { repositories: _repositories, ...preparation } = workspacePreparation;
  return { ...shown, workspacePreparation: preparation };
};

const guestSubagent = (subagent: OrchestrationV2Subagent): OrchestrationV2Subagent => {
  if (subagent.workflow?.runHandles === undefined) return subagent;
  const { runHandles: _runHandles, ...workflow } = subagent.workflow;
  return { ...subagent, workflow };
};

const guestProviderSession = (
  session: OrchestrationV2ProviderSession,
): OrchestrationV2ProviderSession => ({
  ...session,
  cwd: HIDDEN_FOLDER,
  lastError: session.lastError === null ? null : withoutMissingFolder(session.lastError),
});

const guestProviderThread = (
  providerThread: OrchestrationV2ProviderThread,
): OrchestrationV2ProviderThread => {
  if (providerThread.nativeMetadata?.cursorStoreCwd === undefined) return providerThread;
  const { cursorStoreCwd: _cursorStoreCwd, ...nativeMetadata } = providerThread.nativeMetadata;
  return { ...providerThread, nativeMetadata };
};

const guestCheckpointScope = (
  scope: OrchestrationV2CheckpointScope,
): OrchestrationV2CheckpointScope => ({
  ...scope,
  cwd: HIDDEN_FOLDER,
  ...(scope.repositoryPath === undefined ? {} : { repositoryPath: HIDDEN_FOLDER }),
});

/**
 * Takes a window that is already cut: whether there are older rows and where they start is decided
 * with every row, and a hidden one only leaves a gap.
 */
export const guestProjection = (
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection => ({
  ...projection,
  thread: guestThread(projection.thread),
  runs: projection.runs.map(guestRun),
  subagents: projection.subagents.map(guestSubagent),
  providerSessions: projection.providerSessions.map(guestProviderSession),
  providerThreads: projection.providerThreads.map(guestProviderThread),
  checkpointScopes: projection.checkpointScopes.map(guestCheckpointScope),
  turnItems: projection.turnItems.flatMap((item) => guestItem(item) ?? []),
  visibleTurnItems: guestRows(projection.visibleTurnItems),
});

/** An older page. One whose every row is hidden still has the cursor to the next. */
export const guestHistoryPage = (
  page: OrchestrationV2ThreadHistoryPage,
): OrchestrationV2ThreadHistoryPage => ({
  ...page,
  items: guestRows(page.items),
  ...(page.subagents === undefined ? {} : { subagents: page.subagents.map(guestSubagent) }),
});

const carriesThread = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { readonly payload: OrchestrationV2AppThread }> =>
  "worktreePath" in event.payload;

/** A live event as a guest sees it, or null when it isn't the guest's to see. */
export function guestEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent | null {
  if (carriesThread(event)) {
    return event.type === "thread.vm-access-updated" ||
      event.type === "thread.tool-overrides-updated"
      ? null
      : { ...event, payload: guestThread(event.payload) };
  }
  switch (event.type) {
    case "turn-item.updated": {
      const payload = guestItem(event.payload);
      return payload === null ? null : { ...event, payload };
    }
    case "run.created":
    case "run.updated":
      return { ...event, payload: guestRun(event.payload) };
    case "subagent.updated":
      return { ...event, payload: guestSubagent(event.payload) };
    case "provider-session.attached":
    case "provider-session.updated":
      return { ...event, payload: guestProviderSession(event.payload) };
    case "provider-thread.updated":
      return { ...event, payload: guestProviderThread(event.payload) };
    case "checkpoint-scope.created":
      return { ...event, payload: guestCheckpointScope(event.payload) };
    default:
      return event;
  }
}
