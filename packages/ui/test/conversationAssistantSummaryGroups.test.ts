import { describe, expect, it } from "vitest";
import {
  buildAssistantWorkRenderItems,
  groupConsecutiveAssistantSummaries,
  shouldGroupSingleAssistantSummary,
} from "@/v4/conversationAssistantWorkItems.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnRenderUnits.js";

let nextRowId = 1;
const base = () => ({ rowId: nextRowId++, turnId: "turn-1" });
const reasoning = (state: "streaming" | "complete" = "complete") =>
  ({ ...base(), kind: "reasoning", text: "先想一下", state }) as never as AssistantWorkRow;
const text = () =>
  ({ ...base(), kind: "assistantText", text: "先派一个子智能体执行探针", state: "streaming" }) as never as AssistantWorkRow;
const tool = (toolName: string, status: "running" | "success" = "running") =>
  ({
    ...base(),
    kind: "toolCall",
    toolCallId: `call-${toolName}`,
    toolName,
    status,
    inputText: '{"command":"uname -a"}',
    input: { command: "uname -a" },
  }) as never as AssistantWorkRow;
const subagent = (parentToolCallId: string) =>
  ({
    ...base(),
    kind: "subagent",
    parentToolCallId,
    subagentType: "Explore",
    status: "running",
    summaryText: "Subagent health probe",
  }) as never as AssistantWorkRow;

const build = (rows: AssistantWorkRow[]) =>
  buildAssistantWorkRenderItems(rows, { messageStreamShowReasoning: true });
const runningDecision = (rows: AssistantWorkRow[], running: boolean) =>
  groupConsecutiveAssistantSummaries(build(rows)).map((group) =>
    group.items.length > 1 ? "group" : shouldGroupSingleAssistantSummary(group.items[0]!, running) ? "group" : "direct",
  );

describe("groupConsecutiveAssistantSummaries", () => {
  it("正文与子智能体行是边界：两段摘要不会跨过它们拼接", () => {
    const groups = groupConsecutiveAssistantSummaries(
      build([reasoning(), tool("Bash", "success"), text(), reasoning(), tool("Read", "success")]),
    );
    expect(groups.map((group) => group.items.length)).toEqual([2, 1, 2]);
  });

  it("Agent 工具行与配对的 subagent 行合并成一项边界项", () => {
    const items = build([tool("Agent"), subagent("call-Agent")]);
    expect(items.map((item) => item.kind)).toEqual(["agentToolCall"]);
    expect(groupConsecutiveAssistantSummaries(items).map((group) => group.items.length)).toEqual([1]);
  });
});

describe("shouldGroupSingleAssistantSummary", () => {
  it("运行中的轮次：只有单项摘要提前套分组", () => {
    const items = build([
      reasoning("streaming"),
      tool("Bash"),
      tool("Read", "success"),
      tool("Edit", "success"),
    ]);
    for (const item of items) {
      expect(shouldGroupSingleAssistantSummary(item, true)).toBe(true);
    }
  });

  it("运行中的轮次：正文、子智能体行与未归类工具照旧直出", () => {
    const items = build([
      text(),
      tool("Agent"),
      subagent("call-Agent"),
      tool("mcp__demo__probe"),
      tool("TodoWrite", "success"),
    ]);
    for (const item of items) {
      expect(shouldGroupSingleAssistantSummary(item, true)).toBe(false);
    }
  });

  it("轮次结束后单项一律直出", () => {
    for (const item of build([reasoning(), text(), tool("Bash")])) {
      expect(shouldGroupSingleAssistantSummary(item, false)).toBe(false);
    }
  });

  it("思考 → 正文 → 子智能体：运行中只有思考那一项带分组头", () => {
    expect(
      runningDecision([reasoning("streaming"), text(), tool("Agent"), subagent("call-Agent")], true),
    ).toEqual(["group", "direct", "direct"]);
    expect(
      runningDecision([reasoning("streaming"), text(), tool("Agent"), subagent("call-Agent")], false),
    ).toEqual(["direct", "direct", "direct"]);
  });
});
