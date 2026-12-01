#!/usr/bin/env node
/**
 * 按研究兴趣整理抓取结果：帖子目录（标题、摘要、URL、评论数）+ 相关评论分类表
 *
 *   node src/catalog.js                 # 用 Claude 分类和写摘要（需要 ANTHROPIC_API_KEY），只发送文字
 *   node src/catalog.js --offline       # 零 token：按 research.json 里的关键词分类，摘要取正文开头
 *
 * 分类体系与研究说明在 research.json 中修改。
 * 结果会缓存到每个帖子文件夹的 research_cache.json，重复运行只处理新帖子/新评论，不重复花 token。
 * 输出到 output/research/：研究资料汇总.xlsx、目录.html、目录.md；每个帖子文件夹下另有 评论.xlsx
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');

function parseArgs(argv) {
  const a = { in: 'output', config: 'research.json', offline: false, model: 'claude-opus-5-5', effort: 'low', postBatch: 25, commentBatch: 300, concurrency: 3 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--in': a.in = v; i++; break;
      case '--config': a.config = v; i++; break;
      case '--offline': a.offline = true; break;
      case '--model': a.model = v; i++; break;
      case '--effort': a.effort = v; i++; break;
      case '--post-batch': a.postBatch = +v; i++; break;
      case '--comment-batch': a.commentBatch = +v; i++; break;
      case '--concurrency': a.concurrency = Math.max(1, +v); i++; break;
      default: console.error(`未知参数: ${k}`); process.exit(1);
    }
  }
  return a;
}

const log = (...m) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}]`, ...m);
const ts = (t) => (t ? new Date(Number(t)).toLocaleString('zh-CN', { hour12: false }) : '');
const num = (v) => { const s = String(v ?? '').trim(); const n = parseFloat(s); return isNaN(n) ? 0 : /万|w/i.test(s) ? Math.round(n * 1e4) : n; };
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const NONE = '0';

// ---------------- 分类树 ----------------
function flatten(cats, prefix = '', parents = []) {
  const out = [];
  cats.forEach((c, i) => {
    const id = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
    const node = { id, name: c.name, path: [...parents, c.name], desc: c.desc || '', keywords: c.keywords || [] };
    out.push(node, ...flatten(c.children || [], id, node.path));
  });
  return out;
}

// ---------------- 数据 ----------------
function loadPosts(dir) {
  const posts = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const nf = path.join(dir, d.name, 'note.json');
    if (!d.isDirectory() || !fs.existsSync(nf)) continue;
    const note = JSON.parse(fs.readFileSync(nf, 'utf8'));
    note.scraped_at = note.scraped_at || fs.statSync(nf).mtimeMs; // 旧数据没有访问时间时，用文件保存时间代替
    const cf = path.join(dir, d.name, 'comments.json');
    const comments = [];
    const push = (c, parent) => comments.push({
      id: c.id, parent_id: parent || '', nickname: c.user_info?.nickname || '',
      content: (c.content || '').trim() || '[图片/表情]', like_count: num(c.like_count),
      time: ts(c.create_time), ip_location: c.ip_location || '', reply_to: c.target_comment?.user_info?.nickname || '',
    });
    for (const c of fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')) : []) { push(c); for (const s of c.sub_comments || []) push(s, c.id); }
    const imgDir = path.join(dir, d.name, 'images');
    const images = fs.existsSync(imgDir) ? fs.readdirSync(imgDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort().map((f) => `images/${f}`) : [];
    // 图片文字（运行 ocr 后才有）
    const of = path.join(dir, d.name, 'ocr.json');
    const ocr = fs.existsSync(of) ? Object.values(JSON.parse(fs.readFileSync(of, 'utf8')).images || {}).map((x) => x.text).filter(Boolean).join('\n') : '';
    // 评论完整度：新数据由 scrape 记录在 note.crawl_stats；旧数据在这里补算
    if (!note.crawl_stats) {
      const top = comments.filter((c) => !c.parent_id).length, total = comments.length, platform = num(note.comment_count) || null;
      const ratio = platform ? Math.min(1, total / platform) : null;
      note.crawl_stats = { top, total, platform, ratio, incomplete: ratio !== null && ratio < 0.8, note: ratio !== null && ratio < 0.8 ? `仅抓到平台评论数的 ${Math.round(ratio * 100)}%` : '完整' };
    }
    posts.push({ ...note, dir: d.name, comments, image_files: images, ocr_text: ocr });
  }
  return posts.sort((a, b) => num(b.time) - num(a.time));
}

// ---------------- Claude（只发送文字）----------------
let client;
async function callJSON(opt, system, prompt, schema) {
  if (!client) client = new (require('@anthropic-ai/sdk').default)({ maxRetries: 4 });
  const stream = client.beta.messages.stream({
    model: opt.model,
    max_tokens: 32000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: opt.effort, format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content: prompt }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') throw new Error(`模型拒绝处理：${msg.stop_details?.explanation || msg.stop_details?.category || ''}`);
  if (msg.stop_reason === 'max_tokens') throw new Error('输出超长被截断，请调小 --post-batch / --comment-batch');
  const u = msg.usage;
  tokenUse.in += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  tokenUse.out += u.output_tokens || 0;
  return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
}
const tokenUse = { in: 0, out: 0 };

const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });

function systemPrompt(cfg, nodes) {
  return `你在协助一位研究者整理小红书资料。\n研究说明：${cfg.research}\n\n分类体系（编号 名称路径：说明）：\n` +
    nodes.map((n) => `${n.id} ${n.path.join('/')}${n.desc ? `：${n.desc}` : ''}`).join('\n') +
    `\n${NONE} 与以上分类及研究都无关\n\n分类时尽量选到最细的一级；没有合适的小类时选上一级。`;
}

async function llmPosts(opt, cfg, nodes, posts) {
  const ids = [NONE, ...nodes.map((n) => n.id)];
  const schema = obj({ posts: { type: 'array', items: obj({ i: { type: 'integer' }, summary: { type: 'string' }, primary: { type: 'string', enum: ids }, secondary: { type: 'array', items: { type: 'string', enum: ids } } }) } });
  const out = new Map();
  for (let s = 0; s < posts.length; s += opt.postBatch) {
    const slice = posts.slice(s, s + opt.postBatch);
    const list = slice.map((p, i) => `[${i}] 标题：${p.title}\n标签：${(p.tags || []).join('、')}\n正文：${p.desc}${p.ocr_text ? `\n图片文字：${p.ocr_text}` : ''}`).join('\n\n');
    const r = await callJSON(opt, systemPrompt(cfg, nodes),
      `为下面每个帖子：写 30~60 字的中文内容摘要（客观概括帖子讲了什么）；给出最主要的分类 primary；如果还明显涉及其他分类，放进 secondary（可为空）。\n\n${list}`, schema);
    for (const x of r.posts) if (slice[x.i]) out.set(slice[x.i].dir, { summary: x.summary, primary: x.primary, secondary: x.secondary.filter((c) => c !== x.primary && c !== NONE) });
    log(`帖子分类 ${Math.min(s + opt.postBatch, posts.length)}/${posts.length}`);
  }
  return out;
}

/** jobs: [{post, comments}]，多个帖子的评论拼成一次请求；只返回相关评论，节省输出 token */
async function llmComments(opt, cfg, nodes, jobs) {
  const ids = nodes.map((n) => n.id);
  const schema = obj({ relevant: { type: 'array', items: obj({ i: { type: 'integer' }, cat: { type: 'string', enum: ids } }) } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const calls = [];
  let cur = [], size = 0;
  for (const j of jobs) {
    for (let s = 0; s < j.comments.length; s += opt.commentBatch) {
      const part = { post: j.post, comments: j.comments.slice(s, s + opt.commentBatch) };
      if (size + part.comments.length > opt.commentBatch && cur.length) { calls.push(cur); cur = []; size = 0; }
      cur.push(part); size += part.comments.length;
    }
  }
  if (cur.length) calls.push(cur);

  const result = new Map(); // comment id -> cat
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: opt.concurrency }, async () => {
    while (next < calls.length) {
      const call = calls[next++];
      const flat = [];
      const text = call.map(({ post, comments }) => {
        const cat = nodeById.get(post.cls.primary);
        const head = `## 帖子《${post.title}》（帖子分类：${cat ? cat.path.join('/') : '未归类'}）`;
        return head + '\n' + comments.map((c) => { flat.push(c); return `[${flat.length - 1}] ${c.reply_to ? `回复${c.reply_to}：` : ''}${c.content.replace(/\s+/g, ' ')}`; }).join('\n');
      }).join('\n\n');
      const r = await callJSON(opt, systemPrompt(cfg, nodes),
        `筛选规则：${cfg.comment_rule}\n\n下面是若干帖子的评论（方括号为编号）。只列出与研究相关的评论，并给出它最贴切的分类（看评论本身讨论的内容，不一定与帖子分类相同）。不相关的评论不要列出。\n\n${text}`, schema);
      for (const c of flat) if (!result.has(c.id)) result.set(c.id, null);
      for (const x of r.relevant) if (flat[x.i]) result.set(flat[x.i].id, x.cat);
      log(`评论筛选 ${++done}/${calls.length} 批`);
    }
  }));
  return result;
}

// ---------------- 离线关键词分类（零 token）----------------
function kwScore(node, text) { return node.keywords.reduce((s, k) => s + (text.toLowerCase().includes(k.toLowerCase()) ? 1 : 0), 0); }
// 节点得分 = 自身命中 + 祖先命中，命中小类且大类也相符时优先归到小类
function rankNodes(nodes, text) {
  const own = new Map(nodes.map((n) => [n.id, kwScore(n, text)]));
  return nodes.filter((n) => own.get(n.id) > 0)
    .map((n) => ({ n, s: nodes.filter((a) => n.id === a.id || n.id.startsWith(a.id + '.')).reduce((t, a) => t + own.get(a.id), 0) }))
    .sort((a, b) => b.s - a.s || b.n.path.length - a.n.path.length);
}
function offlinePost(nodes, p) {
  const hits = rankNodes(nodes, `${p.title} ${p.title} ${(p.tags || []).join(' ')} ${p.desc} ${p.ocr_text}`);
  const primary = hits[0]?.n.id || NONE;
  const isAnc = (a, b) => b.startsWith(a + '.');
  return {
    summary: (p.desc || p.ocr_text).replace(/\s+/g, ' ').replace(/#\S+/g, '').trim().slice(0, 60) || p.title,
    primary,
    secondary: hits.slice(1).map((x) => x.n.id).filter((id) => !isAnc(id, primary) && !isAnc(primary, id)),
  };
}
function offlineComment(nodes, c) {
  return rankNodes(nodes, c.content)[0]?.n.id || null;
}

// ---------------- 输出 ----------------
const pct = (p) => (p.crawl_stats.ratio == null ? '' : `${Math.round(p.crawl_stats.ratio * 100)}%`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function styleSheet(ws, widths) {
  ws.columns.forEach((col, i) => { col.width = widths[i] || 14; });
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC0392B' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
  ws.eachRow((r, i) => { if (i > 1) r.alignment = { vertical: 'top', wrapText: true }; });
}
const levels = (node, depth) => { const p = node ? node.path : ['未归类（与研究无关）']; return Array.from({ length: depth }, (_, i) => (i === depth - 1 ? p.slice(i).join('/') : p[i]) || ''); };
const link = (text, url) => (url ? { text: String(text || url), hyperlink: url } : text);

async function writeOutputs(opt, nodes, posts) {
  const outDir = path.join(opt.in, 'research');
  fs.mkdirSync(outDir, { recursive: true });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  const depth = Math.max(...nodes.map((n) => n.path.length));
  const lvNames = ['大类', '中类', '小类', '细类', '更细'].slice(0, depth);
  const rank = (id) => (order.has(id) ? order.get(id) : 1e9);
  const sorted = [...posts].sort((a, b) => rank(a.cls.primary) - rank(b.cls.primary));
  const relOf = (p) => p.comments.filter((c) => p.ccls[c.id]);

  // ---- 汇总 Excel ----
  const wb = new ExcelJS.Workbook();
  const ws1 = wb.addWorksheet('帖子目录');
  ws1.addRow([...lvNames, '其他相关分类', '标题', '内容摘要', 'URL', '评论数(平台)', '已抓评论', '相关评论', '抓取完整度', '抓取说明', '点赞', '收藏', '作者', '发布时间', '访问时间', '整理时间', '图片数', '本地文件夹', '图片文字']);
  for (const p of sorted) {
    ws1.addRow([...levels(nodeById.get(p.cls.primary), depth), p.cls.secondary.map((id) => nodeById.get(id)?.path.join('/')).filter(Boolean).join('；'),
      link(p.title || '(无标题)', p.url), p.cls.summary, link(p.url, p.url), p.comment_count, p.comments.length, relOf(p).length, pct(p), p.crawl_stats.incomplete ? `⚠ ${p.crawl_stats.note}` : '完整',
      p.liked_count, p.collected_count, p.author, ts(p.time), ts(p.scraped_at), ts(p.organized_at), p.image_files.length, link(p.dir, `../${p.dir}`), p.ocr_text.slice(0, 32000)]);
  }
  styleSheet(ws1, [...lvNames.map(() => 12), 18, 30, 50, 40, 10, 10, 10, 10, 26, 10, 10, 14, 18, 18, 18, 8, 26, 60]);
  // 评论可能不全的行标黄，方便补抓
  sorted.forEach((p, i) => { if (p.crawl_stats.incomplete) ws1.getRow(i + 2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } }; });

  const ws2 = wb.addWorksheet('相关评论（按分类）');
  ws2.addRow([...lvNames, '帖子标题', '评论内容', '类型', '回复对象', '点赞', '昵称', '时间', 'IP属地', '帖子URL', '访问时间', '整理时间']);
  const relRows = [];
  for (const p of posts) for (const c of relOf(p)) relRows.push({ p, c, cat: p.ccls[c.id] });
  relRows.sort((a, b) => rank(a.cat) - rank(b.cat) || b.c.like_count - a.c.like_count);
  for (const { p, c, cat } of relRows) ws2.addRow([...levels(nodeById.get(cat), depth), p.title, c.content, c.parent_id ? '回复' : '评论', c.reply_to, c.like_count, c.nickname, c.time, c.ip_location, link(p.url, p.url), ts(p.scraped_at), ts(p.organized_at)]);
  styleSheet(ws2, [...lvNames.map(() => 12), 26, 60, 8, 12, 8, 14, 18, 10, 30, 18, 18]);

  const ws3 = wb.addWorksheet('全部评论');
  ws3.addRow(['帖子标题', '评论内容', '类型', '回复对象', '点赞', '昵称', '时间', 'IP属地', '相关分类', '帖子URL']);
  for (const p of sorted) for (const c of p.comments) ws3.addRow([p.title, c.content, c.parent_id ? '回复' : '评论', c.reply_to, c.like_count, c.nickname, c.time, c.ip_location, nodeById.get(p.ccls[c.id])?.path.join('/') || '', link(p.url, p.url)]);
  styleSheet(ws3, [26, 60, 8, 12, 8, 14, 18, 10, 20, 30]);
  await wb.xlsx.writeFile(path.join(outDir, '研究资料汇总.xlsx'));

  // ---- 每个帖子的评论表 ----
  for (const p of posts) {
    const w = new ExcelJS.Workbook();
    const s = w.addWorksheet('评论');
    s.addRow(['评论内容', '类型', '回复对象', '点赞', '昵称', '时间', 'IP属地', '相关分类']);
    for (const c of p.comments) s.addRow([c.content, c.parent_id ? '回复' : '评论', c.reply_to, c.like_count, c.nickname, c.time, c.ip_location, nodeById.get(p.ccls[c.id])?.path.join('/') || '']);
    styleSheet(s, [60, 8, 12, 8, 14, 18, 10, 20]);
    await w.xlsx.writeFile(path.join(opt.in, p.dir, '评论.xlsx'));
  }

  // ---- 目录 HTML / Markdown（按分类树）----
  const groups = [...nodes.map((n) => ({ id: n.id, node: n })), { id: NONE, node: null }];
  const sec = groups.map((g) => {
    const ps = sorted.filter((p) => p.cls.primary === g.id);
    const extra = sorted.filter((p) => p.cls.secondary.includes(g.id));
    const cs = relRows.filter((r) => r.cat === g.id);
    return { ...g, ps, extra, cs, title: g.node ? g.node.path.join(' / ') : '未归类（与研究无关）', level: g.node ? g.node.path.length : 1 };
  });
  const total = (g) => sec.filter((x) => x.id === g.id || x.id.startsWith(g.id + '.')).reduce((s, x) => s + x.ps.length, 0);
  const card = (p) => `<div class="pc">${p.image_files[0] ? `<img loading="lazy" src="../${esc(p.dir)}/${esc(p.image_files[0])}">` : ''}<div>
    <a class="t" href="${esc(p.url)}" target="_blank">${esc(p.title || '(无标题)')}</a>
    <div class="s">${esc(p.cls.summary)}</div>
    <div class="m">💬 平台 ${esc(p.comment_count)} · 已抓 ${p.comments.length}${p.crawl_stats.incomplete ? ` <span class="warn" title="${esc(p.crawl_stats.note)}">⚠ 可能不全（${esc(pct(p))}）</span>` : ''} · 相关 ${relOf(p).length} · ❤ ${esc(p.liked_count)} · @${esc(p.author)} · 访问 ${esc(ts(p.scraped_at))} · 整理 ${esc(ts(p.organized_at))} · <a href="../${esc(p.dir)}/">本地文件夹</a></div>
    <div class="u">${esc(p.url)}</div>${p.ocr_text ? `<details><summary>图片文字</summary><div class="ocr">${esc(p.ocr_text)}</div></details>` : ''}</div></div>`;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>研究资料目录</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1f2328;--mute:#6e7781;--line:#e5e7eb;--accent:#c0392b}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--fg:#e6edf3;--mute:#8b949e;--line:#30363d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{display:flex;max-width:1200px;margin:0 auto}nav{position:sticky;top:0;align-self:flex-start;width:240px;flex:none;max-height:100vh;overflow:auto;padding:24px 8px 24px 16px;font-size:14px}
nav a{display:block;color:var(--fg);text-decoration:none;padding:2px 0}nav a span{color:var(--mute)}main{flex:1;min-width:0;padding:24px 16px}
h2{border-left:4px solid var(--accent);padding-left:10px;margin-top:36px}h3,h4{margin-top:28px}.cnt{color:var(--mute);font-size:13px;font-weight:400}
.pc{display:flex;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px;margin:8px 0}
.pc img{width:96px;height:128px;object-fit:cover;border-radius:6px;flex:none}.t{font-weight:600;color:var(--fg)}.s{margin:4px 0}.m,.u{color:var(--mute);font-size:13px;word-break:break-all}.m a{color:var(--accent)}
.also{color:var(--mute);font-size:14px}table{width:100%;border-collapse:collapse;background:var(--card);font-size:14px}td,th{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
summary{cursor:pointer;color:var(--mute);margin:8px 0}.ocr{white-space:pre-wrap;font-size:13px}.warn{color:#b45309;font-weight:600}@media (max-width:760px){nav{display:none}}
</style></head><body><div class="wrap"><nav><b>目录</b>${sec.map((g) => `<a href="#c${esc(g.id)}" style="padding-left:${(g.level - 1) * 14}px">${esc(g.node ? g.node.name : '未归类')} <span>${g.node ? total(g) : g.ps.length}</span></a>`).join('')}</nav><main>
<h1>研究资料目录</h1><div class="m">${posts.length} 篇帖子 · ${posts.reduce((s, p) => s + p.comments.length, 0)} 条评论 · 相关评论 ${relRows.length} 条 · 生成于 ${esc(new Date().toLocaleString('zh-CN', { hour12: false }))}</div>
${sec.map((g) => {
    const h = `h${Math.min(g.level + 1, 4)}`;
    return `<${h} id="c${esc(g.id)}">${esc(g.title)} <span class="cnt">${g.node ? total(g) : g.ps.length} 篇 · 相关评论 ${g.cs.length} 条</span></${h}>
${g.ps.map(card).join('')}
${g.extra.length ? `<div class="also">也涉及本分类：${g.extra.map((p) => `<a href="${esc(p.url)}" target="_blank">${esc(p.title)}</a>`).join('、')}</div>` : ''}
${g.cs.length ? `<details><summary>本分类相关评论 ${g.cs.length} 条</summary><table><tr><th>评论</th><th>点赞</th><th>帖子</th></tr>${g.cs.map((r) => `<tr><td>${esc(r.c.content)}</td><td>${r.c.like_count}</td><td><a href="${esc(r.p.url)}" target="_blank">${esc(r.p.title)}</a></td></tr>`).join('')}</table></details>` : ''}`;
  }).join('\n')}
</main></div></body></html>`;
  fs.writeFileSync(path.join(outDir, '目录.html'), html);

  const md = [`# 研究资料目录\n\n整理时间：${new Date().toLocaleString('zh-CN', { hour12: false })}\n`];
  for (const g of sec) {
    if (!g.ps.length && !g.cs.length && g.id !== NONE && !total(g)) continue;
    md.push(`\n${'#'.repeat(Math.min(g.level + 1, 6))} ${g.title}（${g.node ? total(g) : g.ps.length} 篇）\n`);
    if (g.ps.length) md.push('\n| 标题 | 内容摘要 | 评论数（平台/已抓/相关） | URL | 访问时间 | 整理时间 |\n|---|---|---|---|---|---|\n' +
      g.ps.map((p) => `| ${(p.title || '').replace(/\|/g, '/')} | ${p.cls.summary.replace(/\|/g, '/')} | ${p.comment_count}/${p.comments.length}/${relOf(p).length}${p.crawl_stats.incomplete ? ' ⚠' : ''} | ${p.url} | ${ts(p.scraped_at)} | ${ts(p.organized_at)} |`).join('\n') + '\n');
  }
  fs.writeFileSync(path.join(outDir, '目录.md'), md.join(''));
  return outDir;
}

// ---------------- 主流程 ----------------
(async () => {
  const opt = parseArgs(process.argv);
  const cfg = JSON.parse(fs.readFileSync(opt.config, 'utf8'));
  const nodes = flatten(cfg.categories);
  if (!opt.offline && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('未设置 ANTHROPIC_API_KEY。请设置后重试，或加 --offline 使用零 token 的关键词分类。');
    process.exit(1);
  }
  const posts = loadPosts(opt.in);
  if (!posts.length) { console.error(`${opt.in} 下没有抓取结果，请先运行 scrape`); process.exit(1); }
  const mode = opt.offline ? 'offline' : `${opt.model}:${opt.effort}`;
  const cfgHash = sha(JSON.stringify(cfg) + mode);

  // 读缓存：配置、模式、帖子内容不变则不重复分类
  for (const p of posts) {
    const f = path.join(opt.in, p.dir, 'research_cache.json');
    const cache = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    p.cacheFile = f;
    p.postHash = sha(cfgHash + p.title + p.desc + (p.tags || []).join() + p.ocr_text);
    p.cls = cache.postHash === p.postHash ? cache.cls : null;
    p.ccls = cache.cfgHash === cfgHash && cache.ccls ? cache.ccls : {};
    p.organized_at = p.cls && cache.organized_at ? cache.organized_at : null; // 整理时间：帖子或其评论最近一次被分类的时间
  }
  const todoPosts = posts.filter((p) => !p.cls);
  log(`共 ${posts.length} 篇帖子，需要分类 ${todoPosts.length} 篇（其余使用缓存）`);

  if (opt.offline) todoPosts.forEach((p) => { p.cls = offlinePost(nodes, p); });
  else if (todoPosts.length) { const r = await llmPosts(opt, cfg, nodes, todoPosts); todoPosts.forEach((p) => { p.cls = r.get(p.dir) || { summary: '', primary: NONE, secondary: [] }; }); }

  const jobs = posts.map((p) => ({ post: p, comments: p.comments.filter((c) => !(c.id in p.ccls)) })).filter((j) => j.comments.length);
  log(`需要筛选的评论 ${jobs.reduce((s, j) => s + j.comments.length, 0)} 条`);
  if (opt.offline) for (const j of jobs) for (const c of j.comments) j.post.ccls[c.id] = offlineComment(nodes, c);
  else if (jobs.length) {
    const r = await llmComments(opt, cfg, nodes, jobs);
    for (const j of jobs) for (const c of j.comments) if (r.has(c.id)) j.post.ccls[c.id] = r.get(c.id);
  }

  const now = Date.now();
  const touched = new Set([...todoPosts, ...jobs.map((j) => j.post)]);
  for (const p of posts) {
    if (touched.has(p) || !p.organized_at) p.organized_at = now;
    fs.writeFileSync(p.cacheFile, JSON.stringify({ postHash: p.postHash, cfgHash, organized_at: p.organized_at, cls: p.cls, ccls: p.ccls }, null, 2));
  }
  const outDir = await writeOutputs(opt, nodes, posts);
  if (!opt.offline) log(`本次用量：输入约 ${tokenUse.in} tokens，输出约 ${tokenUse.out} tokens`);
  log(`完成 → ${path.resolve(outDir)}`);
})().catch((e) => { console.error(e); process.exit(1); });
