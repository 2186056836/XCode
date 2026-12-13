#!/usr/bin/env node
// 搜图神器 以图搜图（本地图片 / 图片URL）
// 完整链路：上传图床 → 内容审核 → images_by_image 搜图
// 用法：
//   node reverse_image_search.js <本地图片路径>        # 上传本地图后搜图
//   node reverse_image_search.js <图片URL>             # 用公网URL搜图
//   node reverse_image_search.js <路径> --upload-only  # 只上传拿URL
//   node reverse_image_search.js <路径> --search-type ALL|AVOID_CUTOUT
//
// 注意：images_by_image 对未登录用户有次数限制（USED_OUT_OF_TIMES）

const fs = require("fs");
const https = require("https");
const crypto = require("crypto");

// 完整浏览器 UA + 头，避免被风控判为爬虫（裸 "Mozilla/5.0" 会触发 USED_OUT_OF_TIMES）
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const BROWSER_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Origin": "https://www.soutushenqi.com",
  "Referer": "https://www.soutushenqi.com/",
  "sec-ch-ua": "\"Chromium\";v=\"120\", \"Google Chrome\";v=\"120\"",
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": "\"Windows\"",
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "cross-site",
};
const H = extra => Object.assign({}, BROWSER_HEADERS, extra || {});

const KEY = "d9fd3ec394";
const PROXY = "proxy.jianzhuxuezhang.com";
const C = "https://community-backend.soutushenqi.com/cykj_community";
const BUCKET = "image-assets";
const URL_PREFIX = "https://image-assets.jianzhuxuezhang.com";
const AES_KEY = "ghff2lkh]wefjw4532423elkty@rhjv$", AES_IV = "qowzmzkcjfheywia";

function ts() { const t = parseInt((Date.now() / 1000).toString(), 10); return "" + t + (((t ^ 334) % 1000).toString().padStart(3, "0")); }
function sign(p) { const t = {}; for (const k of Object.keys(p || {})) { const v = p[k]; if (v || v === "" || v === 0 || v === false) t[k] = v; } const r = {}; for (const k of Object.keys(t).sort()) if (typeof t[k] !== "object") { let s = t[k] == null ? "" : String(t[k]).trim(); r[k] = s || ""; } return crypto.createHash("md5").update(Object.keys(r).map(k => k + "=" + r[k]).join("&") + "&key=" + KEY, "utf8").digest("hex").toUpperCase(); }
function dec(ct) { try { const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from(AES_KEY, "utf8"), Buffer.from(AES_IV, "utf8")); let s = Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8"); try { return JSON.parse(s); } catch (e) { return s; } } catch (e) { return null; } }

function upload(file, key) {
  return new Promise((res, rej) => {
    const boundary = "----FormBoundary" + crypto.randomBytes(8).toString("hex");
    const extra = JSON.stringify({ huoshanBucket: BUCKET, huoshanKey: key, huoshanUrl: URL_PREFIX });
    const parts = [];
    const add = (name, val, file) => {
      parts.push(Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + name + "\"" + (file ? "; filename=\"" + key.split("/").pop() + "\"" : "") + "\r\n" + (file ? "Content-Type: application/octet-stream\r\n" : "") + "\r\n"));
      parts.push(Buffer.isBuffer(val) ? val : Buffer.from(String(val), "utf8"));
      parts.push(Buffer.from("\r\n"));
    };
    add("image", file, true); add("uploadPlatformType", "HUOSHAN"); add("extraParams", extra); add("compress", "false");
    parts.push(Buffer.from("--" + boundary + "--\r\n"));
    const body = Buffer.concat(parts);
    const r = https.request({ hostname: PROXY, path: "/upload_image_file", method: "POST", headers: H({
      "Content-Type": "multipart/form-data; boundary=" + boundary,
      "Content-Length": body.length, "timestamp": ts(),
    }) }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { const j = JSON.parse(d); res(j.ciphertext ? dec(j.ciphertext) : j); } catch (e) { rej(new Error("upload bad json: " + d.slice(0, 120))); } }); });
    r.on("error", rej); r.setTimeout(30000, () => { r.destroy(); rej(new Error("upload timeout")); }); r.write(body); r.end();
  });
}
function check(url) {
  return new Promise(res => {
    const body = JSON.stringify({ images: [url] });
    const r = https.request({ hostname: PROXY, path: "/check_image_url", method: "POST", headers: H({ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }) }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { res(JSON.parse(d)[0]); } catch (e) { res(null); } }); });
    r.on("error", () => res(null)); r.setTimeout(15000, () => { r.destroy(); res(null); }); r.write(body); r.end();
  });
}
function search(url, searchType) {
  return new Promise(res => {
    const refMap = { ALL: "stsqQueryOnSiteSimilar", PICTURE: "querySimilar", AVOID_CUTOUT: "queryFreeCutout", ROYALTY_FREE: "COPYRIGHT_FREE_IMAGE", AVATAR: "queryAvatarSimilar", EMOJI: "queryEmojiSimilar" };
    const ptMap = { ROYALTY_FREE: "MKTP" };
    const ref = refMap[searchType] || "querySimilar";
    const pt = ptMap[searchType] || "STSQ";
    const p = { url, searchType, searchPlatformType: "SELF_DEVELOPED", ref, productType: pt, page: 0 };
    const s = sign(p);
    const q = Object.keys(p).map(k => k + "=" + encodeURIComponent(p[k])).join("&");
    const u = new URL(C + "/tools/images_by_image?" + q + "&sign=" + s);
    const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: "GET", headers: H({
      timestamp: ts(), "Content-Type": "application/json", ref, productType: pt,
      "sec-fetch-site": "cross-site",
    }) }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { const j = JSON.parse(d); res(j); } catch (e) { res({ error: d.slice(0, 200) }); } }); });
    r.on("error", e => res({ error: e.message })); r.setTimeout(20000, () => { r.destroy(); res({ error: "timeout" }); }); r.end();
  });
}
(async () => {
  let input = process.argv[2];
  const uploadOnly = process.argv.includes("--upload-only");
  const stArg = process.argv.indexOf("--search-type");
  // searchType 配额按 ref 独立计数，用尽返回 USED_OUT_OF_TIMES（等待窗口重置）
  // 实测可用性随使用量变化：AVOID_CUTOUT/AVATAR 目前稳定免登录可用
  const searchType = stArg >= 0 ? (process.argv[stArg + 1] || "AVOID_CUTOUT") : "AVOID_CUTOUT";
  if (!input) { console.error("用法: node reverse_image_search.js <本地图片|图片URL> [--upload-only] [--skip-check] [--search-type 类型]\n  --skip-check   跳过内容审核（审核是纯前端关卡，服务端不校验）\n  免次数类型: PICTURE(壁纸) AVOID_CUTOUT(免抠图) EMOJI(表情) AVATAR(头像)\n  耗次数类型: ALL(站内) ROYALTY_FREE(免版权) → USED_OUT_OF_TIMES"); process.exit(1); }
  let url = input;
  if (!/^https?:\/\//i.test(input)) {
    if (!fs.existsSync(input)) { console.error("文件不存在: " + input); process.exit(1); }
    const buf = fs.readFileSync(input);
    const ext = (input.match(/\.(png|jpg|jpeg|gif|webp)$/i) || [, "png"])[1].toLowerCase();
    const rand = Math.random().toString(36).slice(2, 6);
    const key = "upload/" + Date.now() + "_" + rand + "." + ext;
    console.log("[1/3] 上传本地图 (" + buf.length + " bytes) ...");
    const up = await upload(buf, key);
    url = up.imageUrl;
    console.log("      上传成功:", url);
  } else {
    console.log("[1/3] 使用公网URL:", url);
  }
  if (uploadOnly) { console.log("URL:", url); return; }
  const skipCheck = process.argv.includes("--skip-check");
  if (skipCheck) {
    console.log("[2/3] 内容审核 — 已跳过 (--skip-check)");
  } else {
    console.log("[2/3] 内容审核 ...");
    const ck = await check(url);
    console.log("      suggestion=" + (ck?.summary?.suggestion || "?") + " riskType=" + (ck?.summary?.riskType || "?") + " pornScore=" + (ck?.pornographic?.score ?? "-"));
    if (ck?.summary?.suggestion && !["PASS", "REVIEW"].includes(ck.summary.suggestion)) { console.log("      审核未通过，终止（加 --skip-check 可跳过）"); return; }
  }
  console.log("[3/3] 以图搜图 searchType=" + searchType + " ...");
  const r = await search(url, searchType);
  if (r.errorCode) { console.log("      结果: " + r.errorCode + " - " + r.message); }
  else if (Array.isArray(r)) { console.log("      找到 " + r.length + " 张相似图:"); r.slice(0, 10).forEach((it, i) => console.log("      " + (i + 1) + ". " + it.largeUrl)); }
  else console.log("      返回:", JSON.stringify(r).slice(0, 500));
})();
