// MMSP 线上格式（model-message-stream-protocol 的 src_ts/src/wire.ts）：消息、事件与配置的形状，
// 以及适配器各部分共用的取值小工具。请求侧条目转换在 mmsp-request-items.ts，错误映射在
// mmsp-errors.ts，提示词装配与流解析在 mmsp-language-model.ts。

export type UniContentItem = Record<string, unknown>;

export interface UniMessage {
  role: "user" | "assistant";
  content_items: UniContentItem[];
}

export interface UniEvent {
  role?: string;
  event_type?: "delta" | "stop";
  content_items?: UniContentItem[];
  usage_metadata?: {
    cached_tokens?: number | null;
    prompt_tokens?: number | null;
    thoughts_tokens?: number | null;
    response_tokens?: number | null;
  } | null;
  finish_reason?: string | null;
  /** 流内错误：`{"error": {"type", "message", ...fields}}`，随后紧跟 `data: [DONE]`。 */
  error?: Record<string, unknown> | null;
}

export interface MmspConfig {
  max_tokens?: number;
  temperature?: number;
  tools?: Array<{ name: string; description?: string; parameters?: unknown }>;
  tool_choice?: "auto" | "required" | "none" | string[];
  system_prompt?: string;
  thinking_level?: string;
  thinking_summary?: boolean;
  session_id?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textOfUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
