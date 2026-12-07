import type { Editor } from './editor';
import type { Cascade, CascadeRule, FromCanvas } from '../core/protocol';
import {
  cssomText, effectiveDecl, liveIdOf, opSetRuleProp, resolveLiveRule, ruleLabel, sheetOf,
  type ResolveResult, type RuleNormalizer, type RuleRef,
} from '../core/stylesheets';
import { makeCssomNormalizer } from './cssom';

const SRC_REASON: Record<string, string> = {
  link: 'This rule is in an external stylesheet (<link>); only the file\'s own <style> rules can be edited.',
  import: 'This rule comes from an @import-ed stylesheet; only the file\'s own <style> rules can be edited.',
  constructed: 'This rule is in a stylesheet a script constructed; it is not part of the file.',
  runtime: 'This rule is in a <style> element a script added while the page ran; it is not part of the file.',
};

/**
 * Edits of stylesheet rules from the shell: resolves what the canvas reports to source rules, runs the op and
 * brings the live canvas to the same state without a reload when that is provably equivalent.
 */
export class RuleEdits {
  readonly norm: RuleNormalizer | null = makeCssomNormalizer();

  constructor(private ed: Editor) {}

  async cascade(id: number, props: string[]): Promise<Cascade | null> {
    const ed = this.ed;
    if (ed.mode !== 'edit' || !ed.host.ready) return null;
    const r = await ed.host.request<Extract<FromCanvas, { type: 'cascade' }>>({ type: 'get-cascade', id, props }, 2000);
    return r && r.type === 'cascade' && r.ok ? r : null;
  }

  /** The source rule behind a rule the canvas reported, or why it cannot be edited. */
  resolve(r: CascadeRule): ResolveResult {
    const map = this.ed.map;
    if (!map) return { ok: false, reason: 'No document.' };
    if (r.src !== 'style') return { ok: false, reason: SRC_REASON[r.src] ?? 'This rule is not in the file.' };
    if (r.ro) return { ok: false, reason: `This rule ${r.ro.startsWith('not ') || r.ro.startsWith('inside') ? 'is ' : ''}${r.ro}; it is shown but not edited.` };
    if (r.fp === null || r.styleId === null) return { ok: false, reason: 'This rule cannot be identified in the file.' };
    if (!this.norm) return { ok: false, reason: 'This browser cannot compare stylesheet rules (no constructable stylesheets).' };
    return resolveLiveRule(map, { styleId: r.styleId, path: r.path, fp: r.fp, k: r.k, n: r.n }, this.norm);
  }

  label(ref: RuleRef): string {
    const map = this.ed.map;
    const sh = map ? sheetOf(map, ref.styleStart) : null;
    const r = sh?.flat.find((x) => x.start === ref.ruleStart);
    return map && r ? ruleLabel(map, r) : '(rule)';
  }

  /** Set (or with null remove) `prop` in the rule; returns true when the file changed. */
  setProp(ref: RuleRef, prop: string, value: string | null, coalesce?: string): boolean {
    const ed = this.ed;
    const doc = ed.doc;
    if (!doc) return false;
    const before = this.norm ? liveIdOf(doc.map, ref, this.norm) : null;
    // soft 'none': the editor leaves the canvas alone (edit mode) or re-renders (preview / not ready); the live rule is updated below
    const ok = ed.run((d) => opSetRuleProp(d.map, d.ctx, ref, prop, value), { coalesce, soft: { type: 'none' } });
    if (!ok) return false;
    if (ed.mode !== 'edit' || !ed.host.ready) return true;
    void this.syncCanvas(ref, prop, before);
    return true;
  }

  private async syncCanvas(ref: RuleRef, prop: string, before: ReturnType<typeof liveIdOf>) {
    const ed = this.ed;
    const map = ed.map!;
    const sh = sheetOf(map, ref.styleStart);
    const rule = sh?.flat.find((x) => x.start === ref.ruleStart && x.kind === 'style');
    const expect = rule && this.norm ? this.norm.rule(cssomText(map.text.slice(rule.start, rule.end))) : null;
    if (!before || !rule || !expect) return void ed.renderNow();
    const eff = effectiveDecl(rule, prop.startsWith('--') ? prop : prop.toLowerCase());
    const res = await ed.host.request<Extract<FromCanvas, { type: 'rule-applied' }>>({
      type: 'apply-rule', styleId: before.styleId, path: before.path, fp: before.fp, k: before.k, n: before.n,
      prop, value: eff ? map.text.slice(eff.valueStart, eff.valueEnd) : null, important: !!eff?.important, expect,
    }, 1500);
    if (!res || res.type !== 'rule-applied' || !res.ok) ed.renderNow();
  }
}
