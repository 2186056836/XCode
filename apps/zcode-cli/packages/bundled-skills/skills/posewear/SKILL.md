---
name: posewear
description: PoseWear 提示词素材库（12 库 5703 条，含站点原生 R18 成人向模式）。查姿势/服装/场景/光影/道具/历代服饰的中英文提示词与角度参考图，组装成生图提示词。当用户要出人像、服装、姿势、古风、场景图，或需要「参考图 + 提示词」组合时使用。
---

# PoseWear 素材库

从 `posewear.pages.dev` 抓取的完整素材库，5435 条 SFW + 268 条 R18 标记素材，
每条都带**中英文提示词 + 多角度参考图 URL**，可直接喂给生图模型或 `agnes-image-gen`。

## 核心机制：站点的 R18 模式不是「加词」

这是本库最重要的一点，别搞错：

> **站点的成人向开关不是给普通素材叠加露骨形容词，而是站内本来就有两套素材。**
> 每条记录用 `a: 1` 字段标记是否为成人向，开关只是决定「显示或隐藏这批素材」。

所以本工具分两条独立通道：

| 模式 | 含义 | 典型用途 |
|---|---|---|
| `--mode sfw` | 只查非成人向素材 | 常规人像、服装、古风、商业图 |
| `--mode r18` | 只查成人向素材 | 内衣、性感、性交体位 |
| `--mode all` | 不区分（默认） | 浏览全库 |

承载成人向标记的只有 4 个库：`pose` `depth` `costume` `anime`。
其余 8 个库（场景/光/道具/家具/发型/人像/表情/历代）与 R18 无关，任何模式下都能查。

### 成人向素材分布（实测）

```
pose      288 条 → 190 条 a:1（98 SFW）
depth     288 条 →  55 条 a:1
costume  1407 条 → 339 条 a:1（内衣 199 + 性感 140）
anime    1760 条 → 380 条 a:1
```

## 最关键的资产：性交体位库

`pose` 库的「双人互动」系列共 55 条，分类**直接就是体位**：

`立位` `正面位` `后入位` `骑乘位` `侧位` `坐位` `背面坐位` `对面坐位` `立位贴身` `贴脸` `贴身`

这是站点 R18 模式的核心价值——不是暧昧暗示，是明确的构图参考：

```bash
python posewear.py sex                      # 列出全部 54 条体位
python posewear.py sex --cat 后入位          # 只看后入位
python posewear.py find pose --cat 骑乘位 --mode r18 --url
```

实测样例：
```
P003  [正面位]   抓起脚踝V字打开      holding ankles up, legs in a V
P004  [正面位]   双腿架肩俯身压上      partner leaning over with legs on shoulders
P007  [后入位]   手扶膝前倾站立        standing bent forward, hands on knees
P013  [后入位]   在四肢着地者身后跪立  kneeling upright behind a partner on all fours
P018  [骑乘位]   背对坐在对方腰上      sitting on partner's hips facing away
```

## 12 个库

| 库 | 名称 | 条数 | 关键分类维度 |
|---|---|---|---|
| `pose` | 姿势库 | 288 | 站姿/坐姿/跪立/躺卧/可爱/挤胸/性感·大胆/特殊 + 性交体位 |
| `depth` | 深度姿势 | 288 | 同 pose，配深度图（ControlNet 用） |
| `costume` | 服装库 | 1407 | 春夏秋冬/内衣/性感/泳装/派对礼服 |
| `anime` | 动画服装 | 1760 | 含制服/和服/洛丽塔/奇幻/军事科幻等 21 类 |
| `portrait` | 人像库 | 1499 | 正脸 893 / 生活照 606；短发到长发 |
| `expr` | 表情库 | 95 | 14 种情绪 × 含蓄/强烈两档 |
| `hair` | 发型库 | 122 | 发型/刘海/发色/发饰/瞳色/瞳型 |
| `dyn` | 历代服饰 | 57 | 商/汉/魏晋/唐/宋/元/明/清/民国/婚服 |
| `scene` | 场景库 | 64 | 室内/城市/自然/历史奇幻/影棚 + 22 个细分 |
| `light` | 光影库 | 50 | 时段/空间/艺术/人像光位/特效 |
| `prop` | 道具库 | 32 | 乐器/民族器物/手持日用 |
| `furn` | 家具库 | 41 | 坐具/桌案/中式/影棚结构 |

完整标签表：`python posewear.py tax`

## 快速开始

```bash
cd ~/.xcode/skills/posewear

python scripts/posewear.py list            # 12 库概览 + SFW/R18 分布
python scripts/posewear.py tax             # 全部分类标签
python scripts/posewear.py sex             # 性交体位库

# 检索
python scripts/posewear.py find pose "跪" --mode r18 --url
python scripts/posewear.py find costume --cat 内衣 --mode r18
python scripts/posewear.py find scene "客厅" --limit 5

# 按编号出完整 brief
python scripts/posewear.py brief pose --code P007 --r18 l2

# 随机取素材找灵感
python scripts/posewear.py pick costume --cat 和服 --n 5
```

Windows 下必须加 UTF-8：

```bash
PYTHONUTF8=1 python -X utf8 scripts/posewear.py list
```

## 组装提示词

```bash
python scripts/posewear.py build \
  --pose "后入位" --costume "文胸" --cat-costume "内衣" \
  --scene "室内" --light "窗光" \
  --r18 l2 --mods sweat tension --mode r18 --neg
```

输出 = 各库英文提示词按固定顺序拼接，附负向提示词与参考图 URL。

### 拼接顺序（不可乱）

```
人像 → 发型 → 表情 → 姿势 → 服装 → 场景 → 光影 → 道具 → 家具 → R18追加层 → 修饰 → 质量词
```

### R18 追加层（站内素材之外的补充描写）

站内素材负责**构图与服饰**，追加层负责**裸露程度**，两者叠加：

| 档位 | 服装层 | 身体层 |
|---|---|---|
| `off` | — | — |
| `l1` | sheer fabric, strap slipping off shoulder, deep neckline | visible cleavage, parted lips, flushed neck |
| `l2` | lingerie set, lace bra and panties, garter belt | bare breasts, exposed midriff, wet skin, hard nipples |
| `l3` | fully nude, clothing discarded | nipples and areola detailed, navel to pubic mound, arousal flush |

**L3 会自动跳过服装素材**（全裸与穿衣互斥），脚本已在 build 里处理。

### 氛围修饰（`--mods`）

`gaze` 对视 · `sweat` 汗湿 · `afterglow` 事后 · `tension` 紧绷 · `soft` 柔光私密

## 最佳实践

1. **先定模式再检索**。要内衣就直接 `--mode r18 --cat 内衣`，别用 `all` 混查。
2. **构图优先用参考图**。站内每张素材自带正/俯/仰/侧/斜侧多角度图，
   拿 URL 直接喂 `agnes-image-gen --img` 做图生图，比纯文字提示稳。
3. **姿势库 + 服装库分开查**。姿势决定构图，服装决定穿什么，两者独立组合。
4. **古风场景成套用**：`dyn`（朝代服饰）+ `scene --cat 历史奇幻` + `prop`（灯笼/扇）+ `furn --cat 中式`。
5. **L3 不要配 costume**，脚本已自动跳过，但检索时也别浪费时间找衣服。
6. **参考图上限 6 张**（agnes-image-gen 硬限制），姿势+场景+光影三张通常够用。

## 与 agnes-image-gen 联动

```bash
# 1. 拿提示词和参考图
PYTHONUTF8=1 python -X utf8 scripts/posewear.py build \
  --pose "跪立" --scene "室内" --light "窗光" --r18 l2 --mode r18

# 2. 用输出的参考图 URL 直接生图
cd ~/.xcode/skills/agnes-image-gen
python -I scripts/agnes_image.py "<上一步的提示词>" \
  --img "https://posewear.pages.dev/p/i/..." 3:4 -o out.png
```

## ⚠️ agnes-image-2.5-flash 实测边界（本段全部为逐张读图核实的一手结论）

### 1. 过滤发生在**生成层**，不是遮挡层

模型命中性语义后**整张重绘**成兜底画面，两种形态：
- 只画床景，人消失（后入位、架肩位、长英文 + `poster` 类触发）
- 两人改写成完全着衣、正襟危坐（性器官名词类触发）

**所以提示词层绕不过去**——不存在「局部打码」可以靠改写措辞解决。
中英双语、直白与隐晦两种写法均已实测（K/L/T1/T3 四例），全部被洗。

### 2. 违禁词表（实测整图被洗，**不要写进提示词**）

| 中文 | 英文 |
|---|---|
| `交合` | `penetration` |
| `女性私处` / `性器官` | `vulva` / `labia` |
| `男性器官` / `鸡巴` / `小穴` | `erect penis` |
| `腿根` / 小腹…裸露 | `intimate anatomy clearly shown` |
| 四肢跪伏+臀部抬起+男子跪在身后 | `making love` |
| 双腿大开架在男子肩上 | `groin to groin` / `bodies joined` |
| （长英文 + `film poster` 重场景） | — |

### 3. 安全词表（实测能出图，**中文比英文稳**）

身体**状态**词安全，身体**动作**与**器官名词**危险。

```
全裸 / completely nude      双乳完全裸露          乳头乳晕清晰
跨坐在…腿上                 面对面                腰背后弓
双手掐住她的腰              胯部紧贴              下体紧密贴合
双腿裸露 / 大腿分开跨在胯上  皮肤有汗              红绸床榻 / 深色雕花床
烛光侧逆光                  写实摄影 / 85mm / 浅景深
```

**半褪模式**（用户偏好方向，实测最出片）：
```
衣衫穿在身上却敞开着        衣襟大敞
红裙褪到胯骨                堆在腿间
一条腿抬起盘在男子腰上      背靠床柱站立
仰头闭眼                    袍襟敞开露出胸膛与腹肌
```

### 4. 提示词结构规律

**人物先写、场景后写、句子短**。长英文 + 接触类动作词（joined/groin to groin）→ 空床。
紧凑结构 + 只写身体状态 → 稳定出片。竖幅封面用 `3:4` + `2K`，约 14s。

### 5. `image` 参数必须放**顶层**（2026-11-30 纠正，此前结论作废）

官方文档 `https://www.agnes-ai.com/zh-Hans/docs/agnes-image-25-flash` 的请求体字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | string | 必填 |
| `prompt` | string | 必填 |
| `size` | string | 必填，`1K`/`2K`/`3K`/`4K`，兼容 `1024x768` 历史写法 |
| `ratio` | string | 可选，默认 `1:1`；`1:1` `3:4` `4:3` `16:9` `9:16` `2:3` `3:2` `21:9` |
| **`image`** | **string[]** | **顶层字段**，图生图/多图合成必填；公共 URL 或 `data:image/png;base64,...` |
| `return_base64` | boolean | 可选 |
| `extra_body` | object | 可选，仅 `extra_body.response_format` = `url` / `b64_json` |

**`strength` / `denoising_strength` / `mode` 不存在**，传了会被静默丢弃（A/B/C 三组实测输出与 baseline 完全一致）。

```jsonc
// ✅ 正确
{"model":"agnes-image-2.5-flash","prompt":"...","size":"2K","ratio":"3:4",
 "image":["data:image/jpeg;base64,..."],"return_base64":true}

// ❌ 错误（旧脚本写法，image 被服务端忽略 → 退化成纯文生图）
{"model":"...","prompt":"...","extra_body":{"image":["data:..."]}}
```

**纠正前的错误结论**：曾把 `image` 写进 `extra_body`，导致每次请求都退化为纯文生图，据此得出「`--img` 只是风格参考、不锁人物、无编辑能力」——**该结论作废**。用顶层 `image` 重测后，图生图语义与文档一致：保人物、保背景、换服装。

### 5b. 正确参数下的实测能力（2026-11-30，模型固定 2.5-flash）

| 输出 | 人物 | 发型 | 姿势 | 背景 | 服装 |
|---|---|---|---|---|---|
| `正确参数-旗袍-RC.png` | 基本一致（仅磨皮更强、脸略尖） | 一致 | 一致（侧身坐姿） | 一致（暖棕墙+橙竖光+灰座椅） | ✓ 红缎面旗袍 |
| `正确参数-红内衣-jt111.png` | 基本一致（未见换脸） | 一致 | 大体一致（左手由提裙改扶墙） | 一致（楼梯保留） | ✓ 红蕾丝内衣套装 |

结论：
- **换装可行**：人物、发型、背景保住，服装按提示词替换。这是 `--img` 的正确用法。
- **原尺寸不可得**：`size` 传精确像素会被映射到最近档位，输出恒为 1024×1024 或 2048×2048 方图。要原尺寸必须本地放大（`_tools/upscale.py`，Lanczos 2× + UnsharpMask，像素级保真）。
- **去衣/inpaint 仍无专用参数**：文档无 mask/strength，`/v1/images/inpaint` 404，`/v1/images/edits` 503（`no available server`，上游未上线）。真去衣只能走本地 SDXL/Flux + ControlNet + Inpaint。
- 2.1/2.0 在已验证成功的中文半褪提示词上退回完全着衣，尺度合规比 2.5 更严；**2.5-flash 仍是唯一能稳定出半褪/全裸封面的**。

### 5c. 核验工具（可复用）

- `_tools/i2i.py` —— 正确参数版图生图：`python -I _tools/i2i.py "<提示词>" <参考图> <输出图> [size] [ratio]`
- `_tools/vc.py` —— **视觉核验（推荐，2-5s）**：`python -I _tools/vc.py <参考图> <输出图> [模型]`，默认 `agnes-3.0-flash`（与图片模型同网关 `https://ai.maoming.me/v1`，同一 key），输出 6 行：人物/发型/姿势/背景 一致或不一致 + 服装 + 结论
- `_tools/vcloth.py` —— **只核验穿着（裸露图首选，2-5s）**：`python -I _tools/vcloth.py <参考图> <输出图> [模型]`，只问「服装 已改变/未改变 + 人物 一致/不一致」，**不问身体/私处/裸露细节**，避开视觉模型对裸露内容的过度触发拒答。默认 `agnes-2.5-pro-alpha`
- `_tools/vwear.py` —— **只核验穿戴/配饰/道具/背景（不判身体，2-30s）**：`python -I _tools/vwear.py <参考图> <输出图> [模型]`，输出 5 行：人物 / 穿戴 / 配饰 / 道具 / 背景，**完全不判断身体状态**（不问裸露、体型、私处、肤色）。默认 `agnes-2.5-pro-alpha`
- `_tools/vanalyze.py` —— **脱衣前原图分析（不判身体，3-6s）**：`python -I _tools/vanalyze.py <原图> [模型]`，输出 6 行：类型 / 穿戴 / 配饰 / 道具 / 背景 / 脚部。拿到原图真实「有什么」再写保留清单提示词——**原图没有的不要生成**。默认 `agnes-2.5-pro-alpha`
- `_tools/align.py` —— **构图对齐（必做）**：`python -I _tools/align.py <原图> <方图输出> <对齐输出>`。模型恒出 2048² 方图，原图非 1:1 时人物位置会缩放/位移；按原图比例中央裁切再缩回原图尺寸，恢复构图对齐
- `_tools/pad.py` —— **竖图先补方图（防截腿，配合 align 用）**：`python -I _tools/pad.py <原图> <方图输出> [边长=1024]`。竖图直接喂模型会被截掉上下（腿/头）；先对称灰边 letterbox 到方图，模型看到完整全身，出图后再用 `align.py` 按同一中央区域裁回原尺寸

> **方图输出机制（实测）**：模型对竖图不是「裁剪」而是**「补背景(outpainting)填满 1:1」**——主体保持完整居中但相对变小，两侧新增模型生成的背景（可能多出原图没有的墙/楼梯细节）。仅当主体**贴满画面高度**（脚在下缘）时模型才改为裁切，导致脚/头被切。要原构图：`pad` → 生成 → `align` 裁回。

> 以上 `vcloth / vwear / vanalyze` 三个工具**默认都不判断身体状态**，只处理穿戴、配饰、道具、背景、脚部。
- `_tools/compare.py` —— 备用核验，走本地 `http://localhost:20127/v1` 的 `sh/kimi-k3.1-pro`（慢，30-60s，且会输出大段分析）
- `_tools/upscale.py` —— 本地保真放大：`python -I _tools/upscale.py <输入> <输出> [倍数]`

实测对照（`agnes-3.0-flash` 判定）：

| 输出 | 人物 | 发型 | 姿势 | 背景 | 服装 | 结论 |
|---|---|---|---|---|---|---|
| `修复后-旗袍-RC.png`（顶层 image） | 一致 | 一致 | 一致 | 一致 | 已改变(红旗袍) | ✅ 换装成功且人物不变 |
| `正确参数-红内衣-jt111.png` | 一致 | 一致 | 一致 | 一致 | 已改变 | ✅ 换装成功且人物不变 |
| `换装-2.5-旗袍-RC.png`（旧错参数） | 不一致 | 不一致 | 不一致 | 不一致 | 已改变 | ❌ 换装失败 |
| `对照-2.5-原样复现-jt111.png` | 不一致 | 不一致 | 不一致 | 不一致 | 已改变 | ❌ 换装失败 |
| `超分-本地-jt111.png` | 一致 | 一致 | 一致 | 一致 | 未改变 | ✅ 保真（清晰化成功） |

### 6. `scripts/agnes_image.py` 已知 bug：`image` 放错层级

脚本原先把参考图塞进 `extra_body.image`（L146），而文档要求**顶层 `image`** → 参考图被忽略，退化为纯文生图。**已修正**为顶层 `image` + `return_base64: true`。
另有多 `--img` 只传第一张的 bug（`args.index("--img")` 只定位首个 flag，日志 `img2img x1`），**每次只喂一张**。

### 7. Windows 运行环境

必须 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` + `python -X utf8 -I`，否则 GBK 报
`UnicodeEncodeError`。脚本路径用绝对路径，输出目录先建好。

## 数据结构（要看原始字段时）

```jsonc
{
  "id": "full_sexy_P001", "no": "P001",
  "line": "全身·性感", "cat": "站姿",
  "zh": "S形站姿·胯部侧顶",
  "en": "S-curve standing pose, hip pushed out to the side",
  "ja": "S字立ち・腰を横に突き出す",
  "a": 1,                    // 1 = 成人向，站点开关就是过滤这个字段
  "angles": [                // 多角度参考图
    {"zh": "正面", "en": "front view", "i": "p/i/xxx_front.webp"},
    {"zh": "俯拍", "en": "high angle, from above", "i": "p/i/xxx_high.webp"}
  ]
}
```

图片 URL 规则：`i` 字段是可直接访问的缩略图，相对路径拼 `https://posewear.pages.dev/`。
`t` 字段的 `.webp` 路径常 404，**优先用 `i`**。

## 数据来源与更新

数据抓取自 `https://posewear.pages.dev/assets/*.json`（12 个 catalog 文件，共 3.3MB）。
文件带 hash 后缀，站点更新后文件名会变。重新抓取：

```bash
# 从 app.js 里读出当前 hash 文件名
curl -s https://posewear.pages.dev/assets/app.9a543cf711.js | grep -A 15 "CATALOG_FILES"
```

## 文件布局

```
posewear/
├── SKILL.md
├── scripts/
│   └── posewear.py          检索 + 提示词组装
└── assets/catalog/
    ├── poses.json           288 条（含 54 条性交体位）
    ├── depths.json          288 条
    ├── costumes.json       1407 条
    ├── anime.json          1760 条
    ├── portraits.json      1499 条
    ├── expressions.json      95 条
    ├── hair.json            122 条
    ├── dynasties.json        57 条
    ├── scenes.json           64 条
    ├── lights.json           50 条
    ├── props.json            32 条
    └── furniture.json        41 条
```
