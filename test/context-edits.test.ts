import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  CompactionEntry,
  ContextEditEntry,
  CustomEntry,
  CustomMessageEntry,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { extractHistoricalItems } from "../src/handoff-budget.ts";
import {
  collectFrozenRecords,
  previewHandoffForLane,
  projectMessagesForLane,
  segmentBranchIntoRuns,
  sliceActiveBranchAfterCompaction,
} from "../src/lane-projection.ts";
import { HANDOFF_ENTRY_TYPE, type FrozenHandoffRecord } from "../src/types.ts";

let seq = 1;
const nextTimestamp = (): string =>
  new Date(1_700_000_000_000 + seq++ * 1_000).toISOString();

function userEntry(
  id: string,
  parentId: string | null,
  content: UserMessage["content"],
  timestamp = 1_700_000_000_000 + seq++ * 1_000,
): SessionMessageEntry {
  const message: UserMessage = {
    role: "user",
    content,
    timestamp,
  };
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message,
  };
}

function assistantEntry(
  id: string,
  parentId: string | null,
  provider: string,
  model: string,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): SessionMessageEntry {
  const timestamp = 1_700_000_000_000 + seq++ * 1_000;
  const message: AssistantMessage = {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider,
    model,
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message,
  };
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
): SessionMessageEntry {
  const timestamp = 1_700_000_000_000 + seq++ * 1_000;
  const message: ToolResultMessage = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp,
  };
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message,
  };
}

function customMessageEntry(
  id: string,
  parentId: string | null,
  customType: string,
  content: CustomMessageEntry["content"],
): CustomMessageEntry {
  return {
    type: "custom_message",
    id,
    parentId,
    timestamp: nextTimestamp(),
    customType,
    content,
    display: true,
  };
}

function contextEditEntry(
  id: string,
  parentId: string | null,
  targetId: string,
  replacement: ContextEditEntry["replacement"],
): ContextEditEntry {
  return {
    type: "context_edit",
    id,
    parentId,
    timestamp: nextTimestamp(),
    targetId,
    replacement,
  };
}

describe("context_edit resolution at the active-branch boundary", () => {
  it("omits deleted user messages from runs and handoff capsules", () => {
    const u1 = userEntry("u1", null, "SECRET_DELETED_PROMPT");
    const a1 = assistantEntry("a1", "u1", "openai", "gpt-a", [
      { type: "text", text: "Visible prior answer" },
    ]);
    const delU1 = contextEditEntry("e1", "a1", "u1", null);
    const u2 = userEntry("u2", "e1", "Continue on another model");

    const branch: SessionEntry[] = [u1, a1, delU1, u2];
    const active = sliceActiveBranchAfterCompaction(branch);
    const runs = segmentBranchIntoRuns(active, "anthropic/claude-b");

    assert.equal(runs.length, 1);
    assert.equal(runs[0].userEntryId, "u2");

    const eventMessages: AgentMessage[] = [a1.message, u2.message];
    const projection = projectMessagesForLane({
      eventMessages,
      branch,
      targetLane: "anthropic/claude-b",
      modelContextWindow: 128_000,
      tokenCap: 16_000,
    });

    assert.equal(projection.totalRuns, 1);
    assert.ok(projection.newRecord, "expected handoff record from pre-run assistant");
    assert.doesNotMatch(projection.newRecord.renderedText, /SECRET_DELETED_PROMPT/);
    assert.match(projection.newRecord.renderedText, /Visible prior answer/);
  });

  it("omits deleted assistant and toolResult entries from handoff capsules", () => {
    const u1 = userEntry("u1", null, "Run diagnostics");
    const a1 = assistantEntry(
      "a1",
      "u1",
      "openai",
      "gpt-a",
      [
        { type: "text", text: "DELETED_ASSISTANT_LEAK" },
        {
          type: "toolCall",
          id: "call-1",
          name: "bash",
          arguments: { command: "echo secret" },
        },
      ],
      "toolUse",
    );
    const tr1 = toolResultEntry("tr1", "a1", "call-1", "bash", "DELETED_TOOL_SECRET");
    const a2 = assistantEntry("a2", "tr1", "openai", "gpt-a", [
      { type: "text", text: "Safe final answer" },
    ]);
    const delA1 = contextEditEntry("e1", "a2", "a1", null);
    const delTr1 = contextEditEntry("e2", "e1", "tr1", null);
    const u2 = userEntry("u2", "e2", "Next step");

    const branch: SessionEntry[] = [u1, a1, tr1, a2, delA1, delTr1, u2];
    const eventMessages: AgentMessage[] = [u1.message, a2.message, u2.message];

    const projection = projectMessagesForLane({
      eventMessages,
      branch,
      targetLane: "anthropic/claude-b",
      modelContextWindow: 128_000,
      tokenCap: 16_000,
    });

    assert.ok(projection.newRecord);
    assert.doesNotMatch(projection.newRecord.renderedText, /DELETED_ASSISTANT_LEAK/);
    assert.doesNotMatch(projection.newRecord.renderedText, /DELETED_TOOL_SECRET/);
    assert.match(projection.newRecord.renderedText, /Safe final answer/);
  });

  it("uses replacement content for edited user, assistant, and toolResult entries without mutating inputs", () => {
    const u1 = userEntry("u1", null, "RAW_API_KEY=sk-old-secret");
    const a1 = assistantEntry(
      "a1",
      "u1",
      "openai",
      "gpt-a",
      [
        { type: "text", text: "STALE_ASSISTANT_BODY" },
        {
          type: "toolCall",
          id: "call-2",
          name: "bash",
          arguments: { command: "cat .env" },
        },
      ],
      "toolUse",
    );
    const tr1 = toolResultEntry("tr1", "a1", "call-2", "bash", "RAW_ENV_TOKEN");
    const a2 = assistantEntry("a2", "tr1", "openai", "gpt-a", [
      { type: "text", text: "OLD_SUMMARY_TEXT" },
    ]);
    const editU1 = contextEditEntry("e1", "a2", "u1", {
      content: "REDACTED_USER_PROMPT",
    });
    // String replacement on toolResult and assistant matches Pi's projectContextEntry normalization.
    const editTr1 = contextEditEntry("e2", "e1", "tr1", {
      content: "REDACTED_TOOL_OUTPUT",
    });
    const editA2 = contextEditEntry("e3", "e2", "a2", {
      content: "REDACTED_ASSISTANT_SUMMARY",
    });
    const u2 = userEntry("u2", "e3", "Switch to claude");

    const branch: SessionEntry[] = [u1, a1, tr1, a2, editU1, editTr1, editA2, u2];
    const eventMessages: AgentMessage[] = [
      { ...u1.message, content: "REDACTED_USER_PROMPT" } as UserMessage,
      a1.message,
      {
        ...tr1.message,
        content: [{ type: "text", text: "REDACTED_TOOL_OUTPUT" }],
      } as ToolResultMessage,
      {
        ...a2.message,
        content: [{ type: "text", text: "REDACTED_ASSISTANT_SUMMARY" }],
      } as AssistantMessage,
      u2.message,
    ];

    const projection = projectMessagesForLane({
      eventMessages,
      branch,
      targetLane: "anthropic/claude-b",
      modelContextWindow: 128_000,
      tokenCap: 16_000,
    });

    assert.ok(projection.newRecord);
    const text = projection.newRecord.renderedText;
    assert.doesNotMatch(text, /RAW_API_KEY/);
    assert.doesNotMatch(text, /RAW_ENV_TOKEN/);
    assert.doesNotMatch(text, /OLD_SUMMARY_TEXT/);
    assert.match(text, /REDACTED_USER_PROMPT/);
    assert.match(text, /REDACTED_TOOL_OUTPUT/);
    assert.match(text, /REDACTED_ASSISTANT_SUMMARY/);

    // Original branch entries must remain unmutated.
    assert.equal((u1.message as UserMessage).content, "RAW_API_KEY=sk-old-secret");
    assert.deepEqual((a2.message as AssistantMessage).content, [
      { type: "text", text: "OLD_SUMMARY_TEXT" },
    ]);
  });

  it("applies context_edit deletion and replacement to custom_message entries in pre-run context and previews", () => {
    const hugeOriginal = "X".repeat(8_000);
    const cm1 = customMessageEntry("cm1", null, "note", hugeOriginal);
    const cm2 = customMessageEntry("cm2", "cm1", "note", "SHOULD_BE_DELETED_CUSTOM");
    const editCm1 = contextEditEntry("e1", "cm2", "cm1", {
      content: "TINY_CUSTOM_REPLACEMENT",
    });
    const delCm2 = contextEditEntry("e2", "e1", "cm2", null);
    const u1 = userEntry("u1", "e2", "Start on lane A");
    const a1 = assistantEntry("a1", "u1", "openai", "gpt-a", [
      { type: "text", text: "Done on lane A" },
    ]);
    const u2 = userEntry("u2", "a1", "Move to lane B");

    const branch: SessionEntry[] = [cm1, cm2, editCm1, delCm2, u1, a1, u2];

    // Preview on same lane (no handoff) must estimate tokens from replaced cm1 and omit deleted cm2.
    const sameLanePreview = previewHandoffForLane({
      branch,
      targetLane: "openai/gpt-a",
      modelContextWindow: 128_000,
      tokenCap: 16_000,
    });
    assert.ok(
      sameLanePreview.projectedContextTokens < 200,
      `expected replaced custom_message token estimate < 200, got ${sameLanePreview.projectedContextTokens}`,
    );

    // Cross-lane handoff must include replaced cm1 and exclude deleted cm2 and original huge text.
    const projection = projectMessagesForLane({
      eventMessages: [u1.message, a1.message, u2.message],
      branch,
      targetLane: "anthropic/claude-b",
      modelContextWindow: 128_000,
      tokenCap: 16_000,
    });
    assert.ok(projection.newRecord);
    assert.match(projection.newRecord.renderedText, /TINY_CUSTOM_REPLACEMENT/);
    assert.doesNotMatch(projection.newRecord.renderedText, /SHOULD_BE_DELETED_CUSTOM/);
    assert.doesNotMatch(projection.newRecord.renderedText, /XXXX/);
  });

  it("lets the latest context_edit win and strips context_edit entries from the active slice", () => {
    const u1 = userEntry("u1", null, "v0");
    const edit1 = contextEditEntry("e1", "u1", "u1", null);
    const edit2 = contextEditEntry("e2", "e1", "u1", { content: "v2_restored" });

    const active = sliceActiveBranchAfterCompaction([u1, edit1, edit2]);
    assert.equal(active.length, 1);
    assert.equal(active[0].type, "message");
    assert.equal((active[0].message as UserMessage).content, "v2_restored");
  });

  it("resolves context_edits across compaction boundaries", () => {
    const kept = userEntry("u-kept", null, "OLD_KEPT_TEXT");
    const compaction: CompactionEntry = {
      type: "compaction",
      id: "c1",
      parentId: "u-kept",
      timestamp: nextTimestamp(),
      summary: "Compacted summary",
      firstKeptEntryId: "u-kept",
      tokensBefore: 10_000,
    };
    const editKept = contextEditEntry("e-kept", "c1", "u-kept", {
      content: "NEW_KEPT_TEXT",
    });
    const delCompaction = contextEditEntry("e-comp", "e-kept", "c1", null);

    const active = sliceActiveBranchAfterCompaction([
      kept,
      compaction,
      editKept,
      delCompaction,
    ]);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, "u-kept");
    assert.equal(active[0].type, "message");
    assert.equal((active[0].message as UserMessage).content, "NEW_KEPT_TEXT");
  });

  it("preserves custom handoff records when a context_edit targets them", () => {
    const record: FrozenHandoffRecord = {
      version: 1,
      targetLane: "anthropic/claude-b",
      fromLane: "openai/gpt-a",
      anchorUserEntryId: "u2",
      strategy: "full_thread_summary",
      fallbackReset: false,
      coveredRunFrom: 1,
      coveredRunTo: 1,
      sourceEntryFrom: "u1",
      sourceEntryTo: "a1",
      includedCount: 1,
      omittedCount: 0,
      omittedEntryIds: [],
      estimatedTokens: 20,
      byteLength: 80,
      renderedText: "[Model Handoff Capsule]",
      createdAt: 1_700_000_000_000,
    };
    const customRecord: CustomEntry<FrozenHandoffRecord> = {
      type: "custom",
      id: "rec1",
      parentId: null,
      timestamp: nextTimestamp(),
      customType: HANDOFF_ENTRY_TYPE,
      data: record,
    };
    const bogusEdit = contextEditEntry("e-rec", "rec1", "rec1", null);

    const active = sliceActiveBranchAfterCompaction([customRecord, bogusEdit]);
    const collected = collectFrozenRecords(active);
    assert.equal(collected.size, 1);
    assert.equal(collected.get("anthropic/claude-b::u2")?.renderedText, "[Model Handoff Capsule]");
  });

  it("enforces at compile time that raw SessionEntry arrays cannot bypass sliceActiveBranchAfterCompaction", () => {
    // Type-only assertions checked by `npm run check` (`tsc --noEmit`).
    const _verifyTypeBoundary = (rawBranch: SessionEntry[]): void => {
      const filteredWithoutApplying = rawBranch.filter(
        (entry): entry is Exclude<SessionEntry, ContextEditEntry> =>
          entry.type !== "context_edit",
      );

      // @ts-expect-error raw SessionEntry[] must go through sliceActiveBranchAfterCompaction
      segmentBranchIntoRuns(rawBranch, "openai/gpt-a");
      // @ts-expect-error stripping context_edit without applying it must still fail typecheck
      segmentBranchIntoRuns(filteredWithoutApplying, "openai/gpt-a");
      // @ts-expect-error raw SessionEntry[] cannot bypass edit resolution in collectFrozenRecords
      collectFrozenRecords(rawBranch);
      // @ts-expect-error raw SessionEntry[] cannot bypass edit resolution in extractHistoricalItems
      extractHistoricalItems([], rawBranch);
    };
    assert.equal(typeof _verifyTypeBoundary, "function");
  });
});
