// 从页面里挑出链接、附件、图片（找入口、找附件时用）；取服务端直出表单里的字段（提交传统表单时要原样带上）
import * as cheerio from 'cheerio';
import { SITE } from './config.mjs';

const FILE_EXT = /\.(pptx?|docx?|xlsx?|pdf|zip|rar|7z|txt|csv|vsdx?|mp4|mp3|iso|exe|msi|dwg|apk|json|xml)([?#]|$)/i;
const DOWNLOADISH = /attachment|download|getDownFile|getFile|getfile|\/file\/|\/files\//i;
// 路径像下载、其实是预览或播放的，不算附件
const NOT_FILE = /attachmentshow|preview|player|\/play|inline/i;

const abs = (href, base) => {
  try {
    return new URL(href, base).href;
  } catch {
    return '';
  }
};
const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 返回 {links, attachments, images}：attachments 是看着像文件的链接（地址带文件扩展名，或路径像下载接口），图片去掉内嵌的小图。
 * 每项带完整地址。
 */
export function extractLinks(html, pageUrl = SITE.base + '/') {
  const $ = cheerio.load(html);
  const seen = new Set();
  const links = [];
  const attachments = [];
  $('a[href]').each((_, a) => {
    const href = abs($(a).attr('href') || '', pageUrl);
    if (!/^https?:/.test(href)) return;
    const text = clean($(a).text()) || clean($(a).attr('title'));
    const pathname = href.replace(/^https?:\/\/[^/]+/, '');
    const isFile = !NOT_FILE.test(pathname) && (FILE_EXT.test(href) || DOWNLOADISH.test(pathname));
    if (seen.has(href)) return;
    seen.add(href);
    (isFile ? attachments : links).push({ text: text || decodeURIComponent(href.split('/').pop() || href), href });
  });
  const images = [];
  $('img[src]').each((_, img) => {
    const src = abs($(img).attr('src') || '', pageUrl);
    if (!/^https?:/.test(src) || seen.has(src)) return;
    seen.add(src);
    images.push({ src, alt: clean($(img).attr('alt')) || clean($(img).attr('title')) });
  });
  return { links, attachments, images };
}

/**
 * 服务端直出的表单：取出它提交到哪、用什么方法、带哪些字段（隐藏字段也在内，原样带上才过得了站点的校验）。
 * selector 选中那个表单；返回 {action, method, fields}
 */
export function formFields(html, pageUrl = SITE.base + '/', selector = 'form') {
  const $ = cheerio.load(html);
  const form = $(selector).first();
  const fields = {};
  form.find('input[name], select[name], textarea[name]').each((_, el) => {
    const type = ($(el).attr('type') || '').toLowerCase();
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) return;
    if ((type === 'checkbox' || type === 'radio') && !$(el).is(':checked')) return;
    // 下拉框取选中的那一项，多行文本取内容，其余取 value
    fields[$(el).attr('name')] = el.tagName === 'select' || el.tagName === 'textarea' ? ($(el).val() ?? '') : ($(el).attr('value') ?? '');
  });
  return { action: abs(form.attr('action') || pageUrl, pageUrl), method: (form.attr('method') || 'GET').toUpperCase(), fields };
}
