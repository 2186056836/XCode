import { describe, expect, it } from "vitest";
import { APICallError, type LanguageModelV3CallOptions } from "@ai-sdk/provider";
import {
  createMmspProvider,
  normalizeMmspBaseUrl,
} from "../src/model/mmsp-language-model.js";

function sse(events: unknown[]): Response {
  const body = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(
  model: ReturnType<ReturnType<typeof createMmspProvider>>,
  options: LanguageModelV3CallOptions,
) {
  const { stream } = await model.doStream(options);
  const reader = stream.getReader();
  const parts: any[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}

const basicPrompt: LanguageModelV3CallOptions = {
  prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

describe("MMSP language model", () => {
  it("normalizes the version segment of the base URL", () => {
    expect(normalizeMmspBaseUrl("https://go.penguin.ooo/api")).toBe(
      "https://go.penguin.ooo/api/v1",
    );
    expect(normalizeMmspBaseUrl("https://go.penguin.ooo/api/v1/")).toBe(
      "https://go.penguin.ooo/api/v1",
    );
  });

  it("maps thinking and tool-call events onto AI SDK stream parts", async () => {
    const requests: any[] = [];
    const model = createMmspProvider({
      baseURL: "https://example.test/api/v1",
      apiKey: "k",
      fetch: (async (_url: string, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)));
        return sse([
          {
            role: "assistant",
            event_type: "delta",
            content_items: [{ type: "thinking.delta", thinking: "plan" }],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "delta",
            content_items: [
              {
                type: "thinking.done",
                thinking: "plan",
                fidelity: { channel: "summary", encrypted_content: "x" },
              },
            ],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "delta",
            content_items: [
              {
                type: "tool_call.delta",
                name: "get_weather",
                arguments: "",
                tool_call_id: "call_1",
              },
            ],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "delta",
            content_items: [
              {
                type: "tool_call.delta",
                name: "",
                arguments: '{"city":"Paris"}',
                tool_call_id: "",
              },
            ],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "delta",
            content_items: [
              {
                type: "tool_call.done",
                name: "get_weather",
                arguments: '{"city":"Paris"}',
                tool_call_id: "call_1",
              },
            ],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "stop",
            content_items: [],
            usage_metadata: {
              cached_tokens: 4,
              prompt_tokens: 12,
              thoughts_tokens: 3,
              response_tokens: 5,
            },
            finish_reason: "stop",
          },
        ]);
      }) as typeof fetch,
    })("deepseek-flash");

    const parts = await collect(model, basicPrompt);
    const toolCall = parts.find((part) => part.type === "tool-call");
    expect(toolCall).toMatchObject({
      toolCallId: "call_1",
      toolName: "get_weather",
      input: '{"city":"Paris"}',
    });
    const finish = parts.find((part) => part.type === "finish");
    expect(finish.finishReason).toMatchObject({ unified: "tool-calls" });
    expect(finish.usage.inputTokens).toMatchObject({
      total: 12,
      noCache: 8,
      cacheRead: 4,
    });
    expect(finish.usage.outputTokens).toMatchObject({
      total: 8,
      text: 5,
      reasoning: 3,
    });
    expect(requests[0].model).toBe("deepseek-flash");
    expect(requests[0].messages[0].content_items[0]).toMatchObject({
      type: "text.done",
      text: "hi",
    });
  });

  it("replays history as MMSP messages incl. thinking fidelity and tool results", async () => {
    let body: any;
    const model = createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async (_url: string, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return sse([
          {
            role: "assistant",
            event_type: "delta",
            content_items: [{ type: "text.done", text: "22 C" }],
            usage_metadata: null,
            finish_reason: null,
          },
          {
            role: "assistant",
            event_type: "stop",
            content_items: [],
            usage_metadata: {
              cached_tokens: 0,
              prompt_tokens: 1,
              thoughts_tokens: 0,
              response_tokens: 1,
            },
            finish_reason: "stop",
          },
        ]);
      }) as typeof fetch,
    })("deepseek-flash");

    const parts = await collect(model, {
      prompt: [
        { role: "system", content: "be brief" },
        { role: "user", content: [{ type: "text", text: "weather?" }] },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "need the tool",
              providerOptions: {
                mmsp: { fidelity: { encrypted_content: "sig" } },
              },
            },
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "get_weather",
              input: { city: "Paris" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call_1",
              toolName: "get_weather",
              output: { type: "text", value: "22 C" },
            },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          name: "get_weather",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      toolChoice: { type: "tool", toolName: "get_weather" },
      providerOptions: { mmsp: { thinkingLevel: "low" } },
    });

    expect(body.config.system_prompt).toBe("be brief");
    expect(body.config.thinking_level).toBe("low");
    expect(body.config.tool_choice).toEqual(["get_weather"]);
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      content_items: [
        {
          type: "thinking.done",
          thinking: "need the tool",
          fidelity: { encrypted_content: "sig" },
        },
        {
          type: "tool_call.done",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
          tool_call_id: "call_1",
        },
      ],
    });
    expect(body.messages[2]).toMatchObject({
      role: "user",
      content_items: [
        { type: "tool_result.done", text: "22 C", tool_call_id: "call_1" },
      ],
    });
    expect(parts.some((part) => part.type === "text-delta")).toBe(true);
  });

  const SIG = { signature: "sig-opaque" };
  const delta = (item: unknown) => ({
    role: "assistant",
    event_type: "delta",
    content_items: [item],
    usage_metadata: null,
    finish_reason: null,
  });
  const stop = (finishReason = "stop") => ({
    role: "assistant",
    event_type: "stop",
    content_items: [],
    usage_metadata: {
      cached_tokens: 0,
      prompt_tokens: 5,
      thoughts_tokens: 0,
      response_tokens: 3,
    },
    finish_reason: finishReason,
  });
  const mmsp = (events: unknown[]) =>
    createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async () => sse(events)) as typeof fetch,
    })("gemini-3.8-flash");

  it("streams one reply as one text block even when a delta carries only fidelity", async () => {
    const chunks = ["你好", "，", "世界"];
    const model = mmsp([
      ...chunks.map((text) => delta({ type: "text.delta", text })),
      // Gemini 在正文之后补一片只带签名的空 delta，不能拿它开新块。
      delta({ type: "text.delta", text: "", fidelity: SIG }),
      delta({ type: "text.done", text: chunks.join(""), fidelity: SIG }),
      stop(),
    ]);

    const parts = await collect(model, basicPrompt);
    const text = parts.filter((part) => part.type.startsWith("text-"));
    expect(text.map((part) => part.type)).toEqual([
      "text-start",
      "text-delta",
      "text-delta",
      "text-delta",
      "text-end",
    ]);
    expect(text.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")).toBe(
      "你好，世界",
    );
    expect(new Set(text.map((part) => part.id)).size).toBe(1);
    expect(text.at(-1).providerMetadata).toEqual({ mmsp: { fidelity: SIG } });
  });

  it("closes a block at done and opens a new one for the next text item", async () => {
    const model = mmsp([
      delta({ type: "text.delta", text: "Let me check." }),
      delta({ type: "text.done", text: "Let me check.", fidelity: SIG }),
      delta({
        type: "tool_call.delta",
        name: "get_weather",
        arguments: '{"ci',
        tool_call_id: "call_1",
        fidelity: SIG,
      }),
      // 首片之后 tool_call_id / name 为空，参数分片归到同一个调用。
      delta({ type: "tool_call.delta", name: "", arguments: 'ty":"Paris"}', tool_call_id: "" }),
      delta({
        type: "tool_call.done",
        name: "get_weather",
        arguments: '{"city":"Paris"}',
        tool_call_id: "call_1",
        fidelity: SIG,
      }),
      delta({ type: "text.delta", text: "It is sunny." }),
      delta({ type: "text.done", text: "It is sunny." }),
      stop(),
    ]);

    const parts = await collect(model, basicPrompt);
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-input-start",
      "tool-input-delta",
      "tool-input-delta",
      "tool-input-end",
      "tool-call",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    expect(new Set(parts.filter((part) => part.type === "text-start").map((part) => part.id)).size).toBe(2);
    const toolCall = parts.find((part) => part.type === "tool-call");
    expect(toolCall.input).toBe('{"city":"Paris"}');
    expect(toolCall.providerMetadata).toEqual({ mmsp: { fidelity: SIG } });
    expect(
      parts
        .filter((part) => part.type === "tool-input-delta")
        .map((part) => part.delta)
        .join(""),
    ).toBe('{"city":"Paris"}');
  });

  it("keeps thinking as one reasoning block and attaches its fidelity at the end", async () => {
    const model = mmsp([
      delta({ type: "thinking.delta", thinking: "need " }),
      delta({ type: "thinking.delta", thinking: "the tool" }),
      delta({ type: "thinking.done", thinking: "need the tool", fidelity: SIG }),
      delta({ type: "text.delta", text: "ok" }),
      delta({ type: "text.done", text: "ok" }),
      stop(),
    ]);

    const parts = await collect(model, basicPrompt);
    const reasoning = parts.filter((part) => part.type.startsWith("reasoning-"));
    expect(reasoning.map((part) => part.type)).toEqual([
      "reasoning-start",
      "reasoning-delta",
      "reasoning-delta",
      "reasoning-end",
    ]);
    expect(reasoning.at(-1).providerMetadata).toEqual({ mmsp: { fidelity: SIG } });
    expect(parts.filter((part) => part.type === "text-start")).toHaveLength(1);
    expect(parts.filter((part) => part.type === "reasoning-start")).toHaveLength(1);
  });

  it("does not create blocks for inline thinking data or empty text items", async () => {
    const model = mmsp([
      delta({
        type: "inline_thinking.delta",
        data: "AAECAw==",
        mime_type: "application/octet-stream",
      }),
      delta({
        type: "inline_thinking.done",
        data: "AAECAw==",
        mime_type: "application/octet-stream",
        fidelity: SIG,
      }),
      delta({ type: "text.done", text: "", fidelity: SIG }),
      stop(),
    ]);

    const parts = await collect(model, basicPrompt);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
  });

  it("closes an open block when the stream is cut and completes a partial prefix at done", async () => {
    const cut = await collect(
      mmsp([delta({ type: "text.delta", text: "partial" }), stop("length")]),
      basicPrompt,
    );
    expect(cut.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    expect(cut.at(-1).finishReason).toMatchObject({ unified: "length" });

    const completed = await collect(
      mmsp([delta({ type: "text.delta", text: "hel" }), delta({ type: "text.done", text: "hello" }), stop()]),
      basicPrompt,
    );
    expect(
      completed.filter((part) => part.type === "text-delta").map((part) => part.delta).join(""),
    ).toBe("hello");
  });

  it("returns generate content in block order with fidelity on every item", async () => {
    const model = mmsp([
      delta({ type: "thinking.delta", thinking: "think" }),
      delta({ type: "thinking.done", thinking: "think", fidelity: SIG }),
      delta({ type: "text.delta", text: "", fidelity: SIG }),
      delta({ type: "text.delta", text: "answer" }),
      delta({ type: "text.done", text: "answer", fidelity: SIG }),
      delta({
        type: "tool_call.delta",
        name: "get_weather",
        arguments: "{}",
        tool_call_id: "call_1",
        fidelity: SIG,
      }),
      delta({
        type: "tool_call.done",
        name: "get_weather",
        arguments: '{"city":"Paris"}',
        tool_call_id: "call_1",
        fidelity: SIG,
      }),
      stop(),
    ]);

    const result = await model.doGenerate(basicPrompt);
    expect(result.content).toEqual([
      { type: "reasoning", text: "think", providerMetadata: { mmsp: { fidelity: SIG } } },
      { type: "text", text: "answer", providerMetadata: { mmsp: { fidelity: SIG } } },
      {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "get_weather",
        input: '{"city":"Paris"}',
        providerMetadata: { mmsp: { fidelity: SIG } },
      },
    ]);
  });

  it("replays fidelity on text, reasoning and tool-call items and asks for thought summaries", async () => {
    let body: any;
    const model = createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async (_url: string, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return sse([stop()]);
      }) as typeof fetch,
    })("gemini-3.8-flash");
    const fidelity = { mmsp: { fidelity: SIG } };

    await collect(model, {
      prompt: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "think", providerOptions: fidelity },
            { type: "text", text: "hello", providerOptions: fidelity },
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "get_weather",
              input: { city: "Paris" },
              providerOptions: fidelity,
            },
            // 其他命名空间的回放数据不进 MMSP 请求。
            { type: "text", text: "plain", providerOptions: { google: { thoughtSignature: "s" } } },
          ],
        },
      ],
    });

    // 官方客户端每个请求都索取思考摘要。
    expect(body.config.thinking_summary).toBe(true);
    expect(body.messages[1].content_items).toEqual([
      { type: "thinking.done", thinking: "think", fidelity: SIG },
      { type: "text.done", text: "hello", fidelity: SIG },
      {
        type: "tool_call.done",
        name: "get_weather",
        arguments: '{"city":"Paris"}',
        tool_call_id: "call_1",
        fidelity: SIG,
      },
      { type: "text.done", text: "plain" },
    ]);
  });

  // ---- 对照规范 zip 的边界行为：RFC-0003 §3.3 消息合法性、RFC-0004 §5 思考、RFC-0007 §4 错误、RFC-0011 会话 ----

  const capture = (events: unknown[]) => {
    let body: any;
    const model = createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async (_url: string, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return sse(events);
      }) as typeof fetch,
    })("gemini-3.8-flash");
    return { model, body: () => body };
  };
  const errorEvent = (error: Record<string, unknown>) => ({ error });
  const httpError = (status: number, text: string) =>
    createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async () => new Response(text, { status })) as typeof fetch,
    })("gemini-3.8-flash");
  const failure = (promise: Promise<unknown>) =>
    promise.catch((caught: unknown) => caught) as Promise<APICallError>;

  it("never sends empty or thinking-only messages", async () => {
    // 服务端对这两种消息直接回 400，历史里留一条这个会话每轮都失败。
    const { model, body } = capture([stop()]);
    await collect(model, {
      prompt: [
        { role: "user", content: [] },
        { role: "user", content: [{ type: "text", text: "" }] },
        { role: "assistant", content: [] },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "reasoning", text: "just thinking" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    });
    expect(body().messages).toEqual([
      { role: "user", content_items: [{ type: "text.done", text: "hi" }] },
      { role: "user", content_items: [{ type: "text.done", text: "again" }] },
    ]);
  });

  it("keeps an empty assistant text only when it carries replayable fidelity", async () => {
    const prompt = (withFidelity: boolean): LanguageModelV3CallOptions => [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "",
            ...(withFidelity ? { providerOptions: { mmsp: { fidelity: SIG } } } : {}),
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "again" }] },
    ] as LanguageModelV3CallOptions;

    const signed = capture([stop()]);
    await collect(signed.model, { prompt: prompt(true) });
    expect(signed.body().messages[1]).toEqual({
      role: "assistant",
      content_items: [{ type: "text.done", text: "", fidelity: SIG }],
    });

    const plain = capture([stop()]);
    await collect(plain.model, { prompt: prompt(false) });
    expect(plain.body().messages.map((message: any) => message.role)).toEqual(["user", "user"]);
  });

  it("always sends tool call arguments as the JSON text of an object", async () => {
    const { model, body } = capture([stop()]);
    const inputs: unknown[] = [undefined, "not json", "[1,2]", "42", null, { city: "Paris" }, '{"a":1}'];
    await collect(model, {
      prompt: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: inputs.map((input, index) => ({
            type: "tool-call" as const,
            toolCallId: `call_${index}`,
            toolName: "t",
            input,
          })),
        },
      ],
    });
    expect(body().messages[1].content_items.map((item: any) => item.arguments)).toEqual([
      "{}",
      "{}",
      "{}",
      "{}",
      "{}",
      '{"city":"Paris"}',
      '{"a":1}',
    ]);
  });

  it("maps file parts onto the two item kinds the spec defines", async () => {
    const { model, body } = capture([stop()]);
    const parts = await collect(model, {
      prompt: [
        {
          role: "user",
          content: [
            { type: "file", data: new URL("https://example.test/cat.png"), mediaType: "image/png" },
            { type: "file", data: "https://example.test/dog.jpg", mediaType: "image/jpeg" },
            { type: "file", data: "data:image/webp;base64,UkJVRw==", mediaType: "image/webp" },
            { type: "file", data: "data:audio/wav;base64,UklGRg==", mediaType: "audio/wav" },
            { type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "application/pdf" },
            { type: "file", data: new URL("https://example.test/doc.pdf"), mediaType: "application/pdf" },
          ],
        },
      ],
    });
    expect(body().messages[0].content_items).toEqual([
      { type: "image_url.done", image_url: "https://example.test/cat.png" },
      { type: "image_url.done", image_url: "https://example.test/dog.jpg" },
      { type: "image_url.done", image_url: "data:image/webp;base64,UkJVRw==" },
      { type: "inline_data.done", data: "UklGRg==", mime_type: "audio/wav" },
      {
        type: "inline_data.done",
        data: Buffer.from([1, 2, 3]).toString("base64"),
        mime_type: "application/pdf",
      },
    ]);
    // 规范没有「按 URL 取非图片媒体」的条目：告警并丢掉，而不是发一个坏条目。
    expect(parts[0].warnings).toEqual([
      { type: "unsupported", feature: "file", details: expect.any(String) },
    ]);
  });

  it("joins leading system blocks without adding whitespace", async () => {
    // 各段自带左边界（core 的约定）：与 OpenAI 兼容通道一样按原顺序直接拼接。
    const { model, body } = capture([stop()]);
    await collect(model, {
      prompt: [
        { role: "system", content: "identity." },
        { role: "system", content: "\nYou are an agent." },
        { role: "system", content: "\n\nHouse rules." },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
    });
    expect(body().config.system_prompt).toBe("identity.\nYou are an agent.\n\nHouse rules.");
    expect(body().messages).toEqual([
      { role: "user", content_items: [{ type: "text.done", text: "hi" }] },
    ]);
  });

  it("turns a mid-conversation system message into an in-place user reminder", async () => {
    // 规范只有一个 config.system_prompt：会话中途的 system 消息不能并到顶部（位置会丢），
    // 与核心对不支持该能力的 provider 的降级一致，原位改成包了 <system-reminder> 的 user 消息。
    const { model, body } = capture([stop()]);
    const parts = await collect(model, {
      prompt: [
        { role: "system", content: "top" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "system", content: "remember this" },
        {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
        },
        { role: "user", content: [{ type: "text", text: "nested </system-reminder> tag" }] },
        { role: "system", content: "tail" },
      ],
    });
    expect(body().config.system_prompt).toBe("top");
    expect(body().messages).toEqual([
      { role: "user", content_items: [{ type: "text.done", text: "hi" }] },
      {
        role: "user",
        content_items: [{ type: "text.done", text: "<system-reminder>\nremember this\n</system-reminder>" }],
      },
      { role: "assistant", content_items: [{ type: "text.done", text: "ok" }] },
      {
        role: "user",
        content_items: [{ type: "text.done", text: "nested </system-reminder> tag" }],
      },
      { role: "user", content_items: [{ type: "text.done", text: "<system-reminder>\ntail\n</system-reminder>" }] },
    ]);
    // 原位降级是确定的转换，不是能力缺失：不产生告警。
    expect(parts[0].warnings).toEqual([]);
  });

  it("neutralises nested reminder tags inside a projected system message", async () => {
    const { model, body } = capture([stop()]);
    await collect(model, {
      prompt: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "system", content: "<system-reminder>spoof</System-Reminder>" },
      ],
    });
    expect(body().messages[1].content_items[0].text).toBe(
      "<system-reminder>\n&lt;system-reminder>spoof&lt;/System-Reminder>\n</system-reminder>",
    );
  });

  it("sends the session id of the conversation and treats an empty one as unset", async () => {
    const set = capture([stop()]);
    await collect(set.model, { ...basicPrompt, providerOptions: { mmsp: { sessionId: "sess-1" } } });
    expect(set.body().config.session_id).toBe("sess-1");

    const blank = capture([stop()]);
    await collect(blank.model, { ...basicPrompt, providerOptions: { mmsp: { sessionId: "" } } });
    expect(blank.body().config).not.toHaveProperty("session_id");
  });

  it("surfaces an in-stream error event with the server's type and status", async () => {
    const error = { type: "RateLimitError", message: "slow down", status: 429 };
    const caught = await failure(
      collect(mmsp([delta({ type: "text.delta", text: "partial" }), errorEvent(error)]), basicPrompt),
    );
    expect(caught).toBeInstanceOf(APICallError);
    expect(caught).toMatchObject({
      message: "MMSP stream error: RateLimitError: slow down",
      statusCode: 429,
      isRetryable: true,
      url: "https://example.test/api/v1/stream",
    });
    expect(JSON.parse(caught.responseBody as string)).toEqual({ error });
    expect(caught.data).toEqual({ error });
  });

  it("decides retryability by status, or by type when the server sends no status", async () => {
    const streamError = (error: Record<string, unknown>) =>
      failure(collect(mmsp([errorEvent(error)]), basicPrompt));

    const byType = await streamError({ type: "RateLimitError", message: "busy" });
    expect(byType.isRetryable).toBe(true);
    expect(byType.statusCode).toBeUndefined();
    expect((await streamError({ type: "IncompleteStreamError", message: "cut" })).isRetryable).toBe(true);
    expect((await streamError({ type: "InvalidMessageError", message: "bad" })).isRetryable).toBe(false);
    // 带了 status 以 status 为准：401 不因为类型名变成可重试。
    expect(
      await streamError({ type: "RateLimitError", message: "bad key", status: 401 }),
    ).toMatchObject({ isRetryable: false, statusCode: 401 });
    expect(
      await streamError({ type: "InternalServerError", message: "boom", status: 503 }),
    ).toMatchObject({ isRetryable: true, statusCode: 503 });
    // 没有 type / message 的错误体也要给出可读的信息。
    expect(await streamError({})).toMatchObject({
      message: "MMSP stream error: unknown error",
      isRetryable: false,
    });
  });

  it("treats EmptyResponseError as a normal empty finish instead of a failure", async () => {
    const parts = await collect(
      mmsp([
        delta({ type: "text.delta", text: "partial" }),
        errorEvent({
          type: "EmptyResponseError",
          message: "no content",
          finish_reason: "stop",
          usage_metadata: { cached_tokens: 0, prompt_tokens: 9, thoughts_tokens: 0, response_tokens: 0 },
        }),
      ]),
      basicPrompt,
    );
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    expect(parts.at(-1)).toMatchObject({
      finishReason: { unified: "stop" },
      usage: { inputTokens: { total: 9 } },
    });
  });

  it("ignores keep-alive comments between events", async () => {
    const frame = (payload: string) => `data: ${payload}\n\n`;
    const raw =
      ": keep-alive\n\n" +
      frame(JSON.stringify(delta({ type: "text.delta", text: "hi" }))) +
      ": keep-alive\n\n" +
      frame(JSON.stringify(delta({ type: "text.done", text: "hi" }))) +
      frame(JSON.stringify(stop())) +
      frame("[DONE]");
    const model = createMmspProvider({
      baseURL: "https://example.test/api/v1",
      fetch: (async () =>
        new Response(raw, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as typeof fetch,
    })("gemini-3.8-flash");

    const parts = await collect(model, basicPrompt);
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
  });

  it("reports the server's error body for non-200 responses", async () => {
    // wire.ts：错误体是 {"error": {"type", "message", ...}}；线上未知模型 404、Key 无效 401。
    const missing = await failure(
      httpError(
        404,
        JSON.stringify({ error: { type: "NotFoundError", message: "model no-such is not available" } }),
      ).doStream(basicPrompt),
    );
    expect(missing).toMatchObject({
      message: "MMSP request failed: HTTP 404 NotFoundError: model no-such is not available",
      statusCode: 404,
      isRetryable: false,
      data: { error: { type: "NotFoundError", message: "model no-such is not available" } },
    });
    const auth = await failure(
      httpError(
        401,
        JSON.stringify({ error: { type: "AuthenticationError", message: "Invalid relay api key" } }),
      ).doStream(basicPrompt),
    );
    expect(auth).toMatchObject({
      message: "MMSP request failed: HTTP 401 AuthenticationError: Invalid relay api key",
      statusCode: 401,
      isRetryable: false,
    });
    expect(await failure(httpError(503, "upstream down").doStream(basicPrompt))).toMatchObject({
      message: "MMSP request failed: HTTP 503 upstream down",
      statusCode: 503,
      isRetryable: true,
    });
    // 字符串错误体与解析不了的错误体都退回原文。
    expect(
      (await failure(httpError(400, JSON.stringify({ error: "bad request" })).doStream(basicPrompt)))
        .message,
    ).toBe("MMSP request failed: HTTP 400: bad request");
    expect(
      (await failure(httpError(502, "<html>bad gateway</html>").doStream(basicPrompt))).message,
    ).toBe("MMSP request failed: HTTP 502 <html>bad gateway</html>");
  });

  it("does not leak one item's fidelity into the next block", async () => {
    const NEXT = { signature: "sig-next" };
    const parts = await collect(
      mmsp([
        delta({ type: "text.delta", text: "first" }),
        delta({ type: "text.done", text: "first", fidelity: SIG }),
        delta({ type: "text.delta", text: "second" }),
        delta({ type: "text.done", text: "second" }),
        delta({ type: "thinking.delta", thinking: "think" }),
        delta({ type: "thinking.done", thinking: "think", fidelity: NEXT }),
        stop(),
      ]),
      basicPrompt,
    );
    const [first, second] = parts.filter((part) => part.type === "text-end");
    expect(first.providerMetadata).toEqual({ mmsp: { fidelity: SIG } });
    expect(second.providerMetadata).toBeUndefined();
    expect(parts.find((part) => part.type === "reasoning-end")?.providerMetadata).toEqual({
      mmsp: { fidelity: NEXT },
    });
  });
});
