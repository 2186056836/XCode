// MMSP fidelity 回放与分块端到端：真实 AgentRuntime + SQLite 存储 + AI SDK Adapter，只替换网络层。
// 事件形态取自 2026-12-12 线上实测：思考摘要、多片文字 delta、只带签名的空 delta、带签名的 done 项。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  InMemorySessionEventStore,
  createModelId,
  createModelProviderId,
  createProjectId,
  createSessionId,
  type SessionId,
} from "@zcode/contracts";
import {
  createRegistryModelConfig,
  createRegistryProviderConfig,
  parseModelConfig,
  parseProviderConfig,
} from "@zcode/provider";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { AiSdkModelAdapter } from "../src/model/runner.js";
import { AgentRuntime } from "../../core/src/runtime.js";

const BASE_URL = "https://mmsp.invalid/api/v1";
const PROVIDER_ID = createModelProviderId("custom:mmsp");
const MODEL_ID = createModelId("gemini-3.8-flash");
const SIG_THINK = { signature: "sig-think-opaque" };
const SIG_TEXT = { signature: "sig-text-opaque" };
const SIG_CALL = { signature: "sig-call-opaque" };
const SIG_DONE = { signature: "sig-done-opaque" };

type Store = Awaited<ReturnType<typeof createSqliteSessionStore>>;
type MmspBody = {
  model: string;
  messages: Array<{ role: string; content_items: Array<Record<string, unknown>> }>;
  config: Record<string, unknown>;
};

const delta = (item: Record<string, unknown>) => ({
  role: "assistant",
  event_type: "delta",
  content_items: [item],
  usage_metadata: null,
  finish_reason: null,
});
const stop = (finishReason: string) => ({
  role: "assistant",
  event_type: "stop",
  content_items: [],
  usage_metadata: {
    cached_tokens: 0,
    prompt_tokens: 20,
    thoughts_tokens: 2,
    response_tokens: 5,
  },
  finish_reason: finishReason,
});
const textItem = (text: string, fidelity: object) => [
  ...text.match(/.{1,4}/gu)!.map((chunk) => delta({ type: "text.delta", text: chunk })),
  delta({ type: "text.delta", text: "", fidelity }),
  delta({ type: "text.done", text, fidelity }),
];

// 第一轮：思考摘要 + 文字 + 工具调用，三类条目各带自己的 fidelity。
const TOOL_TURN = [
  delta({ type: "thinking.delta", thinking: "Need " }),
  delta({ type: "thinking.delta", thinking: "the file." }),
  delta({ type: "thinking.done", thinking: "Need the file.", fidelity: SIG_THINK }),
  ...textItem("Checking a.txt.", SIG_TEXT),
  delta({
    type: "tool_call.delta",
    name: "Read",
    arguments: '{"file_path":"a.txt"}',
    tool_call_id: "call_a",
    fidelity: SIG_CALL,
  }),
  delta({
    type: "tool_call.done",
    name: "Read",
    arguments: '{"file_path":"a.txt"}',
    tool_call_id: "call_a",
    fidelity: SIG_CALL,
  }),
  stop("tool_call"),
];
const DONE_TURN = [...textItem("done", SIG_DONE), stop("stop")];

describe.each(["on", "off"] as const)(
  "MMSP fidelity replay (streaming=%s)",
  (modelStreaming) => {
    it("persists one text block per reply and replays fidelity live and after cold resume", async () => {
      const root = await mkdtemp(join(tmpdir(), "zcode-mmsp-fidelity-"));
      const dbPath = join(root, "session.sqlite");
      const sessionID = createSessionId("mmsp-fidelity");
      let store = await createSqliteSessionStore({ dbPath });
      const runtimes: AgentRuntime[] = [];
      const requests: Array<{ url: string; body: MmspBody }> = [];
      try {
        await writeFile(join(root, "a.txt"), "alpha");
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("mmsp"),
          directory: root,
          slug: "mmsp",
          title: "MMSP",
          version: "test",
        });
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          requests.push({ url: request.url, body: await request.json() });
          const events =
            requests.length === 1 ? TOOL_TURN : DONE_TURN;
          const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
          return new Response(`${body}data: [DONE]\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        });
        const createRuntime = () => {
          const runtime = createMmspRuntime({ root, sessionID, store, modelStreaming });
          runtimes.push(runtime);
          return runtime;
        };

        const live = createRuntime();
        await live.executeTurn("Read a.txt");
        // 工具完成后的第二个请求：第一轮的三类条目原样带回各自的 fidelity。
        expect(requests).toHaveLength(2);
        expect(requests[0]!.url).toBe(`${BASE_URL}/stream`);
        // RFC-0011：一个会话一个稳定的 session_id，包括冷恢复后的请求在内每次都带同一个值。
        expect(requests[0]!.body.config.session_id).toBe(sessionID);
        expect(requests[0]!.body.config).toMatchObject({
          thinking_summary: true,
          thinking_level: "low",
        });
        expect(assistantTurn(requests[1]!.body, 0)).toEqual([
          { type: "thinking.done", thinking: "Need the file.", fidelity: SIG_THINK },
          { type: "text.done", text: "Checking a.txt.", fidelity: SIG_TEXT },
          {
            type: "tool_call.done",
            name: "Read",
            arguments: '{"file_path":"a.txt"}',
            tool_call_id: "call_a",
            fidelity: SIG_CALL,
          },
        ]);
        expect(toolResultTurns(requests[1]!.body)).toMatchObject([
          { role: "user", content_items: [{ type: "tool_result.done", tool_call_id: "call_a" }] },
        ]);

        await live.executeTurn("Follow up");
        expect(requests).toHaveLength(3);
        // 追问请求：两轮回复的 fidelity 都保留。
        expect(assistantTurn(requests[2]!.body, 0)).toEqual(
          assistantTurn(requests[1]!.body, 0),
        );
        expect(assistantTurn(requests[2]!.body, 1)).toEqual([
          { type: "text.done", text: "done", fidelity: SIG_DONE },
        ]);
        // fixture 开了 supportsMidConversationSystem：会话中途的 system reminder 投影不并进
        // system_prompt，原位落成包了 <system-reminder> 的 user 消息。
        expect(String(requests[2]!.body.config.system_prompt ?? "")).not.toContain("<system-reminder>");
        expect(requests[2]!.body.messages.some((message) => message.role === "system")).toBe(false);
        const reminders = reminderMessageIndexes(requests[2]!.body);
        expect(reminders.length).toBeGreaterThan(0);
        for (const index of reminders) {
          const previous = requests[2]!.body.messages[index - 1]!;
          const next = requests[2]!.body.messages[index + 1];
          // 锚在 user（含工具结果）之后，下一条是 assistant 或又一条提醒。
          expect(previous.role).toBe("user");
          expect(next === undefined || next.role === "assistant" || reminders.includes(index + 1)).toBe(true);
        }

        // 一次回复只落一个文字块；fidelity 写在 Part.metadata.providerReplay。
        // 用户消息里还有运行时注入的环境文字，只看 assistant 的文字块。
        const parts = (await store.messages({ sessionID }))
          .filter((message) => message.info.role === "assistant")
          .flatMap((message) => message.parts);
        const textParts = parts.filter((part) => part.type === "text");
        expect(textParts.map((part) => part.text)).toEqual(["Checking a.txt.", "done", "done"]);
        expect(textParts[0]).toMatchObject({
          metadata: { providerReplay: { mmsp: { fidelity: SIG_TEXT } } },
        });
        expect(textParts[2]).toMatchObject({
          metadata: { providerReplay: { mmsp: { fidelity: SIG_DONE } } },
        });
        const toolParts = parts.filter((part) => part.type === "tool");
        expect(toolParts.some((part) => JSON.stringify(part.metadata) === JSON.stringify({ providerReplay: { mmsp: { fidelity: SIG_CALL } } }))).toBe(true);
        const reasoningParts = parts.filter((part) => part.type === "reasoning");
        expect(reasoningParts.map((part) => part.text)).toEqual(["Need the file."]);
        expect(reasoningParts[0]).toMatchObject({
          metadata: { mmsp: { fidelity: SIG_THINK } },
        });

        // 冷恢复：与 live 最后一次请求的消息相同。
        live.beginShutdown();
        store.close();
        store = await createSqliteSessionStore({ dbPath });
        const cold = createRuntime();
        await cold.resumeFromStore();
        await cold.executeTurn("Continue");
        expect(requests).toHaveLength(4);
        expect(requests[3]!.body.messages.slice(0, requests[2]!.body.messages.length)).toEqual(
          requests[2]!.body.messages,
        );
        // RFC-0011：一个会话一个稳定的 session_id，包括冷恢复后的请求在内每次都带同一个值。
        expect(requests.map((request) => request.body.config.session_id)).toEqual([
          sessionID,
          sessionID,
          sessionID,
          sessionID,
        ]);
      } finally {
        for (const runtime of runtimes) runtime.beginShutdown();
        vi.unstubAllGlobals();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);

/** 第 index 个 assistant 消息的条目。 */
function assistantTurn(body: MmspBody, index: number): Array<Record<string, unknown>> {
  return body.messages.filter((message) => message.role === "assistant")[index]!.content_items;
}

/** 只含工具结果的 user 消息。 */
function toolResultTurns(body: MmspBody) {
  return body.messages.filter(
    (message) =>
      message.role === "user" &&
      message.content_items.length > 0 &&
      message.content_items.every((item) => item.type === "tool_result.done"),
  );
}

/** 包了 <system-reminder> 的 user 消息下标（会话中途 system 消息的原位降级）。 */
function reminderMessageIndexes(body: MmspBody): number[] {
  return body.messages.flatMap((message, index) =>
    message.role === "user" &&
    message.content_items.some((item) => String(item.text ?? "").startsWith("<system-reminder>"))
      ? [index]
      : [],
  );
}

function createMmspRuntime(input: {
  root: string;
  sessionID: SessionId;
  store: Store;
  modelStreaming: "on" | "off";
}): AgentRuntime {
  const provider = createRegistryProviderConfig(
    parseProviderConfig({
      group: "standard-personal",
      access: { type: "api-key", apiKey: "fixture-key" },
      api: { type: "mmsp", baseUrl: BASE_URL },
    }),
  );
  const model = createRegistryModelConfig(
    parseModelConfig({
      enabled: true,
      properties: {
        requiresMfjsToolSchema: false,
        contextWindow: 1_000_000,
        inputFormat: {
          supportsText: true,
          supportsImage: true,
          supportsVideo: false,
          supportsAudio: false,
          supportsPdf: false,
        },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: {
        reasoningLevel: {
          values: ["low", "medium", "high"],
          map: "{'config': {'thinking_level': reasoningLevel}}",
        },
        maxOutputTokens: { max: 65_536, map: "{'config': {'max_tokens': maxOutputTokens}}" },
      },
    }),
  );
  if (!provider.ok || !model.ok) throw new Error("Invalid MMSP fixture config");
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 } });
  return new AgentRuntime(
    input.sessionID,
    {
      mode: "build",
      modelStreaming: input.modelStreaming,
      workingDirectory: input.root,
      modelSelection: {
        providerId: PROVIDER_ID,
        modelId: MODEL_ID,
        options: { reasoningLevel: "low" },
      },
      memory: { enabled: false },
      compact: { enabled: false },
    },
    {
      sessionStore: input.store,
      eventStore: new InMemorySessionEventStore({ retention: "unbounded" }),
      modelFactory: ({ selection }) =>
        adapter.createModel({
          providerId: selection.providerId,
          modelId: selection.modelId,
          providerConfig: provider.config,
          modelConfig: model.config,
          options: { maxOutputTokens: 65_536, ...selection.options },
        }),
    },
  );
}
