import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  createTurnId,
  DeferredToolCallInputSchema,
  type McpPort,
} from "@zcode/contracts";
import { createMcpToolEntry } from "../src/mcp/index.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { resolveDeferredToolCall } from "../src/tool/deferred-call.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { deferredToolCallEntry } from "../src/tool/handlers/deferred-tool-call.js";
import { toolSearchToolEntry } from "../src/tool/handlers/tool-search.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { buildToolExposure } from "../src/tool/search/exposure.js";
import type { ToolEntry } from "../src/tool/types.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";

function fixture(targetOverrides: Partial<ToolEntry> = {}) {
  const registry = createToolRegistry();
  const handler = vi.fn(async () => "done");
  const target: ToolEntry = {
    ...toolSearchToolEntry,
    aliases: undefined,
    metadata: {
      ...toolSearchToolEntry.metadata,
      name: "SlowTool",
      shouldDefer: true,
      timeoutMs: 30_000,
    },
    inputSchema: {
      type: "object",
      properties: { value: { type: "number" } },
      additionalProperties: false,
    },
    runtimeInputSchema: undefined,
    runtimeOutputSchema: undefined,
    outputSchema: {},
    formatModelContent: undefined,
    permission: undefined,
    timeout: { defaultMs: 30_000, allowCallOverride: false },
    handler,
    ...targetOverrides,
  };
  registry.register(toolSearchToolEntry);
  registry.register(deferredToolCallEntry);
  registry.register(target);
  const model = createTestRuntimeModel({
    generateText: async () => ({ text: "", finishReason: "stop", usage: {} }),
  });
  const toolSearch = buildToolExposure({
    model,
    mode: "local",
    tools: registry.toContracts(),
    registry,
    entries: [],
  }).context;
  const executor = createToolExecutor({
    registry,
    permissionService: new PermissionService(defaultPermissionConfig),
    sessionId: createSessionId("deferred-timeout"),
    turnId: createTurnId("turn"),
    getMode: () => "yolo",
    emitEvent: async () => {},
  });
  const call = (timeout?: number) => ({
    id: "call-slow",
    name: "DeferredToolCall",
    input: {
      name: target.metadata.name,
      input: { value: 1 },
      ...(timeout === undefined ? {} : { timeout }),
    },
  });
  return { registry, handler, target, executor, toolSearch, call };
}

afterEach(() => vi.useRealTimers());

describe("DeferredToolCall timeout", () => {
  it.each([0, -1, 1.5, 600_001, Number.NaN, Number.POSITIVE_INFINITY, "120000", null])(
    "rejects invalid timeout before invoking the target: %s",
    async (timeout) => {
      const { executor, toolSearch, call, handler } = fixture();
      const original = call();
      const result = await executor.execute(
        { ...original, input: { ...original.input, timeout } },
        { toolSearch },
      );
      expect(result.success).toBe(false);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("accepts the documented bounds and preserves legacy calls", () => {
    for (const timeout of [1, 600_000, undefined]) {
      expect(
        DeferredToolCallInputSchema.safeParse({ name: "SlowTool", input: {}, timeout }).success,
      ).toBe(true);
    }
  });

  it("preserves the requested budget when unwrapped twice, including the Defer alias", () => {
    const { registry, toolSearch, call } = fixture();
    const original = { ...call(120_000), name: "Defer" };
    const result = resolveDeferredToolCall(original, toolSearch, registry);
    expect(result.error).toBeUndefined();
    expect(result.call).toMatchObject({
      name: "SlowTool",
      input: { value: 1 },
      deferredToolTimeoutMs: 120_000,
    });
    expect(resolveDeferredToolCall(result.call, toolSearch, registry).call).toBe(result.call);
    expect(original.input).toEqual({ name: "SlowTool", input: { value: 1 }, timeout: 120_000 });
  });

  it("executes beyond 30 seconds and passes the effective budget outside target input", async () => {
    vi.useFakeTimers();
    let receivedInput: unknown;
    let receivedBudget: number | undefined;
    const { executor, toolSearch, call } = fixture({
      handler: async (input, context) => {
        receivedInput = input;
        receivedBudget = context.timeoutMs;
        await new Promise((resolve) => setTimeout(resolve, 45_000));
        return "done";
      },
    });
    const result = executor.execute(call(120_000), { toolSearch });
    await vi.advanceTimersByTimeAsync(45_001);
    expect((await result).success).toBe(true);
    expect(receivedInput).toEqual({ value: 1 });
    expect(receivedBudget).toBe(120_000);
  });

  it.each([
    { requested: undefined, cap: undefined, expected: 30_000 },
    { requested: 1000, cap: undefined, expected: 1000 },
    { requested: 120_000, cap: 45_000, expected: 45_000 },
  ])(
    "cancels at the default, requested, or capped deadline: %j",
    async ({ requested, cap, expected }) => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      const { executor, toolSearch, call } = fixture({
        timeout: { defaultMs: 30_000, allowCallOverride: false, ...(cap ? { maxMs: cap } : {}) },
        handler: async (_input, context) => {
          signal = context.abortSignal;
          return new Promise((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
          });
        },
      });
      const result = executor.execute(call(requested), { toolSearch });
      await vi.advanceTimersByTimeAsync(expected + 1);
      expect(signal?.aborted).toBe(true);
      const outcome = await result;
      expect(outcome.success).toBe(false);
      expect(outcome.error?.message).toContain(`timed out after ${expected}ms`);
    },
  );

  it("preserves no-deadline target semantics and parent cancellation", async () => {
    vi.useFakeTimers();
    let budget: number | undefined;
    const { executor, toolSearch, call } = fixture({
      timeout: { kind: "none" },
      handler: async (_input, context) => {
        budget = context.timeoutMs;
        return new Promise((_resolve, reject) =>
          context.abortSignal.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          }),
        );
      },
    });
    const controller = new AbortController();
    let settled = false;
    const result = executor
      .execute(call(1000), { toolSearch, signal: controller.signal })
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    await vi.advanceTimersByTimeAsync(35_000);
    expect(settled).toBe(false);
    expect(budget).toBeUndefined();
    controller.abort();
    expect((await result).success).toBe(false);
  });

  it("preserves long target defaults and cleanup grace when applying a wrapper budget", async () => {
    const { executor, toolSearch, call } = fixture({
      timeout: {
        defaultMs: 900_000,
        maxMs: 950_000,
        allowCallOverride: false,
        cleanupGraceMs: 2000,
      },
      handler: async (_input, context) => ({ timeout: context.timeoutMs }),
    });
    expect((await executor.execute(call(), { toolSearch })).output).toEqual({ timeout: 902_000 });
    expect((await executor.execute(call(120_000), { toolSearch })).output).toEqual({
      timeout: 122_000,
    });
  });

  it("passes the extended deadline to the real MCP bridge without changing server arguments", async () => {
    vi.useFakeTimers();
    const callTool = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 45_000));
      return { content: [{ type: "text" as const, text: "done" }] };
    });
    const entry = createMcpToolEntry(
      "mcp__test__slow",
      {
        serverName: "test",
        toolName: "slow",
        name: "mcp__test__slow",
        inputSchema: {
          type: "object",
          properties: { value: { type: "number" } },
          additionalProperties: false,
        },
      },
      { callTool } as unknown as McpPort,
      false,
    );
    const { executor, toolSearch, call } = fixture(entry);
    const result = executor.execute(call(120_000), { toolSearch });
    await vi.advanceTimersByTimeAsync(45_001);
    expect((await result).success).toBe(true);
    expect(callTool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ serverName: "test", toolName: "slow", arguments: { value: 1 } }),
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
  });
});
