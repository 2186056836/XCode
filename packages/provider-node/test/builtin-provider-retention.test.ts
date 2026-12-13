import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { NodeZCodeBuiltinProviderConfigSource } from "../src/zcode-builtin-provider-config-source.js";
import {
  decodeZCodeBuiltinRelease,
  retainBundledProviders,
  type ZCodeBuiltinRelease,
} from "../src/zcode-builtin-release.js";

/**
 * 远端 Built-in Release 只发布官方供应商；XCode fork 的 free:* / other:* 只存在于本地
 * Bundled。远端 revision 超过本地后（2026-11-23 线上是 48 vs 本地 44），裸替换会把这些
 * 供应商整族删掉，模型设置里的免费供应商和「供应商绑定出口」入口一起消失。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const bundledOutside = join(repoRoot, "config", "provider", "zcode-builtin.json");
const tempDirs: string[] = [];

async function readBundledInput(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(bundledOutside, "utf8")) as Record<string, unknown>;
}

function withProviderRules(
  input: Record<string, unknown>,
  mutate: (rules: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  revision: number,
): Record<string, unknown> {
  const clone = structuredClone(input) as {
    revision: number;
    config: { providerConfigRules: { providerRules: Array<Record<string, unknown>> } };
  };
  clone.revision = revision;
  clone.config.providerConfigRules.providerRules = mutate(
    clone.config.providerConfigRules.providerRules,
  );
  return clone as unknown as Record<string, unknown>;
}

/** 模拟官方远端：只保留 account:*，并把一个既有供应商改成远端版本。 */
function remoteInput(bundled: Record<string, unknown>, revision: number): Record<string, unknown> {
  return withProviderRules(
    bundled,
    (rules) =>
      rules
        .filter((rule) => String(rule.providerId).startsWith("account:"))
        .map((rule) =>
          rule.providerId === "account:zai-start-plan"
            ? { ...rule, providerName: "Remote Start Plan" }
            : rule,
        ),
    revision,
  );
}

/** 模拟不认识 MMSP 的官方远端：模型规则里没有 fork 专有的 mmsp API 规则。 */
function withoutMmspModelApiRule(input: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(input) as {
    config: { modelConfigRules: { modelApiRules: Array<Record<string, unknown>> } };
  };
  clone.config.modelConfigRules.modelApiRules = clone.config.modelConfigRules.modelApiRules.filter(
    (rule) => rule.apiTypeMatch !== "mmsp",
  );
  return clone as unknown as Record<string, unknown>;
}

async function writeReleaseFixture(
  input: Record<string, unknown>,
): Promise<{ directory: string; filePath: string }> {
  const directory = await mkdtemp(join(tmpdir(), "zcode-builtin-retention-"));
  tempDirs.push(directory);
  const filePath = join(directory, "release.json");
  await writeFile(filePath, JSON.stringify(input), "utf8");
  return { directory, filePath };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("XCode Built-in fork provider retention", () => {
  it("keeps fork-only providers while remote wins for shared providers", async () => {
    const bundled = decodeZCodeBuiltinRelease(await readBundledInput());
    const remote = decodeZCodeBuiltinRelease(remoteInput(await readBundledInput(), 999));
    const merged: ZCodeBuiltinRelease = retainBundledProviders(bundled, remote);

    expect(merged.revision).toBe(999);
    const providerIds = merged.config.providers.keys();
    expect(providerIds).toEqual(
      expect.arrayContaining([
        "free:opencode-free",
        "free:kilo-free",
        "free:mouming-ai",
        "other:qoder",
      ]),
    );
    expect(merged.config.providers.keys().length).toBe(bundled.config.providers.keys().length);
    expect(merged.config.providers.get("free:opencode-free")?.group).toBe("free");
    // 同名供应商以远端为准。
    expect(merged.config.providers.getRule("account:zai-start-plan")?.providerName).toBe(
      "Remote Start Plan",
    );
    // Template 与模型规则不因补齐 Provider 而回退到本地版本。
    expect(merged.config.providerTemplates).toBe(remote.config.providerTemplates);
    expect(merged.config.modelConfigRules).toBe(remote.config.modelConfigRules);
  });

  it("keeps fork-only mmsp model api rules when remote release drops them", async () => {
    const bundled = decodeZCodeBuiltinRelease(await readBundledInput());
    const remote = decodeZCodeBuiltinRelease(
      withoutMmspModelApiRule(remoteInput(await readBundledInput(), 999)),
    );
    expect(
      remote.config.modelConfigRules
        .rules()
        .some((rule) => rule.type === "model-api" && rule.apiTypeMatch === "mmsp"),
    ).toBe(false);

    const merged = retainBundledProviders(bundled, remote);
    expect(merged.config.modelConfigRules).not.toBe(remote.config.modelConfigRules);
    const mergedRules = merged.config.modelConfigRules.rules();
    expect(
      mergedRules.some((rule) => rule.type === "model-api" && rule.apiTypeMatch === "mmsp"),
    ).toBe(true);
    // 官方规则仍以远端为准，不能借机回填上游已删除的规则。
    const official = (rules: typeof mergedRules) =>
      rules.filter((rule) => rule.type !== "model-api" || rule.apiTypeMatch !== "mmsp");
    expect(official(mergedRules)).toEqual(official(remote.config.modelConfigRules.rules()));
  });

  it("heals an already poisoned active release on read and stays idempotent", async () => {
    const bundledInput = await readBundledInput();
    const bundled = await writeReleaseFixture(bundledInput);
    const activeDirectory = join(bundled.directory, "endpoint");
    await mkdir(activeDirectory, { recursive: true });
    const activePath = join(activeDirectory, "zcode-builtin.json");
    await writeFile(activePath, JSON.stringify(remoteInput(bundledInput, 999)), "utf8");

    const source = new NodeZCodeBuiltinProviderConfigSource({
      bundledFilePath: bundled.filePath,
      activeFilePath: activePath,
      watch: false,
    });

    const snapshot = await source.read();
    expect(snapshot.revision.startsWith("zcode-builtin:999:")).toBe(true);
    expect(snapshot.providers.keys()).toContain("free:kilo-free");
    expect(snapshot.providers.has("free:opencode-free")).toBe(true);

    const healed = JSON.parse(await readFile(activePath, "utf8")) as {
      config: { providerConfigRules: { providerRules: Array<{ providerId: string }> } };
    };
    expect(
      healed.config.providerConfigRules.providerRules.map((rule) => rule.providerId),
    ).toContain("free:mouming-ai");

    // 同一 revision 再次应用远端 Release：已合并内容与当前一致，不能误报冲突。
    const sameRevision = decodeZCodeBuiltinRelease(remoteInput(bundledInput, 999));
    expect(await source.applyRemoteRelease(sameRevision)).toBe("unchanged");
    await expect(source.read()).resolves.toMatchObject({
      revision: expect.stringContaining("999"),
    });
  });
});
