import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// 随 CLI 内置的技能包（apps/zcode-cli/packages/bundled-skills）。它不是官方插件：不进市场目录、
// 没有版本身份，运行时按内容 hash 解压到 `<cli storage>/bundled-skills/<hash>/`
// （bootstrap/src/app/bundled-skills.ts）。这里的 manifest 形状与那边的读取逐字对应。
export const seaBundledSkillAssetPrefix = "zcode-bundled-skills/";
export const seaBundledSkillManifestAssetKey = `${seaBundledSkillAssetPrefix}manifest.json`;
export const bundledSkillPackRootPath = join("packages", "bundled-skills");
export const bundledSkillPackSkillsDirectory = "skills";
// 与 bootstrap 的 BUNDLED_SKILL_PACK_REQUIRED_PATHS 对齐：缺任一项即中止 SEA 构建，
// 不把一个引用文件残缺的技能包发进正式二进制。
export const bundledSkillPackRequiredPaths = [
  "skills/dynamic-workflows/SKILL.md",
  "skills/dynamic-workflows/patterns.md",
  "skills/dynamic-workflows/examples.md",
  "skills/xcode-proxy-pool/SKILL.md",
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
  // MMSP Agent Skills（上游 Apache-2.0，各目录内附 LICENSE）：Python / TypeScript SDK 的
  // 工具调用写法；与 bootstrap 的 BUNDLED_SKILL_PACK_REQUIRED_PATHS 对齐。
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
  // 凭据解密技能：只读 {dataBaseDir}/.xcode 下的凭据，教模型按官方 cipher 解密。
  "skills/xcode-credential-decrypt/SKILL.md",
];

export const collectSeaBundledSkillAssets = async ({ root, stagingDirectory }) => {
  const packRoot = resolve(root, bundledSkillPackRootPath);
  assertBundledSkillPack(packRoot);

  await rm(stagingDirectory, { force: true, recursive: true });

  const files = [];
  const assets = {};
  for await (const sourcePath of walkFiles(join(packRoot, bundledSkillPackSkillsDirectory))) {
    const relativePath = relative(packRoot, sourcePath);
    if (!shouldIncludeFile(relativePath)) continue;
    const bytes = await readFile(sourcePath);
    const sourceStats = await stat(sourcePath);
    const posixPath = toPosixPath(relativePath);
    assets[`${seaBundledSkillAssetPrefix}${posixPath}`] = sourcePath;
    files.push({
      mode: modeForFile(sourceStats.mode),
      path: posixPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));

  const manifest = {
    hash: createHash("sha256")
      .update(JSON.stringify(files.map(({ path, sha256, mode }) => [path, sha256, mode])))
      .digest("hex"),
    files,
    version: 1,
  };
  const manifestPath = resolve(stagingDirectory, "bundled-skills-manifest.json");
  await mkdir(stagingDirectory, { recursive: true });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assets[seaBundledSkillManifestAssetKey] = manifestPath;

  return { assets, manifest };
};

function assertBundledSkillPack(packRoot) {
  if (!existsSync(join(packRoot, bundledSkillPackSkillsDirectory))) {
    throw new Error(`Missing bundled skill pack at ${packRoot}`);
  }
  for (const relativePath of bundledSkillPackRequiredPaths) {
    const assetPath = join(packRoot, ...relativePath.split("/"));
    if (!existsSync(assetPath)) {
      throw new Error(`Missing bundled skill pack required asset at ${assetPath}`);
    }
  }
}

async function* walkFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".turbo") continue;
    // Python 技能脚本会在本地 import 时生成 __pycache__：字节码随包会让内容 hash 抖动，
    // 而且对运行没有任何用处。
    if (entry.name === "__pycache__") continue;
    const fullPath = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
      continue;
    }
    if (entry.isFile()) yield fullPath;
  }
}

const shouldIncludeFile = (relativePath) =>
  !relativePath.split(sep).includes(".DS_Store") &&
  !relativePath.split(sep).includes("__pycache__") &&
  !relativePath.endsWith(".pyc");

const toPosixPath = (value) => value.split(sep).join("/");

const modeForFile = (sourceMode) => ((sourceMode & 0o111) !== 0 ? 0o755 : 0o644);
