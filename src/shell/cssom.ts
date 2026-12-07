import { fingerprint } from '../core/patch';
import type { RuleNormalizer } from '../core/stylesheets';

/**
 * Lets the shell's own CSS engine (the same browser that runs the canvas) parse ONE source rule at a time, so a
 * source rule can be compared with what the canvas reports: same serialisation (cssText), same fingerprint.
 * The key functions must stay identical to `groupKey`/`cssFp` in canvas/injected.js.
 */
function groupKey(r: CSSRule): string | null {
  if (typeof CSSMediaRule === 'function' && r instanceof CSSMediaRule) return '@media ' + r.media.mediaText;
  if (typeof CSSSupportsRule === 'function' && r instanceof CSSSupportsRule) return '@supports ' + r.conditionText;
  const g = globalThis as unknown as Record<string, unknown>;
  if (typeof g.CSSLayerBlockRule === 'function' && r instanceof (g.CSSLayerBlockRule as typeof CSSRule)) return '@layer ' + (r as unknown as { name: string }).name;
  if (typeof g.CSSContainerRule === 'function' && r instanceof (g.CSSContainerRule as typeof CSSRule)) return '@container ' + (r as unknown as { conditionText: string }).conditionText;
  return null;
}

export function makeCssomNormalizer(): RuleNormalizer | null {
  if (typeof CSSStyleSheet !== 'function') return null;
  let sheet: CSSStyleSheet;
  try {
    sheet = new CSSStyleSheet();
    sheet.replaceSync('a{}');
  } catch {
    return null;
  }
  const rules = new Map<string, string | null>();
  const groups = new Map<string, string | null>();
  const parse = (text: string): CSSRuleList | null => {
    if (/@import/i.test(text)) return null; // never let the parser see an import
    try {
      sheet.replaceSync(text);
      return sheet.cssRules;
    } catch {
      return null;
    }
  };
  const remember = <T>(m: Map<string, T>, k: string, v: T) => {
    if (m.size > 20_000) m.clear();
    m.set(k, v);
    return v;
  };
  return {
    rule(text) {
      if (rules.has(text)) return rules.get(text)!;
      const rs = parse(text);
      let out: string | null = null;
      if (rs && rs.length === 1 && rs[0] instanceof CSSStyleRule) {
        const r = rs[0] as CSSStyleRule & { cssRules?: CSSRuleList };
        if (!r.cssRules || r.cssRules.length === 0) out = fingerprint(r.cssText);
      }
      return remember(rules, text, out);
    },
    group(prelude) {
      if (groups.has(prelude)) return groups.get(prelude)!;
      const rs = parse(prelude + '{}');
      return remember(groups, prelude, rs && rs.length === 1 ? groupKey(rs[0]) : null);
    },
  };
}

let canvas2d: CanvasRenderingContext2D | null | undefined;

/** A colour value as #rrggbb (+ alpha), or null when it is not a plain colour (var(), keywords, invalid). */
export function colorInfo(v: string): { hex: string; alpha: number } | null {
  const t = v.trim();
  if (!t || /var\(|env\(|calc\(|attr\(/i.test(t) || /^(inherit|initial|unset|revert|revert-layer|currentcolor|transparent)$/i.test(t)) return null;
  if (typeof CSS === 'undefined' || !CSS.supports('color', t)) return null;
  if (canvas2d === undefined) canvas2d = document.createElement('canvas').getContext('2d');
  if (!canvas2d) return null;
  canvas2d.fillStyle = '#000000';
  canvas2d.fillStyle = t;
  const out = String(canvas2d.fillStyle);
  if (/^#[0-9a-f]{6}$/i.test(out)) return { hex: out.toLowerCase(), alpha: 1 };
  const m = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/.exec(out);
  if (!m) return null;
  const hx = (n: string) => Math.min(255, parseInt(n, 10)).toString(16).padStart(2, '0');
  return { hex: '#' + hx(m[1]) + hx(m[2]) + hx(m[3]), alpha: m[4] === undefined ? 1 : parseFloat(m[4]) };
}

/** Write a picked #rrggbb in the style of the value it replaces (upper-case hex, keep alpha). */
export function pickedColor(hex: string, old: string): string {
  const prev = colorInfo(old);
  if (prev && prev.alpha < 1) {
    const n = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    return `rgba(${n(1)}, ${n(3)}, ${n(5)}, ${+prev.alpha.toFixed(3)})`;
  }
  return /^#[0-9A-F]+$/.test(old.trim()) && /[A-F]/.test(old) ? hex.toUpperCase() : hex;
}
