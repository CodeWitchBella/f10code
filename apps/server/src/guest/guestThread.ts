// What a guest gets of the thread shared with it. Every path (snapshot, live events, history, one
// item) goes through here, so nothing the owner kept to themselves shows on one of them only.
import {
  missingWorkspacePath,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderSessionDetached,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

type ItemType = OrchestrationV2TurnItem["type"];
type ItemOf<Type extends ItemType> = Extract<OrchestrationV2TurnItem, { readonly type: Type }>;
type SharedField = keyof OrchestrationV2TurnItem;

/**
 * What a guest sees of a record: `true` shows a field, a function shows a part of it. Only a field
 * that may be absent can be left out. Every field is named, so a new one doesn't compile until
 * someone decides, and one this server doesn't know stays hidden.
 */
type Fields<Of> = {
  readonly [Key in keyof Of]-?:
    | true
    | ((value: Exclude<Of[Key], undefined>) => Of[Key])
    | ({} extends Pick<Of, Key> ? false : never);
};

/** The record itself when all of it shows. */
function shownFields<Of extends object>(record: Of, fields: Fields<Of>): Of {
  const rules = fields as Readonly<
    Record<string, boolean | ((value: unknown) => unknown) | undefined>
  >;
  let changed = false;
  const shown: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record)) {
    const rule = rules[name];
    const next = typeof rule === "function" && value !== undefined ? rule(value) : value;
    if (rule === undefined || rule === false || (next === undefined && value !== undefined)) {
      changed = true;
      continue;
    }
    changed ||= next !== value;
    shown[name] = next;
  }
  // Every required field has a rule that keeps it.
  return changed ? (shown as Of) : record;
}

const only =
  <Of extends object>(fields: Fields<Of>) =>
  (record: Of): Of =>
    shownFields(record, fields);

const each =
  <Of>(show: (record: Of) => Of) =>
  (records: ReadonlyArray<Of>): ReadonlyArray<Of> =>
    records.map(show);

const none = (): ReadonlyArray<never> => [];
const nothing = (): null => null;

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
 * Hosts, credentials and limits of the owner's, other threads and the text of file changes are not
 * part of the conversation.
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
    threads: false,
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
    answeredBy: false,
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
    // The path is the owner's; that there is more output stays shown.
    savedOutputPath: nothing,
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
  run_interrupt_request: { message: true, unresponsiveAt: true, stoppedBy: false },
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
    vmFreshStart: true,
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
    viewedImageDimensions: true,
    input: true,
    output: true,
    outputOmitted: true,
    outputExpired: true,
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
  return shownFields(item, { ...SHARED_FIELDS, ...own } as Fields<OrchestrationV2TurnItem>);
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

/** How the owner keeps their thread, where it came from and what it may reach are not shown. */
const guestThread = only<OrchestrationV2AppThread>({
  id: true,
  createdBy: true,
  creationSource: true,
  projectId: true,
  title: true,
  providerInstanceId: true,
  modelSelection: true,
  runtimeMode: true,
  interactionMode: true,
  branch: nothing,
  worktreePath: nothing,
  linkedPullRequest: false,
  pullRequests: false,
  branchPullRequest: false,
  issues: false,
  activeProviderThreadId: true,
  historyOrigin: false,
  linkOrigin: false,
  delegatedFrom: false,
  launchedFrom: false,
  workflowRun: false,
  handoff: false,
  movedSubagentBranches: false,
  lineage: true,
  forkedFrom: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  settledOverride: nothing,
  settledAt: nothing,
  unsettledAt: false,
  snoozedUntil: false,
  snoozedAt: false,
  lastSnoozeWakeAt: false,
  limitRecovery: false,
  // The guest's own: their view of the share is made from it.
  guestShare: true,
  pinnedAt: false,
  autoSettleDisabledAt: false,
  pinOrderKey: false,
  activeOrderKey: false,
  activeOrderAt: false,
  tags: false,
  group: false,
  toolOverrides: false,
  isolation: true,
  vmId: false,
  vmWorktreePath: false,
  vmAccess: false,
  lastVisitedAt: nothing,
  opens: false,
  titleRegeneration: false,
  lastTitleRegeneration: false,
  titleRenamed: false,
  rollbackRequestId: false,
  rollbackFailure: false,
  rollbackUnrestored: false,
  deletedAt: true,
});

const guestRun = only<OrchestrationV2Run>({
  id: true,
  threadId: true,
  ordinal: true,
  providerInstanceId: true,
  modelSelection: true,
  providerThreadId: true,
  userMessageId: true,
  rootNodeId: true,
  activeAttemptId: true,
  status: true,
  queuePosition: true,
  queueHeld: true,
  explicitQueue: true,
  steerWhenReadyRunId: true,
  requestedAt: true,
  startedAt: true,
  completedAt: true,
  checkpointId: true,
  contextHandoffId: true,
  restartContinuationOfRunId: true,
  manualContinuationOfRunId: true,
  usageLimitContinuationOfRunId: true,
  delegatedTaskId: true,
  workStartedAt: true,
  restartCancelledBackgroundWork: false,
  sourcePlanRef: true,
  delegatedCompletion: false,
  workspacePreparation: false,
  freshContext: true,
  outputSchema: false,
  output: false,
});

const guestAttempt = only<OrchestrationV2RunAttempt>({
  id: true,
  nativeThreadId: false,
  runId: true,
  attemptOrdinal: true,
  rootNodeId: true,
  providerInstanceId: true,
  providerThreadId: true,
  providerTurnId: true,
  reason: true,
  status: true,
  startedAt: true,
  completedAt: true,
  startedModes: false,
});

const guestNode = only<OrchestrationV2ExecutionNode>({
  id: true,
  threadId: true,
  runId: true,
  parentNodeId: true,
  rootNodeId: true,
  kind: true,
  status: true,
  countsForRun: true,
  providerThreadId: true,
  providerTurnId: true,
  nativeItemRef: true,
  runtimeRequestId: true,
  checkpointScopeId: true,
  startedAt: true,
  completedAt: true,
});

const guestSubagent = only<OrchestrationV2Subagent>({
  id: true,
  threadId: true,
  runId: true,
  parentNodeId: true,
  origin: true,
  createdBy: true,
  driver: true,
  providerInstanceId: true,
  providerThreadId: true,
  childThreadId: true,
  remoteChild: true,
  nativeTaskRef: true,
  prompt: true,
  title: true,
  model: true,
  modelSelection: true,
  executedModel: true,
  completionWake: true,
  completionDelivery: false,
  cancelledRunId: true,
  status: true,
  parked: true,
  progress: true,
  workflow: only<OrchestrationV2SubagentWorkflow>({
    name: true,
    // Paths on the owner's computer.
    runHandles: false,
    phases: true,
    agents: true,
    totalTokens: true,
    toolCalls: true,
    durationMs: true,
  }),
  result: true,
  // Only the parent's agent can use it.
  resultFiles: false,
  remoteResultRunId: false,
  startedAt: true,
  completedAt: true,
  updatedAt: true,
  promptOmitted: true,
  resultOmitted: true,
});

const guestProviderSession = only<OrchestrationV2ProviderSession>({
  id: true,
  driver: true,
  providerInstanceId: true,
  status: true,
  cwd: () => HIDDEN_FOLDER,
  model: true,
  capabilities: true,
  extensionStatuses: none,
  startupPhase: true,
  startupPhaseThreadId: true,
  createdAt: true,
  updatedAt: true,
  lastError: (error) => (error === null ? null : withoutMissingFolder(error)),
});

const guestProviderSessionDetached = only<OrchestrationV2ProviderSessionDetached>({
  providerSessionId: true,
  detachedAt: true,
  reason: false,
});

const guestProviderThread = only<OrchestrationV2ProviderThread>({
  id: true,
  driver: true,
  providerInstanceId: true,
  providerSessionId: true,
  appThreadId: true,
  ownerNodeId: true,
  nativeThreadRef: true,
  nativeConversationHeadRef: true,
  status: true,
  firstRunOrdinal: true,
  lastRunOrdinal: true,
  handoffIds: true,
  forkedFrom: true,
  // Tells whether the thread still works after its last turn.
  pendingBackgroundTasks: true,
  contextUsage: nothing,
  nativeMetadata: nothing,
  goal: nothing,
  createdAt: true,
  updatedAt: true,
});

const guestProviderTurn = only<OrchestrationV2ProviderTurn>({
  id: true,
  providerThreadId: true,
  nodeId: true,
  runAttemptId: true,
  nativeTurnRef: true,
  nativeThreadRef: false,
  ordinal: true,
  status: true,
  startedAt: true,
  completedAt: true,
  tokenUsage: false,
  turnTokenUsage: false,
  model: true,
  promptDropped: true,
});

const guestRuntimeRequest = only<OrchestrationV2RuntimeRequest>({
  id: true,
  nodeId: true,
  providerTurnId: true,
  nativeRequestRef: true,
  kind: true,
  status: true,
  responseCapability: true,
  createdAt: true,
  resolvedAt: true,
  decision: true,
  feedback: false,
  answers: true,
});

const guestMessage = only<OrchestrationV2ConversationMessage>({
  notification: true,
  createdBy: true,
  creationSource: true,
  scheduledTaskId: true,
  followsThreadSelection: false,
  senderThreadId: true,
  askingProviderThreadId: true,
  linkedSender: true,
  idleCompaction: true,
  workflowScript: true,
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  role: true,
  text: true,
  context: true,
  attachments: true,
  mediaSizes: true,
  streaming: true,
  createdAt: true,
  updatedAt: true,
  delegatedCompletion: false,
});

type PlanOf<Kind> = Extract<OrchestrationV2PlanArtifact, { readonly kind: Kind }>;
const PLAN_FIELDS = {
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  status: true,
  detailInTurnItem: true,
  kind: true,
} as const;
const guestProposedPlan = only<PlanOf<"proposed_plan">>({ ...PLAN_FIELDS, markdown: true });
const guestTodoList = only<PlanOf<"todo_list">>({
  ...PLAN_FIELDS,
  steps: true,
  explanation: true,
  reportedByRunId: true,
});
const guestPlan = (plan: OrchestrationV2PlanArtifact): OrchestrationV2PlanArtifact =>
  plan.kind === "proposed_plan" ? guestProposedPlan(plan) : guestTodoList(plan);

/**
 * Takes a window that is already cut: whether there are older rows and where they start is decided
 * with every row, and a hidden one only leaves a gap. Checkpoints and handoffs are the owner's to
 * act on; what the timeline says about them is in its items.
 */
export const guestProjection = only<OrchestrationV2ThreadProjection>({
  thread: guestThread,
  runs: each(guestRun),
  attempts: each(guestAttempt),
  nodes: each(guestNode),
  subagents: each(guestSubagent),
  providerSessions: each(guestProviderSession),
  providerThreads: each(guestProviderThread),
  providerTurns: each(guestProviderTurn),
  runtimeRequests: each(guestRuntimeRequest),
  messages: each(guestMessage),
  plans: each(guestPlan),
  turnItems: (items) => items.flatMap((item) => guestItem(item) ?? []),
  checkpointScopes: none,
  checkpoints: none,
  contextHandoffs: none,
  contextTransfers: none,
  visibleTurnItems: guestRows,
  updatedAt: true,
});

/** An older page. One whose every row is hidden still has the cursor to the next. */
export const guestHistoryPage = only<OrchestrationV2ThreadHistoryPage>({
  snapshotSequence: true,
  items: guestRows,
  nextCursor: true,
  hasMoreHistory: true,
  subagents: each(guestSubagent),
  messages: each(guestMessage),
  deferredTurn: true,
  detached: true,
  hasEarlierUserMessage: true,
  idTable: true,
});

type EventType = OrchestrationV2DomainEvent["type"];
type PayloadOf<Type, Event = OrchestrationV2DomainEvent> = Event extends {
  readonly type: infer Types;
  readonly payload: infer Payload;
}
  ? Type extends Types
    ? Payload
    : never
  : never;

/** What a guest sees of each live event, or null for one that shows only what is hidden. */
const EVENTS: {
  readonly [Type in EventType]: ((payload: PayloadOf<Type>) => PayloadOf<Type> | null) | "hidden";
} = {
  "thread.created": guestThread,
  "thread.archived": guestThread,
  "thread.unarchived": guestThread,
  "thread.deleted": guestThread,
  "thread.settled": "hidden",
  "thread.unsettled": "hidden",
  "thread.snoozed": "hidden",
  "thread.unsnoozed": "hidden",
  "thread.pinned": "hidden",
  "thread.auto-settle-set": "hidden",
  "thread.unpinned": "hidden",
  "thread.pin-reordered": "hidden",
  "thread.active-reordered": "hidden",
  "thread.tags-updated": "hidden",
  "thread.tool-overrides-updated": "hidden",
  "thread.vm-access-updated": "hidden",
  "thread.visited": "hidden",
  "thread.marked-unread": "hidden",
  "thread.metadata-updated": guestThread,
  "thread.pull-request-synced": "hidden",
  "thread.issue-synced": "hidden",
  "thread.runtime-mode-updated": guestThread,
  "thread.interaction-mode-updated": guestThread,
  "thread.model-selection-updated": guestThread,
  "thread.provider-switched": guestThread,
  "thread.guest-share-updated": guestThread,
  "thread.pull-request-link-updated": "hidden",
  "thread.visit-recorded": "hidden",
  "run.created": guestRun,
  "run.updated": guestRun,
  "run.background-work-cancelled": "hidden",
  "run.output-submitted": "hidden",
  "run-attempt.created": guestAttempt,
  "run-attempt.updated": guestAttempt,
  "node.updated": guestNode,
  "subagent.updated": guestSubagent,
  "provider-session.attached": guestProviderSession,
  "provider-session.updated": guestProviderSession,
  "provider-session.detached": guestProviderSessionDetached,
  "provider-thread.updated": guestProviderThread,
  "provider-turn.updated": guestProviderTurn,
  "runtime-request.updated": guestRuntimeRequest,
  "message.updated": guestMessage,
  "turn-item.updated": guestItem,
  "plan.updated": guestPlan,
  "checkpoint-scope.created": "hidden",
  "checkpoint.captured": "hidden",
  "checkpoint.rollback-requested": "hidden",
  "context-handoff.updated": "hidden",
  "context-transfer.created": "hidden",
  "context-transfer.updated": "hidden",
};

const EVENT_FIELDS: Fields<Omit<OrchestrationV2DomainEvent, "type" | "payload">> = {
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  driver: true,
  providerInstanceId: true,
  rawEventId: false,
  cleanup: true,
  occurredAt: true,
};

/** A live event as a guest sees it, or null when it isn't the guest's to see. */
export function guestEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent | null {
  const show = EVENTS[event.type] as
    | ((payload: OrchestrationV2DomainEvent["payload"]) => typeof payload | null)
    | "hidden"
    | undefined;
  if (show === undefined || show === "hidden") return null;
  const payload = show(event.payload);
  if (payload === null) return null;
  return shownFields(event, {
    ...EVENT_FIELDS,
    type: true,
    payload: () => payload,
  } as Fields<OrchestrationV2DomainEvent>);
}
