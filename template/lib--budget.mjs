import { SITE } from './config.mjs';

// Agent 客户端对单次工具输出都有上限，超出会被拦腰截断——模型看不到的后半段等于不存在，
// 而且它会因为「信息不全」绕开工具自己去想办法。所以每次输出都守在下面这条线以内。
// 各家上限不同（有的按字节、有的按 token），默认 46000 字节对常见客户端都留了余量；
// 用的客户端更紧时改站点设定的 outputBudget，或在 env 里设 MCP_OUTPUT_BUDGET
export const OUTPUT_BUDGET = Math.max(4000, Number(process.env.MCP_OUTPUT_BUDGET) || Number(SITE.outputBudget) || 46000);

export const bytes = s => Buffer.byteLength(String(s), 'utf8');

/**
 * 把条目逐行装进预算：装得下的整行留下，装不下的从那一行起都不列。
 * 返回 {lines, shown, dropped}；line(item, index) 负责把一个条目格式化成一行。
 */
export function fitLines(items, { line, budget }) {
  const lines = [];
  let used = 0;
  let i = 0;
  for (; i < items.length; i++) {
    const l = line(items[i], i);
    const b = bytes(l) + 1;
    if (used + b > budget) break;
    lines.push(l);
    used += b;
  }
  return { lines, shown: i, dropped: items.length - i };
}

/** 总闸：超预算就在最后一个换行处截断，并告诉模型怎么缩小范围 */
export function withinBudget(text, hint = '请缩小范围后再取（分段取、加筛选条件、减少条数）') {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= OUTPUT_BUDGET) return String(text);
  const note = `\n\n【输出超长，已截断：原本 ${buf.length} 字节，只给出前 ${OUTPUT_BUDGET} 字节。${hint}】`;
  const room = OUTPUT_BUDGET - bytes(note);
  const head = buf.subarray(0, room);
  const at = head.lastIndexOf(10);
  return head.subarray(0, at > 0 ? at : room).toString('utf8') + note;
}
