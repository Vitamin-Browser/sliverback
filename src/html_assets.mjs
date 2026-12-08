import { parse as parseHtml } from 'parse5';

export function getHtmlAssets(html) {
  const found = { baseHref: null, styles: [], scripts: [] };
  let inlineOrdinal = 0;
  const visit = (node) => {
    const attrs = Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
    if (node.tagName === 'base' && found.baseHref === null && attrs.href !== undefined) found.baseHref = attrs.href;
    if (node.tagName === 'link' && attrs.href && attrs.rel?.toLowerCase().split(/\s+/).includes('stylesheet')) {
      found.styles.push(attrs.href);
    }
    if (node.tagName === 'script') {
      const type = (attrs.type || '').trim().toLowerCase().split(';')[0];
      const location = node.sourceCodeLocation;
      const code = location?.endTag ? html.slice(location.startTag.endOffset, location.endTag.startOffset) : '';
      // Native capture numbers nonempty inline elements, including non-JavaScript script types.
      const inline = attrs.src === undefined && code ? inlineOrdinal++ : null;
      if ((!type || type === 'module' || /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/jscript)$/.test(type)) && location?.endTag) {
        const start = location.startTag.endOffset;
        const end = location.endTag.startOffset;
        found.scripts.push({ src: attrs.src, start, end, code, inlineOrdinal: inline });
      }
    }
    for (const child of node.childNodes || []) visit(child);
  };
  visit(parseHtml(html, { sourceCodeLocationInfo: true }));
  return found;
}
