import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const DEFERRED_TOOL_CALL_NAME = "DeferredToolCall";
export const DeferredToolCallTimeoutSchema = z.number().int().min(1).max(600_000);
export const DeferredToolCallInputSchema = z
  .object({
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
    timeout: DeferredToolCallTimeoutSchema.optional().describe(
      "Optional execution timeout in milliseconds (1–600000). Omit to use the target tool's default. Applies outside input; the target's maximum timeout and internal timeouts still apply. Tools without an execution deadline remain unbounded.",
    ),
  })
  .strict();
export const DeferredToolCallInputJsonSchema = toToolJsonSchema(DeferredToolCallInputSchema);

// 原始目标名称与参数由调用本身保存；仅记录还原模型协议所需的包装标记。
export const ModelCallWrapperSchema = z.literal(DEFERRED_TOOL_CALL_NAME);
export type ModelCallWrapper = z.infer<typeof ModelCallWrapperSchema>;
