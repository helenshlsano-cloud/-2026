// 把抓到的笔记 + 评论渲染成干净的长图（比直接截网页更完整、清晰）
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtTime = (t) => {
  if (!t) return '';
  const d = new Date(Number(t));
  return isNaN(d) ? '' : d.toLocaleString('zh-CN', { hour12: false });
};

function commentHtml(c, isSub = false) {
  const subs = (c.sub_comments || []).map((s) => commentHtml(s, true)).join('');
  const more =
    !isSub && c.sub_comment_count > (c.sub_comments || []).length
      ? `<div class="more">共 ${c.sub_comment_count} 条回复（已抓取 ${(c.sub_comments || []).length} 条）</div>`
      : '';
  const target = c.target_comment?.user_info?.nickname ? ` 回复 <b>${esc(c.target_comment.user_info.nickname)}</b>` : '';
  return `<div class="c ${isSub ? 'sub' : ''}">
    <div class="h"><span class="n">${esc(c.user_info?.nickname)}</span>${target}
      <span class="m">${esc(fmtTime(c.create_time))} ${esc(c.ip_location || '')} · ❤ ${esc(c.like_count ?? 0)}</span></div>
    <div class="t">${esc(c.content)}</div>${subs}${more}</div>`;
}

function pageHtml(note, comments, { part, totalParts } = {}) {
  const tags = (note.tags || []).map((t) => `#${esc(t)}`).join(' ');
  const header = `<div class="note">
    <div class="title">${esc(note.title)}</div>
    <div class="meta">@${esc(note.author)} · ${esc(fmtTime(note.time))} ${esc(note.ip_location || '')}</div>
    <div class="desc">${esc(note.desc)}</div>
    <div class="tags">${tags}</div>
    <div class="stat">❤ ${esc(note.liked_count)}　⭐ ${esc(note.collected_count)}　💬 ${esc(note.comment_count)}　↗ ${esc(note.share_count)}</div>
    <div class="url">${esc(note.url)}</div>
    ${totalParts > 1 ? `<div class="meta">评论第 ${part}/${totalParts} 部分</div>` : ''}
  </div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#f5f5f5;font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;color:#222}
    .wrap{width:760px;margin:0 auto;padding:24px}
    .note{background:#fff;border-radius:12px;padding:20px;margin-bottom:16px}
    .title{font-size:20px;font-weight:700;margin-bottom:6px}
    .meta,.url{color:#888;font-size:13px}.url{word-break:break-all}
    .desc{white-space:pre-wrap;margin:10px 0}.tags{color:#13386c}.stat{margin-top:8px;color:#555}
    .c{background:#fff;border-radius:10px;padding:12px 16px;margin-bottom:10px}
    .c.sub{background:#f7f7f7;margin:8px 0 0 16px;padding:8px 12px}
    .h{font-size:13px}.n{font-weight:600;color:#333}.m{color:#999;margin-left:8px}
    .t{white-space:pre-wrap;word-break:break-word;margin-top:2px}.more{color:#999;font-size:12px;margin:6px 0 0 16px}
  </style></head><body><div class="wrap">${header}${comments.map((c) => commentHtml(c)).join('')}</div></body></html>`;
}

/** 每 chunk 条一级评论生成一张长图，避免图片过高 */
async function renderCommentImages(ctx, note, comments, outPrefix, chunk = 40) {
  const parts = [];
  const total = Math.max(1, Math.ceil(comments.length / chunk));
  const page = await ctx.newPage();
  try {
    await page.setViewportSize({ width: 808, height: 800 });
    for (let i = 0; i < total; i++) {
      const slice = comments.slice(i * chunk, (i + 1) * chunk);
      await page.setContent(pageHtml(note, slice, { part: i + 1, totalParts: total }), { waitUntil: 'load' });
      const file = total > 1 ? `${outPrefix}_${i + 1}.png` : `${outPrefix}.png`;
      await page.screenshot({ path: file, fullPage: true });
      parts.push(file);
    }
  } finally {
    await page.close();
  }
  return parts;
}

module.exports = { renderCommentImages, pageHtml };
