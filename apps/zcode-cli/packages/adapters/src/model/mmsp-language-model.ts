import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3FinishReason,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type LanguageModelV3Usage,
  type JSONObject,
  type SharedV3ProviderMetadata,
  type SharedV3Warning,
} from "@ai-sdk/provider";
import { describeHttpError, streamCallError } from "./mmsp-errors.js";
import {
  fileToItem,
  toolCallArguments,
  toolOutputToItems,
  wrapSystemReminder,
} from "./mmsp-request-items.js";
import {
  isRecord,
  nonEmptyString,
  textOfUnknown,
  type MmspConfig,
  type UniContentItem,
  type UniEvent,
  type UniMessage,
} from "./mmsp-wire.js";

/**
 * MMSP（Model Message Stream Protocol）适配器。
 *
 * 协议要点（见 model-message-stream-protocol 的 src_ts/src/wire.ts）：
 * - `POST {base}/stream`，body `{model, messages, config}`，SSE `data: <UniEvent>`，以 `data: [DONE]` 结束。
 * - 消息只有 user/assistant；tool result 以 user 消息的 `tool_result.done` 回到模型。
 * - 增量事件 `event_type:"delta"` 携带一个 `*.delta` 或 `*.done` 条目；整条流以唯一的
 *   `event_type:"stop"` 结束并携带 usage/finish_reason。
 * - 一个条目是一段块：首个带正文的 delta 开块，done 项收块。只带 fidelity 的空 delta
 *   （Gemini 的文字签名）不开块，否则一次回复会碎成几十个文字块。
 * - `fidelity` 对客户端不透明，`text.done` / `thinking.done` / `tool_call.done` 上的都要原样
 *   回放；这里放进 providerMetadata.mmsp，由 providerReplay 链路保存，下一轮从 providerOptions 读回。
 * - 与官方客户端一致：每个请求都索取思考摘要（`thinking_summary`）。
 * - 开头的 system 段合成唯一的 `config.system_prompt`；会话中途的 system 消息原位降级成包了
 *   `<system-reminder>` 的 user 消息（与核心对不支持该能力的 provider 的降级一致）。
 * - 请求侧只发服务端能收的消息（RFC-0003 §3.3、RFC-0004 §5）：没有条目的消息、只有思考的
 *   assistant 消息整条不发。规范规定这类消息报 InvalidMessageError；go.penguin.ooo 实测是
 *   直接 HTTP 400，历史里只要留下一条，这个会话每一轮都会失败。
 * - 流内错误事件（RFC-0007 §4）带上服务端的 type / status / 可重试性交给上层分类；
 *   EmptyResponseError 是服务端用来代替 stop 的，按一次没有内容的正常结束处理。
 */

type MmspFetch = typeof globalThis.fetch;

const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

export function normalizeMmspBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** fidelity 是不透明对象：至少带一个键才算有，与官方客户端的 fidelityProp 一致。 */
function hasFidelity(fidelity: unknown): fidelity is Record<string, unknown> {
  return isRecord(fidelity) && Object.keys(fidelity).length > 0;
}

type MmspMetadata = { mmsp: { fidelity: JSONObject } };

/** 流出的条目：fidelity 原样带到 providerMetadata.mmsp；没有时不带这个字段。 */
function fidelityMetadata(fidelity: unknown): { providerMetadata?: MmspMetadata } {
  return hasFidelity(fidelity)
    ? { providerMetadata: { mmsp: { fidelity: fidelity as JSONObject } } }
    : {};
}

/** 回放的条目：从 part.providerOptions.mmsp 读回上一轮保存的 fidelity。 */
function replayedFidelityProp(part: {
  providerOptions?: unknown;
}): { fidelity?: Record<string, unknown> } {
  const options = part.providerOptions as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  const fidelity = options?.mmsp?.fidelity;
  return hasFidelity(fidelity) ? { fidelity } : {};
}

function usageMetadataOf(record: Record<string, unknown>): UniEvent["usage_metadata"] {
  const usage = record.usage_metadata;
  return isRecord(usage) || usage === null ? (usage as UniEvent["usage_metadata"]) : undefined;
}

function convertPrompt(options: LanguageModelV3CallOptions): {
  messages: UniMessage[];
  config: MmspConfig;
  warnings: SharedV3Warning[];
} {
  const warnings: SharedV3Warning[] = [];
  const messages: UniMessage[] = [];
  const systemTexts: string[] = [];
  const config: MmspConfig = {};
  // 服务端拒绝没有条目的消息（RFC-0003 §3.3）：没有可发条目的消息整条不发。
  const pushMessage = (role: UniMessage["role"], items: UniContentItem[]) => {
    if (items.length > 0) messages.push({ role, content_items: items });
  };

  for (const message of options.prompt) {
    if (message.role === "system") {
      if (messages.length === 0) {
        // 开头的 system 段合成唯一的 config.system_prompt。各段自带左边界（core 的约定），
        // 按原顺序直接拼接，不补写空白——与 OpenAI 兼容通道收到的正文一致。
        systemTexts.push(message.content);
        continue;
      }
      // 会话中途的 system 消息（system reminder 的投影）在规范里没有对应物。与核心对不支持该
      // 能力的 provider 的降级一致：原位改成一条 user 消息，正文包成 <system-reminder>，位置不变。
      messages.push({
        role: "user",
        content_items: [{ type: "text.done", text: wrapSystemReminder(message.content) }],
      });
      continue;
    }

    if (message.role === "user") {
      const items: UniContentItem[] = [];
      for (const part of message.content) {
        if (part.type === "text") {
          // 空文字项对多数上游是非法内容：没有 fidelity 可回放时不发。
          if (part.text.length === 0) continue;
          items.push({ type: "text.done", text: part.text });
        } else if (part.type === "file") {
          const item = fileToItem(part, warnings);
          if (item) items.push(item);
        }
      }
      pushMessage("user", items);
      continue;
    }

    if (message.role === "assistant") {
      const items: UniContentItem[] = [];
      // fidelity 绑定生成它的条目：文字、思考、工具调用三类都要原样带回，缺了会话恢复会失效。
      for (const part of message.content) {
        if (part.type === "text") {
          const fidelity = replayedFidelityProp(part);
          if (part.text.length === 0 && fidelity.fidelity === undefined) continue;
          items.push({ type: "text.done", text: part.text, ...fidelity });
        } else if (part.type === "reasoning") {
          items.push({
            type: "thinking.done",
            thinking: part.text,
            ...replayedFidelityProp(part),
          });
        } else if (part.type === "tool-call") {
          items.push({
            type: "tool_call.done",
            name: part.toolName,
            arguments: toolCallArguments(part.input),
            tool_call_id: part.toolCallId,
            ...replayedFidelityProp(part),
          });
        }
      }
      // 只有思考的 assistant 消息没有任何上游能收（RFC-0004 §5）：整条不发。
      if (items.every((item) => item.type === "thinking.done")) continue;
      pushMessage("assistant", items);
      continue;
    }

    // role === "tool"：把每个工具结果作为 user 消息回传；连续结果合并到同一条 user 消息。
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const { text, images } = toolOutputToItems(part.output);
      const item: UniContentItem = {
        type: "tool_result.done",
        text,
        tool_call_id: part.toolCallId,
        ...(images.length > 0 ? { images } : {}),
      };
      const previous = messages[messages.length - 1];
      if (
        previous?.role === "user" &&
        previous.content_items.length > 0 &&
        previous.content_items.every((entry) => entry.type === "tool_result.done")
      ) {
        previous.content_items.push(item);
      } else {
        messages.push({ role: "user", content_items: [item] });
      }
    }
  }

  if (systemTexts.length > 0) {
    config.system_prompt = systemTexts.join("");
  }
  // 与官方客户端一致，每个请求都索取思考摘要：用户能看到模型在想什么，长时间的思考
  // 也因此持续有事件到达，不会被空闲超时当成一次长静默。没有这项能力的模型族由网关丢弃。
  config.thinking_summary = true;
  if (options.maxOutputTokens !== undefined) {
    config.max_tokens = options.maxOutputTokens;
  }
  if (options.temperature !== undefined) {
    config.temperature = options.temperature;
  }

  if (options.tools && options.tools.length > 0) {
    const tools: MmspConfig["tools"] = [];
    for (const tool of options.tools) {
      if (tool.type !== "function") {
        warnings.push({
          type: "unsupported",
          feature: "provider-executed tools",
          details: "MMSP only accepts function tools.",
        });
        continue;
      }
      const fn = tool as LanguageModelV3FunctionTool;
      tools.push({
        name: fn.name,
        ...(fn.description === undefined ? {} : { description: fn.description }),
        parameters: fn.inputSchema,
      });
    }
    if (tools.length > 0) config.tools = tools;
  }

  const choice = options.toolChoice;
  if (choice) {
    if (choice.type === "auto") config.tool_choice = "auto";
    else if (choice.type === "required") config.tool_choice = "required";
    else if (choice.type === "none") config.tool_choice = "none";
    else if (choice.type === "tool") config.tool_choice = [choice.toolName];
  }

  const providerOptions = options.providerOptions as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  const mmspOptions = providerOptions?.mmsp;
  if (mmspOptions) {
    const thinking = mmspOptions.thinkingLevel ?? mmspOptions.thinking_level;
    if (typeof thinking === "string" && thinking.length > 0) {
      config.thinking_level = thinking;
    }
    const sessionId = mmspOptions.sessionId ?? mmspOptions.session_id;
    if (typeof sessionId === "string" && sessionId.length > 0) {
      config.session_id = sessionId;
    }
  }

  for (const [feature, value] of [
    ["stopSequences", options.stopSequences],
    ["topP", options.topP],
    ["topK", options.topK],
    ["presencePenalty", options.presencePenalty],
    ["frequencyPenalty", options.frequencyPenalty],
    ["seed", options.seed],
  ] as const) {
    if (value !== undefined) {
      warnings.push({
        type: "unsupported",
        feature,
        details: "MMSP does not define this request parameter.",
      });
    }
  }
  if (options.responseFormat?.type === "json") {
    warnings.push({
      type: "unsupported",
      feature: "responseFormat",
      details: "MMSP has no JSON response format; the prompt is sent unchanged.",
    });
  }

  return { messages, config, warnings };
}

function mapUsage(event: UniEvent): LanguageModelV3Usage {
  const usage = event.usage_metadata;
  if (!usage) return EMPTY_USAGE;
  const prompt = usage.prompt_tokens ?? undefined;
  const cached = usage.cached_tokens ?? undefined;
  const response = usage.response_tokens ?? undefined;
  const thoughts = usage.thoughts_tokens ?? undefined;
  return {
    inputTokens: {
      total: prompt,
      noCache:
        prompt === undefined
          ? undefined
          : Math.max(0, prompt - (cached ?? 0)),
      cacheRead: cached,
      cacheWrite: undefined,
    },
    outputTokens: {
      total:
        response === undefined && thoughts === undefined
          ? undefined
          : (response ?? 0) + (thoughts ?? 0),
      text: response,
      reasoning: thoughts,
    },
  };
}

function mapFinishReason(
  raw: string | null | undefined,
  sawToolCall: boolean,
): LanguageModelV3FinishReason {
  if (sawToolCall) return { unified: "tool-calls", raw: raw ?? "tool_call" };
  switch (raw) {
    case "length":
      return { unified: "length", raw };
    case "tool_call":
      return { unified: "tool-calls", raw };
    case "stop":
      return { unified: "stop", raw };
    default:
      return { unified: "other", raw: raw ?? undefined };
  }
}

async function* sseData(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = done ? "" : (lines.pop() ?? "");
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (line === "") {
          if (data.length > 0) {
            yield data.join("\n");
            data = [];
          }
        } else if (line.startsWith("data:")) {
          data.push(line.slice("data:".length).replace(/^ /, ""));
        }
      }
      if (done) break;
    }
    if (data.length > 0) yield data.join("\n");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class MmspLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;

  constructor(
    readonly provider: string,
    readonly modelId: string,
    private readonly options: {
      baseURL: string;
      apiKey?: string;
      headers?: Record<string, string>;
      fetch: MmspFetch;
    },
  ) {}

  readonly supportedUrls = {
    "image/*": [/^https?:\/\//],
  };

  private requestHeaders(options: LanguageModelV3CallOptions): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(this.options.apiKey
        ? { Authorization: `Bearer ${this.options.apiKey}` }
        : {}),
      ...this.options.headers,
      ...options.headers,
    };
  }

  private buildBody(options: LanguageModelV3CallOptions): {
    body: { model: string; messages: UniMessage[]; config: MmspConfig };
    warnings: SharedV3Warning[];
  } {
    const converted = convertPrompt(options);
    return {
      body: {
        model: this.modelId,
        messages: converted.messages,
        config: converted.config,
      },
      warnings: converted.warnings,
    };
  }

  // max_tokens / thinking_level 的请求字段权威是 Option Map（见 model-option-map-fetch）：
  // 真正发出前由它注入并覆盖 config。上游因 max_tokens 超限返回 400 时的降级重发也在
  // 那一层做——这里的 body 尚未经过 Option Map，看不到最终的 max_tokens。
  async doStream(
    options: LanguageModelV3CallOptions,
  ): Promise<LanguageModelV3StreamResult> {
    const { body, warnings } = this.buildBody(options);
    const url = `${normalizeMmspBaseUrl(this.options.baseURL)}/stream`;
    const response = await this.options.fetch(
      url,
      {
        method: "POST",
        headers: this.requestHeaders(options),
        body: JSON.stringify(body),
        signal: options.abortSignal,
      },
    );

    if (!response.ok || !response.body) {
      const responseBody = await response.text().catch(() => "");
      const described = describeHttpError(response.status, responseBody);
      throw new APICallError({
        message: described.message,
        url,
        requestBodyValues: body,
        statusCode: response.status,
        responseBody,
        ...(described.data === undefined ? {} : { data: described.data }),
        isRetryable: response.status === 429 || response.status >= 500,
      });
    }

    const source = response.body;
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        const emit = (part: LanguageModelV3StreamPart) => controller.enqueue(part);
        emit({ type: "stream-start", warnings });

        // 文字、思考各是一条通道，同一时刻各只有一个开着的块：首个带正文的 delta 开块，done 项
        // 收块。只带 fidelity 的空 delta（Gemini 的文字签名）不开块，否则一次回复会碎成几十个块。
        interface Lane {
          readonly kind: "text" | "reasoning";
          id: string | null;
          count: number;
          emitted: string;
          /** 分片上见过的 fidelity；done 项没带时收块仍然带上。 */
          fidelity: unknown;
        }
        const textLane: Lane = { kind: "text", id: null, count: 0, emitted: "", fidelity: undefined };
        const reasoningLane: Lane = {
          kind: "reasoning",
          id: null,
          count: 0,
          emitted: "",
          fidelity: undefined,
        };
        // tool_call_id / name 只在调用的首个 delta 上非空，之后的参数分片归到这个调用。
        let openToolCallId: string | null = null;
        const toolCalls = new Map<
          string,
          { name: string; arguments: string; started: boolean }
        >();
        let sawToolCall = false;
        let finished = false;

        const openLane = (lane: Lane, fidelity: unknown) => {
          const id = `${lane.kind}-${lane.count++}`;
          lane.id = id;
          lane.emitted = "";
          // fidelity 属于一个条目：新块只认自己这一片的，不带上一条目（或别的条目）留下的。
          lane.fidelity = hasFidelity(fidelity) ? fidelity : undefined;
          const metadata = fidelityMetadata(fidelity);
          emit(
            lane.kind === "text"
              ? { type: "text-start", id, ...metadata }
              : { type: "reasoning-start", id, ...metadata },
          );
        };
        const pushLaneDelta = (lane: Lane, delta: string, fidelity: unknown) => {
          lane.emitted += delta;
          const metadata = fidelityMetadata(fidelity);
          emit(
            lane.kind === "text"
              ? { type: "text-delta", id: lane.id!, delta, ...metadata }
              : { type: "reasoning-delta", id: lane.id!, delta, ...metadata },
          );
        };
        const closeLane = (lane: Lane, fidelity: unknown) => {
          if (!lane.id) return;
          const metadata = fidelityMetadata(fidelity ?? lane.fidelity);
          emit(
            lane.kind === "text"
              ? { type: "text-end", id: lane.id, ...metadata }
              : { type: "reasoning-end", id: lane.id, ...metadata },
          );
          lane.id = null;
          lane.emitted = "";
          lane.fidelity = undefined;
        };
        // done 项带完整项；分片只送到一部分时补上缺的尾巴（线上实测两者总是相同）。
        const handleLaneFragment = (
          lane: Lane,
          done: boolean,
          text: string,
          fidelity: unknown,
        ) => {
          if (hasFidelity(fidelity)) lane.fidelity = fidelity;
          if (!lane.id) {
            if (text.length === 0) {
              // 空文字块会落成一行空白，不产生；只有「带 fidelity 的思考」成块，签名要随块保存回放。
              if (!done || lane.kind !== "reasoning" || !hasFidelity(fidelity)) return;
            }
            openLane(lane, fidelity);
          }
          const missing = done
            ? text.length > lane.emitted.length && text.startsWith(lane.emitted)
              ? text.slice(lane.emitted.length)
              : ""
            : text;
          if (missing.length > 0) pushLaneDelta(lane, missing, fidelity);
          if (done) closeLane(lane, fidelity);
        };

        const handleItem = (item: UniContentItem) => {
          const type = item.type;
          if (typeof type !== "string") return;

          if (type === "text.delta" || type === "text.done") {
            handleLaneFragment(textLane, type === "text.done", textOfUnknown(item.text), item.fidelity);
            return;
          }
          // inline_thinking 是加密的思考数据块，不是给界面看的思考文字，官方客户端同样不消费。
          if (type === "thinking.delta" || type === "thinking.done") {
            handleLaneFragment(
              reasoningLane,
              type === "thinking.done",
              textOfUnknown(item.thinking),
              item.fidelity,
            );
            return;
          }

          if (type === "tool_call.delta" || type === "tool_call.done") {
            const done = type === "tool_call.done";
            const id = nonEmptyString(item.tool_call_id) ?? openToolCallId;
            if (!id) return;
            const existing = toolCalls.get(id) ?? {
              name: "",
              arguments: "",
              started: false,
            };
            const name = nonEmptyString(item.name) ?? existing.name;
            const fragment =
              typeof item.arguments === "string" ? item.arguments : "";
            const metadata = fidelityMetadata(item.fidelity);
            const start = () => {
              existing.started = true;
              emit({ type: "tool-input-start", id, toolName: name, ...metadata });
            };
            if (!done) {
              openToolCallId = id;
              if (!existing.started && name) start();
              existing.arguments += fragment;
              if (existing.started && fragment.length > 0) {
                emit({ type: "tool-input-delta", id, delta: fragment, ...metadata });
              }
              existing.name = name;
              toolCalls.set(id, existing);
              return;
            }
            // done 项带完整参数：分片阶段一个字都没送出时在这里补上，最终调用也以它为准。
            const finalArguments = fragment.length > 0 ? fragment : existing.arguments;
            if (!existing.started && name) start();
            if (existing.started && existing.arguments.length === 0 && finalArguments.length > 0) {
              emit({ type: "tool-input-delta", id, delta: finalArguments, ...metadata });
            }
            sawToolCall = true;
            emit({ type: "tool-input-end", id, ...metadata });
            emit({
              type: "tool-call",
              toolCallId: id,
              toolName: name,
              input: finalArguments,
              ...metadata,
            });
            toolCalls.delete(id);
            openToolCallId = null;
          }
        };

        try {
          for await (const data of sseData(source)) {
            if (data === "[DONE]") break;
            let event: UniEvent;
            try {
              event = JSON.parse(data) as UniEvent;
            } catch {
              continue;
            }
            if (event.error != null) {
              if (event.error.type === "EmptyResponseError") {
                // 服务端用 EmptyResponseError 代替 stop（RFC-0003 §5）：当作一次没有内容的正常
                // 结束，由上层的空补全策略决定是否重试。
                closeLane(textLane, undefined);
                closeLane(reasoningLane, undefined);
                emit({
                  type: "finish",
                  usage: mapUsage({ usage_metadata: usageMetadataOf(event.error) }),
                  finishReason: mapFinishReason(
                    nonEmptyString(event.error.finish_reason),
                    sawToolCall,
                  ),
                });
                finished = true;
                break;
              }
              throw streamCallError(event.error, url, body);
            }
            for (const item of event.content_items ?? []) {
              handleItem(item);
            }
            if (event.event_type === "stop") {
              closeLane(textLane, undefined);
              closeLane(reasoningLane, undefined);
              emit({
                type: "finish",
                usage: mapUsage(event),
                finishReason: mapFinishReason(event.finish_reason, sawToolCall),
              });
              finished = true;
            }
          }
          if (!finished) {
            closeLane(textLane, undefined);
            closeLane(reasoningLane, undefined);
            emit({
              type: "finish",
              usage: EMPTY_USAGE,
              finishReason: { unified: "other", raw: "incomplete" },
            });
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });

    return {
      stream,
      request: { body },
      response: { headers: Object.fromEntries(response.headers.entries()) },
    };
  }

  async doGenerate(
    options: LanguageModelV3CallOptions,
  ): Promise<LanguageModelV3GenerateResult> {
    const { stream, request, response } = await this.doStream(options);
    const reader = stream.getReader();
    // 与流式是同一份事件：按块到达的顺序收集 reasoning / text / tool-call，fidelity 随块保留。
    const blocks = new Map<string, LanguageModelV3Content>();
    let usage = EMPTY_USAGE;
    let finishReason: LanguageModelV3FinishReason = {
      unified: "other",
      raw: undefined,
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 后到的 providerMetadata 覆盖先到的，与 SDK 一致。
      const metadata = (part: { providerMetadata?: unknown }) =>
        isRecord(part.providerMetadata)
          ? {
              providerMetadata: part.providerMetadata as SharedV3ProviderMetadata,
            }
          : {};
      const update = (
        id: string,
        change: (block: LanguageModelV3Content) => LanguageModelV3Content,
      ) => {
        const block = blocks.get(id);
        if (block) blocks.set(id, change(block));
      };
      switch (value.type) {
        case "text-start":
          blocks.set(value.id, { type: "text", text: "", ...metadata(value) });
          break;
        case "text-delta":
          update(value.id, (block) =>
            block.type === "text"
              ? { ...block, text: block.text + value.delta, ...metadata(value) }
              : block,
          );
          break;
        case "text-end":
        case "reasoning-end":
          update(value.id, (block) => ({ ...block, ...metadata(value) }));
          break;
        case "reasoning-start":
          blocks.set(value.id, { type: "reasoning", text: "", ...metadata(value) });
          break;
        case "reasoning-delta":
          update(value.id, (block) =>
            block.type === "reasoning"
              ? { ...block, text: block.text + value.delta, ...metadata(value) }
              : block,
          );
          break;
        case "tool-input-start":
          blocks.set(value.id, {
            type: "tool-call",
            toolCallId: value.id,
            toolName: value.toolName,
            input: "",
            ...metadata(value),
          });
          break;
        case "tool-call":
          blocks.set(value.toolCallId, {
            type: "tool-call",
            toolCallId: value.toolCallId,
            toolName: value.toolName,
            input: value.input,
            ...(value.providerExecuted === undefined
              ? {}
              : { providerExecuted: value.providerExecuted }),
            ...metadata(value),
          });
          break;
        case "finish":
          usage = value.usage;
          finishReason = value.finishReason;
          break;
      }
    }

    // 没有正文的文字块不成内容：空文字块会落成一行空白。
    const content = [...blocks.values()].filter(
      (block) => block.type !== "text" || block.text.length > 0,
    );

    return {
      content,
      finishReason,
      usage,
      warnings: [],
      request,
      response: {
        headers: response?.headers,
      },
    };
  }
}

export function createMmspProvider(options: {
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetch: MmspFetch;
  name?: string;
}): (modelId: string) => LanguageModelV3 {
  return (modelId: string) =>
    new MmspLanguageModel(options.name ?? "mmsp", modelId, {
      baseURL: options.baseURL,
      apiKey: options.apiKey,
      headers: options.headers,
      fetch: options.fetch,
    });
}
