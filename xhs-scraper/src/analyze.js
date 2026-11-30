#!/usr/bin/env node
/**
 * 对抓取结果做「按话题分类 + 话题下相似评论归类」
 *
 *   node src/analyze.js                       # 读取 output/，用 Claude 分析（需要 ANTHROPIC_API_KEY）
 *   node src/analyze.js --topics "装备,选址,美食"  # 指定话题列表，笔记只分到这些话题里
 *   node src/analyze.js --offline             # 不调用 API：按标签分话题 + 文本相似度聚类评论
 *
 * 输出到 output/analysis/：report.html（可浏览的报告）、report.md、analysis.json、comments_clustered.csv
 */
const fs = require('fs');
const path = require('path');

// ---------------- 参数 ----------------
function parseArgs(argv) {
  const a = {
    in: 'output', offline: false, topics: null, maxTopics: 12,
    model: 'claude-opus-5-5', effort: 'medium', batch: 300, concurrency: 3, threshold: 0.35,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--in': a.in = v; i++; break;
      case '--offline': a.offline = true; break;
      case '--topics': a.topics = v.split(/[,，]/).map((s) => s.trim()).filter(Boolean); i++; break;
      case '--max-topics': a.maxTopics = +v; i++; break;
      case '--model': a.model = v; i++; break;
      case '--effort': a.effort = v; i++; break;
      case '--batch': a.batch = +v; i++; break;
      case '--concurrency': a.concurrency = Math.max(1, +v); i++; break;
      case '--threshold': a.threshold = +v; i++; break;
      default: console.error(`未知参数: ${k}`); process.exit(1);
    }
  }
  return a;
}

const log = (...m) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}]`, ...m);
const ts = (t) => (t ? new Date(Number(t)).toLocaleString('zh-CN', { hour12: false }) : '');
const num = (v) => { const s = String(v ?? '').trim(); const n = parseFloat(s); return isNaN(n) ? 0 : /万|w/i.test(s) ? Math.round(n * 1e4) : n; };

// ---------------- 读取数据 ----------------
function loadData(dir) {
  const notes = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const nf = path.join(dir, d.name, 'note.json');
    if (!fs.existsSync(nf)) continue;
    const note = JSON.parse(fs.readFileSync(nf, 'utf8'));
    const cf = path.join(dir, d.name, 'comments.json');
    const raw = fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')) : [];
    const flat = [];
    const push = (c, parent) => flat.push({
      note_id: note.note_id, note_title: note.title, id: c.id, parent_id: parent || '',
      nickname: c.user_info?.nickname || '', content: (c.content || '').trim() || '[图片/表情]',
      like_count: num(c.like_count), time: ts(c.create_time), ip_location: c.ip_location || '',
      reply_to: c.target_comment?.user_info?.nickname || '',
    });
    for (const c of raw) { push(c); for (const s of c.sub_comments || []) push(s, c.id); }
    notes.push({ ...note, dir: d.name, comments: flat });
  }
  return notes;
}

// ---------------- Claude 调用 ----------------
let client;
async function callJSON(opt, system, prompt, schema) {
  if (!client) {
    const Anthropic = require('@anthropic-ai/sdk').default;
    client = new Anthropic({ maxRetries: 4 });
  }
  const stream = client.beta.messages.stream({
    model: opt.model,
    max_tokens: 64000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default', // 遇到安全分类器误拒时由服务端自动换模型重试
    thinking: { type: 'adaptive' },
    output_config: { effort: opt.effort, format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content: prompt }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') throw new Error(`模型拒绝处理：${msg.stop_details?.explanation || msg.stop_details?.category || ''}`);
  if (msg.stop_reason === 'max_tokens') throw new Error('输出超长被截断，请调小 --batch');
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text);
}

const obj = (props, req = Object.keys(props)) => ({ type: 'object', additionalProperties: false, required: req, properties: props });
const intArr = { type: 'array', items: { type: 'integer' } };

const TOPIC_SCHEMA = obj({
  topics: { type: 'array', items: obj({ name: { type: 'string' }, description: { type: 'string' }, note_indices: intArr }) },
});
const CLUSTER_SCHEMA = obj({
  clusters: {
    type: 'array',
    items: obj({
      key: { type: 'string', description: '沿用已有观点的 key（如 C3）；新观点填 "new"' },
      name: { type: 'string' },
      summary: { type: 'string' },
      sentiment: { type: 'string', enum: ['正面', '负面', '中性', '混合'] },
      comment_indices: intArr,
    }),
  },
});

async function llmTopics(opt, notes) {
  const list = notes.map((n, i) => `[${i}] 标题：${n.title}\n标签：${(n.tags || []).join('、')}\n正文：${n.desc}`).join('\n\n');
  const fixed = opt.topics
    ? `只能使用下面这些话题（名称保持不变），实在不属于任何一个的归入「其他」：${opt.topics.join('、')}`
    : `自行归纳 3~${opt.maxTopics} 个话题，粒度适中，话题名 2~8 个字，互不重叠；实在无法归类的放入「其他」。`;
  const r = await callJSON(opt,
    '你是社交媒体内容分析师，负责把小红书笔记按内容话题分类。',
    `下面是 ${notes.length} 篇小红书笔记，方括号里是编号。\n${fixed}\n每篇笔记必须且只能出现在一个话题的 note_indices 里。description 用一句话说明该话题涵盖什么。\n\n${list}`,
    TOPIC_SCHEMA);
  return r.topics;
}

async function llmClusters(opt, topicName, comments) {
  const clusters = []; // {key,name,summary,sentiment,idx:Set}
  for (let start = 0; start < comments.length; start += opt.batch) {
    const slice = comments.slice(start, start + opt.batch);
    const existing = clusters.length
      ? `已有的观点分组（可以沿用其 key 把新评论归入）：\n${clusters.map((c) => `${c.key}｜${c.name}｜${c.summary}`).join('\n')}\n\n`
      : '';
    const list = slice.map((c, i) => `[${i}] (赞${c.like_count}) ${c.reply_to ? `回复${c.reply_to}：` : ''}${c.content.replace(/\s+/g, ' ')}`).join('\n');
    const r = await callJSON(opt,
      '你是社交媒体评论分析师，负责把意思相近的评论归为同一个观点分组。',
      `话题：「${topicName}」。下面是该话题下笔记的 ${slice.length} 条评论，方括号里是编号。\n` +
      `把表达相同或相近意思/诉求/问题的评论归为一组（例如都在问价格、都在吐槽同一个缺点、都在求链接）。` +
      `name 为 4~12 字的观点概括，summary 用一两句话说明这组评论在说什么。` +
      `每条评论必须且只能出现在一个分组里；无实质内容的（纯表情、@人、"mark"）归入名为「无实质内容」的分组。\n\n${existing}评论：\n${list}`,
      CLUSTER_SCHEMA);
    for (const c of r.clusters) {
      const idx = c.comment_indices.filter((i) => Number.isInteger(i) && i >= 0 && i < slice.length).map((i) => start + i);
      let target = c.key !== 'new' && clusters.find((x) => x.key === c.key);
      if (!target) target = clusters.find((x) => x.name === c.name);
      if (!target) { target = { key: `C${clusters.length + 1}`, name: c.name, summary: c.summary, sentiment: c.sentiment, idx: new Set() }; clusters.push(target); }
      idx.forEach((i) => target.idx.add(i));
    }
    log(`  「${topicName}」评论归类 ${Math.min(start + opt.batch, comments.length)}/${comments.length}`);
  }
  return clusters;
}

// ---------------- 离线（不调用 API）----------------
const bigrams = (s) => {
  const t = s.replace(/\[[^\]]{1,8}\]/g, '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  if (t.length === 1) set.add(t);
  return set;
};
const jaccard = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };

function offlineTopics(opt, notes) {
  if (opt.topics) {
    const m = new Map(opt.topics.map((t) => [t, []]));
    m.set('其他', []);
    notes.forEach((n, i) => {
      const text = `${n.title} ${n.desc} ${(n.tags || []).join(' ')}`;
      const hit = opt.topics.find((t) => text.includes(t));
      m.get(hit || '其他').push(i);
    });
    return [...m].map(([name, note_indices]) => ({ name, description: '按关键词匹配', note_indices }));
  }
  const freq = new Map();
  notes.forEach((n) => new Set(n.tags || []).forEach((t) => freq.set(t, (freq.get(t) || 0) + 1)));
  const top = [...freq].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, opt.maxTopics).map(([t]) => t);
  const m = new Map(top.map((t) => [t, []]));
  m.set('其他', []);
  notes.forEach((n, i) => { const t = top.find((x) => (n.tags || []).includes(x)); m.get(t || '其他').push(i); });
  return [...m].map(([name, note_indices]) => ({ name, description: `标签 #${name}`, note_indices }));
}

function offlineClusters(opt, comments) {
  const order = comments.map((c, i) => i).sort((a, b) => comments[b].like_count - comments[a].like_count);
  const grams = comments.map((c) => bigrams(c.content));
  const groups = [];
  for (const i of order) {
    let best = null, bestS = 0;
    for (const g of groups) { const s = jaccard(grams[i], g.center); if (s > bestS) { bestS = s; best = g; } }
    if (best && bestS >= opt.threshold) best.idx.add(i);
    else groups.push({ center: grams[i], idx: new Set([i]), seed: i });
  }
  const out = [], misc = new Set();
  for (const g of groups) {
    if (g.idx.size < 2) { g.idx.forEach((i) => misc.add(i)); continue; }
    const name = comments[g.seed].content.slice(0, 16);
    out.push({ key: `C${out.length + 1}`, name, summary: `与「${name}」相似的评论`, sentiment: '', idx: g.idx });
  }
  if (misc.size) out.push({ key: `C${out.length + 1}`, name: '零散评论', summary: '没有找到相似表述的评论', sentiment: '', idx: misc });
  return out;
}

// ---------------- 报告 ----------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function buildReport(result, meta) {
  const sentColor = { 正面: '#1a7f37', 负面: '#cf222e', 中性: '#57606a', 混合: '#9a6700' };
  const topicsHtml = result.map((t, ti) => `
  <section id="t${ti}">
    <h2>${esc(t.name)} <small>${t.notes.length} 篇笔记 · ${t.comment_count} 条评论</small></h2>
    <p class="desc">${esc(t.description)}</p>
    <details class="notes"><summary>查看笔记</summary><div class="grid">${t.notes.map((n) => `
      <a class="nc" href="${esc(n.url)}" target="_blank">
        ${n.has_shot ? `<img loading="lazy" src="../${esc(n.dir)}/note.png">` : ''}
        <b>${esc(n.title || '(无标题)')}</b><span>@${esc(n.author)} · ❤ ${esc(n.liked_count)} · 💬 ${esc(n.comment_count)}</span></a>`).join('')}
    </div></details>
    ${t.clusters.map((c) => `
    <div class="cl">
      <div class="ch"><b>${esc(c.name)}</b>
        ${c.sentiment ? `<span class="tag" style="background:${sentColor[c.sentiment] || '#57606a'}">${esc(c.sentiment)}</span>` : ''}
        <span class="cnt">${c.comments.length} 条 · 共 ❤ ${c.likes}</span></div>
      <div class="sum">${esc(c.summary)}</div>
      <ul>${c.comments.slice(0, 5).map((x) => `<li><span class="lk">❤${x.like_count}</span> ${esc(x.content)} <i>— ${esc(x.nickname)}</i></li>`).join('')}</ul>
      ${c.comments.length > 5 ? `<details><summary>展开全部 ${c.comments.length} 条</summary><ul>${c.comments.slice(5).map((x) => `<li><span class="lk">❤${x.like_count}</span> ${esc(x.content)} <i>— ${esc(x.nickname)}</i></li>`).join('')}</ul></details>` : ''}
    </div>`).join('')}
  </section>`).join('');

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>小红书话题与评论分析</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1f2328;--mute:#6e7781;--line:#e5e7eb;--accent:#ff2442}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--fg:#e6edf3;--mute:#8b949e;--line:#30363d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px}h1{margin:0 0 4px}h2{border-left:4px solid var(--accent);padding-left:10px;margin-top:40px}
h2 small{font-size:13px;color:var(--mute);font-weight:400;margin-left:8px}.meta,.desc{color:var(--mute)}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}nav a{background:var(--card);border:1px solid var(--line);border-radius:99px;padding:4px 12px;color:var(--fg);text-decoration:none;font-size:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;margin-top:10px}
.nc{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px;color:var(--fg);text-decoration:none;display:flex;flex-direction:column;gap:4px;font-size:13px}
.nc img{width:100%;height:140px;object-fit:cover;object-position:top;border-radius:6px}.nc span{color:var(--mute)}
.cl{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:12px 0}
.ch{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.cnt{color:var(--mute);font-size:13px;margin-left:auto}
.tag{color:#fff;font-size:12px;border-radius:4px;padding:0 6px}.sum{margin:6px 0;color:var(--mute)}
ul{margin:6px 0;padding-left:18px}li{margin:3px 0;word-break:break-word}li i{color:var(--mute);font-style:normal;font-size:13px}.lk{color:var(--accent);font-size:12px}
summary{cursor:pointer;color:var(--mute);font-size:14px}
</style></head><body><main>
<h1>小红书话题与评论分析</h1>
<div class="meta">${meta.notes} 篇笔记 · ${meta.comments} 条评论 · ${result.length} 个话题 · 方式：${esc(meta.method)} · 生成于 ${esc(new Date().toLocaleString('zh-CN', { hour12: false }))}</div>
<nav>${result.map((t, i) => `<a href="#t${i}">${esc(t.name)} (${t.notes.length})</a>`).join('')}</nav>
${topicsHtml}
</main></body></html>`;

  const md = [`# 小红书话题与评论分析\n\n${meta.notes} 篇笔记 · ${meta.comments} 条评论 · ${result.length} 个话题（${meta.method}）\n`];
  for (const t of result) {
    md.push(`\n## ${t.name}（${t.notes.length} 篇笔记，${t.comment_count} 条评论）\n\n${t.description}\n\n笔记：\n${t.notes.map((n) => `- [${n.title || n.note_id}](${n.url}) ❤${n.liked_count}`).join('\n')}\n`);
    for (const c of t.clusters) {
      md.push(`\n### ${c.name}${c.sentiment ? `（${c.sentiment}）` : ''} — ${c.comments.length} 条\n\n${c.summary}\n\n${c.comments.slice(0, 5).map((x) => `> ❤${x.like_count} ${x.content.replace(/\n/g, ' ')} —— ${x.nickname}`).join('\n>\n')}\n`);
    }
  }
  return { html, md: md.join('') };
}

// ---------------- 主流程 ----------------
(async () => {
  const opt = parseArgs(process.argv);
  if (!opt.offline && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('未设置 ANTHROPIC_API_KEY。请设置后重试，或加 --offline 使用不调用 API 的简易分析。');
    process.exit(1);
  }
  const notes = loadData(opt.in);
  if (!notes.length) { console.error(`${opt.in} 下没有找到抓取结果，请先运行 scrape`); process.exit(1); }
  const totalComments = notes.reduce((s, n) => s + n.comments.length, 0);
  log(`读取 ${notes.length} 篇笔记、${totalComments} 条评论，${opt.offline ? '离线' : 'Claude'} 分析中...`);

  // 1) 话题分类
  let topics = opt.offline ? offlineTopics(opt, notes) : await llmTopics(opt, notes);
  const seen = new Set();
  topics = topics.map((t) => ({ ...t, note_indices: t.note_indices.filter((i) => i >= 0 && i < notes.length && !seen.has(i) && seen.add(i)) }));
  const missing = notes.map((_, i) => i).filter((i) => !seen.has(i));
  if (missing.length) {
    const other = topics.find((t) => t.name === '其他') || (topics.push({ name: '其他', description: '未归入以上话题的笔记', note_indices: [] }), topics.at(-1));
    other.note_indices.push(...missing);
  }
  topics = topics.filter((t) => t.note_indices.length);
  log(`话题：${topics.map((t) => `${t.name}(${t.note_indices.length})`).join('、')}`);

  // 2) 每个话题下归类相似评论（话题间并发）
  const result = new Array(topics.length);
  let next = 0;
  await Promise.all(Array.from({ length: opt.concurrency }, async () => {
    while (next < topics.length) {
      const ti = next++, t = topics[ti];
      const tNotes = t.note_indices.map((i) => notes[i]);
      const comments = tNotes.flatMap((n) => n.comments);
      let clusters = [];
      if (comments.length) {
        try { clusters = opt.offline ? offlineClusters(opt, comments) : await llmClusters(opt, t.name, comments); }
        catch (e) { log(`✘ 「${t.name}」评论归类失败：${e.message}，改用离线相似度聚类`); clusters = offlineClusters(opt, comments); }
      }
      const used = new Set();
      let shaped = clusters.map((c) => {
        const cs = [...c.idx].filter((i) => !used.has(i) && used.add(i)).map((i) => comments[i]).sort((a, b) => b.like_count - a.like_count);
        return { name: c.name, summary: c.summary, sentiment: c.sentiment, comments: cs, likes: cs.reduce((s, x) => s + x.like_count, 0) };
      });
      const rest = comments.filter((_, i) => !used.has(i));
      if (rest.length) shaped.push({ name: '未归类', summary: '', sentiment: '', comments: rest, likes: rest.reduce((s, x) => s + x.like_count, 0) });
      const tail = (c) => ['无实质内容', '零散评论', '未归类'].includes(c.name);
      shaped = shaped.filter((c) => c.comments.length).sort((a, b) => tail(a) - tail(b) || b.comments.length - a.comments.length || b.likes - a.likes);
      result[ti] = {
        name: t.name, description: t.description, comment_count: comments.length, clusters: shaped,
        notes: tNotes.map((n) => ({ note_id: n.note_id, dir: n.dir, title: n.title, author: n.author, url: n.url, liked_count: n.liked_count, comment_count: n.comment_count, has_shot: fs.existsSync(path.join(opt.in, n.dir, 'note.png')) })),
      };
      log(`✔ 「${t.name}」${comments.length} 条评论 → ${shaped.length} 个观点分组`);
    }
  }));
  result.sort((a, b) => (a.name === '其他') - (b.name === '其他') || b.notes.length - a.notes.length);

  // 3) 输出
  const outDir = path.join(opt.in, 'analysis');
  fs.mkdirSync(outDir, { recursive: true });
  const { html, md } = buildReport(result, { notes: notes.length, comments: totalComments, method: opt.offline ? '离线相似度' : opt.model });
  fs.writeFileSync(path.join(outDir, 'report.html'), html);
  fs.writeFileSync(path.join(outDir, 'report.md'), md);
  fs.writeFileSync(path.join(outDir, 'analysis.json'), JSON.stringify(result, null, 2));
  const cols = ['topic', 'cluster', 'sentiment', 'note_id', 'note_title', 'id', 'parent_id', 'nickname', 'content', 'like_count', 'time', 'ip_location', 'reply_to'];
  const rows = result.flatMap((t) => t.clusters.flatMap((c) => c.comments.map((x) => ({ ...x, topic: t.name, cluster: c.name, sentiment: c.sentiment }))));
  fs.writeFileSync(path.join(outDir, 'comments_clustered.csv'), '﻿' + [cols.join(','), ...rows.map((r) => cols.map((k) => csvCell(r[k])).join(','))].join('\r\n'));
  log(`完成 → ${path.resolve(outDir, 'report.html')}`);
})().catch((e) => { console.error(e); process.exit(1); });
