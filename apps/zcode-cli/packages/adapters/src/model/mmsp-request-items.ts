// MMSP 请求侧：AI SDK 的消息内容 → 规范条目（`*.done`）。条目名与字段以 wire.ts 为准。

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3ToolResultOutput,
  SharedV3Warning,
} from "@ai-sdk/provider";
import { isRecord, textOfUnknown, type UniContentItem } from "./mmsp-wire.js";

type UserContentPart = Extract<
  LanguageModelV3CallOptions["prompt"][number],
  { role: "user" }
>["content"][number];

function dataToBase64(data: Uint8Array | string): string {
  if (typeof data === "string") return data;
  return Buffer.from(data).toString("base64");
}

/**
 * 用户附件按媒体类型落到规范的两种条目：图片走 URL（规范只给图片定义了 `image_url.done`），
 * 其余媒体走 `inline_data.done`，字节以 base64 文本上线（wire.ts：JSON 没有字节）。
 */
export function fileToItem(part: UserContentPart, warnings: SharedV3Warning[]): UniContentItem | null {
  if (part.type !== "file") return null;
  const mediaType = part.mediaType;
  const data = part.data;
  if (mediaType.startsWith("image/")) {
    if (data instanceof URL) return { type: "image_url.done", image_url: data.toString() };
    if (typeof data === "string" && /^(https?:|data:)/.test(data)) {
      return { type: "image_url.done", image_url: data };
    }
  }
  if (data instanceof URL) {
    // 规范没有「按 URL 取非图片媒体」的条目，这里也没法同步下载：给出告警而不是发一个坏条目。
    warnings.push({
      type: "unsupported",
      feature: "file",
      details: `MMSP has no URL form for ${mediaType} files; the part was left out.`,
    });
    return null;
  }
  if (typeof data === "string" && data.startsWith("data:")) {
    // data:<mime>;base64,<payload> → 只上线 payload。
    const comma = data.indexOf(",");
    const meta = comma === -1 ? "" : data.slice("data:".length, comma);
    return {
      type: "inline_data.done",
      data: comma === -1 ? "" : data.slice(comma + 1),
      mime_type: meta.split(";")[0] || mediaType,
    };
  }
  return { type: "inline_data.done", data: dataToBase64(data), mime_type: mediaType };
}

/** tool_call.arguments 必须是一个对象的 JSON 文本（RFC-0002 §3.4），否则整条消息会被拒。 */
export function toolCallArguments(input: unknown): string {
  let text: string;
  try {
    // input 已经是 JSON 文本时原样使用，不多做一次解析与序列化。
    text = typeof input === "string" ? input : JSON.stringify(input ?? {});
  } catch {
    return "{}";
  }
  try {
    return isRecord(JSON.parse(text)) ? text : "{}";
  } catch {
    return "{}";
  }
}

/** 与核心的 system reminder 包装同形；正文里嵌套的同名标签只中和起始的 `<`。 */
export function wrapSystemReminder(body: string): string {
  const content = body.replace(/<\/?system-reminder\b/gi, (tag) => `&lt;${tag.slice(1)}`);
  return ["<system-reminder>", content, "</system-reminder>"].join("\n");
}

export function toolOutputToItems(
  output: LanguageModelV3ToolResultOutput,
): { text: string; images: string[] } {
  switch (output.type) {
    case "text":
    case "error-text":
      return { text: output.value, images: [] };
    case "json":
    case "error-json":
      return { text: textOfUnknown(output.value), images: [] };
    case "execution-denied":
      return { text: output.reason ?? "Tool execution denied.", images: [] };
    case "content": {
      const texts: string[] = [];
      const images: string[] = [];
      for (const part of output.value) {
        if (part.type === "text") {
          texts.push(part.text);
        } else if (part.type === "file-data") {
          images.push(`data:${part.mediaType};base64,${part.data}`);
        } else if (part.type === "file-url") {
          images.push(part.url);
        }
      }
      return { text: texts.join("\n"), images };
    }
    default:
      return { text: textOfUnknown(output), images: [] };
  }
}
