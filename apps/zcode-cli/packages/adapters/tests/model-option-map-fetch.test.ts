import { describe, expect, it, vi } from "vitest";
import { compileModelOptionMaps, type JsonObject, type ModelOptionValues } from "@zcode/model-option-map";
import { createModelOptionMapFetch, type RawRequestBodyCapture } from "../src/model/model-option-map-fetch.js";

/**
 * Option Map 是 reasoning / max-output 请求字段的唯一权威，适配器自己的 body 里没有
 * max_tokens。模型未声明输出上限时（MMSP 网关），超限只回一句不透明的 400，所以
 * 「400 就去掉 max-output 映射字段重发一次」必须落在这一层。
 */

const specs = {
  reasoningLevel: { map: "{'config': {'thinking_level': reasoningLevel}}" },
  maxOutputTokens: { map: "{'config': {'max_tokens': maxOutputTokens}}" },
};
const values: ModelOptionValues = { reasoningLevel: "max", maxOutputTokens: 128_000 };
const body: JsonObject = {
  model: "gemini-3.8-flash",
  messages: [{ role: "user", content_items: [{ type: "text.done", text: "hi" }] }],
  config: { system_prompt: "be brief" },
};

function makeFetch(responses: Array<Response | (() => Response)>) {
  const sent: string[] = [];
  const fetch = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
    // Request 实例形态下 init 为空，请求体只能从 Request 本身读。
    sent.push(init?.body !== undefined ? String(init.body) : await (request as Request).text());
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return typeof next === "function" ? next() : next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, sent, fetchMock: fetch };
}

const rejected = () => new Response(JSON.stringify({ error: { type: "InvalidRequestError" } }), { status: 400 });
const accepted = () => new Response("data: [DONE]\n\n", { status: 200 });
const parse = (text: string) => JSON.parse(text) as { config: Record<string, unknown> };

describe("CompiledModelOptionMaps.applyWithoutMaxOutputTokens", () => {
  const maps = compileModelOptionMaps(specs);

  it("keeps the reasoning option and removes the field the max-output map writes", () => {
    const applied = maps.apply(body, values);
    expect(applied.config).toMatchObject({ thinking_level: "max", max_tokens: 128_000 });

    const reduced = maps.applyWithoutMaxOutputTokens(body, values);
    expect(reduced.config).not.toHaveProperty("max_tokens");
    expect(reduced.config).toMatchObject({ system_prompt: "be brief", thinking_level: "max" });
    expect(reduced.messages).toEqual(body.messages);
  });

  it("removes a max-output field even when the adapter put it there itself", () => {
    const reduced = maps.applyWithoutMaxOutputTokens(
      { ...body, config: { system_prompt: "be brief", max_tokens: 4096 } },
      values,
    );
    expect(reduced.config).not.toHaveProperty("max_tokens");
  });

  it("does not mutate the input body", () => {
    const snapshot = JSON.stringify(body);
    maps.apply(body, values);
    maps.applyWithoutMaxOutputTokens(body, values);
    expect(JSON.stringify(body)).toBe(snapshot);
  });
});

describe("createModelOptionMapFetch max-output fallback", () => {
  const maps = compileModelOptionMaps(specs);

  it("retries without max_tokens when the first attempt is rejected with 400", async () => {
    const { fetch, sent } = makeFetch([rejected, accepted]);
    const capture: RawRequestBodyCapture = {};
    const onMaxOutputTokensFallback = vi.fn();
    const wrapped = createModelOptionMapFetch({
      capture,
      fetch,
      maps,
      values,
      retryWithoutMaxOutputTokens: true,
      onMaxOutputTokensFallback,
    });

    const response = await wrapped("https://example.test/stream", { method: "POST", body: JSON.stringify(body) });

    expect(response.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(parse(sent[0]!).config).toMatchObject({ thinking_level: "max", max_tokens: 128_000 });
    expect(parse(sent[1]!).config).toMatchObject({ thinking_level: "max", system_prompt: "be brief" });
    expect(parse(sent[1]!).config).not.toHaveProperty("max_tokens");
    // 调试日志记录的应当是真正成功的请求体。
    expect(capture.body?.config).not.toHaveProperty("max_tokens");
    expect(onMaxOutputTokensFallback).toHaveBeenCalledWith(128_000);
  });

  it("sends a single patched request when the upstream accepts it", async () => {
    const { fetch, sent, fetchMock } = makeFetch([accepted]);

    const response = await createModelOptionMapFetch({
      fetch,
      maps,
      values,
      retryWithoutMaxOutputTokens: true,
    })("https://example.test/stream", { method: "POST", body: JSON.stringify(body) });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parse(sent[0]!).config.max_tokens).toBe(128_000);
  });

  it("is disabled by default so other providers keep their exact behaviour", async () => {
    const { fetch, fetchMock } = makeFetch([rejected]);

    const response = await createModelOptionMapFetch({ fetch, maps, values })(
      "https://example.test/stream",
      { method: "POST", body: JSON.stringify(body) },
    );

    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns the original rejection when the retry fails too", async () => {
    const first = rejected();
    const { fetch, sent } = makeFetch([first, () => rejected()]);
    const onMaxOutputTokensFallback = vi.fn();
    const capture: RawRequestBodyCapture = {};

    const response = await createModelOptionMapFetch({
      capture,
      fetch,
      maps,
      values,
      retryWithoutMaxOutputTokens: true,
      onMaxOutputTokensFallback,
    })("https://example.test/stream", { method: "POST", body: JSON.stringify(body) });

    expect(response).toBe(first);
    expect(sent).toHaveLength(2);
    expect(onMaxOutputTokensFallback).not.toHaveBeenCalled();
    expect(capture.body?.config).toHaveProperty("max_tokens", 128_000);
  });

  it("does not retry when the max-output map writes no field", async () => {
    const { fetch, fetchMock } = makeFetch([rejected]);
    const noopMaps = compileModelOptionMaps({ ...specs, maxOutputTokens: { map: "{}" } });

    const response = await createModelOptionMapFetch({
      fetch,
      maps: noopMaps,
      values,
      retryWithoutMaxOutputTokens: true,
    })("https://example.test/stream", { method: "POST", body: JSON.stringify(body) });

    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries from a cloned Request when the caller passes a Request instance", async () => {
    const { fetch, sent } = makeFetch([rejected, accepted]);
    const request = new Request("https://example.test/stream", {
      method: "POST",
      body: JSON.stringify(body),
    });

    const response = await createModelOptionMapFetch({
      fetch,
      maps,
      values,
      retryWithoutMaxOutputTokens: true,
    })(request);

    expect(response.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(parse(sent[1]!).config).not.toHaveProperty("max_tokens");
  });
});
