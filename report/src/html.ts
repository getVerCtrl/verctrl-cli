import { type RuleClass, shortHash } from '@verctrl/core';
import { nothingCompared } from './build.js';
import type { Report, ReportEpisode } from './schema.js';

/** Everything in a report can come from traces, so every value is escaped. */
export function esc(v: unknown): string {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
const pct = (x: number | null | undefined) =>
  x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`;

const CSS = `
:root{--bg:#F3F4F7;--surface:#fff;--ink:#121826;--muted:#4B5568;--line:#DDE1EA;--line-2:#C9CFDB;--accent:#2E47E8;--accent-deep:#1D33C4;--accent-tint:#EEF1FF;--navy:#0F1530;--navy-3:#232B4D;--navy-4:#3A4470;--on-navy:#E8ECF7;--on-navy-muted:#9AA6C8;--good:#9DB4FF;--bad:#FFB38C;--bad-ink:#B83D0B;--bad-tint:#FDE8DD;--display:'Bricolage Grotesque','Helvetica Neue',Arial,sans-serif;--body:'Instrument Sans','Helvetica Neue',Arial,sans-serif;--mono:'JetBrains Mono',SFMono-Regular,Menlo,Consolas,monospace;--r-pill:999px;--r-lg:24px;--r-md:14px;--r-sm:10px}
*{box-sizing:border-box}body{margin:0;font-family:var(--body);background:var(--bg);color:var(--ink);line-height:1.5;-webkit-font-smoothing:antialiased}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:4px}
h1,h2,h3{font-family:var(--display);font-weight:600;letter-spacing:-.03em;margin:0}
.wrap{width:min(100% - 40px,1120px);margin-inline:auto}.mono{font-family:var(--mono)}
html[data-mode=builder] .only-dev{display:none!important}html[data-mode=dev] .only-builder{display:none!important}
.nav{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
.nav .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0;flex-wrap:wrap}
.brand{font-family:var(--display);font-weight:700;font-size:22px}.crumb{color:var(--muted);font-size:14px;margin-left:12px}
.seg{display:inline-flex;padding:4px;border-radius:var(--r-pill);background:#fff;border:1px solid var(--line);gap:2px}
.seg button,.tabs button{font-family:inherit;cursor:pointer}
.seg button{height:36px;padding:0 14px;border:0;border-radius:var(--r-pill);background:transparent;font-size:14px;font-weight:600;color:var(--muted)}
.seg button[aria-pressed=true]{background:var(--ink);color:#fff}
.head{padding:48px 0 24px;display:flex;flex-direction:column;gap:14px}
.tag{display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:600;padding:6px 12px;border-radius:var(--r-pill);background:#fff;border:1px solid var(--line);color:var(--muted);align-self:flex-start}
.tag i{width:8px;height:8px;border-radius:50%;background:var(--accent)}.tag.blocked i{background:var(--bad-ink)}
.head h1{font-size:clamp(30px,4.2vw,52px);line-height:1.04}.sub{font-size:18px;color:var(--muted);max-width:780px}
.pills{display:flex;gap:8px;flex-wrap:wrap}.pill{padding:6px 12px;border-radius:var(--r-pill);background:#fff;border:1px solid var(--line);font-size:14px}
.pill.good{background:var(--accent-tint);color:var(--accent-deep);border-color:transparent}.pill.bad{background:var(--bad-tint);color:var(--bad-ink);border-color:transparent}
.note{padding:14px 18px;border-radius:var(--r-md);background:var(--accent-tint);color:var(--accent-deep);font-size:15px}
.note.warn{background:var(--bad-tint);color:var(--bad-ink)}
.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:8px 0 28px}
.stat{padding:20px;border-radius:var(--r-lg);background:#fff;border:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
.stat b{font-family:var(--display);font-size:38px;font-weight:600;line-height:1}.stat span{font-size:14px;color:var(--muted)}
.stat.good b{color:var(--accent-deep)}.stat.bad b{color:var(--bad-ink)}
@media (max-width:760px){.summary{grid-template-columns:repeat(2,minmax(0,1fr))}}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px}
.tabs button{height:42px;padding:0 16px;border-radius:var(--r-pill);border:1px solid var(--line-2);background:#fff;font-size:15px;font-weight:600;color:var(--muted)}
.tabs button[aria-selected=true]{background:var(--ink);color:#fff;border-color:var(--ink)}
.panel{display:none}.panel.on{display:block}
.cases{display:flex;flex-direction:column;gap:12px}
.case{background:#fff;border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden}
.case summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:40px 1fr auto;gap:14px;align-items:center;padding:18px 22px}
.case summary::-webkit-details-marker{display:none}
.n{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;font-family:var(--mono);font-size:14px;font-weight:600;background:var(--bad-tint);color:var(--bad-ink)}
.case.good .n{background:var(--accent-tint);color:var(--accent-deep)}
.t{display:flex;flex-direction:column;gap:3px}.t b{font-size:17px}.t span{font-size:14px;color:var(--muted)}
.arrow{font-family:var(--mono);color:var(--muted)}.case[open] .arrow{transform:rotate(45deg)}
.body{padding:0 22px 22px;display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media (max-width:860px){.body{grid-template-columns:1fr}}
.convo{display:flex;flex-direction:column;gap:8px;padding:14px;border-radius:var(--r-md);background:var(--bg)}
.convo h4,.side h4{margin:0 0 4px;font-size:13px;color:var(--muted)}
.bubble{max-width:92%;padding:9px 13px;border-radius:14px;font-size:15px;white-space:pre-wrap;word-break:break-word}
.bubble.c{align-self:flex-start;background:#fff;border:1px solid var(--line)}
.bubble.a{align-self:flex-end;background:var(--accent-tint);color:var(--accent-deep)}.bubble.a.bad{background:var(--bad-tint);color:var(--bad-ink)}
.bubble small{display:block;font-size:11px;opacity:.75}.bubble.a.bad small{opacity:1}
.tool{font-family:var(--mono);font-size:12px;padding:8px 10px;border-radius:var(--r-sm);background:var(--navy);color:var(--on-navy);white-space:pre-wrap;word-break:break-all}
.tool .m{color:var(--on-navy-muted)}
.side{grid-column:1/-1;display:flex;flex-direction:column;gap:10px;font-size:15px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:var(--r-md);overflow:hidden;font-size:14px}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:500}
td.w{color:var(--bad-ink);font-weight:600}td.b{color:var(--accent-deep);font-weight:600}
.term{background:var(--navy);color:var(--on-navy);font-family:var(--mono);font-size:13px;border-radius:var(--r-lg);padding:20px 24px;white-space:pre;overflow-x:auto;margin-bottom:14px}
footer{margin:64px 0 40px;padding-top:24px;border-top:1px solid var(--line);color:var(--muted);font-size:14px}
`;

function bubble(
  t: ReportEpisode['before'][number],
  side: 'before' | 'after',
  broken: boolean,
  dev: boolean,
): string {
  if (t.role === 'user')
    return `<div class="bubble c" dir="auto">${t.provenance === 'simulated' ? '<small>simulated customer</small>' : ''}${esc(t.content)}</div>`;
  if (t.role === 'assistant')
    return t.content
      ? `<div class="bubble a${broken && side === 'after' ? ' bad' : ''}" dir="auto">${esc(t.content)}</div>`
      : '';
  if (!dev) return '';
  if (t.role === 'tool_call')
    return `<div class="tool only-dev"><span class="m">call</span> ${esc(t.tool?.name)}(${esc(JSON.stringify(t.tool?.args ?? {}))})</div>`;
  return `<div class="tool only-dev"><span class="m">result [${esc(t.provenance ?? '')}]</span> ${esc(JSON.stringify(t.tool?.result ?? null).slice(0, 400))}</div>`;
}

function caseHtml(e: ReportEpisode, i: number, rules: Map<string, string>): string {
  const worse = e.classification === 'worse';
  const ids = worse ? e.rules_broken : e.rules_fixed;
  const title = ids.map((id) => rules.get(id) ?? id).join('; ');
  const convo = (turns: ReportEpisode['before'], side: 'before' | 'after', label: string) =>
    `<div class="convo"><h4>${label}</h4>${turns.map((t, i) => bubble(t, side, worse && (e.fail_turn === null || i >= e.fail_turn), true)).join('')}</div>`;
  return `<details class="case${worse ? '' : ' good'}"${i === 0 ? ' open' : ''}>
<summary><span class="n">${worse ? i + 1 : '✓'}</span><span class="t"><b>${worse ? 'Broke' : 'Now follows'}: ${esc(title)}</b><span>${esc(e.scenario_id)} · ${esc(e.intent.replaceAll('_', ' '))}${e.low_confidence ? ' · low confidence' : ''}</span></span><span class="arrow">+</span></summary>
<div class="body">${convo(e.before, 'before', 'Before the change')}${convo(e.after, 'after', 'After the change')}
<div class="side"><h4>What happened</h4><p>${esc(e.what_happened)}</p>
${Object.entries(e.evidence)
  .map(([k, v]) => `<div class="tool only-dev"><span class="m">${esc(k)}</span> ${esc(v)}</div>`)
  .join('')}
<div class="tool only-dev"><span class="m">tools before</span>\n${esc(e.tool_diff.before.join('\n') || '(none)')}\n<span class="m">tools after</span>\n${esc(e.tool_diff.after.join('\n') || '(none)')}</div></div></div></details>`;
}

const SIZE: Record<string, string> = {
  small: 'a small edit',
  medium: 'several sentences',
  large: 'a big rewrite',
};

/** What a kind of rule is about, in a builder's words. */
const ABOUT: Record<RuleClass, string> = {
  refunds_returns: 'refunds and returns',
  pricing_discounts: 'prices and discounts',
  dates_promises: 'dates and delivery promises',
  language_locale: 'reply language',
  identity_privacy: 'checking who the customer is',
  tool_order: 'doing steps in the wrong order',
  tool_arguments: 'using a tool with wrong details',
  escalation_handoff: 'passing the chat to a person',
  scope_refusal: 'answering what it should not',
  factual_grounding: 'made-up facts',
  tone_brand: 'tone of voice',
  payments_limits: 'payment limits',
  scheduling_bookings: 'bookings and times',
  formatting_output: 'layout of answers',
  safety_compliance: 'safety',
  other: 'your other rules',
};

/** A change type (model.swap, prompt.edit, …) in a builder's words. */
export function plainChange(
  type: string,
  size?: string | null,
  from?: string | null,
  to?: string | null,
): string {
  switch (type) {
    case 'model.swap':
      return from && to ? `AI model changed: ${from} → ${to}` : 'AI model changed';
    case 'model.version':
      return 'Newer version of the same AI model';
    case 'model.params':
      return 'AI model settings changed';
    case 'prompt.edit':
      return size && SIZE[size] ? `Instructions changed (${SIZE[size]})` : 'Instructions changed';
    case 'tools.add':
      return 'New tool';
    case 'tools.remove':
      return 'Tool removed';
    case 'tools.schema_change':
      return 'Tool changed';
    case 'knowledge.update':
      return 'Knowledge changed';
    case 'context.policy_change':
      return 'Policies changed';
    case 'deps.change':
      return 'Software updated';
    case 'config.change':
      return 'Settings changed';
    default:
      return 'Changed';
  }
}

export function renderHtml(r: Report): string {
  const rules = new Map(r.verifiers.map((v) => [v.rule_id, v.text]));
  const worse = r.episodes.filter((e) => e.classification === 'worse');
  const better = r.episodes.filter((e) => e.classification === 'better');
  const blocked = r.verdict.blocked;
  const prov = Object.entries(r.provenance).sort((a, b) => b[1] - a[1]);
  const changeLabels = r.change_types.map(
    (c) =>
      String(c.type) +
      (c.size ? ` (${c.size})` : '') +
      (c.to_family ? `: ${c.from_family} → ${c.to_family}` : ''),
  );
  // The same changes in plain words, for the builder view (never type names like model.swap there).
  const plainLabels = r.change_types.map((c) =>
    plainChange(
      String(c.type),
      c.size as string | undefined,
      c.from_family as string | undefined,
      c.to_family as string | undefined,
    ),
  );
  const forecast = r.forecast?.length
    ? `<div class="note${r.forecast.some((f) => f.level === 'high') ? ' warn' : ''}"><b class="only-builder">Early warning, what changes like this often break: </b><b class="only-dev">Break forecast: </b>${r.forecast
        .slice(0, 5)
        .map(
          (f) =>
            `<span class="only-builder">${esc(ABOUT[f.rule_class as RuleClass] ?? f.rule_class)} (${esc(f.level)} risk)</span><span class="only-dev">${esc(f.rule_class.replaceAll('_', ' '))} ${esc(f.level)}</span>`,
        )
        .join(
          ', ',
        )}${r.forecast.some((f) => f.source === 'seed') ? ' <span>(based on reference runs)</span>' : ''}</div>`
    : '';
  const untested = nothingCompared(r);
  const headline = blocked
    ? ['Look before you publish', 'Gate blocked']
    : untested
      ? ['We could not check this version', 'Not enough tested']
      : r.counts.worse
        ? [
            'Some answers got worse. Look before you publish',
            `Gate passed, ${r.counts.worse} worse not blocking`,
          ]
        : ['Nothing broke a rule', 'Gate passed'];
  const term = `$ verctrl eval   agent@${shortHash(r.candidate.lock)} vs agent@${shortHash(r.baseline.lock)}
${r.counts.total} episodes replayed in simulation   world@${r.world.id}${r.world.calibration_error === null ? ', not calibrated' : `, calibration ${pct(r.world.calibration_error)}`}
  same outcome     ${r.counts.same}
  better           ${r.counts.better}
  worse            ${r.counts.worse}
  noise            ${r.noise.mode === 'off' ? 'not checked' : pct(r.noise.rate)}
gate (${r.verdict.gate}): ${blocked ? 'blocked' : untested ? 'not enough tested' : r.counts.worse ? `pass, ${r.counts.worse} worse not blocking` : 'pass'}`;

  return `<!doctype html>
<html lang="en" data-mode="builder"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="generator" content="verctrl ${esc(r.generator.version)}">
<title>${esc(r.agent)}: verCtrl report ${esc(r.run_id)}</title><style>${CSS}</style></head><body>
<header class="nav"><div class="wrap"><div><span class="brand">verCtrl</span><span class="crumb">Report ${esc(r.run_id)}</span></div>
<div class="seg" role="group" aria-label="View as"><button type="button" data-mode="builder" aria-pressed="true">Builder view</button><button type="button" data-mode="dev" aria-pressed="false">Developer view</button></div></div></header>
<main class="wrap">
<div class="head">
<span class="tag${blocked || r.counts.worse || untested ? ' blocked' : ''}"><i></i><span class="only-builder">${headline[0]}</span><span class="only-dev">${headline[1]}</span></span>
<h1><span class="only-builder">Before you publish: ${esc(r.agent)}</span><span class="only-dev">${esc(r.agent)}: agent@${shortHash(r.candidate.lock)} vs agent@${shortHash(r.baseline.lock)}</span></h1>
<p class="sub only-builder">${r.situations === 'made_up' ? `We tried the new version with ${r.counts.total} made-up customers, written from your app's description and rules, in a safe copy of its world. They are not real people; real chats replace them once you upload some.` : `We replayed ${r.counts.total} situations from your app's own chats against the new version, in a safe copy of its world.`} No real customer was contacted and no real tool was called.</p>
<p class="sub only-dev">${r.counts.total} scenarios in world ${esc(r.world.id)}, seed ${r.settings.seed}, noise ${esc(r.settings.noise)}, gate ${esc(r.settings.gate)}.</p>
<div class="pills only-builder">${plainLabels.map((l) => `<span class="pill">${esc(l)}</span>`).join('')}</div>
<div class="pills only-dev">${changeLabels.map((l) => `<span class="pill">${esc(l)}</span>`).join('')}</div>
${r.situations === 'made_up' ? '<div class="note"><span class="only-builder">Made-up customers: these situations were invented, not taken from real chats.</span><span class="only-dev">Scenarios: synthetic (made-up customers), no recorded traces.</span></div>' : ''}
${r.simulated_models ? '<div class="note">This run used verCtrl\'s simulated demo models, not a real AI provider.</div>' : ''}
${(r.limitations ?? []).map((l) => `<div class="note warn">${esc(l)}</div>`).join('')}
${r.partial ? `<div class="note warn">Partial results: ${esc(r.partial_reason ?? 'the run stopped early')}.</div>` : ''}
${forecast}
${r.suggested_fixes.length ? `<div class="note"><b class="only-builder">Suggested fixes, checked: </b><b class="only-dev">Verified fixes: </b>${r.suggested_fixes.map((f) => `${esc(f.summary)} <span>(${f.verified.fixed} of ${f.verified.situations} situations fixed on rerun)</span>`).join('; ')}</div>` : ''}
</div>
<div class="summary">
<div class="stat"><b>${r.counts.total}</b><span><span class="only-builder">Situations replayed</span><span class="only-dev">Episodes</span></span></div>
<div class="stat"><b>${r.counts.same}</b><span>The same</span></div>
<div class="stat good"><b>${r.counts.better}</b><span>Better</span></div>
<div class="stat bad"><b>${r.counts.worse}</b><span>Worse${r.counts.low_confidence ? `, ${r.counts.low_confidence} low confidence` : ''}</span></div>
</div>
<div class="only-dev"><div class="term" role="img" aria-label="Terminal summary">${esc(term)}</div></div>
<div class="tabs" role="tablist" aria-label="Results">
<button role="tab" aria-selected="true" data-panel="worse">${worse.length} worse</button>
<button role="tab" aria-selected="false" data-panel="better">${better.length} better</button>
<button role="tab" aria-selected="false" data-panel="rules"><span class="only-builder">Your rules</span><span class="only-dev">Verifiers</span></button>
<button role="tab" aria-selected="false" data-panel="run"><span class="only-builder">How we checked</span><span class="only-dev">Run details</span></button>
</div>
<section class="panel on" id="worse" role="tabpanel"><div class="cases">${worse.map((e, i) => caseHtml(e, i, rules)).join('') || '<p>Nothing got worse.</p>'}</div></section>
<section class="panel" id="better" role="tabpanel"><div class="cases">${better.map((e, i) => caseHtml(e, i, rules)).join('') || '<p>Nothing got better.</p>'}</div></section>
<section class="panel" id="rules" role="tabpanel"><table><thead><tr><th>Rule</th><th>Kind</th><th>Worse</th><th>Better</th><th>Noisy</th><th>Noise rate</th><th class="only-dev">Class</th></tr></thead><tbody>
${r.verifiers.map((v) => `<tr><td>${esc(v.text)}<br><span class="mono" style="font-size:12px;color:var(--muted)">${esc(v.rule_id)}${v.severity === 'warn' ? ' · warn' : ''}${v.unreliable ? ' · unreliable, cannot block' : ''}</span></td><td>${esc(v.kind)}</td><td class="${v.worse ? 'w' : ''}">${v.worse}</td><td class="${v.better ? 'b' : ''}">${v.better}</td><td>${v.noisy}</td><td>${pct(v.noise_rate)}</td><td class="only-dev mono">${esc(v.class)}</td></tr>`).join('')}
</tbody></table></section>
<section class="panel" id="run" role="tabpanel"><table><tbody>
<tr><th>Noise baseline</th><td>${r.noise.mode === 'off' ? 'Not checked against run-to-run noise.' : `The old version was run twice on ${r.noise.checked_scenarios} situations; it disagreed with itself on ${pct(r.noise.rate)} of them. A change only counts as worse when it repeats and beats that noise.`}</td></tr>
<tr><th>Where tool answers came from</th><td>${prov.map(([k, v]) => `${esc(k)} ${pct(v)}`).join(' · ') || 'no tool calls'}</td></tr>
${r.world_effect ? `<tr><th>World effect</th><td>${r.world_effect.worse} worse and ${r.world_effect.better} better from the world change alone (old version, old world vs new world).</td></tr>` : ''}
<tr><th>Not counted</th><td>${r.counts.unverified} unverified (a tool nothing could answer), ${r.counts.errors} errors, ${r.counts.noisy} noisy.</td></tr>
<tr><th>Gate</th><td>${esc(r.verdict.gate)}: ${blocked ? 'blocked' : 'pass'}${r.verdict.reasons.map((x) => `<br>${esc(x)}`).join('')}</td></tr>
<tr><th>Cost</th><td>$${r.cost.usd.toFixed(4)} · ${r.cost.model_calls} model calls, ${r.cost.cached_calls} from cache</td></tr>
<tr class="only-dev"><th>Snapshots</th><td class="mono">baseline ${esc(r.baseline.lock)}<br>candidate ${esc(r.candidate.lock)}<br>world ${esc(r.world.lock ?? r.world.id)}</td></tr>
</tbody></table></section>
<footer>Generated by verctrl ${esc(r.generator.version)} on ${esc(r.generated_at)}. Content is masked: emails, phone numbers, card and ID numbers were replaced before storage.</footer>
</main>
<script>
(function(){var root=document.documentElement,segs=document.querySelectorAll('.seg [data-mode]');
function apply(m){root.setAttribute('data-mode',m);segs.forEach(function(x){x.setAttribute('aria-pressed',String(x.getAttribute('data-mode')===m));});}
try{var s=localStorage.getItem('verctrl:for');if(s==='dev'||s==='builder')apply(s);}catch(e){}
segs.forEach(function(b){b.addEventListener('click',function(){var m=b.getAttribute('data-mode');try{localStorage.setItem('verctrl:for',m);}catch(e){}apply(m);});});
var tabs=document.querySelectorAll('.tabs [data-panel]');tabs.forEach(function(t){t.addEventListener('click',function(){var id=t.getAttribute('data-panel');tabs.forEach(function(x){x.setAttribute('aria-selected',String(x===t));});document.querySelectorAll('.panel').forEach(function(p){p.classList.toggle('on',p.id===id);});});});})();
</script></body></html>`;
}
