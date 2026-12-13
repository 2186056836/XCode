#!/usr/bin/env node
// 免抠图片网（miankoutupian.com）专用搜图工具
// 与搜图神器共用域名/签名算法，但 product_id=53 / productType=MKTP / 独立接口
//
// 用法：
//   node mkt_search.js "动物"                # 免抠图搜索
//   node mkt_search.js "动物" -n 50          # 50 条
//   node mkt_search.js "动物" -p 1           # 第 2 页
//   node mkt_search.js --hot                 # 热搜词
//   node mkt_search.js --tags 动物           # 标签词库（二级标签）
//   node mkt_search.js "动物" --json         # JSON 输出
//   node mkt_search.js "动物" -o out.json    # 写文件

const crypto = require("crypto");
const https = require("https");
const fs = require("fs");

// ---- 免抠图片网专属配置 ----
const SITE = "miankoutupian.com";
const KEY = "d9fd3ec394";           // 与搜图神器相同（同一套系统）
const PRODUCT_ID = 53;              // 搜图神器是 52
const PRODUCT_TYPE = "MKTP";        // 搜图神器是 STSQ
const VERSION_CODE = 314;           // 搜图神器是 313（bundle v3.1.3）
const SCENE_TYPE = 13;              // 免抠图场景
const W = "https://wallpaper.soutushenqi.com"; // 共用后端域名

function sign(p) {
  const t = {};
  for (const k of Object.keys(p || {})) { const v = p[k]; if (v || v === "" || v === 0 || v === false) t[k] = v; }
  const r = {};
  for (const k of Object.keys(t).sort()) if (typeof t[k] !== "object") { let s = t[k] == null ? "" : String(t[k]).trim(); r[k] = s || ""; }
  return crypto.createHash("md5").update(Object.keys(r).map(k => k + "=" + r[k]).join("&") + "&key=" + KEY, "utf8").digest("hex").toUpperCase();
}
function ts() { const t = parseInt((Date.now() / 1000).toString(), 10); return "" + t + (((t ^ 334) % 1000).toString().padStart(3, "0")); }
function headers(extra) {
  return Object.assign({
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "timestamp": ts(), "Accept": "application/json, text/plain, */*",
    "Origin": "https://" + SITE, "Referer": "https://" + SITE + "/",
  }, extra || {});
}
function request(method, path, params, isForm) {
  return new Promise((res, rej) => {
    const full = Object.assign({ product_id: PRODUCT_ID, version_code: VERSION_CODE }, params || {});
    const s = sign(full);
    let body, url = W + path;
    if (isForm) {
      body = Object.keys(full).map(k => encodeURIComponent(k) + "=" + encodeURIComponent(full[k])).join("&") + "&sign=" + s;
    } else {
      const q = Object.assign({}, full, { sign: s });
      url += "?" + Object.keys(q).map(k => encodeURIComponent(k) + "=" + encodeURIComponent(q[k])).join("&");
    }
    const u = new URL(url);
    const h = headers(isForm ? { "Content-Type": "application/x-www-form-urlencoded" } : {});
    const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers: h }, x => {
      let d = ""; x.on("data", c => d += c);
      x.on("end", () => { try { res(JSON.parse(d)); } catch (e) { rej(new Error("bad json: " + d.slice(0, 120))); } });
    });
    r.on("error", rej);
    r.setTimeout(20000, () => { r.destroy(); rej(new Error("timeout")); });
    if (body) r.write(body);
    r.end();
  });
}

async function search(keyword, page, size) {
  const j = await request("POST", "/api/v1/avoid_cut/list", {
    page, loose: false, page_size: size, search_word: keyword,
    scene_type: SCENE_TYPE, is_large_scale: -1,
  }, true);
  if (j.code !== 200) throw new Error("API error: code=" + j.code + " " + (j.error_msg || ""));
  return (j.data || []).map(it => ({
    id: it.id, desc: it.detailInfo || it.title || "",
    size: it.width + "x" + it.height,
    tags: (() => { try { return JSON.parse(it.tagList || "[]").join(","); } catch (e) { return ""; } })(),
    largeUrl: it.largeUrl, thumbUrl: it.thumbUrl,
    direct: /assets-hs-cdn\.soutushenqi\.com/.test(it.largeUrl || ""), // 自家CDN可直接下载
  }));
}
async function hotWord() {
  const j = await request("GET", "/api/v1/avoid_cut/hot_word", { amount: 10 }, false);
  if (j.code !== 200) throw new Error("API error: code=" + j.code);
  return j.data.hotWord || [];
}
async function tagPool(tag) {
  const j = await request("GET", "/api/tag/pool/avoid_cut_search", { tag }, false);
  if (j.code !== 200) throw new Error("API error: code=" + j.code);
  const out = [];
  (j.data || []).forEach(o => (o.secondTag || []).forEach(t => out.push({ first: o.firstTag, tag: t })));
  return out;
}

function parseArgs(argv) {
  const a = { keyword: "", page: 0, n: 20, hot: false, tags: "", json: false, out: "" };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "-p" || x === "--page") a.page = parseInt(argv[++i], 10) || 0;
    else if (x === "-n" || x === "--num") a.n = parseInt(argv[++i], 10) || 20;
    else if (x === "--hot") a.hot = true;
    else if (x === "--tags") a.tags = argv[++i];
    else if (x === "--json") a.json = true;
    else if (x === "-o" || x === "--out") a.out = argv[++i];
    else if (!x.startsWith("-")) a.keyword = x;
  }
  return a;
}
function output(data, a, label) {
  const text = JSON.stringify(data, null, 2);
  if (a.out) { fs.writeFileSync(a.out, text, "utf8"); console.error("已写入 " + a.out); return; }
  if (a.json) { console.log(text); return; }
  console.log(label);
  console.log("-".repeat(70));
  if (Array.isArray(data) && data[0] && data[0].largeUrl !== undefined) {
    data.forEach((it, i) => {
      console.log((i + 1) + ". [" + it.size + "] " + it.desc.slice(0, 40) + (it.direct ? "  [可直下]" : ""));
      if (it.tags) console.log("   标签: " + it.tags.slice(0, 60));
      console.log("   " + it.largeUrl);
    });
  } else {
    data.forEach((it, i) => console.log((i + 1) + ". " + (typeof it === "string" ? it : it.first + " / " + it.tag)));
  }
}
(async () => {
  const a = parseArgs(process.argv.slice(2));
  try {
    if (a.hot) { output(await hotWord(), a, "免抠图片网 热搜词:"); return; }
    if (a.tags) { output(await tagPool(a.tags), a, "免抠图片网 标签词库 [" + a.tags + "]:"); return; }
    if (!a.keyword) {
      console.error("用法: node mkt_search.js <关键词> [-p 页码] [-n 数量] [--json] [-o 文件]\n  --hot          热搜词\n  --tags <标签>   标签词库（二级标签）");
      process.exit(1);
    }
    let all = [], page = a.page;
    while (all.length < a.n) {
      const batch = await search(a.keyword, page, a.n);
      if (!batch.length) break;
      all = all.concat(batch); page++;
      if (page - a.page > 20) break;
    }
    output(all.slice(0, a.n), a, "免抠图片网 [" + a.keyword + "] 共 " + Math.min(all.length, a.n) + " 条:");
  } catch (e) { console.error("失败: " + e.message); process.exit(1); }
})();
