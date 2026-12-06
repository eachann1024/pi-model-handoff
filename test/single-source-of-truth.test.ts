import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
  computeHandoffBudget,
  selectAndRenderHandoff,
} from "../src/handoff-budget.ts";
import { readBranchHistory } from "../src/history-read-tool.ts";
import {
  BYTES_PER_TOKEN,
  DEFAULT_THREAD_HISTORY_VIEW,
  HANDOFF_BYTE_CAP,
  HANDOFF_STRATEGIES,
  HistoryReadParamsSchema,
  isHandoffStrategy,
  MAX_HANDOFF_TOKEN_CAP,
  THREAD_HISTORY_READ_LIMITS,
  THREAD_HISTORY_VIEWS,
  type HistoricalItem,
  type ThreadHistoryReadParams,
} from "../src/types.ts";

function makeUserEntry(index: number, text: string): SessionMessageEntry {
  const timestamp = 1_700_000_000_000 + index * 1_000;
  return {
    type: "message",
    id: `u${index}`,
    parentId: index > 1 ? `u${index - 1}` : null,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "user",
      content: text,
      timestamp,
    },
  };
}

describe("single source of truth for caps, schemas, defaults, and enums", () => {
  it("derives HANDOFF_BYTE_CAP from MAX_HANDOFF_TOKEN_CAP and honors budgets above 64 KB", () => {
    assert.equal(HANDOFF_BYTE_CAP, MAX_HANDOFF_TOKEN_CAP * BYTES_PER_TOKEN);

    const budget = computeHandoffBudget({
      tokenCap: MAX_HANDOFF_TOKEN_CAP,
      modelContextWindow: 1_000_000,
      nativeTokens: 0,
      currentUserText: "hi",
    });
    assert.equal(budget.budgetBytes, HANDOFF_BYTE_CAP);

    const items: HistoricalItem[] = Array.from({ length: 10 }, (_, idx) => ({
      entryId: `e${idx}`,
      runOrdinal: idx + 1,
      position: idx,
      role: idx % 2 === 0 ? "user" : "assistant",
      kind: idx % 2 === 0 ? "user_message" : "assistant_message",
      text: "A".repeat(12_000),
      timestamp: 1_700_000_000_000 + idx * 1_000,
    }));

    const rendered = selectAndRenderHandoff({
      items,
      strategy: "full_thread_summary",
      targetLane: "anthropic/claude-b",
      fromLane: "openai/gpt-a",
      coveredRunFrom: 1,
      coveredRunTo: 10,
      budgetBytes: budget.budgetBytes,
    });

    assert.ok(
      rendered.byteLength > 64_000,
      `expected rendered handoff > 64000 bytes, got ${rendered.byteLength}`,
    );
    assert.ok(rendered.byteLength <= HANDOFF_BYTE_CAP);
    assert.equal(rendered.omittedCount, 0);
  });

  it("keeps HistoryReadParamsSchema bounds and readBranchHistory clamping in sync", () => {
    const serialized = JSON.parse(JSON.stringify(HistoryReadParamsSchema)) as {
      properties: {
        limit: { minimum: number; maximum: number; description: string };
        maxCharsPerItem: {
          minimum: number;
          maximum: number;
          description: string;
        };
        view: { anyOf: Array<{ const: string }> };
      };
    };
    const {
      limit: limitSchema,
      maxCharsPerItem: maxCharsSchema,
      view: viewSchema,
    } = serialized.properties;

    assert.equal(limitSchema.minimum, THREAD_HISTORY_READ_LIMITS.limit.min);
    assert.equal(limitSchema.maximum, THREAD_HISTORY_READ_LIMITS.limit.max);
    assert.match(
      limitSchema.description,
      new RegExp(
        `${THREAD_HISTORY_READ_LIMITS.limit.min}-${THREAD_HISTORY_READ_LIMITS.limit.max}, default ${THREAD_HISTORY_READ_LIMITS.limit.default}`,
      ),
    );

    assert.equal(
      maxCharsSchema.minimum,
      THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.min,
    );
    assert.equal(
      maxCharsSchema.maximum,
      THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.max,
    );
    assert.match(
      maxCharsSchema.description,
      new RegExp(
        `${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.min}-${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.max}, default ${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default}`,
      ),
    );

    const schemaViews = viewSchema.anyOf.map((member) => member.const);
    assert.deepEqual(schemaViews, [...THREAD_HISTORY_VIEWS]);
    assert.equal(DEFAULT_THREAD_HISTORY_VIEW, THREAD_HISTORY_VIEWS[0]);

    const branch = Array.from({ length: 60 }, (_, idx) =>
      makeUserEntry(idx + 1, "x".repeat(300)),
    );

    assert.equal(
      readBranchHistory(branch).items.length,
      THREAD_HISTORY_READ_LIMITS.limit.default,
    );
    assert.equal(
      readBranchHistory(branch, { limit: 0 }).items.length,
      THREAD_HISTORY_READ_LIMITS.limit.min,
    );
    assert.equal(
      readBranchHistory(branch, { limit: 999 }).items.length,
      THREAD_HISTORY_READ_LIMITS.limit.max,
    );

    const longBranch = [makeUserEntry(1, "y".repeat(25_000))];
    assert.equal(
      readBranchHistory(longBranch, { entryId: "u1" }).items[0].text.length,
      THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default,
    );
    assert.equal(
      readBranchHistory(longBranch, { entryId: "u1", maxCharsPerItem: 10 })
        .items[0].text.length,
      THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.min,
    );
    assert.equal(
      readBranchHistory(longBranch, { entryId: "u1", maxCharsPerItem: 99_999 })
        .items[0].text.length,
      THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.max,
    );
  });

  it("references THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default in handoff capsule hints", () => {
    const expectedHint = `maxCharsPerItem: ${THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default}`;
    const rendered = selectAndRenderHandoff({
      items: [
        {
          entryId: "e1",
          runOrdinal: 1,
          position: 0,
          role: "user",
          kind: "user_message",
          text: "Z".repeat(2_000),
          timestamp: 1_700_000_000_000,
        },
      ],
      strategy: "full_thread_summary",
      targetLane: "anthropic/claude-b",
      fromLane: "openai/gpt-a",
      coveredRunFrom: 1,
      coveredRunTo: 1,
      budgetBytes: 800,
    });

    const matches = rendered.renderedText.match(new RegExp(expectedHint, "g"));
    assert.equal(matches?.length, 2);
  });

  it("validates HandoffStrategy values from HANDOFF_STRATEGIES", () => {
    for (const strategy of HANDOFF_STRATEGIES) {
      assert.equal(isHandoffStrategy(strategy), true);
    }
    assert.equal(isHandoffStrategy("unknown_strategy"), false);
    assert.equal(isHandoffStrategy(null), false);
    assert.equal(isHandoffStrategy(undefined), false);
    assert.equal(isHandoffStrategy(42), false);
  });

  it("derives ThreadHistoryReadParams directly from HistoryReadParamsSchema at compile time", () => {
    const valid: ThreadHistoryReadParams = {
      view: DEFAULT_THREAD_HISTORY_VIEW,
      limit: THREAD_HISTORY_READ_LIMITS.limit.default,
      maxCharsPerItem: THREAD_HISTORY_READ_LIMITS.maxCharsPerItem.default,
    };
    assert.equal(valid.view, "messages");

    const _checkInvalidParams = (): void => {
      // @ts-expect-error view must come from THREAD_HISTORY_VIEWS in HistoryReadParamsSchema
      const _badView: ThreadHistoryReadParams = { view: "invalid_view" };
      // @ts-expect-error limit must be a number per HistoryReadParamsSchema
      const _badLimit: ThreadHistoryReadParams = { limit: "10" };
      void _badView;
      void _badLimit;
    };
    assert.equal(typeof _checkInvalidParams, "function");
  });
});
