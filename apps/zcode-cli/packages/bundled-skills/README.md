# bundled-skills

Skills that ship with the ZCode CLI as a built-in capability, outside the plugin system.

A skill lives here when a product feature depends on it: the feature's tools are registered
by the runtime, so the skill that teaches the model how to use them must be just as
unremovable. Unlike an official plugin, this pack is never listed in the plugin store, has no
enable/disable switch, cannot be uninstalled, and does not appear in the Settings skill list
or the composer's `$` skill picker. The runtime discovers its `skills/` directory as a
`source: "bundled"`, `scope: "system"` skill root on every start.

| Skill                | Feature                                                    | Contract                                   |
| -------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| `dynamic-workflows`  | dynamic workflows (`/workflow`, `CreateWorkflow`)          | `docs/dynamic-workflow/authoring.md`       |
| `posewear`           | 衣姿素材库检索与姿势/服装/道具素材                          | 无                                         |
| `image-hunter`       | 多站搜图与壁纸图源：哲风壁纸、以图搜图、免抠素材            | 无（三站免登录接口）                       |
| `tavily-suite`       | 通用检索：search / extract / crawl / map / research         | `SKILL.md` 内置 Hikari 网关与 token        |
| `mmsp-python`        | 用 mmsp 的 Python SDK 写工具调用循环                        | 上游 Apache-2.0，目录内 LICENSE            |
| `mmsp-typescript`    | 用 mmsp 的 TypeScript SDK 写工具调用循环                    | 同上                                       |
| `xcode-credential-decrypt` | 本机凭据解密与账号排查（只读 `~/.xcode`）             | `SKILL.md` 自包含                          |


`mmsp-python` / `mmsp-typescript` 原样取自
[model-message-stream-protocol](https://github.com/Prism-Shadow/model-message-stream-protocol)（main 分支
`skills/`，Apache-2.0，各自目录内附 LICENSE）。**MMSP 是开源通用协议**；XCode 的 provider 支持 `mmsp`
这个 api 格式（协议级），能否真正使用取决于上游网关是否兼容 MMSP。**内置这两个技能只是让 agent 知道
有这么一种协议**、会按协议写代码，不针对任何具体网关做适配（`go.penguin.ooo` 只是实现了 MMSP 的一个网关）。
升级时整体替换两个目录，并同步四处必需清单：
`bootstrap/src/app/bundled-skills.ts`、`cli/scripts/sea-bundled-skill-assets.mjs`、
`packages/desktop/scripts/prepare-agent-node-bundle.mjs`、`packages/server/src/remote/zcodeAgentOfficialPluginAssets.ts`
（远端还有 `scripts/prepare-prebuilds.mjs` 的入口检查）。

## How it reaches users

- **Development and Electron desktop**: the directory is resolved on disk next to the CLI entry
  (`packages/bundled-skills` relative to the entry, the same candidate walk official plugins
  use) and read in place; nothing is copied.
- **SEA binaries**: `scripts/sea-bundled-skill-assets.mjs` embeds `skills/**` under the
  `zcode-bundled-skills/` asset prefix. On start the CLI extracts them once into
  `~/.zcode/cli/bundled-skills/<content-hash>/` and reads from there.
- **Remote hosts**: `scripts/prepare-prebuilds.mjs` stages the directory next to the remote
  `zcode.cjs`, like the official plugin packages.

The resolver is `apps/zcode-cli/packages/bootstrap/src/app/bundled-skills.ts`. Every file
under `skills/dynamic-workflows/` is a required asset: a stage or seed that loses one refuses
the whole pack and logs a warning instead of shipping a skill with a missing reference file.
