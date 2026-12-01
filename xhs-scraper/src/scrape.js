#!/usr/bin/env node
/**
 * 小红书笔记 + 评论批量抓取
 *
 * 原理：用真实浏览器（已登录）打开笔记页，监听页面自己发出的
 * 笔记详情 / 评论 / 搜索接口的响应来拿结构化数据，同时截图。
 * 不需要逆向签名，页面改版时也只需调整少量选择器。
 *
 * 用法：
 *   node src/scrape.js --urls urls.txt
 *   node src/scrape.js --keyword 露营 --limit 30
 * 参数见 README.md 或 --help
 */
const fs = require('fs');
const path = require('path');
const { launch } = require('./browser');
const { renderCommentImages } = require('./render');

// ---------------- 参数 ----------------
function parseArgs(argv) {
  const a = {
    urls: null, keyword: null, limit: 20, maxComments: 200, replies: true, maxReplyRounds: 0,
    concurrency: 2, out: 'output', headless: false, screenshot: true, render: false, images: true, force: false,
    delayMin: 2000, delayMax: 5000, sort: 'general',
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--urls': a.urls = v; i++; break;
      case '--keyword': a.keyword = v; i++; break;
      case '--limit': a.limit = +v; i++; break;
      case '--max-comments': a.maxComments = +v; i++; break;
      case '--no-replies': a.replies = false; break;
      case '--max-reply-rounds': a.maxReplyRounds = +v; i++; break;
      case '--concurrency': a.concurrency = Math.max(1, +v); i++; break;
      case '--out': a.out = v; i++; break;
      case '--headless': a.headless = true; break;
      case '--no-screenshot': a.screenshot = false; break;
      case '--no-render': a.render = false; break;
      case '--render': a.render = true; break;
      case '--no-images': a.images = false; break;
      case '--force': a.force = true; break;
      case '--delay': { const [x, y] = v.split('-').map(Number); a.delayMin = x; a.delayMax = y ?? x; i++; break; }
      case '--sort': a.sort = v; i++; break; // general | time_descending | popularity_descending
      case '-h': case '--help':
        console.log(fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')); process.exit(0);
      default: console.error(`未知参数: ${k}`); process.exit(1);
    }
  }
  if (!a.urls && !a.keyword) { console.error('需要 --urls <文件> 或 --keyword <关键词>，--help 查看说明'); process.exit(1); }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const log = (...m) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}]`, ...m);

// ---------------- 工具 ----------------
function noteIdFromUrl(u) {
  const m = String(u).match(/\/(?:explore|discovery\/item|search_result)\/([0-9a-f]{24})/i);
  return m ? m[1] : null;
}

/** 解包 Vue ref 并去掉循环引用，取出可序列化的 __INITIAL_STATE__ 片段 */
async function readInitialNote(page, noteId) {
  return page.evaluate((id) => {
    const seen = new WeakSet();
    const unwrap = (v, depth = 0) => {
      if (depth > 30 || v == null || typeof v !== 'object') return v;
      if (v.__v_isRef) return unwrap(v._value ?? v.value, depth + 1);
      if (seen.has(v)) return undefined;
      seen.add(v);
      if (Array.isArray(v)) return v.map((x) => unwrap(x, depth + 1));
      const o = {};
      for (const k of Object.keys(v)) { if (!k.startsWith('__')) o[k] = unwrap(v[k], depth + 1); }
      return o;
    };
    const st = window.__INITIAL_STATE__;
    if (!st || !st.note) return null;
    const map = unwrap(st.note.noteDetailMap) || {};
    const key = id && map[id] ? id : Object.keys(map).find((k) => map[k]?.note?.noteId || map[k]?.note?.title);
    return key ? map[key].note : null;
  }, noteId);
}

/** 统一笔记字段（兼容 INITIAL_STATE 的驼峰与接口的下划线两种格式） */
function normalizeNote(raw, url) {
  if (!raw) return null;
  const g = (...ks) => { for (const k of ks) { const v = k.split('.').reduce((o, p) => o?.[p], raw); if (v != null) return v; } };
  const images = (g('imageList', 'image_list') || []).map((im) => im.urlDefault || im.url_default || im.url || im.infoList?.[0]?.url || im.info_list?.[0]?.url).filter(Boolean);
  return {
    note_id: g('noteId', 'note_id', 'id'),
    url,
    type: g('type'),
    title: g('title', 'display_title') || '',
    desc: g('desc') || '',
    author: g('user.nickname', 'user.nick_name') || '',
    author_id: g('user.userId', 'user.user_id') || '',
    time: g('time'),
    last_update_time: g('lastUpdateTime', 'last_update_time'),
    ip_location: g('ipLocation', 'ip_location') || '',
    liked_count: g('interactInfo.likedCount', 'interact_info.liked_count') ?? '',
    collected_count: g('interactInfo.collectedCount', 'interact_info.collected_count') ?? '',
    comment_count: g('interactInfo.commentCount', 'interact_info.comment_count') ?? '',
    share_count: g('interactInfo.shareCount', 'interact_info.share_count') ?? '',
    tags: (g('tagList', 'tag_list') || []).map((t) => t.name).filter(Boolean),
    images,
  };
}

// ---------------- 文字 / 图片 ----------------
const fmt = (t) => (t ? new Date(Number(t)).toLocaleString('zh-CN', { hour12: false }) : '');
function noteText(n) {
  return [`标题：${n.title}`, `作者：${n.author}`, `发布时间：${fmt(n.time)} ${n.ip_location}`, `链接：${n.url}`, `访问时间：${fmt(n.scraped_at)}`,
    `点赞 ${n.liked_count} · 收藏 ${n.collected_count} · 评论 ${n.comment_count} · 分享 ${n.share_count}`,
    `标签：${n.tags.map((t) => '#' + t).join(' ')}`, '', n.desc].join('\n');
}

/** 下载笔记原图；webp 等格式在浏览器里转成 JPG，方便插入论文/Word */
async function saveImages(ctx, urls, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  let conv = null;
  try {
    for (let i = 0; i < urls.length; i++) {
      const name = `${String(i + 1).padStart(2, '0')}.jpg`;
      const file = path.join(dir, name);
      if (fs.existsSync(file)) { files.push(`images/${name}`); continue; }
      try {
        const url = urls[i].replace(/^http:(\/\/[^/]*xhscdn)/, 'https:$1');
        const res = await ctx.request.get(url, { headers: { referer: 'https://www.xiaohongshu.com/' }, timeout: 30000 });
        if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
        const buf = await res.body();
        const type = (res.headers()['content-type'] || '').split(';')[0];
        if (type === 'image/jpeg') fs.writeFileSync(file, buf);
        else {
          conv = conv || (await ctx.newPage());
          await conv.setContent(`<style>body{margin:0}img{display:block}</style><img id="i" src="data:${type || 'image/webp'};base64,${buf.toString('base64')}">`);
          const { w, h } = await conv.evaluate(async () => { const im = document.getElementById('i'); await im.decode(); return { w: im.naturalWidth, h: im.naturalHeight }; });
          await conv.setViewportSize({ width: w, height: h });
          await conv.locator('#i').screenshot({ path: file, type: 'jpeg', quality: 92 });
        }
        files.push(`images/${name}`);
      } catch (e) { log(`  图片 ${i + 1} 下载失败：${e.message}`); }
    }
  } finally { if (conv) await conv.close(); }
  return files;
}

// ---------------- 评论完整度 ----------------
const parseCount = (v) => { const s = String(v ?? '').trim(); const n = parseFloat(s); return isNaN(n) ? null : /万|w/i.test(s) ? Math.round(n * 1e4) : n; };
function crawlStats(note, list, { hitCap, replies }) {
  const top = list.length;
  const got = list.reduce((s, c) => s + c.sub_comments.length, 0);
  const expected = list.reduce((s, c) => s + (Number(c.sub_comment_count) || 0), 0);
  const platform = parseCount(note.comment_count);
  const total = top + got;
  const ratio = platform ? Math.min(1, total / platform) : null;
  const reasons = [];
  if (hitCap) reasons.push('一级评论达到 --max-comments 上限');
  if (!replies && expected > got) reasons.push('未展开二级回复（--no-replies）');
  else if (expected > got) reasons.push(`二级回复少 ${expected - got} 条`);
  if (ratio !== null && ratio < 0.8) reasons.push(`仅抓到平台评论数的 ${Math.round(ratio * 100)}%`);
  return { top, replies: got, replies_expected: expected, total, platform, ratio, incomplete: reasons.length > 0, note: reasons.join('；') || '完整' };
}

// ---------------- 搜索：收集笔记链接 ----------------
async function collectByKeyword(ctx, opt) {
  const page = await ctx.newPage();
  const found = new Map();
  page.on('response', async (res) => {
    if (!res.url().includes('/api/sns/web/v1/search/notes')) return;
    try {
      const j = await res.json();
      for (const it of j?.data?.items || []) {
        if (it.model_type && it.model_type !== 'note') continue;
        if (!it.id || found.has(it.id)) continue;
        found.set(it.id, `https://www.xiaohongshu.com/explore/${it.id}?xsec_token=${encodeURIComponent(it.xsec_token || '')}&xsec_source=pc_search`);
      }
    } catch {}
  });
  const sortParam = opt.sort === 'general' ? '' : `&sort=${opt.sort}`;
  await page.goto(`https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(opt.keyword)}&source=web_search_result_notes${sortParam}`, { waitUntil: 'domcontentloaded' });
  await sleep(3000);
  let stale = 0;
  while (found.size < opt.limit && stale < 6) {
    const before = found.size;
    await page.mouse.wheel(0, 2500);
    await sleep(rand(1500, 2500));
    stale = found.size === before ? stale + 1 : 0;
    log(`搜索「${opt.keyword}」已收集 ${found.size} 条`);
  }
  await page.close();
  return [...found.values()].slice(0, opt.limit);
}

// ---------------- 单条笔记 ----------------
async function scrapeNote(ctx, url, opt) {
  const page = await ctx.newPage();
  const comments = new Map(); // id -> 一级评论
  const pendingSubs = []; // [rootId, subs[]]
  let feedNote = null;
  let commentsEnded = false;
  let inflight = 0, subResponses = 0;

  // 监听所有评论类接口：带 root_comment_id 的是二级回复，否则是一级评论（折叠评论如果走单独接口，也会被这里收进来）
  page.on('response', async (res) => {
    const u = res.url();
    if (!u.includes('/api/sns/web/')) return;
    const isComment = /\/comment\//.test(u), isFeed = u.includes('/api/sns/web/v1/feed');
    if (!isComment && !isFeed) return;
    inflight++;
    try {
      const j = await res.json();
      if (isFeed) { feedNote = j?.data?.items?.[0]?.note_card || feedNote; return; }
      const list = j?.data?.comments;
      if (!Array.isArray(list)) return;
      const root = new URL(u).searchParams.get('root_comment_id');
      if (root) { pendingSubs.push([root, list]); subResponses++; }
      else {
        for (const c of list) if (!comments.has(c.id)) comments.set(c.id, { ...c, sub_comments: [...(c.sub_comments || [])] });
        if (u.includes('/comment/page') && j.data.has_more === false) commentsEnded = true;
      }
    } catch {} finally { inflight--; }
  });
  const settle = async () => { for (let t = 0; t < 50 && inflight > 0; t++) await sleep(100); await sleep(800); };

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForSelector('#noteContainer, .note-container, .note-detail-mask', { timeout: 20000 }).catch(() => {});
    await sleep(2000);

    const finalUrl = page.url();
    if (/\/404|website-login|captcha|verify/i.test(finalUrl)) throw new Error(`页面不可用/需要验证：${finalUrl}`);
    const noteId = noteIdFromUrl(finalUrl) || noteIdFromUrl(url);

    const note = normalizeNote((await readInitialNote(page, noteId)) || feedNote, finalUrl);
    if (!note || (!note.title && !note.desc)) throw new Error('未能读取笔记内容（可能未登录、笔记已删除或链接缺少 xsec_token）');
    note.note_id = note.note_id || noteId;
    note.scraped_at = Date.now(); // 访问时间（抓取时间），用于引用

    const dir = path.join(opt.out, note.note_id);
    fs.mkdirSync(dir, { recursive: true });

    // 文字：直接取页面数据，不截图、不 OCR，零 token
    fs.writeFileSync(path.join(dir, 'text.txt'), noteText(note));
    // 图片：直接下载原图（比逐张截图快），统一存为 JPG
    if (opt.images && note.images.length) note.image_files = await saveImages(ctx, note.images, path.join(dir, 'images'));

    // 1) 笔记原貌截图（首屏）
    if (opt.screenshot) {
      const box = page.locator('#noteContainer, .note-container').first();
      if (await box.count()) await box.screenshot({ path: path.join(dir, 'note.png') }).catch(() => page.screenshot({ path: path.join(dir, 'note.png') }));
      else await page.screenshot({ path: path.join(dir, 'note.png') });
    }

    // 2) 滚动评论区加载更多
    const scroller = page.locator('.note-scroller, .interaction-container').first();
    let stale = 0;
    while (comments.size < opt.maxComments && !commentsEnded && stale < 5) {
      const before = comments.size;
      if (await scroller.count()) await scroller.evaluate((el) => el.scrollBy(0, el.scrollHeight)).catch(() => {});
      else await page.mouse.wheel(0, 3000);
      await sleep(rand(1200, 2200));
      if (await page.locator('.end-container, .no-comments-text').count()) commentsEnded = true;
      stale = comments.size === before ? stale + 1 : 0;
    }

    // 3) 展开楼中楼回复
    if (opt.replies) {
      // 「展开 N 条回复」「展开更多回复」以及「折叠的评论 / 查看折叠评论」之类的入口
      const EXPAND = /展开.*(回复|评论)|展开更多|查看更多(回复|评论)|折叠/;
      const area = page.locator('.comments-container, .comments-el, .note-scroller').first();
      const btnSel = '.show-more, .fold-comments, [class*="fold"], [class*="show-more"], [class*="expand"]';
      let idle = 0;
      for (let round = 0; opt.maxReplyRounds <= 0 || round < opt.maxReplyRounds; round++) {
        const scope = (await area.count()) ? area : page;
        const btns = scope.locator(btnSel).filter({ hasText: EXPAND }).filter({ hasNotText: /收起/ });
        const n = await btns.count();
        if (!n) break;
        const before = subResponses + comments.size;
        let clicked = 0;
        for (let i = 0; i < n; i++) {
          const b = btns.nth(i);
          if (!(await b.isVisible().catch(() => false))) continue;
          await b.click({ timeout: 3000 }).then(() => clicked++).catch(() => {});
          await sleep(rand(600, 1200));
        }
        if (!clicked) break;
        await settle();
        // 连续 3 轮点了按钮却没有加载出新内容，说明按钮失效，停止以免死循环
        idle = subResponses + comments.size === before ? idle + 1 : 0;
        if (idle >= 3) { log('  展开按钮连续 3 次无新内容，停止展开'); break; }
      }
      await settle(); // 等最后一批回复的响应处理完
      for (const [root, subs] of pendingSubs) {
        const c = comments.get(root);
        if (!c) continue;
        const have = new Set(c.sub_comments.map((s) => s.id));
        for (const s of subs) if (!have.has(s.id)) { c.sub_comments.push(s); have.add(s.id); }
      }
    }

    await settle();
    const list = [...comments.values()].slice(0, opt.maxComments);
    note.crawl_stats = crawlStats(note, list, { hitCap: comments.size >= opt.maxComments && !commentsEnded, replies: opt.replies });
    if (note.crawl_stats.incomplete) log(`  ⚠ 评论可能不全：${note.crawl_stats.note}`);
    fs.writeFileSync(path.join(dir, 'note.json'), JSON.stringify(note, null, 2));
    fs.writeFileSync(path.join(dir, 'comments.json'), JSON.stringify(list, null, 2));

    // 4) 渲染「笔记 + 全部评论」长图
    if (opt.render) await renderCommentImages(ctx, note, list, path.join(dir, 'comments'));

    log(`✔ ${note.title || note.note_id}｜评论 ${list.length}（含回复 ${list.reduce((s, c) => s + c.sub_comments.length, 0)}）`);
    return { note, comments: list };
  } finally {
    await page.close();
  }
}

// ---------------- CSV ----------------
const csvCell = (v) => { const s = Array.isArray(v) ? v.join('|') : String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function writeCsv(file, rows, cols) {
  const body = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
  fs.writeFileSync(file, '﻿' + body); // BOM，Excel 打开中文不乱码
}
const ts = (t) => (t ? new Date(Number(t)).toLocaleString('zh-CN', { hour12: false }) : '');

// ---------------- 主流程 ----------------
if (require.main === module) (async () => {
  const opt = parseArgs(process.argv);
  fs.mkdirSync(opt.out, { recursive: true });
  const ctx = await launch({ headless: opt.headless });

  let urls = [];
  if (opt.urls) urls = fs.readFileSync(opt.urls, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
    .map((s) => (s.match(/https?:\/\/\S+/) || [s])[0]); // 兼容直接粘贴 App 分享文案
  if (opt.keyword) urls.push(...(await collectByKeyword(ctx, opt)));
  urls = [...new Set(urls)];
  log(`共 ${urls.length} 条笔记待抓取，并发 ${opt.concurrency}`);

  const results = [], failed = [];
  let idx = 0;
  const worker = async (w) => {
    while (idx < urls.length) {
      const i = idx++, url = urls[i];
      log(`[${i + 1}/${urls.length}] 抓取 ${url}`);
      const knownId = noteIdFromUrl(url);
      const done = knownId && path.join(opt.out, knownId, 'note.json');
      if (!opt.force && done && fs.existsSync(done)) { // 已抓过的跳过，省时间
        results.push({ note: JSON.parse(fs.readFileSync(done, 'utf8')), comments: JSON.parse(fs.readFileSync(path.join(opt.out, knownId, 'comments.json'), 'utf8')) });
        log(`  已存在，跳过（--force 可重抓）`);
        continue;
      }
      for (let attempt = 1; attempt <= 2; attempt++) {
        try { results.push(await scrapeNote(ctx, url, opt)); break; }
        catch (e) {
          log(`✘ 第${attempt}次失败：${e.message}`);
          if (attempt === 2) failed.push({ url, error: e.message });
          else await sleep(5000);
        }
      }
      await sleep(rand(opt.delayMin, opt.delayMax));
    }
  };
  await Promise.all(Array.from({ length: opt.concurrency }, (_, w) => worker(w)));

  // 汇总表
  for (const r of results) r.note.crawl_stats = r.note.crawl_stats || crawlStats(r.note, r.comments, { hitCap: false, replies: true }); // 旧数据补算
  writeCsv(path.join(opt.out, 'notes.csv'), results.map(({ note: n, comments }) => ({ ...n, time: ts(n.time), scraped_at: ts(n.scraped_at), scraped_comments: comments.length,
    scraped_total: n.crawl_stats.total, completeness: n.crawl_stats.ratio == null ? '' : `${Math.round(n.crawl_stats.ratio * 100)}%`, crawl_note: n.crawl_stats.note })),
    ['note_id', 'title', 'desc', 'author', 'author_id', 'time', 'ip_location', 'liked_count', 'collected_count', 'comment_count', 'share_count', 'scraped_comments', 'scraped_total', 'completeness', 'crawl_note', 'scraped_at', 'tags', 'type', 'images', 'url']);
  const crow = [];
  for (const { note, comments } of results) for (const c of comments) {
    const base = (x, parent) => ({ note_id: note.note_id, note_title: note.title, comment_id: x.id, parent_id: parent || '', nickname: x.user_info?.nickname, user_id: x.user_info?.user_id, content: x.content, like_count: x.like_count, time: ts(x.create_time), ip_location: x.ip_location, reply_count: parent ? '' : x.sub_comment_count, reply_to: x.target_comment?.user_info?.nickname || '' });
    crow.push(base(c));
    for (const s of c.sub_comments || []) crow.push(base(s, c.id));
  }
  writeCsv(path.join(opt.out, 'comments.csv'), crow, ['note_id', 'note_title', 'comment_id', 'parent_id', 'nickname', 'user_id', 'content', 'like_count', 'time', 'ip_location', 'reply_count', 'reply_to']);
  if (failed.length) fs.writeFileSync(path.join(opt.out, 'failed.json'), JSON.stringify(failed, null, 2));
  // 评论可能不全的帖子：可直接 node src/scrape.js --urls output/incomplete.txt --force --max-comments 99999 补抓
  const incomplete = results.filter((r) => r.note.crawl_stats.incomplete);
  const incFile = path.join(opt.out, 'incomplete.txt');
  if (incomplete.length) {
    fs.writeFileSync(incFile, incomplete.map((r) => `# ${r.note.title}｜${r.note.crawl_stats.note}\n${r.note.url}`).join('\n') + '\n');
    log(`⚠ ${incomplete.length} 篇帖子评论可能不全，链接已写入 ${incFile}`);
  } else if (fs.existsSync(incFile)) fs.unlinkSync(incFile);

  await ctx.close();
  log(`完成：成功 ${results.length}，失败 ${failed.length}，评论共 ${crow.length} 条 → ${path.resolve(opt.out)}`);
})().catch((e) => { console.error(e); process.exit(1); });

module.exports = { saveImages, noteText, normalizeNote };
