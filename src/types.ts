import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ContextEditEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

declare const ACTIVE_CONTEXT_BRAND: unique symbol;

/**
 * Active session entry after compaction slicing and `context_edit` resolution.
 * Produced exclusively by `sliceActiveBranchAfterCompaction`.
 */
export type ActiveContextEntry = Exclude<SessionEntry, ContextEditEntry> & {
  readonly [ACTIVE_CONTEXT_BRAND]: true;
};

export const HANDOFF_ENTRY_TYPE = "pi-model-handoff:record";
export const STATUS_KEY = "pi-model-handoff";
export const WIDGET_KEY = "pi-model-handoff:banner";
export const TOOL_NAME_HISTORY_READ = "thread_history_read";

export const BYTES_PER_TOKEN = 4;
export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
export const MIN_HANDOFF_TOKEN_CAP = 1_024;
export const MAX_HANDOFF_TOKEN_CAP = 64_000;
export const HANDOFF_BYTE_CAP = MAX_HANDOFF_TOKEN_CAP * BYTES_PER_TOKEN;
export const SYSTEM_OVERHEAD_RESERVE_TOKENS = 2_000;
export const MAX_LISTED_OMITTED_ITEMS = 20;
export const MIN_DELTA_BUDGET_BYTES = 512;
export const THREAD_READ_RESULT_MAX_BYTES = 30_000;

export const HANDOFF_STRATEGIES = [
  "full_thread_summary",
  "delta_since_target_last_seen",
] as const;

export type HandoffStrategy = (typeof HANDOFF_STRATEGIES)[number];

export function isHandoffStrategy(value: unknown): value is HandoffStrategy {
  return (
    typeof value === "string" &&
    (HANDOFF_STRATEGIES as readonly string[]).includes(value)
  );
}

export const THREAD_HISTORY_VIEWS = ["messages", "activity"] as const;
export type ThreadHistoryView = (typeof THREAD_HISTORY_VIEWS)[number];
export const DEFAULT_THREAD_HISTORY_VIEW: ThreadHistoryView =
  THREAD_HISTORY_VIEWS[0];

export const THREAD_HISTORY_READ_LIMITS = {
  limit: {
    min: 1,
    max: 50,
    default: 10,
  },
  maxCharsPerItem: {
    min: 200,
    max: 20_000,
    default: 4_000,
  },
} as const;

export const HistoryReadParamsSchema = Type.Object({
  entryId: Type.Optional(
    Type.String({
      description:
        "Inspect a specific session entry by id (ignores view and pagination cursors).",
    }),
  ),
  textOffset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "Character offset when paging through a long entry selected by entryId.",
    }),
  ),
  view: Type.Optional(
    Type.Union(
      [
        Type.Literal(THREAD_HISTORY_VIEWS[0]),
        Type.Literal(THREAD_HISTORY_VIEWS[1]),
      ],
      {
        description: `History filter: "${THREAD_HISTORY_VIEWS[0]}" (default) for user/assistant/summary messages, or "${THREAD_HISTORY_VIEWS[1]}" to include tool/bash executions.`,
      },
    ),
  ),
  beforePosition: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: "Return entries strictly before this 0-based timeline position.",
    }),
  ),
  afterPosition: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: "Return entries strictly after this 0-based timeline position.",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: THREAD_HISTORY_READ_LIMITS.limit.min,
      maximum: THREAD_HISTORY_READ_LIMITS.limit.max,
      description: `Maximum items to return per page (${THREAD_HISTORY_READ_LIMITS.limit.min}-${THREAD_HISTORY_READ_LIMITS.limit.max}, default ${THREAD_HISTORY_READ_LIMITS.limit.default}).`,
    }),
  ),
  maxCharsPerItem: Type.Optional(
    Type.Integer({
      minimum: THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.min,
      maximum: THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.max,
      description: `Maximum characters per returned item (${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.min}-${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.max}, default ${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default}).`,
    }),
  ),
});

export type LaneKey = string;

export type HistoricalItemRole = "user" | "assistant";

export type HistoricalItemKind =
  | "user_message"
  | "assistant_message"
  | "command_execution"
  | "file_change"
  | "error"
  | "compaction_summary"
  | "branch_summary";

export interface HistoricalItem {
  entryId: string;
  runOrdinal: number;
  position: number;
  role: HistoricalItemRole;
  kind: HistoricalItemKind;
  title?: string;
  text: string;
  timestamp: number;
}

export interface ConversationRun {
  ordinal: number;
  userEntryId: string;
  startIndex: number;
  endIndex: number;
  ownerLane: LaneKey | null;
  delivered: boolean;
  hasError: boolean;
  entries: ActiveContextEntry[];
  lastUsageInputTokens?: number;
}

export interface FrozenHandoffRecord {
  version: 1;
  targetLane: LaneKey;
  fromLane: LaneKey | null;
  anchorUserEntryId: string;
  strategy: HandoffStrategy;
  fallbackReset: boolean;
  coveredRunFrom: number;
  coveredRunTo: number;
  sourceEntryFrom: string | null;
  sourceEntryTo: string | null;
  includedCount: number;
  omittedCount: number;
  omittedEntryIds: string[];
  estimatedTokens: number;
  byteLength: number;
  renderedText: string;
  modelContextWindow?: number;
  projectedContextTokens?: number;
  remainingContextTokens?: number;
  createdAt: number;
}

export interface BudgetInput {
  tokenCap: number;
  modelContextWindow?: number;
  nativeTokens: number;
  currentUserText: string;
  currentImageCount?: number;
  currentOtherAttachmentCount?: number;
}

export interface BudgetResult {
  budgetBytes: number;
  windowTokens: number;
  workReserveTokens: number;
  nativeTokens: number;
  currentTokens: number;
}

export interface SelectAndRenderHandoffInput {
  items: HistoricalItem[];
  strategy: HandoffStrategy;
  targetLane: LaneKey;
  fromLane: LaneKey | null;
  coveredRunFrom: number;
  coveredRunTo: number;
  budgetBytes: number;
  fallbackReset?: boolean;
}

export interface SelectionResult {
  selected: HistoricalItem[];
  omittedEntryIds: string[];
  omittedCount: number;
  listedOmittedIds: string[];
  renderedText: string;
  estimatedTokens: number;
  byteLength: number;
}

export interface ProjectMessagesInput {
  eventMessages: AgentMessage[];
  branch: SessionEntry[];
  targetLane: LaneKey;
  modelContextWindow?: number;
  tokenCap: number;
  extraRecords?: ReadonlyMap<string, FrozenHandoffRecord>;
  bypass?: boolean;
}

export interface ProjectionResult {
  messages: AgentMessage[];
  modified: boolean;
  activeLane: LaneKey;
  newRecord: FrozenHandoffRecord | null;
  appliedRecords: FrozenHandoffRecord[];
  keptNativeRuns: number;
  totalRuns: number;
  projectedContextTokens: number;
  contextWindow: number | null;
  remainingContextTokens: number | null;
  fallbackResetNoRecord?: boolean;
}

export interface HandoffPreviewInput {
  branch: SessionEntry[];
  targetLane: LaneKey;
  modelContextWindow?: number;
  tokenCap: number;
  extraRecords?: ReadonlyMap<string, FrozenHandoffRecord>;
  bypass?: boolean;
}

export interface HandoffPreview {
  targetLane: LaneKey;
  fromLane: LaneKey | null;
  willHandoff: boolean;
  strategy: HandoffStrategy | null;
  estimatedHandoffTokens: number;
  projectedContextTokens: number;
  contextWindow: number | null;
  remainingContextTokens: number | null;
  coveredRunFrom: number | null;
  coveredRunTo: number | null;
  fallbackReset: boolean;
  keptNativeRuns: number;
  totalRuns: number;
}

export type ThreadHistoryReadParams = Static<typeof HistoryReadParamsSchema>;

export interface ThreadHistoryReadItem {
  position: number;
  entryId: string;
  runOrdinal: number;
  type: string;
  role: string;
  title?: string;
  text: string;
  textTruncated: boolean;
  nextTextOffset: number | null;
  timestamp: number;
}

export interface ThreadHistoryReadResult {
  totalItems: number;
  items: ThreadHistoryReadItem[];
  nextPosition: number | null;
  earlierPosition: number | null;
  hasMore: boolean;
  byteLength: number;
}
