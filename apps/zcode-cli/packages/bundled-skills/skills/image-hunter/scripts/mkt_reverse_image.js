#!/usr/bin/env node
// 免抠图片网（miankoutupian.com）专用以图搜图
// 与搜图神器共用 images_by_image 接口，但 ref 不同：
//   免抠图网官方 ref=querySimilarByMKTP → 耗次数（USED_OUT_OF_TIMES）
//   本站工具改用免次数 ref=queryFreeCutout（实测 200）
// productType: params 里 STSQ，header 里 MKTP（按 mkt 站 Yne 实现）
//
// 用法：
//   node mkt_reverse_image.js <本地图片|图片URL>
//   node mkt_reverse_image.js <本地图片> --upload-only

const fs = require("fs");
const https = require("https");
const crypto = require("crypto");

const KEY = "d9fd3ec394";
const PROXY = "proxy.jianzhuxuezhang.com";
const C = "https://community-backend.soutushenqi.com/cykj_community";
const BUCKET = "image-assets", URL_PREFIX = "https://image-assets.jianzhuxuezhang.com";
const AES_KEY = "ghff2lkh]wefjw4532423elkty@rhjv$", AES_IV = "qowzmzkcjfheywia";
const ORIGIN = "miankoutupian.com";

// 完整浏览器 UA + 头（裸 "Mozilla/5.0" 可能触发风控判 USED_OUT_OF_TIMES）
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const BROWSER_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Origin": "https://" + ORIGIN,
  "Referer": "https://" + ORIGIN + "/",
  "sec-ch-ua": "\"Chromium\";v=\"120\", \"Google Chrome\";v=\"120\"",
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": "\"Windows\"",
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "cross-site",
};
const H = extra => Object.assign({}, BROWSER_HEADERS, extra || {});

function ts() { const t = parseInt((Date.now() / 1000).toString(), 10); return "" + t + (((t ^ 334) % 1000).toString().padStart(3, "0")); }
function sign(p) { const t = {}; for (const k of Object.keys(p || {})) { const v = p[k]; if (v || v === "" || v === 0 || v === false) t[k] = v; } const r = {}; for (const k of Object.keys(t).sort()) if (typeof t[k] !== "object") { let s = t[k] == null ? "" : String(t[k]).trim(); r[k] = s || ""; } return crypto.createHash("md5").update(Object.keys(r).map(k => k + "=" + r[k]).join("&") + "&key=" + KEY, "utf8").digest("hex").toUpperCase(); }
function dec(ct) { try { const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from(AES_KEY, "utf8"), Buffer.from(AES_IV, "utf8")); return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8")); } catch (e) { return null; } }
function upload(file, key) {
  return new Promise((res, rej) => {
    const b = "----FormBoundary" + crypto.randomBytes(8).toString("hex");
    const extra = JSON.stringify({ huoshanBucket: BUCKET, huoshanKey: key, huoshanUrl: URL_PREFIX });
    const parts = [];
    const add = (n, v, f) => { parts.push(Buffer.from("--" + b + "\r\nContent-Disposition: form-data; name=\"" + n + "\"" + (f ? "; filename=\"" + key.split("/").pop() + "\"" : "") + "\r\n" + (f ? "Content-Type: application/octet-stream\r\n" : "") + "\r\n")); parts.push(Buffer.isBuffer(v) ? v : Buffer.from(String(v))); parts.push(Buffer.from("\r\n")); };
    add("image", file, true); add("uploadPlatformType", "HUOSHAN"); add("extraParams", extra); add("compress", "false");
    parts.push(Buffer.from("--" + b + "--\r\n"));
    const body = Buffer.concat(parts);
    const r = https.request({ hostname: PROXY, path: "/upload_image_file", method: "POST", headers: H({ "Content-Type": "multipart/form-data; boundary=" + b, "Content-Length": body.length, timestamp: ts() }) }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { const j = JSON.parse(d); res(j.ciphertext ? dec(j.ciphertext) : j); } catch (e) { rej(new Error("upload bad json")); } }); });
    r.on("error", rej); r.setTimeout(30000, () => { r.destroy(); rej(new Error("upload timeout")); }); r.write(body); r.end();
  });
}
function search(url) {
  return new Promise(res => {
    // 关键：用免次数 ref=queryFreeCutout（而非 mkt 官方 querySimilarByMKTP）
    const ref = "queryFreeCutout";
    const p = { url, searchType: "AVOID_CUTOUT", searchPlatformType: "SELF_DEVELOPED", productType: "STSQ", ref };
    const s = sign(p);
    const q = Object.keys(p).map(k => k + "=" + encodeURIComponent(p[k])).join("&");
    const u = new URL(C + "/tools/images_by_image?" + q + "&sign=" + s);
    const r = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: "GET", headers: H({
      timestamp: ts(), "Content-Type": "application/json", ref, productType: "MKTP",
    }) }, x => { let d = ""; x.on("data", c => d += c); x.on("end", () => { try { res(JSON.parse(d)); } catch (e) { res({ error: d.slice(0, 200) }); } }); });
    r.on("error", e => res({ error: e.message })); r.setTimeout(20000, () => { r.destroy(); res({ error: "timeout" }); }); r.end();
  });
}
(async () => {
  const input = process.argv[2], uploadOnly = process.argv.includes("--upload-only");
  if (!input) { console.error("用法: node mkt_reverse_image.js <本地图片|图片URL> [--upload-only]\n  免抠图网以图搜图，用免次数 ref=queryFreeCutout"); process.exit(1); }
  let url = input;
  if (!/^https?:\/\//i.test(input)) {
    if (!fs.existsSync(input)) { console.error("文件不存在: " + input); process.exit(1); }
    const buf = fs.readFileSync(input);
    const ext = (input.match(/\.(png|jpg|jpeg|gif|webp)$/i) || [, "png"])[1].toLowerCase();
    const key = "upload/" + Date.now() + "_" + Math.random().toString(36).slice(2, 6) + "." + ext;
    console.log("[1/2] 上传本地图 (" + buf.length + " bytes) ...");
    const up = await upload(buf, key); url = up.imageUrl;
    console.log("      URL:", url);
  }
  if (uploadOnly) { console.log("URL:", url); return; }
  console.log("[2/2] 免抠图网以图搜图 (ref=queryFreeCutout, 免次数) ...");
  const r = await search(url);
  if (r.errorCode) console.log("      结果: " + r.errorCode + " - " + r.message);
  else if (Array.isArray(r)) { console.log("      找到 " + r.length + " 张相似图:"); r.slice(0, 10).forEach((it, i) => console.log("      " + (i + 1) + ". " + it.largeUrl)); }
  else console.log("      返回:", JSON.stringify(r).slice(0, 500));
})();
