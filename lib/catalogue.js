'use strict';

// TVBox posters may append request headers after the actual URL.
function parseImageRequest(value) {
  const text = String(value || '').trim();
  const annotations = [...text.matchAll(/@(Referer|User-Agent|Cookie|Origin|Accept|Authorization)=/gi)];
  const headers = {};
  for (let i = 0; i < annotations.length; i++) {
    const match = annotations[i];
    const value = text.slice(match.index + match[0].length, annotations[i + 1]?.index ?? text.length).trim();
    if (!/[\r\n]/.test(value)) headers[match[1].toLowerCase()] = value;
  }
  return { url: annotations.length ? text.slice(0, annotations[0].index) : text, headers };
}

function catalogueItem(item, site) {
  const match = /^msearch:###(.*?)###([\s\S]*)$/i.exec(item.id || '');
  if (match && match[1].trim()) {
    return { ...item, pic: item.pic || match[2], searchKeyword: match[1].trim() };
  }
  // DouDou's home recommendations omit IDs; they have the same search semantics.
  if (/^csp_DouDou(?:Guard)?$/i.test(site?.api || '') && !item.id && item.name && !item.action) {
    return { ...item, searchKeyword: item.name };
  }
  return item;
}

module.exports = { parseImageRequest, catalogueItem };
