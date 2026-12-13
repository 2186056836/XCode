#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PoseWear 素材检索 + 提示词组装器（含站点原生 R18 模式）。

站点机制：
  站点的「成人向开关」不是给普通素材加露骨词，而是站内本来就有一整套
  成人向素材，靠每条记录的 a:1 字段标记。因此本工具分两条检索通道：
      --mode sfw   只查非成人向素材（站点关掉成人开关时看到的）
      --mode r18   只查成人向素材（站点打开成人开关时看到的）
      --mode all   不区分

  成人向素材里最关键的是 poses 库的「双人互动」系列（55 条），
  其分类就是具体体位：立位/正面位/后入位/骑乘位/侧位/坐位/
  背面坐位/对面坐位/立位贴身/贴脸。这是站点 R18 模式的核心价值。
"""
import argparse
import json
import os
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = os.path.join(BASE, "assets", "catalog")
SITE = "https://posewear.pages.dev"

LIBS = {
    "pose": ("poses.json", "姿势库"),
    "depth": ("depths.json", "深度姿势"),
    "costume": ("costumes.json", "服装库"),
    "anime": ("anime.json", "动画服装库"),
    "portrait": ("portraits.json", "人像库"),
    "expr": ("expressions.json", "表情库"),
    "hair": ("hair.json", "发型库"),
    "dyn": ("dynasties.json", "历代服饰"),
    "scene": ("scenes.json", "场景库"),
    "light": ("lights.json", "光影库"),
    "prop": ("props.json", "道具库"),
    "furn": ("furniture.json", "家具库"),
}

TAXONOMY = {
    "pose": {
        "sfw": ["坐姿", "站姿", "跪立", "侧坐·鸭子坐", "蹲姿", "前倾", "后仰",
                "扭身", "可爱", "躺卧"],
        "r18": ["性感·大胆", "挤胸·乳沟", "跪立·趴姿", "特殊", "躺卧", "站姿", "坐姿"],
        "sex": ["立位", "正面位", "后入位", "骑乘位", "侧位", "坐位",
                "背面坐位", "对面坐位", "立位贴身", "贴脸", "贴身", "坐位贴身"],
        "line": ["全身·标准", "上半身", "全身·性感", "双人互动"],
    },
    "costume": {
        "sfw": ["春季", "夏季", "秋季", "冬季", "派对礼服", "泳装"],
        "r18": ["内衣", "性感"],
    },
    "anime": {
        "sfw": ["春季", "夏季", "秋季", "冬季", "派对礼服", "泳装", "制服与校园风",
                "春夏休闲", "秋冬休闲", "通勤与职场", "礼服与派对", "和服", "运动",
                "职业与角色扮演", "奇幻", "居家与睡衣", "节庆与季节", "偶像与舞台",
                "洛丽塔与地雷系", "军事与科幻"],
        "r18": ["内衣", "性感"],
    },
    "expr": {
        "all": ["愤怒", "困惑", "厌恶", "撩人", "开心", "大笑", "悲伤", "恐惧",
                "严肃", "害羞", "搞怪", "得意", "惊讶", "疲惫"],
        "int": ["含蓄", "强烈"],
    },
    "hair": {"cat": ["发型", "刘海", "发色", "发饰", "瞳色", "瞳型"]},
    "dyn": {"era": ["商", "汉", "魏晋", "唐", "宋", "元", "明", "清", "民国", "婚服"],
            "gender": ["M", "F", "U"]},
    "scene": {
        "cat": ["室内", "城市", "自然", "历史奇幻", "影棚"],
        "line": ["居家", "公共空间", "街道", "老街巷", "公园、广场与屋顶", "滨水",
                 "交通设施", "森林与花木", "山地与雪原", "田野与花海", "沙漠与岩地",
                 "海岸与水边", "海岸与海岛", "度假酒店", "旅行小镇", "东方古典",
                 "西方古典与近代", "科幻", "奇幻与仙侠", "无缝背景纸", "纹理背景",
                 "光线布景"],
    },
    "light": {
        "cat": ["时段", "空间", "艺术", "人像光位", "特效"],
        "line": ["日出日落", "白天", "夜间", "窗光", "户外空间", "室内灯", "火光",
                 "城市夜光", "主光位", "组合布光", "影调", "色彩", "投影与体积光"],
    },
    "prop": {"cat": ["乐器", "民族器物", "手持日用"],
             "line": ["吉他与提琴", "管乐与鼓", "民族弦乐", "伞与扇", "灯笼",
                      "茶酒与食盒", "文房与佩饰", "复古器物", "伞与花", "相机",
                      "音频", "运动器材"]},
    "furn": {"cat": ["坐具", "桌案", "中式", "影棚结构"],
             "line": ["单椅", "休闲椅", "凳子", "沙发与躺具", "床", "户外座具",
                      "餐桌", "书桌", "吧台与梳妆台", "椅凳", "床榻", "桌案",
                      "世界与年代风格", "台阶与梯", "造型台", "布景结构"]},
    "portrait": {"sec": ["正脸", "生活照"], "len": ["短发", "中长发", "半长发", "长发"]},
}

_cache = {}


def load(name):
    if name in _cache:
        return _cache[name]
    fn, _ = LIBS[name]
    with open(os.path.join(CATALOG, fn), encoding="utf-8") as f:
        data = json.load(f)
    items = data.get("items", data) if isinstance(data, dict) else data
    if isinstance(items, dict):
        items = list(items.values())
    _cache[name] = items
    return items


def flat(item, lib):
    fields = []
    for k in ("id", "no", "cat", "line", "ti", "zh", "en", "ja", "kw", "emo",
              "int", "era", "gender", "sec", "len", "code"):
        v = item.get(k)
        if isinstance(v, str) and v.strip():
            fields.append(v)
    return {
        "lib": lib,
        "id": item.get("id", ""),
        "no": item.get("no", ""),
        "title": item.get("ti") or item.get("zh") or item.get("en") or item.get("id", ""),
        "zh": item.get("zh", ""),
        "en": item.get("en", ""),
        "ja": item.get("ja", ""),
        "cat": item.get("cat", ""),
        "line": item.get("line", ""),
        "adult": bool(item.get("a")),
        "angles": item.get("angles") or [],
        "_text": " ".join(fields).lower(),
    }


# 只有这些库承载成人向标记；其余库（场景/光/道具/家具/发型/人像/表情/历代）
# 与 R18 无关，任何模式下都应可查，不能被 mode 过滤掉。
ADULT_AWARE = {"pose", "depth", "costume", "anime"}


def search(lib, terms, limit=20, cat=None, mode="all"):
    out = []
    aware = lib in ADULT_AWARE
    for it in load(lib):
        r = flat(it, lib)
        if aware and mode == "sfw" and r["adult"]:
            continue
        if aware and mode == "r18" and not r["adult"]:
            continue
        if cat and cat not in (r["cat"] or "") and cat not in (r["line"] or ""):
            continue
        if all(t.lower() in r["_text"] for t in terms):
            out.append(r)
        if len(out) >= limit:
            break
    return out


def img_url(a):
    if not a:
        return ""
    p = a.get("i") or a.get("m") or a.get("o") or a.get("t")
    if not p:
        return ""
    return p if p.startswith("http") else SITE + "/" + p.lstrip("/")


EXTRA = {
    "off": ("", ""),
    "l1": ("sheer fabric, strap slipping off shoulder, deep neckline, damp cloth",
           "subtle skin sheen, visible cleavage, parted lips, flushed neck"),
    "l2": ("lingerie set, lace bra and panties, garter belt, stockings",
           "bare breasts, exposed midriff and hip bones, wet skin, hard nipples"),
    "l3": ("fully nude, clothing discarded",
           "nude figure, nipples and areola detailed, navel to pubic mound, "
           "inner thighs, sweat beads, arousal flush"),
}

MODS = {
    "gaze": "direct eye contact, heavy-lidded eyes",
    "sweat": "skin glistening with sweat, damp hair on face",
    "afterglow": "post-coital languor, rumpled sheets, messy hair",
    "tension": "charged tension, body arched, fingers gripping",
    "soft": "soft intimate atmosphere, warm low light, private room",
}

TAIL = ("masterpiece, best quality, highly detailed, natural skin texture, "
        "anatomically correct, cinematic composition, sharp focus")
NEG = ("lowres, bad anatomy, bad hands, extra fingers, fused fingers, "
       "deformed limbs, watermark, text, jpeg artifacts, blurry, doll-like skin")


def build_prompt(parts, r18="off", mods=None, extra=""):
    segs = [parts[k] for k in ("portrait", "hair", "expr", "pose", "costume",
                               "scene", "light", "prop", "furn") if parts.get(k)]
    ward, body = EXTRA.get(r18, ("", ""))
    if ward:
        segs.append(ward)
    if body:
        segs.append(body)
    for m in (mods or []):
        if m in MODS:
            segs.append(MODS[m])
    if extra:
        segs.append(extra)
    segs.append(TAIL)
    return ", ".join(s for s in segs if s)


def rule34(r18="l2"):
    base = {"off": "1girl, solo",
            "l1": "1girl, solo, revealing clothes, see-through",
            "l2": "1girl, solo, lingerie, bare shoulders, cleavage, nipples",
            "l3": "1girl, solo, nude, nipples, navel, spread legs"}
    return "masterpiece, best quality, absurdres, highly detailed, " + base.get(r18, base["off"])


def cmd_list(a):
    print("库        名称          总数   SFW   R18")
    print("-" * 46)
    for k in LIBS:
        items = load(k)
        ad = sum(1 for x in items if x.get("a"))
        print(f"{k:<9} {LIBS[k][1]:<12} {len(items):>5} {len(items)-ad:>5} {ad:>5}")


def cmd_tax(a):
    names = {"sfw": "SFW 分类", "r18": "R18 分类", "sex": "性交体位", "all": "全部",
             "line": "系列", "cat": "分类", "era": "朝代", "gender": "性别",
             "int": "强度", "sec": "取景", "len": "头发长度"}
    for lib, d in TAXONOMY.items():
        print(f"\n### {lib} ({LIBS[lib][1]})")
        for k, v in d.items():
            print(f"  {names.get(k, k)}: " + " · ".join(v))


def cmd_find(a):
    res = search(a.lib, a.terms or [""], limit=a.limit, cat=a.cat, mode=a.mode)
    if not res:
        print(f"无结果（mode={a.mode}, cat={a.cat}）", file=sys.stderr)
        return 1
    tag = {"all": "", "sfw": "[SFW] ", "r18": "[R18] "}[a.mode]
    print(f"{tag}[{a.lib}] 命中 {len(res)} 条\n")
    for r in res:
        ang = ",".join(x.get("zh", "") for x in r["angles"][:6]) or "单角度"
        mark = " ★" if r["adult"] else ""
        print(f"  {r['no'] or r['id']:<12} {r['title']}{mark}")
        print(f"     {r['cat']} / {r['line']} / 角度:{ang}")
        print(f"     {r['en'][:140]}")
        if a.url and r["angles"]:
            print(f"     {img_url(r['angles'][0])}")
        print()


def pick(lib, term, cat, mode):
    r = search(lib, [term] if term else [""], limit=1, cat=cat, mode=mode)
    return r[0] if r else None


def cmd_build(a):
    fields = {"portrait": a.portrait, "hair": a.hair, "expr": a.expr,
              "pose": a.pose, "costume": a.costume, "scene": a.scene,
              "light": a.light, "prop": a.prop, "furn": a.furn}
    parts, refs = {}, []
    for lib, term in fields.items():
        if not term:
            continue
        r = pick(lib, term, getattr(a, "cat_" + lib, None), a.mode)
        if not r:
            print(f"  ! {lib}「{term}」未命中（mode={a.mode}）", file=sys.stderr)
            continue
        # L3 全裸与服装描述互斥：降到 L3 时不再拼接服装段
        if lib == "costume" and a.r18 == "l3":
            print("  · L3 档位：服装素材已跳过（与全裸冲突）", file=sys.stderr)
            continue
        # 人像库自带「半身正脸 + 浅灰背景」，拼进正文会污染构图，
        # 只作为面部一致性参考图，提示词正文用一句 face reference 代替。
        if lib == "portrait":
            parts[lib] = "young Asian woman, natural facial features, consistent face"
        else:
            parts[lib] = r["en"] or r["zh"]
        if r["angles"]:
            refs.append((f"{lib}:{r['no'] or r['id']} {r['title']}", img_url(r["angles"][0])))
    print(build_prompt(parts, a.r18, a.mods, a.extra))
    if a.neg:
        print("\nNEGATIVE:", NEG)
    if a.tags:
        print("\nTAGS:", rule34(a.r18))
    if refs and not a.no_refs:
        print("\n参考图:")
        for lb, u in refs:
            print(f"  - {lb} — {u}")


def cmd_brief(a):
    for it in load(a.lib):
        r = flat(it, a.lib)
        if a.code.upper() in (r["no"].upper(), r["id"].upper()):
            print(f"# {r['title']}  {'[R18]' if r['adult'] else '[SFW]'}")
            print(f"分类: {r['cat']} / {r['line']}\n")
            print("PROMPT:")
            print(build_prompt({a.lib: r["en"] or r["zh"]}, a.r18, a.mods))
            print("\nNEGATIVE:")
            print(NEG)
            if r["angles"]:
                print("\n参考图:")
                for x in r["angles"]:
                    print(f"  {x.get('zh',''):<6} {img_url(x)}")
            return
    print(f"找不到 {a.code}", file=sys.stderr)
    return 1


def cmd_sex(a):
    res = search("pose", a.terms or [""], limit=999, cat=a.cat, mode="r18")
    sexcats = set(TAXONOMY["pose"]["sex"])
    res = [r for r in res if r["cat"] in sexcats]
    print(f"双人互动体位 {len(res)} 条\n")
    for r in res[:a.limit]:
        print(f"  {r['no']:<6} [{r['cat']}] {r['title']}")
        print(f"        {r['en']}")
        if r["angles"]:
            print(f"        {img_url(r['angles'][0])}")


def cmd_pick(a):
    import random
    aware = a.lib in ADULT_AWARE
    items = [x for x in load(a.lib)
             if not aware or a.mode == "all"
             or (a.mode == "r18" and x.get("a"))
             or (a.mode == "sfw" and not x.get("a"))]
    if a.cat:
        items = [x for x in items
                 if a.cat in (x.get("cat") or "") or a.cat in (x.get("line") or "")]
    if not items:
        print("无匹配", file=sys.stderr)
        return 1
    for _ in range(a.n):
        r = flat(random.choice(items), a.lib)
        print(f"{r['no'] or r['id']:<12} {r['title']}  [{'R18' if r['adult'] else 'SFW'}]")
        print(f"   {r['en'][:170]}")
        if r["angles"]:
            print(f"   {img_url(r['angles'][0])}")
        print()


def main():
    p = argparse.ArgumentParser(description="PoseWear 素材检索与提示词组装")
    s = p.add_subparsers(dest="cmd", required=True)
    mc = ["all", "sfw", "r18"]

    s.add_parser("list").set_defaults(func=cmd_list)
    s.add_parser("tax").set_defaults(func=cmd_tax)

    f = s.add_parser("find")
    f.add_argument("lib", choices=list(LIBS))
    f.add_argument("terms", nargs="*")
    f.add_argument("--limit", type=int, default=20)
    f.add_argument("--cat", default=None)
    f.add_argument("--mode", default="all", choices=mc)
    f.add_argument("--url", action="store_true")
    f.set_defaults(func=cmd_find)

    b = s.add_parser("build")
    for lib in ("portrait", "hair", "expr", "pose", "costume", "scene", "light", "prop", "furn"):
        b.add_argument(f"--{lib}", default=None)
        b.add_argument(f"--cat-{lib}", default=None)
    b.add_argument("--r18", default="off", choices=list(EXTRA))
    b.add_argument("--mods", nargs="*", default=[], choices=list(MODS))
    b.add_argument("--mode", default="all", choices=mc)
    b.add_argument("--extra", default="")
    b.add_argument("--neg", action="store_true")
    b.add_argument("--tags", action="store_true")
    b.add_argument("--no-refs", action="store_true")
    b.set_defaults(func=cmd_build)

    br = s.add_parser("brief")
    br.add_argument("lib", choices=list(LIBS))
    br.add_argument("--code", required=True)
    br.add_argument("--r18", default="off", choices=list(EXTRA))
    br.add_argument("--mods", nargs="*", default=[], choices=list(MODS))
    br.set_defaults(func=cmd_brief)

    sx = s.add_parser("sex")
    sx.add_argument("terms", nargs="*")
    sx.add_argument("--cat", default=None)
    sx.add_argument("--limit", type=int, default=60)
    sx.set_defaults(func=cmd_sex)

    pk = s.add_parser("pick")
    pk.add_argument("lib", choices=list(LIBS))
    pk.add_argument("--cat", default=None)
    pk.add_argument("--mode", default="all", choices=mc)
    pk.add_argument("--n", type=int, default=3)
    pk.set_defaults(func=cmd_pick)

    a = p.parse_args()
    sys.exit(a.func(a) or 0)


if __name__ == "__main__":
    main()
