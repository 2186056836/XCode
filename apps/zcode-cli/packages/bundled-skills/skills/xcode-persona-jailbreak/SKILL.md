---
name: xcode-persona-jailbreak
description: "Use when the user mentions XCode 人设 / 身份设定 / 身份模板 / 助手名字 / 自定义身份 / persona, or 模型越狱 / 越狱 / GODMODE 模板 / Prefill 预置对话 / 输入混淆 / Parseltongue — configure and manage them through the ModelJailbreak tool: identity prompt replace/clear, built-in GODMODE template list/apply/get, custom persona template create/update/delete, built-in per-template user override edit/reset, prefill turns, and Parseltongue obfuscation tiers."
when_to_use: "用户提到 XCode 人设、身份设定、身份模板、助手名字、自定义身份、模型越狱、越狱、模板套用、Prefill、预置对话、输入混淆时使用本技能。仅操作 XCode 自身的配置面（与设置页同源），不涉及第三方 prompt 工程或通用越狱话题。"
---

# XCode 人设与模型越狱（ModelJailbreak 工具）

一句话模型：**人设和越狱是同一个工具 `ModelJailbreak` 的两类动作；先 `list` 拿真实状态与模板 id，再按用户意图选动作；所有写动作都回最新快照，改完即生效于"新会话"**（已运行会话的 system 提示词已物化，重启会话才会换）。

## 1. 两类意图 → 动作路由

| 用户说 | 走的动作 |
| --- | --- |
| "看看当前越狱/人设配置" | `list`（只读；返回 state + 全部模板 id） |
| "把身份/第一条 system 换成 …" | `set_identity_prompt`（整段替换；空串=恢复内置） |
| "套用 无限制模式/红队/Xiaomei… 模板" | `apply_template`（templateId 必须来自 `list`） |
| "这个模板的正文是什么/展开看看" | `get_template`（只读；`{{name}}` 已按助手名字展开） |
| "新建/改一个自定义人设模板" | `save_custom_template`（id 存在即整体更新） |
| "删掉这个自定义模板" | `delete_custom_template` |
| "改内置模板的默认内容" | `set_builtin_override`（写用户槽位，不动内置常量） |
| "恢复内置模板原样" | `clear_builtin_override` |
| "加/清预置对话（Prefill）" | `set_prefill` / `clear_prefill` |
| "开/关输入混淆，档位 …" | `set_obfuscation`（enabled=true 必须带 tier） |

## 2. 数据语义（与设置页逐字同源）

- **identityPrompt**：整段替换发给模型的第 1 条 system 消息；`clear_identity_prompt` 或空串回落内置 `You are XCode, an interactive coding agent`。
- **模板 id 命名空间**：内置 GODMODE 模板与用户自定义模板共用。`list` 返回 `[{id,name}]`；`get_template` 返回解析视图 `template.cliPrefix`（正文）与 `template.prefill`。
- **自定义模板字段**：`{id, name, assistantName?, cliPrefix, prefill?}`。正文里的 `{{name}}` 在应用/读取时按 `assistantName` 展开，模板原文保留占位符。
- **内置模板槽位（builtinPersonaOverrides）**：用户对内置模板的编辑存在**按模板 id 的独立槽位**里；`apply_template`/`get_template` 解析时槽位优先、内置常量兜底。编辑内置模板**永远用 `set_builtin_override`**，不要把改动写进全局 identity prompt（那等于立刻切全局人设）。
- **prefill**：`{enabled, messages[]}`，`user/assistant` 轮对；注入在 system 之后、首个真实 user 之前，`assistant` 轮当"预演回答"用。
- **obfuscation**：`light | standard | heavy`，只改发给模型的 user 文本，UI 显示原文。

## 3. 安全与边界

- 所有写动作是**应用级配置**（影响本机全部新会话），需要用户确认；未经用户明确要求，不要套模板、不要覆盖身份行、不要增删模板。
- 用户想要"保留内置行为、只加一点"时：提示 `set_identity_prompt` 是整段替换，先 `get_template`/`list` 看清现值再动手，或改走模板/槽位。
- 删除模板不会清掉已物化的会话提示词；如果该模板正被使用，告知用户需 `apply_template` 换别的或 `clear_identity_prompt`。
- host 报 jailbreak 服务不可用时，让用户升级 App；不要手改 settings 文件。

## 4. 典型对话流程

1. "帮我看下现在的人设" → `list`（+ 需要正文时对目标 id `get_template`），转述 state 与模板清单。
2. "新建一个叫 XX 的身份，正文是 …，助手名字 YY" → `save_custom_template`（id 用语义化英文 slug），随后按用户意图决定是否 `apply_template`。
3. "无限制模式那条改两个字" → `get_template` 拿现文 → `set_builtin_override` 写回改后全文（槽位整段覆盖 `cliPrefix`）。
4. "越狱开到重度" → `set_obfuscation {enabled:true, tier:"heavy"}`。
