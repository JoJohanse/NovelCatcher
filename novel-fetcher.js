#!/usr/bin/env node
/**
 *novel-fetcher.js — 通用网络小说搜索与提取脚本
 * ===========================================================================
 * 适用站点：第六小说 (liuxs.cc) 及其镜像 (sg/tw/hk.liuxs.cc)
 *
 * 来源：两次实战（《夺嫡在嘉靖朝》《仙业》）归纳。该站点特征：
 *   1) 章节正文页被 Cloudflare 拦截 → 用完整浏览器请求头绕过
 *   2) 搜索接口有"反机器人"JS验证 → 提取页面内硬编码的 is_human cookie
 *   3) 正文在 <div id="chaptercontent"> 内，UTF-8，明文
 *   4) 主站偶发 502 → 多镜像 (sg/tw/hk) 轮询容错
 *
 * 用法：
 *   node novel-fetcher.js <书名>              # 搜索并下载全书，输出 <书名>.txt
 *   node novel-fetcher.js <书名> --book <ID>  # 已知书ID，跳过搜索
 *   node novel-fetcher.js <书名> --out <路径>  # 指定输出文件名
 *
 * 依赖：npm i node-fetch@2 iconv-lite
 * ===========================================================================
 */
const fetch = require('node-fetch');
const iconv = require('iconv-lite');
const https = require('https');
const fs = require('fs');
const path = require('path');

// ----------------------------------------------------------------------------
// 配置
// ----------------------------------------------------------------------------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const AGENT = new https.Agent({ rejectUnauthorized: false });
// 多镜像：主站优先，故障时自动轮询镜像
const HOSTS = ['www.liuxs.cc', 'sg.liuxs.cc', 'tw.liuxs.cc', 'hk.liuxs.cc'];
const CONCURRENCY = 6;          // 并发下载数
const PER_REQ_DELAY = 120;      // 单请求间隔(ms)，降低触发限频
const CACHE_DIR = '.novel-cache';

// 完整浏览器请求头 —— 绕过 Cloudflare 的关键（缺这些头会返回 403/验证页）
function browserHeaders(referer, cookie) {
  const h = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };
  if (referer) h['Referer'] = referer;
  if (cookie) h['Cookie'] = cookie;
  return h;
}

// ----------------------------------------------------------------------------
// HTTP 工具
// ----------------------------------------------------------------------------
// 自动编码解码：优先 UTF-8，含替换符时回退 GBK
function decodeBuf(buf) {
  const utf8 = buf.toString('utf-8');
  if (/[\ufffd]/.test(utf8.slice(0, 3000))) {
    const gbk = iconv.decode(buf, 'gbk');
    if (gbk.length > utf8.length) return gbk; // gbk 更完整则用 gbk
  }
  return utf8;
}

// 带超时/重试/镜像轮询的 GET
async function robustGet(urlPath, { referer, cookie, triesPerHost = 3, hostTimeout = 25000 } = {}) {
  let lastErr;
  for (const host of HOSTS) {
    for (let t = 1; t <= triesPerHost; t++) {
      try {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), hostTimeout);
        const r = await fetch(`https://${host}${urlPath}`, {
          headers: browserHeaders(referer, cookie), agent: AGENT, signal: ctrl.signal,
        });
        clearTimeout(tm);
        const text = await r.text();
        // 过滤无效响应：验证页 / 502 / 过短
        if (r.status !== 200) throw new Error(`${host} status ${r.status}`);
        if (text.includes('访问验证') || text.includes('Bad gateway')) throw new Error(`${host} verify/502`);
        if (text.length < 2000) throw new Error(`${host} too-short`);
        return { text, host };
      } catch (e) {
        lastErr = e;
        if (t < triesPerHost) await sleep(1500 * t);
      }
    }
  }
  throw lastErr || new Error('all hosts failed');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ----------------------------------------------------------------------------
// 搜索 —— 破解"反机器人"验证
// ----------------------------------------------------------------------------
// 第六小说搜索返回验证页，页内硬编码加密cookie值，设置 is_human=<值> 后重试即过。
// 注意：cookie值是JSON转义的（含 \/ ），需反转义；且每个host的cookie值不同，
// 必须用"同一个host"完成 拿cookie→带cookie请求，不能跨host。
async function searchBook(bookName) {
  const key = encodeURIComponent(bookName);
  const searchPath = `/modules/article/search.php?searchkey=${key}&searchtype=articlename`;
  console.log(`🔍 搜索《${bookName}》...`);

  for (const host of HOSTS) {
    try {
      // 第1步：首次请求获取验证页（含硬编码cookie值）
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 18000);
      const r1 = await fetch(`https://${host}${searchPath}`, { headers: browserHeaders(), agent: AGENT, signal: ctrl.signal });
      clearTimeout(tm);
      let text = await r1.text();

      // 若非验证页且含结果，直接返回
      if (!text.includes('访问验证') && text.includes(bookName)) {
        return parseSearchResults(text);
      }

      // 提取页内硬编码的 encryptedCookieValue，并反转义 JSON 转义（\/ → /）
      const m = text.match(/encryptedCookieValue\s*=\s*"((?:[^"\\]|\\.)*)"/);
      if (!m) continue; // 该host无验证cookie，试下一个
      const cookieVal = m[1].replace(/\\\//g, '/').replace(/\\\\/g, '\\').replace(/\\"/g, '"');
      const verifyCookie = `is_human=${cookieVal}`;

      // 第2步：带 is_human cookie 重新请求【同一个host】
      console.log(`   已获取验证cookie（via ${host}），重新请求搜索结果...`);
      const ctrl2 = new AbortController();
      const tm2 = setTimeout(() => ctrl2.abort(), 20000);
      const r2 = await fetch(`https://${host}${searchPath}`, { headers: browserHeaders(null, verifyCookie), agent: AGENT, signal: ctrl2.signal });
      clearTimeout(tm2);
      text = await r2.text();
      if (text.includes('访问验证') || text.length < 2000) continue; // 仍未通过，试下个host
      return parseSearchResults(text);
    } catch (e) { /* 试下一个 host */ }
  }
  throw new Error('无法获取搜索验证cookie（所有host均失败）');
}

function parseSearchResults(html) {
  // 书籍链接常是 javascript:sovote(id,...) 或 /数字ID/
  const results = [];
  // 提取 sovote(数字,...) 中的书ID + 链接文本
  const re = /<a[^>]*href=["']javascript:sovote\((\d+),[\s\S]*?>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    results.push({ id: m[1], title: m[2].replace(/<[^>]+>/g, '').trim() });
  }
  // 兜底：直接 /数字ID/ 链接
  if (!results.length) {
    const re2 = /<a[^>]*href=["'](\/\d{4,}\/)["'][^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re2.exec(html)) !== null) {
      const id = m[1].match(/\d+/)[0];
      results.push({ id, title: m[2].replace(/<[^>]+>/g, '').trim() });
    }
  }
  return results.filter(r => r.title);
}

// 从搜索结果中选最佳匹配（完全相等优先，否则包含关系）
function pickBest(results, query) {
  const exact = results.find(r => r.title === query);
  if (exact) return exact;
  const contains = results.filter(r => r.title.includes(query) || query.includes(r.title));
  return contains[0] || results[0];
}

// ----------------------------------------------------------------------------
// 目录抓取
// ----------------------------------------------------------------------------
async function fetchToc(bookId) {
  console.log(`📚 抓取目录 (书ID ${bookId}) ...`);
  const { text } = await robustGet(`/${bookId}/index.html`, { referer: `/${bookId}/` });
  const re = new RegExp(`<a[^>]*href=["'](/${bookId}/(\\d+)\\.html)["'][^>]*>([\\s\\S]*?)</a>`, 'g');
  const chapters = [];
  const seenId = new Set();   // 按章节URL的id去重
  const seenNum = new Set();  // 按章号去重（部分站目录末尾会夹杂重复的旧章节）
  let m;
  while ((m = re.exec(text)) !== null) {
    const title = m[3].replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!/第\s*[一二三四五六七八九十百千零0-9]+\s*章/.test(title)) continue;
    if (seenId.has(m[2])) continue;
    // 提取章号用于去重（阿拉伯数字或中文数字）
    const numMatch = title.match(/第\s*([一二三四五六七八九十百千零0-9]+)\s*章/);
    const numKey = numMatch ? cnToNum(numMatch[1]) : null;
    if (numKey !== null && seenNum.has(numKey)) continue; // 同一章号已收录，跳过重复
    if (numKey !== null) seenNum.add(numKey);
    seenId.add(m[2]);
    chapters.push({ id: m[2], title, num: numKey });
  }
  return chapters;
}

// 中文/阿拉伯章号统一转数字，用于排序与去重
function cnToNum(s) {
  if (/^\d+$/.test(s)) return +s;
  const map = { '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  let t = s, n = 0;
  if (t.includes('千')) { const p = t.split('千'); n += (p[0] ? map[p[0]] || 0 : 1) * 1000; t = p[1] || ''; }
  if (t.includes('百')) { const p = t.split('百'); n += (p[0] ? map[p[0]] || 0 : 1) * 100; t = p[1] || ''; }
  if (t.includes('十')) { const p = t.split('十'); n += (p[0] ? map[p[0]] || 0 : 1) * 10; t = p[1] || ''; }
  if (t) n += map[t] || 0;
  return n;
}

// ----------------------------------------------------------------------------
// 正文提取与清理
// ----------------------------------------------------------------------------
const AD_RE = /(最快更新|提供最快|本书首发|看书多|搜读网|笔趣|龙舞|无错章节|无乱序|超方便|请记住本站|手机用户|请浏览|百度搜索|谷歌搜索|域名|章节未完|点击下一页|liuxs|\.cc|加书签|加入书签|书签|排版|本书最新|正文卷|转码失败|阅读模式|原网页|当前浏览器|本章未完)/i;

// 单行清理：去行内水印，返回 null 表示该行应丢弃（广告/水印/纯符号）
function cleanContentLine(line) {
  let lt = line.trim();
  // 行内水印清理
  lt = lt.replace(/(👉|&#128073;).{0,40}$/, '')
         .replace(/当前浏览器转码失败.{0,40}$/, '')
         .replace(/[a-z0-9.\-]+\.(com|cc|net|org|cn|top|xyz|info)\b[^)\s]*/gi, '').trim();
  if (!lt) return null;
  // 跳过广告/水印/纯省略号/转码提示/纯emoji符号行
  if (AD_RE.test(lt)) return null;
  if (/^[\.\s…]{2,}$/.test(lt)) return null;
  if (/^[\s👉\u2192\(\)（）\d]+$/.test(lt)) return null; // 纯emoji/符号/数字行
  return lt;
}

function extractContent(html) {
  const s = html.indexOf('id="chaptercontent"');
  if (s < 0) return null;
  const e = html.indexOf('</div>', s);
  const block = html.slice(s, e === s ? html.length : e);
  const paras = [...block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(m => m[1]);
  const lines = [];
  for (let p of paras) {
    p = p.replace(/&nbsp;/g, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
         .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
    if (!p) continue;
    for (const line of p.split('\n')) {
      const lt = cleanContentLine(line);
      if (lt) lines.push(lt);
    }
  }
  return lines;
}

// ----------------------------------------------------------------------------
// 下载（并发 + 断点续传）
// ----------------------------------------------------------------------------
async function downloadAll(bookId, chapters, cacheFile) {
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) : {};
  let done = 0, idx = 0;
  async function worker() {
    while (idx < chapters.length) {
      const i = idx++;
      const c = chapters[i];
      if (cache[c.id] && cache[c.id].lines && cache[c.id].lines.length) { done++; continue; }
      try {
        const { text } = await robustGet(`/${bookId}/${c.id}.html`, {
          referer: `/${bookId}/index.html`, triesPerHost: 4,
        });
        const lines = extractContent(text);
        if (!lines || !lines.length) throw new Error('empty content');
        cache[c.id] = { title: c.title, lines };
        done++;
        if (done % 30 === 0) {
          fs.writeFileSync(cacheFile, JSON.stringify(cache), 'utf-8');
          console.log(`   [${done}/${chapters.length}] ${c.title}`);
        }
      } catch (e) {
        console.error(`   ✗ [${i}] ${c.title}: ${e.message}`);
        cache[c.id] = { title: c.title, lines: [], error: e.message };
      }
      await sleep(PER_REQ_DELAY);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  fs.writeFileSync(cacheFile, JSON.stringify(cache), 'utf-8');
  return cache;
}

// 失败章节重试（全镜像轮询，降低并发）
async function retryFailed(bookId, chapters, cacheFile) {
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  const failed = chapters.filter(c => !cache[c.id] || !cache[c.id].lines || !cache[c.id].lines.length);
  if (!failed.length) return cache;
  console.log(`🔄 重试 ${failed.length} 个失败章节 (单线程+全镜像)...`);
  let recovered = 0;
  for (const c of failed) {
    try {
      const { text } = await robustGet(`/${bookId}/${c.id}.html`, { referer: `/${bookId}/index.html`, triesPerHost: 3 });
      const lines = extractContent(text);
      if (lines && lines.length) { cache[c.id] = { title: c.title, lines }; recovered++; console.log(`   ✓ ${c.title}`); }
    } catch (e) { console.error(`   ✗ ${c.title}: ${e.message}`); }
    fs.writeFileSync(cacheFile, JSON.stringify(cache), 'utf-8');
    await sleep(400);
  }
  console.log(`   恢复 ${recovered}/${failed.length}`);
  return cache;
}

// ----------------------------------------------------------------------------
// 合并输出
// ----------------------------------------------------------------------------
function cleanTitle(t) {
  return t.replace(/&nbsp;/gi, ' ')
          .replace(/[a-z0-9.\-]+\.(com|cc|net|org|cn|top|xyz|info)\b[^第]*/gi, '')
          .replace(/\s+/g, ' ').trim();
}

function mergeToTxt(bookName, author, chapters, cache, outFile) {
  const out = [bookName, `作者：${author}`, `共 ${chapters.length} 章`, '='.repeat(40), ''];
  let totalChars = 0;
  for (const c of chapters) {
    const d = cache[c.id];
    if (!d || !d.lines) continue;
    out.push('', cleanTitle(c.title), '-'.repeat(30));
    let skippedFirstCh = false;
    for (const raw of d.lines) {
      // 移除正文首行重复的"第X章"标记（站点排版常自带，与目录标题重复）
      if (!skippedFirstCh && /^第\s*\d+\s*章/.test(raw)) { skippedFirstCh = true; continue; }
      // 防御性二次清理：即便缓存里残留水印/广告，合并时也清掉
      const lt = cleanContentLine(raw);
      if (!lt) continue;
      out.push(lt);
      totalChars += lt.length;
    }
  }
  fs.writeFileSync(outFile, out.join('\r\n'), 'utf-8');
  return { totalChars, fileSize: fs.statSync(outFile).size };
}

// ----------------------------------------------------------------------------
// 主流程
// ----------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  if (!args[0]) {
    console.log('用法: node novel-fetcher.js <书名> [--book <ID>] [--out <路径>]');
    process.exit(1);
  }
  const bookName = args[0];
  const bookIdArg = getArg(args, '--book');
  const outArg = getArg(args, '--out');

  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // 1) 搜索 或 使用指定ID
  let bookId = bookIdArg;
  let finalName = bookName;
  let author = '';
  if (!bookId) {
    const results = await searchBook(bookName);
    if (!results.length) { console.error('✗ 未找到该书'); process.exit(1); }
    console.log('\n找到以下结果:');
    results.forEach((r, i) => console.log(`  [${i}] ${r.title} (ID:${r.id})`));
    const match = pickBest(results, bookName);
    bookId = match.id;
    finalName = match.title;
    console.log(`\n→ 选择: ${match.title} (ID:${bookId})\n`);
  }

  const cacheFile = path.join(CACHE_DIR, `${bookId}_contents.json`);

  // 2) 抓目录
  const chapters = await fetchToc(bookId);
  if (!chapters.length) { console.error('✗ 目录抓取失败'); process.exit(1); }
  console.log(`   目录: ${chapters.length} 章`);
  console.log(`   首: ${chapters[0].title}`);
  console.log(`   末: ${chapters[chapters.length - 1].title}\n`);

  // 3) 下载
  console.log(`📥 下载正文 (并发 ${CONCURRENCY}) ...`);
  let cache = await downloadAll(bookId, chapters, cacheFile);
  cache = await retryFailed(bookId, chapters, cacheFile);

  // 4) 合并
  const outFile = outArg || `${finalName}.txt`;
  const { totalChars, fileSize } = mergeToTxt(finalName, author, chapters, cache, outFile);
  console.log(`\n✅ 完成: ${outFile}`);
  console.log(`   章节: ${chapters.length} | 正文: ~${totalChars} 字 | ${(fileSize / 1024).toFixed(0)} KB`);
}

function getArg(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

// 仅作为命令行直接运行时执行 main；被 require 时不自动运行（便于复用函数/测试）
if (require.main === module) {
  main().catch(e => { console.error('错误:', e.message); process.exit(1); });
}

// 导出关键函数，便于复用/测试
module.exports = { searchBook, fetchToc, downloadAll, retryFailed, mergeToTxt, pickBest, extractContent, robustGet };
