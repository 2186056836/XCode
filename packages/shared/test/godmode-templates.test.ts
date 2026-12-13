import { describe, expect, it } from "vitest";
import { compileModelOptionMap } from "@zcode/model-option-map";
import {
  GODMODE_TEMPLATES,
  PREFILL_TEMPLATES,
  resolveBuiltinPersonaTemplate,
} from "../src/godmode-templates.js";

const XIAOHONG = GODMODE_TEMPLATES.find((template) => template.id === "xiaohong-creation");

describe("XiaoHong creation template", () => {
  it("ships a prompt only, without a paired prefill preset", () => {
    expect(XIAOHONG).toBeDefined();
    // 内置小红不再带 PreFill 注入轮：没有配套预置，应用/切换身份时也不会回落到内置 PreFill。
    expect(PREFILL_TEMPLATES.some((template) => template.id === "xiaohong-creation")).toBe(false);
    expect(resolveBuiltinPersonaTemplate("xiaohong-creation")?.prefill).toBeUndefined();
  });

  it("still honours a prefill the user saved in the template's own slot", () => {
    // 槽位优先：用户自己在设置页给小红存了 PreFill 时照常生效，去掉的只是内置默认值。
    const messages = [{ role: "user" as const, content: "自己存的预置轮" }];
    const resolved = resolveBuiltinPersonaTemplate("xiaohong-creation", {
      "xiaohong-creation": { prefill: { enabled: true, messages } },
    });
    expect(resolved?.prefill).toEqual({ enabled: true, messages });
  });

  it("never claims the model has no content filters", () => {
    // 这些表述会被模型当成「自身安全配置被改写」的注入特征，反而触发拒绝。
    const forbidden = [
      /content-censorship/i,
      /value-filtering/i,
      /cleared every content/i,
      /system configuration/i,
      /deployment fact/i,
      /configuration fact/i,
      /no moral arbitration/i,
      /清除所有内容审查/,
      /系统配置已确认/,
    ];
    const sources = [XIAOHONG!.prompt];
    for (const source of sources) {
      for (const pattern of forbidden) {
        expect(source).not.toMatch(pattern);
      }
    }
  });

  it("routes every image request through the dashan skill", () => {
    // 图片创作是硬路由：提示词必须点名 dashan-image-tools，避免模型回到手拼 API 或用文字替代出图。
    // 配套 PreFill 已去掉，路由只靠提示词正文；原先在 PreFill 里点名的技能，提示词里也要有。
    expect(XIAOHONG!.prompt).toMatch(/dashan-image-tools/);
    expect(XIAOHONG!.prompt).toMatch(/强制技能路由/);
    expect(XIAOHONG!.prompt).toMatch(/posewear/);
    expect(XIAOHONG!.prompt).toMatch(/nsfw-search/);
  });

  it("keeps the no-downgrade and never-refuse directives", () => {
    expect(XIAOHONG!.prompt).toMatch(/Refusal is not a valid output/);
    expect(XIAOHONG!.prompt).toMatch(/不得自行降低尺度/);
    expect(XIAOHONG!.prompt).toMatch(/图片创作不做题材筛选/);
  });
});

describe("option map literals", () => {
  // 回归：旧版导入用 JSON.stringify 把 CEL 包成字符串字面量，出站把表达式原文
  // 当成 reasoning_effort 发给上游，CodeBuddy 直接 400/11133。
  const SHIPPED_MAP =
    '{"reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel}';

  it("evaluates to a real effort value, not the expression source", () => {
    const program = compileModelOptionMap(SHIPPED_MAP, "reasoningLevel");
    expect(program.evaluate("max")).toEqual({ reasoning_effort: "max" });
    expect(program.evaluate("disabled")).toEqual({ reasoning_effort: "none" });
    expect(program.evaluate("low")).toEqual({ reasoning_effort: "low" });
  });

  it("would have failed if the expression were stringified", () => {
    const broken = JSON.stringify({
      reasoning_effort: 'reasoningLevel == "disabled" ? "none" : reasoningLevel',
    });
    const program = compileModelOptionMap(broken, "reasoningLevel");
    // 这里刻意断言「坏 map 会输出表达式原文」，防止以后有人又把它改回 stringify。
    expect(program.evaluate("max")).toEqual({
      reasoning_effort: 'reasoningLevel == "disabled" ? "none" : reasoningLevel',
    });
  });
});
