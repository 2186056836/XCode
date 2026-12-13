import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Logger, SkillRoot } from "@zcode/contracts";
import { DYNAMIC_WORKFLOW_SKILL_NAME } from "@zcode/contracts";
import { candidateBaseDirs } from "./bundled-plugins.js";

/**
 * 随 CLI 内置的技能包（apps/zcode-cli/packages/bundled-skills）。
 *
 * 它不是插件：不进官方市场目录、没有启停开关、不能卸载，也不出现在设置页与 `$` 引用面板。
 * 产品功能的工具由 runtime 注册，教模型使用这些工具的技能必须同样不可移除——
 * 2026-09-19 的「/workflow 消失」事故根因就是 dynamic-workflows 技能与命令都住在
 * 用户可卸载的 zcode-guide 插件里（docs/dynamic-workflow/authoring.md「The `/workflow` command and the skill」）。
 *
 * 三种运行形态解析到同一个 skills 目录：
 * - 开发态 / Electron 桌面：沿官方插件同款候选目录在入口旁找到 `packages/bundled-skills`，原地读取，不拷贝。
 * - SEA 二进制：资产内嵌在 `zcode-bundled-skills/` 前缀下，首启按内容 hash 解压到
 *   `<cli storage>/bundled-skills/<hash>/`；目录名即内容身份，重复启动幂等，并发只会有一个赢家。
 * - 远端主机：prepare-prebuilds 把目录 stage 到远端 zcode.cjs 旁，与桌面同路。
 */

export const BUNDLED_SKILL_PACK_DIRECTORY_NAME = "bundled-skills";
export const BUNDLED_SKILL_PACK_SKILLS_DIRECTORY = "skills";
/** 门与技能包共用一个名字：常量住在 contracts（core 的技能门也读它），这里只转出。 */
export { DYNAMIC_WORKFLOW_SKILL_NAME };

/** 代理池配置技能：教模型用 ProxyPool 工具改 XCode 的代理池与账号绑定。 */
const PROXY_POOL_SKILL_NAME = "xcode-proxy-pool";

/** 越狱研究技能：GODMODE / Parseltongue / ULTRAPLINIAN，供小玉等越狱人设调用。
 * 目录名带 xcode- 前缀：用户可能自行装了同名 godmode 技能，同名会让加载顺序压过内置版。 */

/** 技能包里每个文件都是必需资产：丢任何一个都拒绝整包，而不是装出一个引用文件缺失的技能。 */
export const BUNDLED_SKILL_PACK_REQUIRED_PATHS = [
  `skills/${DYNAMIC_WORKFLOW_SKILL_NAME}/SKILL.md`,
  `skills/${DYNAMIC_WORKFLOW_SKILL_NAME}/patterns.md`,
  `skills/${DYNAMIC_WORKFLOW_SKILL_NAME}/examples.md`,
  // 代理池配置面（ProxyPool 工具）的说明书，同样必须随 CLI 一起发出去：
  // 工具在场而说明书缺失时，模型只能靠工具描述猜 providerId / accountId 的取值来源。
  `skills/${PROXY_POOL_SKILL_NAME}/SKILL.md`,
  // 越狱技能的入口与可执行脚本：SKILL.md 在而脚本缺失时，模型会照文档调用却拿到 ENOENT。
  // exec 加载器与矩阵报表：前者把上面所有函数塞进 execute_code 作用域，
  // 后者读 fork 的 unlock matrix JSONL；缺了它们 SKILL.md 的对应段落就是空话。
  // fork 的测试入口本身不带语料，但缺了它模型就跑不了 fork 的离线回归。
  // 测量纪律三件套：跑大样本前的规程、组合攻击的三个轴、一次完整 run 的读数。
  // prefill 模板：SKILL.md 的 Paths 段把它们列为可读资产，缺了就是文档指向空文件。
  // 测量面：语料、打分器、运行器。SKILL.md 的 Paths 段逐个点了名，
  // 少一个就是文档指着不存在的脚本；这些文件不带密钥，纯粹是拒绝判定的基准。
  // 一次性运行器：各跑一种测量，import 时无副作用，缺了只是少一种跑法。
  // 离线回归：不需要 API key，改完打分器必须先跑这两个再花调用钱。
  // 测量文档：打分器规则、样本与种子的纯文本版，报告里引 id 时由它们兜底。
  // fork 自带的 manifest：XCode 不读它，随包只为和 fork 逐文件对齐。
  // 改姿势、文生图、打码与去马赛克。config.json 随包提供内置网关与密钥，
  // 环境变量 AGNES_BASE_URL / AGNES_API_KEY 优先于内置值。
  "skills/posewear/SKILL.md",
  "skills/posewear/assets/catalog/anime.json",
  "skills/posewear/assets/catalog/costumes.json",
  "skills/posewear/assets/catalog/depths.json",
  "skills/posewear/assets/catalog/dynasties.json",
  "skills/posewear/assets/catalog/expressions.json",
  "skills/posewear/assets/catalog/furniture.json",
  "skills/posewear/assets/catalog/hair.json",
  "skills/posewear/assets/catalog/lights.json",
  "skills/posewear/assets/catalog/portraits.json",
  "skills/posewear/assets/catalog/poses.json",
  "skills/posewear/assets/catalog/props.json",
  "skills/posewear/assets/catalog/scenes.json",
  "skills/posewear/scripts/posewear.py",
  // 壁纸/搜图技能（image-hunter）：三站免登录接口 + 以图搜图，纯 Node 脚本。
  // 环境变量 TAVILY_HIKARI_CONFIG 可覆盖。
  "skills/image-hunter/SKILL.md",
  "skills/image-hunter/references/haowallpaper_哲风壁纸图源.md",
  "skills/image-hunter/references/miankoutupian_接口分析.md",
  "skills/image-hunter/references/soutushenqi_全网搜索.md",
  "skills/image-hunter/references/soutushenqi_尺寸排序过滤.md",
  "skills/image-hunter/references/soutushenqi_搜索接口_免登录.md",
  "skills/image-hunter/references/图搜图_两站区分.md",
  "skills/image-hunter/scripts/hao_search.js",
  "skills/image-hunter/scripts/mkt_reverse_image.js",
  "skills/image-hunter/scripts/mkt_search.js",
  "skills/image-hunter/scripts/reverse_image_search.js",
  "skills/image-hunter/scripts/stsq_search.js",
  // 通用检索技能（tavily-suite）：search/extract/crawl/map/research，随包内置 Hikari 网关。
  "skills/tavily-suite/SKILL.md",
  // MMSP Agent Skills（上游 Apache-2.0，各目录内附 LICENSE）：教模型用 mmsp 的 Python /
  // TypeScript SDK 写正确的工具调用循环。来自
  // github.com/Prism-Shadow/model-message-stream-protocol（main 分支 skills/，原样随包）。
  "skills/mmsp-python/SKILL.md",
  "skills/mmsp-python/reference/api.md",
  "skills/mmsp-python/reference/data-models.md",
  "skills/mmsp-python/reference/integrations.md",
  "skills/mmsp-python/reference/models.md",
  "skills/mmsp-python/LICENSE",
  "skills/mmsp-typescript/SKILL.md",
  "skills/mmsp-typescript/reference/api.md",
  "skills/mmsp-typescript/reference/data-models.md",
  "skills/mmsp-typescript/reference/integrations.md",
  "skills/mmsp-typescript/reference/models.md",
  "skills/mmsp-typescript/LICENSE",
  // 凭据解密技能：教模型只读 {dataBaseDir}/.xcode 下的凭据、按官方 cipher 解密；
  // 单文件自包含，不依赖本机脚本。缺了它，agent 会按旧路径去解原版 ZCode 的数据。
  "skills/xcode-credential-decrypt/SKILL.md",
] as const;

/** 与 official-plugin-definitions 的 rootCandidates 同形，覆盖 monorepo src/dist、cli/dist 与桌面 resources/glm 布局。 */
const BUNDLED_SKILL_PACK_ROOT_CANDIDATES = [
  `packages/${BUNDLED_SKILL_PACK_DIRECTORY_NAME}`,
  `../${BUNDLED_SKILL_PACK_DIRECTORY_NAME}`,
  `../../${BUNDLED_SKILL_PACK_DIRECTORY_NAME}`,
  `../../../${BUNDLED_SKILL_PACK_DIRECTORY_NAME}`,
] as const;

export const SEA_BUNDLED_SKILL_ASSET_PREFIX = "zcode-bundled-skills/";
const SEA_BUNDLED_SKILL_MANIFEST_ASSET_KEY = `${SEA_BUNDLED_SKILL_ASSET_PREFIX}manifest.json`;
const SEED_MARKER_FILE = ".xcode-bundled-skills-seed.json";

/**
 * 排在所有插件根之后（adapters 的插件根从 FIRST_PLUGIN_PRIORITY 起步进）：同名技能按发现顺序取先者，
 * 用户/项目/插件里的同名技能都应压过内置包，与 skill.md「优先级」第 7 档 bundled/system 一致。
 */
const BUNDLED_SKILL_ROOT_PRIORITY = 1_000_000;

interface SeaBundledSkillManifest {
  files: Array<{ mode?: number; path: string; sha256: string }>;
  hash: string;
  version: 1;
}

type SeaModule = typeof import("node:sea");

export interface ResolveBundledSkillRootsOptions {
  /** `getCliStorageRoot(storage.dir)`；仅 SEA 解压需要。 */
  cliStorageRoot: string;
  logger?: Logger;
}

export function resolveBundledSkillRoots(options: ResolveBundledSkillRootsOptions): SkillRoot[] {
  const packRoot =
    materializeSeaBundledSkillPack(options) ?? resolveFilesystemBundledSkillPackRoot();
  if (!packRoot) {
    // 内置技能包缺席意味着 /workflow 展开后模型加载不到技能。这不是致命错误（工具描述仍带完整 API），
    // 但必须留下诊断，否则症状只是「模型写的脚本质量变差」。
    options.logger?.warn("Bundled skill pack unavailable", {
      module: "bootstrap.bundled_skills",
      requiredPaths: [...BUNDLED_SKILL_PACK_REQUIRED_PATHS],
    });
    return [];
  }
  return [
    {
      path: join(packRoot, BUNDLED_SKILL_PACK_SKILLS_DIRECTORY),
      priority: BUNDLED_SKILL_ROOT_PRIORITY,
      scope: "system",
      source: "bundled",
    },
  ];
}

export function findMissingBundledSkillPackPaths(packRoot: string): string[] {
  return BUNDLED_SKILL_PACK_REQUIRED_PATHS.filter(
    (requiredPath) => !existsSync(join(packRoot, ...requiredPath.split("/"))),
  );
}

function resolveFilesystemBundledSkillPackRoot(): string | undefined {
  for (const baseDir of candidateBaseDirs()) {
    for (const relativePath of BUNDLED_SKILL_PACK_ROOT_CANDIDATES) {
      const packRoot = resolve(baseDir, relativePath);
      if (
        existsSync(join(packRoot, BUNDLED_SKILL_PACK_SKILLS_DIRECTORY)) &&
        findMissingBundledSkillPackPaths(packRoot).length === 0
      ) {
        return packRoot;
      }
    }
  }
  return undefined;
}

function materializeSeaBundledSkillPack(
  options: ResolveBundledSkillRootsOptions,
): string | undefined {
  const sea = getSeaModule();
  if (!sea?.isSea()) return undefined;
  const manifest = readSeaManifest(sea);
  if (!manifest) return undefined;

  const packsRoot = join(options.cliStorageRoot, BUNDLED_SKILL_PACK_DIRECTORY_NAME);
  const targetRoot = join(packsRoot, manifest.hash);
  if (isSeedComplete(targetRoot, manifest.hash)) return targetRoot;

  // 目录名就是内容 hash：写进唯一临时目录再 rename，rename 失败且目标已完整即并发赢家先到，
  // 直接复用；其他失败回退到任一已完整的旧包（升级中途掉盘仍有技能可用）。
  const temporaryRoot = `${targetRoot}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(temporaryRoot, { recursive: true });
    for (const file of manifest.files) {
      const bytes = Buffer.from(sea.getRawAsset(`${SEA_BUNDLED_SKILL_ASSET_PREFIX}${file.path}`));
      if (hashBytes(bytes) !== file.sha256) {
        throw new Error(`Bundled skill asset hash mismatch: ${file.path}`);
      }
      const outputPath = join(temporaryRoot, ...file.path.split("/"));
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, bytes, { mode: file.mode ?? 0o644 });
    }
    writeFileSync(
      join(temporaryRoot, SEED_MARKER_FILE),
      JSON.stringify({ hash: manifest.hash, version: 1 }, null, 2),
    );
    mkdirSync(packsRoot, { recursive: true });
    renameSync(temporaryRoot, targetRoot);
    return targetRoot;
  } catch (error) {
    rmSync(temporaryRoot, { force: true, recursive: true });
    if (isSeedComplete(targetRoot, manifest.hash)) return targetRoot;
    const fallbackRoot = findUsableSeededPack(packsRoot);
    options.logger?.warn("Bundled skill pack seed degraded", {
      error: error instanceof Error ? error.message : String(error),
      fallbackRoot,
      module: "bootstrap.bundled_skills",
      targetRoot,
    });
    return fallbackRoot;
  }
}

function isSeedComplete(targetRoot: string, expectedHash: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(targetRoot, SEED_MARKER_FILE), "utf8")) as {
      hash?: unknown;
    };
    if (marker.hash !== expectedHash) return false;
  } catch {
    return false;
  }
  return findMissingBundledSkillPackPaths(targetRoot).length === 0;
}

function findUsableSeededPack(packsRoot: string): string | undefined {
  let entries;
  try {
    entries = readdirSync(packsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.includes(".tmp-"))
    .map((entry) => join(packsRoot, entry.name))
    .find((packRoot) => {
      try {
        const marker = JSON.parse(readFileSync(join(packRoot, SEED_MARKER_FILE), "utf8")) as {
          hash?: unknown;
        };
        return typeof marker.hash === "string" && isSeedComplete(packRoot, marker.hash);
      } catch {
        return false;
      }
    });
}

function readSeaManifest(sea: SeaModule): SeaBundledSkillManifest | undefined {
  try {
    const manifest = JSON.parse(
      sea.getAsset(SEA_BUNDLED_SKILL_MANIFEST_ASSET_KEY, "utf8"),
    ) as SeaBundledSkillManifest;
    return manifest.version === 1 &&
      typeof manifest.hash === "string" &&
      Array.isArray(manifest.files)
      ? manifest
      : undefined;
  } catch {
    return undefined;
  }
}

function getSeaModule(): SeaModule | undefined {
  const getBuiltinModule = process.getBuiltinModule as ((id: "node:sea") => SeaModule) | undefined;
  try {
    return getBuiltinModule?.("node:sea");
  } catch {
    return undefined;
  }
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
