#!/usr/bin/env node
// 搜图神器（soutushenqi.com）专用免登录搜图工具
// 免抠图片网请用 mkt_search.js
// 用法：
//   node stsq_search.js "动漫壁纸"              # 通用搜索，输出前 20 条
//   node stsq_search.js "动漫壁纸" -n 50        # 输出 50 条
//   node stsq_search.js "动漫壁纸" -p 1         # 第 2 页
//   node stsq_search.js "动漫壁纸" --site       # 站内壁纸(v1/wallpaper/list)
//   node stsq_search.js "动漫壁纸" --all        # 全网聚合(花瓣/堆糖/百度/搜狗/夸克)
//   node stsq_search.js "动漫壁纸" --json       # 输出 JSON
//   node stsq_search.js "动漫壁纸" -o out.json  # 结果写文件

const crypto = require("crypto");
const https = require("https");
const fs = require("fs");

const KEY = "d9fd3ec394";
const PID = 52, VC = 313;
const W = "https://wallpaper.soutushenqi.com";

function sign(p) {
  const t = {};
  for (const k of Object.keys(p || {})) { const v = p[k]; if (v || v === "" || v === 0 || v === false) t[k] = v; }
  const r = {};
  for (const k of Object.keys(t).sort()) if (typeof t[k] !== "object") { let s = t[k] == null ? "" : String(t[k]).trim(); r[k] = s || ""; }
  return crypto.createHash("md5").update(Object.keys(r).map(k => k + "=" + r[k]).join("&") + "&key=" + KEY, "utf8").digest("hex").toUpperCase();
}
function ts() { const t = parseInt((Date.now() / 1000).toString(), 10); return "" + t + (((t ^ 334) % 1000).toString().padStart(3, "0")); }
function post(path, params) {
  return new Promise((res, rej) => {
    const full = Object.assign({ product_id: PID, version_code: VC }, params);
    const s = sign(full);
    const body = Object.keys(full).map(k => encodeURIComponent(k) + "=" + encodeURIComponent(full[k])).join("&") + "&sign=" + s;
    const u = new URL(W + path);
    const r = https.request({ hostname: u.hostname, path: u.pathname, method: "POST", headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "timestamp": ts(), "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json, text/plain, */*", "Origin": "https://www.soutushenqi.com",
      "Referer": "https://www.soutushenqi.com/",
    } }, x => {
      let d = ""; x.on("data", c => d += c);
      x.on("end", () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error("bad json: " + d.slice(0, 120))); } });
    });
    r.on("error", rej);
    r.setTimeout(20000, () => { r.destroy(); rej(new Error("timeout")); });
    r.write(body); r.end();
  });
}

async function search(keyword, page, size, useSite, useAll, sizeType, sortType) {
  let params, path;
  if (useAll) {
    // 全网聚合：proxy/get_third_party_image，免签名
    const channels = "HUA_BAN,DUI_TANG,BAI_DU,KUA_KE"; // SO_GOU 已下线(2026-12)
    const url = "https://proxy.jianzhuxuezhang.com/get_third_party_image?searchWord=" + encodeURIComponent(keyword) + "&page=" + page + "&channels=" + encodeURIComponent(channels);
    const j = await new Promise((res, rej) => {
      const u = new URL(url);
      const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: "GET", headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*", "Origin": "https://www.soutushenqi.com", "Referer": "https://www.soutushenqi.com/",
      } }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error("bad json: " + d.slice(0, 100))); } }); });
      r.on("error", rej); r.setTimeout(20000, () => { r.destroy(); rej(new Error("timeout")); }); r.end();
    });
    const out = [];
    for (const ch of channels.split(",")) {
      for (const it of (j.images?.[ch] || [])) {
        out.push({ id: it.pinId || it.nextStart || "", desc: it.desc || "", size: it.width + "x" + it.height, source: ch, tags: "", largeUrl: it.largeUrl, thumbUrl: it.thumbUrl });
      }
    }
    return out;
  }
  if (sizeType !== undefined) {
    // 尺寸过滤专用接口（v1/search/inSizeType，实测排序不生效，固定综合序）
    params = { page, search_word: keyword, size_type: sizeType, theme_type: 0 };
    path = "/v1/search/inSizeType";
  } else if (useSite) {
    // 站内壁纸：sort 0=综合 1=最新(时间降序) 2=最热(heat降序)
    params = { page, search_word: keyword, searchMode: "ACCURATE_SEARCH", sort: sortType || 0 };
    path = "/v1/wallpaper/list";
  } else {
    // 通用搜索：sort_type 0=综合 1=最新（2+ 无明确序）
    params = { page, search_word: keyword, sort_type: sortType || 0, table_type: 0 };
    path = "/v2/search/commonList";
  }
  const j = await post(path, params);
  if (j.code !== 200) throw new Error("API error: code=" + j.code + " " + (j.error_msg || ""));
  return (j.data || []).map(it => ({
    id: it.id,
    desc: it.detailInfo || it.title || "",
    size: it.width + "x" + it.height,
    source: it.source || "",
    tags: (() => { try { return JSON.parse(it.tagList || "[]").join(","); } catch (e) { return ""; } })(),
    largeUrl: it.largeUrl,
    thumbUrl: it.thumbUrl,
  }));
}

function parseArgs(argv) {
  const a = { keyword: "", page: 0, n: 20, site: false, all: false, json: false, out: "", size: undefined, sort: 0 };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "-p" || x === "--page") a.page = parseInt(argv[++i], 10) || 0;
    else if (x === "-n" || x === "--num") a.n = parseInt(argv[++i], 10) || 20;
    else if (x === "--site") a.site = true;
    else if (x === "--all") a.all = true;
    else if (x === "--size") a.size = parseInt(argv[++i], 10);
    else if (x === "--sort") a.sort = parseInt(argv[++i], 10) || 0;
    else if (x === "--json") a.json = true;
    else if (x === "-o" || x === "--out") a.out = argv[++i];
    else if (!x.startsWith("-")) a.keyword = x;
  }
  return a;
}

(async () => {
  const a = parseArgs(process.argv.slice(2));
  if (!a.keyword) {
    console.error("用法: node stsq_search.js <关键词> [-p 页码] [-n 数量] [--site] [--all] [--size 档位] [--sort 排序] [--json] [-o 文件]\n  --site  站内壁纸(v1/wallpaper/list, 支持 --sort)\n  --all   全网聚合(花瓣/堆糖/百度/搜狗/夸克)\n  --size  尺寸过滤(v1/search/inSizeType):\n          21=竖屏高清 22=电脑横屏 23=超清竖屏 24=手机竖屏\n          25=横屏 30=超大图 99=混合\n  --sort  排序: 0=综合 1=最新(时间降序) 2=最热(热度降序,仅 --site)\n\n免抠图片网请用 mkt_search.js");
    process.exit(1);
  }
  try {
    // 按需翻页取够数量
    let all = [];
    let page = a.page;
    while (all.length < a.n) {
      const batch = await search(a.keyword, page, a.n, a.site, a.all, a.size, a.sort);
      if (!batch.length) break;
      all = all.concat(batch);
      page++;
      if (page - a.page > 20) break; // 安全阀
    }
    all = all.slice(0, a.n);
    if (a.json) {
      const out = JSON.stringify(all, null, 2);
      if (a.out) { fs.writeFileSync(a.out, out, "utf8"); console.error("已写入 " + a.out + " (" + all.length + " 条)"); }
      else console.log(out);
    } else {
      const engine = a.size !== undefined ? "尺寸过滤(inSizeType,size_type=" + a.size + ")" : a.all ? "全网聚合(get_third_party_image)" : (a.site ? "站内壁纸(v1/wallpaper/list)" : "通用搜索(v2/search/commonList)");
      const sortLabel = a.sort === 1 ? " [最新]" : a.sort === 2 ? " [最热]" : "";
      console.log("关键词: " + a.keyword + " | 共 " + all.length + " 条 | 接口: " + engine + sortLabel);
      console.log("-".repeat(70));
      all.forEach((it, i) => {
        console.log((i + 1) + ". [" + it.size + "] " + it.desc.slice(0, 50));
        if (it.tags) console.log("   标签: " + it.tags.slice(0, 60));
        console.log("   " + it.largeUrl);
      });
      if (a.out) { fs.writeFileSync(a.out, JSON.stringify(all, null, 2), "utf8"); console.error("已写入 " + a.out); }
    }
  } catch (e) { console.error("失败: " + e.message); process.exit(1); }
})();
