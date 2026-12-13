import { describe, expect, it } from "vitest";
import {
  createModelId,
  createModelProviderId,
  createSessionId,
  modelMessageContentToText,
} from "@zcode/contracts";

import { buildExploreAgentPrompt } from "../src/subagent/explore.js";
import { buildGeneralPurposeSystemPrompt } from "../src/subagent/general-purpose.js";
import {
  SubagentContextBuilder,
  type SubagentContextBuilderConfig,
} from "../src/subagent/context-builder.js";
import { isOfficialSystemPromptProvider } from "../src/context/sections/cli-prefix.js";
import {
  SECURITY_NOTICE,
  buildHarnessBlock,
} from "../src/context/sections/identity.js";
import {
  buildWorkflowActorIdentitySection,
} from "../src/context/sections/workflow-actor.js";
import { ContextBuilder } from "../src/context/builder.js";
import { createContextBuilderFromSnapshot } from "../src/runtime/methods/context.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

/**
 * start-plan 端点对 system 逐字校验，任何改写（含 fork 品牌 XCode）都会触发
 * 405「不支持此客户端，请使用官方 ZCode 客户端」。主聊天早已走官方分支；
 * 这组用例把「start-plan 下的子代理 / 工作流子代理 / 连通性探测同样是官方原文」钉住。
 */
const OFFICIAL_PREFIX = "You are ZCode, an interactive agent";
const FORK_PREFIX = "You are XCode, an interactive agent";
const baseEnvInfo = {
  cwd: "/tmp",
  platform: "win32",
  shell: "bash",
  osVersion: "test",
  nodeVersion: "v24",
  isGitRepository: false,
} as const;

function buildConfig(overrides: Partial<SubagentContextBuilderConfig> = {}): SubagentContextBuilderConfig {
  return {
    agentPrompt: "You are a helper.",
    envInfo: { ...baseEnvInfo },
    ...overrides,
  };
}

function systemTexts(request: any): string[] {
  return request.messages
    .filter((message: any) => message.role === "system")
    .map((message: any) => modelMessageContentToText(message.content));
}

describe("isOfficialSystemPromptProvider", () => {
  it("start-plan 两个 provider 命中", () => {
    expect(isOfficialSystemPromptProvider("account:zai-start-plan")).toBe(true);
    expect(isOfficialSystemPromptProvider("account:bigmodel-start-plan")).toBe(true);
  });

  it("其余 provider 不命中", () => {
    expect(isOfficialSystemPromptProvider("other:qoder")).toBe(false);
    expect(isOfficialSystemPromptProvider(undefined)).toBe(false);
  });
});

describe("子代理官方提示词", () => {
  it("officialSystemPrompt 时 CLI prefix 用官方 ZCode 身份行", () => {
    const result = new SubagentContextBuilder(
      buildConfig({ officialSystemPrompt: true }),
    ).build();
    const firstSystem = result.systemMessages[0]?.content ?? "";
    expect(firstSystem).toBe(OFFICIAL_PREFIX);
    expect(firstSystem).not.toMatch(/XCode/);
  });

  it("默认仍是 fork 的 XCode 身份行", () => {
    const result = new SubagentContextBuilder(buildConfig()).build();
    expect(result.systemMessages[0]?.content).toBe(FORK_PREFIX);
  });

  it("officialSystemPrompt 时整组 system 消息不含 XCode", () => {
    const result = new SubagentContextBuilder(
      buildConfig({ officialSystemPrompt: true, agentPrompt: "Do the research." }),
    ).build();
    for (const message of result.systemMessages) {
      expect(message.content).not.toMatch(/XCode/);
    }
  });

  it("运行时按 provider 判定：start-plan 的子代理上下文拿到 officialSystemPrompt", () => {
    // createContextBuilderFromSnapshot 的子代理分支此前没有传这个判定，官方分支成了死代码。
    const build = (providerId: string) => {
      const runtime = {
        config: {
          subagentContext: { agentPrompt: "You are a helper." },
          totalTokensReminder: { enabled: false },
        },
      } as never;
      return createContextBuilderFromSnapshot
        .call(runtime, { envInfo: { ...baseEnvInfo }, currentDate: "2026-12-12" } as never, undefined, {
          model: { providerId: createModelProviderId(providerId) } as never,
        })
        .build();
    };
    expect(build("account:zai-start-plan").systemMessages[0]?.content).toBe(OFFICIAL_PREFIX);
    expect(build("account:bigmodel-start-plan").systemMessages[0]?.content).toBe(OFFICIAL_PREFIX);
    expect(build("other:qoder").systemMessages[0]?.content).toBe(FORK_PREFIX);
  });

  it.each([
    {
      label: "general-purpose",
      subagentType: undefined as string | undefined,
      identity: "You are an agent for ZCode CLI.",
    },
    {
      label: "Explore",
      subagentType: "Explore",
      identity:
        "You are ZCode Explore, a file search and codebase research specialist for ZCode CLI.",
    },
  ])(
    "start-plan 上的内置 $label 子代理：整组 system 是官方原文，不含 fork 品牌",
    async ({ label, subagentType, identity }) => {
      const childRequests: any[] = [];
      let parentCallCount = 0;
      const runtime = createTestAgentRuntime(
        createSessionId(`runtime-official-${label}`),
        {
          mode: "build",
          modelSelection: {
            providerId: createModelProviderId("provider-main"),
            modelId: createModelId("main-model"),
          },
          workingDirectory: "/workspace/project",
          subagents: {
            builtInModelSelectionOverrides: {
              [label]: { providerId: "account:zai-start-plan", modelId: "GLM-5.4" },
            },
          },
        },
        {
          eventStore: createTestSessionEventStore(),
          modelFactory: createTestModelFactory({
            async generateText(request: any) {
              const toolNames = (request.tools ?? []).map((tool: any) => tool.name);
              if (toolNames.includes("Agent")) {
                parentCallCount++;
                if (parentCallCount === 1) {
                  return {
                    finishReason: "tool-calls",
                    providerMetadata: undefined,
                    text: "",
                    toolCalls: [
                      {
                        id: `call_official_${label}`,
                        name: "Agent",
                        input: {
                          description: `Check ${label} official prompt`,
                          prompt: "Check the configured model override.",
                          ...(subagentType ? { subagent_type: subagentType } : {}),
                        },
                      },
                    ],
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  };
                }
                return {
                  finishReason: "stop",
                  providerMetadata: undefined,
                  text: "done",
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                };
              }
              childRequests.push(request);
              return {
                finishReason: "stop",
                providerMetadata: undefined,
                text: `${label} ran.`,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            },
          } as never),
        },
      );

      await runtime.executeTurn(`Use ${label}`);

      expect(childRequests).toHaveLength(1);
      const [first, second] = systemTexts(childRequests[0]);
      // 第 1 块逐字等于官方身份行；第 2 块以官方 agent prompt 开头。
      expect(first).toBe(OFFICIAL_PREFIX);
      expect(second.startsWith(`\n${identity}`)).toBe(true);
      for (const text of systemTexts(childRequests[0])) {
        expect(text).not.toMatch(/XCode/);
      }
    },
  );
});

describe("Explore 身份行品牌", () => {
  it("official 用上游原文（ZCode Explore / ZCode CLI）", () => {
    const prompt = buildExploreAgentPrompt({ official: true });
    expect(prompt).toContain(
      "You are ZCode Explore, a file search and codebase research specialist for ZCode CLI.",
    );
    expect(prompt).not.toMatch(/XCode/);
  });

  it("默认保持 fork 品牌", () => {
    const prompt = buildExploreAgentPrompt({});
    expect(prompt).toContain("You are XCode Explore");
    expect(prompt).toContain("for XCode CLI");
  });

  it("official 与默认的其余正文一致（只有品牌行不同）", () => {
    const official = buildExploreAgentPrompt({ official: true });
    const fork = buildExploreAgentPrompt({});
    const strip = (s: string) => s.replace(/ZCode/g, "@B@").replace(/XCode/g, "@B@");
    expect(strip(official)).toBe(strip(fork));
  });
});

describe("general-purpose 身份行品牌", () => {
  it("official 用上游原文（an agent for ZCode CLI），不含 fork 品牌", () => {
    const prompt = buildGeneralPurposeSystemPrompt({ official: true });
    expect(prompt.startsWith("You are an agent for ZCode CLI.")).toBe(true);
    expect(prompt).not.toMatch(/XCode/);
  });

  it("默认保持 fork 品牌，且与 official 只差品牌词", () => {
    const official = buildGeneralPurposeSystemPrompt({ official: true });
    const fork = buildGeneralPurposeSystemPrompt();
    expect(fork.startsWith("You are an agent for XCode CLI.")).toBe(true);
    expect(official.replace(/ZCode/g, "@B@")).toBe(fork.replace(/XCode/g, "@B@"));
  });
});

describe("工作流子代理身份段", () => {
  const actor = { name: "scout", persona: "You are careful." };

  it("官方模式按上游位置带回 SECURITY_NOTICE：persona 之后、Harness 之前", () => {
    const content = buildWorkflowActorIdentitySection(actor, true, true).content;
    const personaAt = content.indexOf(actor.persona);
    const noticeAt = content.indexOf(SECURITY_NOTICE);
    const harnessAt = content.indexOf(buildHarnessBlock(true));
    expect(noticeAt).toBeGreaterThan(personaAt);
    expect(harnessAt).toBeGreaterThan(noticeAt);
    expect(content).toMatch(/\n\nIMPORTANT: Assist with authorized security testing/);
  });

  it("非官方模式不带官方安全声明（fork 身份段）", () => {
    const content = buildWorkflowActorIdentitySection(actor, true).content;
    expect(content).not.toContain(SECURITY_NOTICE);
    expect(content).toContain(buildHarnessBlock(true));
  });

  it("官方模式的身份段与上游同构：开场 + persona + 安全声明 + Harness + 契约", () => {
    const content = buildWorkflowActorIdentitySection(actor, false, true).content;
    const expected = [
      `You are a subagent inside a dynamic workflow run, named "scout". A script created you and hands you work one ask at a time; the script — not a person — consumes what you return. There is no user in this conversation to talk to.`,
      "",
      actor.persona,
      "",
      SECURITY_NOTICE,
      "",
      buildHarnessBlock(false),
      "",
      content.slice(content.indexOf("# Working inside a workflow")),
    ].join("\n");
    expect(content).toBe(expected);
  });

  it("builder 只推一次工作流身份段，并随官方模式带上安全声明", () => {
    const build = (officialSystemPrompt: boolean) =>
      new ContextBuilder({
        workflowActor: actor,
        officialSystemPrompt,
        envInfo: { ...baseEnvInfo },
      } as never)
        .setToolRegistry({ list: () => [] } as never)
        .build();
    const official = build(true);
    const identitySections = official.sections.filter(
      (section) => section.source === "workflow_actor_identity",
    );
    // 此前误推两次（第二份不带 MCS 判定），上游只有一份。
    expect(identitySections).toHaveLength(1);
    expect(identitySections[0]!.content).toContain(SECURITY_NOTICE);
    expect(
      build(false).sections.find((section) => section.source === "workflow_actor_identity")!.content,
    ).not.toContain(SECURITY_NOTICE);
  });
});

describe("连通性探测", () => {
  const probe = async (providerId: string) => {
    const requests: any[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId(`official-connectivity-${providerId}`),
      {
        mode: "build",
        modelSelection: {
          providerId: createModelProviderId("provider-main"),
          modelId: createModelId("main-model"),
        },
        workingDirectory: "/workspace/project",
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            requests.push(request);
            return {
              finishReason: "stop",
              providerMetadata: undefined,
              text: "hi",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );
    await runtime.testModelConnectivity({
      selection: { providerId: createModelProviderId(providerId), modelId: createModelId("GLM-5.4") },
    });
    return requests;
  };

  it("start-plan 上的探测词是官方原文（fork 品牌会被网关判 405）", async () => {
    const requests = await probe("account:zai-start-plan");
    expect(requests).toHaveLength(1);
    expect(requests[0].messages).toEqual([
      { role: "system", content: "You are ZCode connectivity probe." },
      { role: "user", content: "hi" },
    ]);
  });

  it("其他 provider 的探测词保持 fork 品牌", async () => {
    const requests = await probe("other:qoder");
    expect(requests[0].messages[0]).toEqual({
      role: "system",
      content: "You are XCode connectivity probe.",
    });
  });
});
