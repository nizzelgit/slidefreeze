export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  'basefont', 'bgsound', 'frame', 'keygen',
]);
/** Content is raw text: no entities, no child elements. */
export const RAW_TEXT_TAGS = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript']);
/** Content is text with entities, no child elements. */
export const RCDATA_TAGS = new Set(['title', 'textarea']);
/** First newline directly after the start tag is dropped by the parser. */
export const LEADING_NEWLINE_DROPPED = new Set(['pre', 'textarea', 'listing']);

/** Elements treated as opaque (kept by identity) during inline text editing. */
export const ATOM_TAGS = new Set([
  'script', 'style', 'template', 'svg', 'math', 'iframe', 'object', 'embed', 'video', 'audio', 'canvas', 'textarea',
  'select', 'noscript', 'title', 'picture', 'map', 'button-nope', 'input', 'img', 'br', 'hr', 'wbr', 'meta', 'link', 'base',
  'area', 'col', 'param', 'source', 'track', 'frame', 'basefont', 'bgsound', 'keygen',
]);

/** Elements that can be opened/closed inside a text editing session. */
export const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'mark',
  'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'label',
]);

/** Elements that must never become a text-editing root. */
export const NOT_TEXT_ROOT = new Set([
  'html', 'head', 'body', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'ul', 'ol', 'dl', 'select', 'optgroup', 'colgroup',
  'script', 'style', 'template', 'svg', 'math', 'iframe', 'object', 'embed', 'video', 'audio', 'canvas', 'noscript',
  'title', 'textarea', 'img', 'input', 'br', 'hr', 'picture', 'map', 'frameset', 'datalist', 'menu',
]);

export function isVoid(tag: string): boolean {
  return VOID_TAGS.has(tag);
}

/** Shared with the injected script so both sides classify identically. */
export const SPEC_FOR_INJECTED = {
  atom: [...ATOM_TAGS],
  inline: [...INLINE_TAGS],
  notTextRoot: [...NOT_TEXT_ROOT],
  voidTags: [...VOID_TAGS],
};
