// 文字处理：剥标签、清摘要、文件大小、接口返回结构速览、文件名筛选的写法

/** 接口给的标题与摘要：去掉高亮标签和多余空白，还原常见转义字符 */
export function plain(s) {
  return String(s ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&hellip;/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
}

// 行内就开新块的标签（行与表格本身靠上一个结束标签断行即可，免得表格行之间多出空行）
const BLOCK_CLOSE = new RegExp('</(?:p|div|li|h[1-6]|tr|table|ul|ol|dl|blockquote|pre)>', 'gi');
const BLOCK_OPEN = new RegExp('<(?:p|div|li|h[1-6]|ul|ol|dl|blockquote|pre)\\b[^>]*>', 'gi');
// 单元格内部的分段不另起一行，用「；」接起来，保证一条表格记录占一行
const CELL = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
const CELL_INNER = /<\/?(?:p|div|li|h[1-6]|ul|ol|dl|blockquote|pre)\b[^>]*>|<br\s*\/?>/gi;
/** 剥 HTML 标签为纯文本：分行只由块级标签决定，表格一行一条、单元格用 | 分隔 */
export function html2text(h) {
  if (!h) return '';
  return String(h)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .replace(CELL, (m, inner) => {
      // 开标签、闭标签各会出一个分隔符，空段落也会出，这里合并成一串并去掉首尾的
      const t = inner.replace(CELL_INNER, ' ； ').replace(/(?:\s*；\s*)+/g, ' ； ').replace(/^[\s；]+|[\s；]+$/g, '');
      return ` ${t} | `;
    })
    .replace(/\| +/g, '| ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(BLOCK_CLOSE, '\n')
    .replace(BLOCK_OPEN, '\n')
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, '[图:$1]')
    .replace(/<img[^>]*>/gi, '[图]')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/(?: *\n){3,}/g, '\n\n')
    .trim();
}

export function fmtSize(n) {
  if (n == null) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 2)}${units[i]}`;
}

/**
 * 接口返回结构速览：把 JSON 压成「键名 + 类型/长度 + 样例值」的简表，摸接口时对照真实页面用
 */
export function shape(body) {
  let j;
  try {
    j = typeof body === 'string' ? JSON.parse(body) : body;
  } catch {
    return `non-json ${String(body).length}B: ${String(body).slice(0, 100).replace(/\s+/g, ' ')}`;
  }
  const brief = o => {
    if (Array.isArray(o)) return `array(${o.length})`;
    if (o && typeof o === 'object') return `object{${Object.keys(o).slice(0, 10).join(',')}}`;
    if (typeof o === 'string') return `string(${o.length})`;
    return typeof o;
  };
  const sample = v => {
    if (typeof v !== 'string') return typeof v === 'number' || typeof v === 'boolean' || v === null ? ` = ${v}` : '';
    return ` = ${JSON.stringify(v.length <= 80 ? v : v.slice(0, 56))}${v.length > 80 ? '…' : ''}`;
  };
  const lines = [`code=${j?.code ?? '-'} msg=${j?.message ?? j?.msg ?? ''} top={${Object.keys(j ?? {}).join(',')}}`];
  const d = j && typeof j === 'object' && 'data' in j ? j.data : j;
  const emit = (prefix, v) => {
    if (Array.isArray(v) && v[0] && typeof v[0] === 'object') {
      lines.push(`  ${prefix}: array(${v.length})`);
      for (const [k, x] of Object.entries(v[0]).slice(0, 24)) lines.push(`    ${prefix}[0].${k}: ${brief(x)}${sample(x)}`);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      lines.push(`  ${prefix}: object`);
      for (const [k, x] of Object.entries(v)) emit(`${prefix}.${k}`, x);
    } else {
      lines.push(`  ${prefix}: ${brief(v)}${sample(v)}`);
    }
  };
  emit('data', d);
  return lines.join('\n');
}

/**
 * 文件名筛选的写法：「商密 GA|LS」= 文件名同时含「商密」和「GA」，或者含「LS」；
 * 空格隔开的词要同时出现，| 或逗号隔开的几组满足其一。忽略大小写与空白。
 * exclude 不走这套写法：列出的词出现在文件名里就排除。
 */
export function parseNameFilter(spec) {
  return String(spec ?? '')
    .split(/[|,，]/)
    .map(g => g.trim().toLowerCase().split(/\s+/).filter(Boolean))
    .filter(g => g.length);
}

/** 返回文件名匹配函数：include 为空=不限；exclude 为空=不排除，否则文件名含其中任一个词就不要 */
export function makeNameMatcher(include, exclude) {
  const inc = parseNameFilter(include);
  const exc = [...new Set(parseNameFilter(exclude).flat())];
  return name => {
    const n = String(name).toLowerCase().replace(/\s+/g, ' ');
    const hit = group => group.every(t => n.includes(t));
    return (!inc.length || inc.some(hit)) && !exc.some(t => n.includes(t));
  };
}
