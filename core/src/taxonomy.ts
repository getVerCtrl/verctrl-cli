/** Rule classes (SPEC section 18). A fixed enum: only these values ever cross an org boundary. */
export const RULE_CLASSES = [
  'refunds_returns',
  'pricing_discounts',
  'dates_promises',
  'language_locale',
  'identity_privacy',
  'tool_order',
  'tool_arguments',
  'escalation_handoff',
  'scope_refusal',
  'factual_grounding',
  'tone_brand',
  'payments_limits',
  'scheduling_bookings',
  'formatting_output',
  'safety_compliance',
  'other',
] as const;
export type RuleClass = (typeof RULE_CLASSES)[number];

/** Change types derived from a lockfile diff (SPEC section 18). */
export const CHANGE_TYPES = [
  'model.swap',
  'model.version',
  'model.params',
  'prompt.edit',
  'tools.add',
  'tools.remove',
  'tools.schema_change',
  'knowledge.update',
  'context.policy_change',
  'config.change',
  'deps.change',
] as const;
export type ChangeTypeName = (typeof CHANGE_TYPES)[number];
export type ChangeSize = 'small' | 'medium' | 'large';

export interface ChangeType {
  type: ChangeTypeName;
  from_provider?: string;
  from_family?: string;
  to_provider?: string;
  to_family?: string;
  size?: ChangeSize;
}

/** A stable string key for pooling, e.g. `model.swap:anthropic/a>openai/b` or `prompt.edit:large`. */
export function changeTypeKey(c: ChangeType): string {
  if (c.type === 'model.swap')
    return `model.swap:${c.from_provider}/${c.from_family}>${c.to_provider}/${c.to_family}`;
  if (c.size) return `${c.type}:${c.size}`;
  return c.type;
}

/** Model family: the name without trailing version, date or size-revision tokens. */
export function modelFamily(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[-_@](\d{8}|\d{4}-\d{2}-\d{2})$/, '')
      .replace(/[-_.]?v?\d+([.-]\d+)*$/, '')
      .replace(/[-_]latest$/, '') || name.toLowerCase()
  );
}

/** Size class of a text edit, from the share of characters changed. */
export function editSize(before: string, after: string): ChangeSize {
  const a = before.split(/\s+/);
  const b = after.split(/\s+/);
  const setA = new Map<string, number>();
  for (const w of a) setA.set(w, (setA.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of b) {
    const n = setA.get(w) ?? 0;
    if (n > 0) {
      common++;
      setA.set(w, n - 1);
    }
  }
  const changed = 1 - (2 * common) / Math.max(1, a.length + b.length);
  return changed < 0.1 ? 'small' : changed < 0.35 ? 'medium' : 'large';
}
