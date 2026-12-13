import { z } from "zod";
import {
  DEFERRED_TOOL_CALL_NAME,
  DeferredToolCallInputJsonSchema,
  DeferredToolCallInputSchema,
} from "@zcode/contracts";
import type { ToolEntry } from "../types.js";

const MAX_CONTROL_RESULT_BYTES = 100_000;

export const deferredToolCallEntry: ToolEntry = {
  capability: "Call a deferred tool using its loaded definition",
  // Defer：OpenCode 免费档出站别名（与 LocalToolSearch 同时出现会被上游判为
  // 非官方客户端并返回 429），模型回调的别名在这里解析回 DeferredToolCall。
  aliases: ["Defer"],
  metadata: {
    name: DEFERRED_TOOL_CALL_NAME,
    description:
      "Immediately call one deferred tool and return its result. Use LocalToolSearch to load its complete definition, then pass its exact name and input object. Only deferred tools can be called here; call resident tools directly using their normal tool calls. For a long-running target, pass optional timeout in milliseconds (maximum 600000) outside input; omitting it keeps the target default. Target maximum and internal timeouts still apply.",
    // 调度前解包并使用目标属性，控制入口本身不声明只读或并发安全。
    readOnly: false,
    concurrentSafe: false,
    destructive: false,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
  },
  inputSchema: DeferredToolCallInputJsonSchema,
  runtimeInputSchema: DeferredToolCallInputSchema,
  outputSchema: {},
  runtimeOutputSchema: z.unknown(),
  permission: {
    permission: "tool.deferred_call",
    reason: "Call a deferred tool",
    riskLevel: "high",
    sideEffectScope: "system",
    needsApproval: true,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  timeout: { kind: "none" },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Tool call cancelled" },
  resultBudget: {
    maxInlineBytes: MAX_CONTROL_RESULT_BYTES,
    maxModelBytes: MAX_CONTROL_RESULT_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MAX_CONTROL_RESULT_BYTES, direction: "head" },
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
  handler: async () => {
    throw new Error("DeferredToolCall must be resolved before tool execution.");
  },
};
