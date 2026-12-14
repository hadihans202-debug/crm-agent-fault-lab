const escape = (value) => String(value).replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const show = (value) => escape(value === undefined ? 'Missing' : JSON.stringify(value));
const trace = (step) => step.checks.find((check) => check.field === 'outcome')?.actual ?? 'unavailable';

function renderComparison(comparison) {
  const captions = {
    regressed: 'New failures', fixed: 'Fixed', persistent: 'Still failing',
    changed: 'Failed differently', unverified: 'Baseline unavailable',
  };
  const changedScenarios = comparison.scenarios.filter(({ changes }) => changes.length);
  return `<section class="comparison" aria-labelledby="comparison-title">
<h2 id="comparison-title">Baseline comparison</h2>
<p>Counts are contract fields. One delivery can fail multiple fields.</p>
<ul class="totals">${Object.entries(captions).map(([kind, caption]) =>
    `<li><span class="status">${caption}</span><strong>${comparison.counts[kind]}</strong></li>`).join('')}</ul>
${changedScenarios.length ? changedScenarios.map((scenario) => `<details ${scenario.changes.some(({ kind }) => kind === 'regressed') ? 'open' : ''}>
<summary>${escape(scenario.title)}</summary>
<ol>${scenario.changes.map((change) => `<li><h3>${escape(change.label)} · ${escape(change.field)}</h3>
<p class="status ${change.kind === 'fixed' ? 'good' : 'bad'}">Delivery ${change.step} · ${captions[change.kind]}</p>
<dl class="evidence"><div><dt>Expected</dt><dd>${show(change.expected)}</dd></div><div><dt>Baseline</dt><dd>${show(change.baseline)}</dd></div><div><dt>Candidate</dt><dd>${show(change.candidate)}</dd></div></dl>
</li>`).join('')}</ol></details>`).join('') : '<p>Both workflows matched the contract for every replayed delivery.</p>'}
</section>`;
}

export function renderReport(report) {
  const steps = report.results.flatMap((scenario) => scenario.steps);
  const retried = steps.filter((step) => step.checks.some((check) => check.field === 'attempts' && check.actual > 1)).length;
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>CRM Agent Fault Lab | Workflow replay</title>
<style>
:root{--paper:#f8f6ef;--card:#fffdf7;--ink:#242824;--line:#d8d7ca;--muted:#5c625c;--green:#185b48;--amber:#8e3e22}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:1040px;margin:auto;padding:38px 24px 70px}header{display:flex;justify-content:space-between;align-items:center;gap:16px;border-bottom:1px solid var(--line);padding-bottom:18px;font-weight:770}
.mark{font:700 14px ui-monospace,monospace;background:var(--green);color:#fff;padding:7px;margin-right:8px}
.kicker,.status,button{font:700 12px/1.4 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.075em}.kicker{color:var(--muted)}
h1,h2,h3,p{margin:0}h1{font:clamp(45px,8vw,85px)/.98 Georgia,serif;letter-spacing:-.07em;margin-bottom:13px}
.hero{padding:39px 0 27px}.hero p{color:var(--muted)}
.stats{display:grid;grid-template-columns:repeat(4,1fr);border-block:1px solid var(--line)}
.stat{padding:14px 16px;border-right:1px solid var(--line)}.stat:first-child{padding-left:0}.stat:last-child{border-right:0}
.stat b{display:block;font:36px/1.2 Georgia,serif}.good{color:var(--green)}.bad{color:var(--amber)}
.bar{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;margin:27px 0 14px}
button{background:var(--card);color:var(--ink);padding:8px 10px;border:1px solid var(--line);cursor:pointer}
button[aria-pressed=true]{background:var(--green);color:white}
button:focus-visible,summary:focus-visible{outline:2px solid var(--green);outline-offset:3px}
details{border:1px solid var(--line);background:var(--card);margin:8px 0}
summary{padding:13px 14px;cursor:pointer;font-weight:740}summary span{float:right}
ol{margin:0;padding:0 14px 4px 38px}li{border-top:1px solid var(--line);padding:10px 0 13px}h3{font-size:15px}
dt{font-weight:700}dd{margin:0 0 8px;color:var(--muted);overflow-wrap:anywhere;font-size:14px}
.comparison{margin:32px 0}.comparison>p{color:var(--muted)}
.totals{display:flex;flex-wrap:wrap;list-style:none;padding:0;gap:8px}.totals li{border:1px solid var(--line);background:var(--card);padding:6px 10px}.totals strong{margin-left:8px}
.evidence{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.evidence dd{margin-bottom:0}
@media(max-width:640px){main{padding:22px 14px}.stats{grid-template-columns:repeat(2,1fr)}.stat{padding:12px 8px}.stat:nth-child(2){border-right:0}.stat:nth-child(n+3){border-top:1px solid var(--line)}header .kicker{display:none}.evidence{grid-template-columns:1fr;gap:6px}}
</style>
<main>
<header><div><span class="mark" aria-hidden="true">CF</span>CRM Agent Fault Lab</div><span class="kicker">AI workflow testing</span></header>
<section class="hero"><h1>Workflow replay</h1><p>Model failures and webhook delivery quirks, checked against the actions a workflow emits.</p></section>
<div class="stats"><div class="stat"><span class="kicker">Verdict</span><b class="${report.pass ? 'good' : 'bad'}">${report.pass ? 'Pass' : 'Fail'}</b></div><div class="stat"><span class="kicker">Scenarios passed</span><b>${report.passed}/${report.results.length}</b></div><div class="stat"><span class="kicker">Deliveries</span><b>${steps.length}</b></div><div class="stat"><span class="kicker">Retried</span><b>${retried}</b></div></div>
${report.comparison ? renderComparison(report.comparison) : ''}
<div class="bar"><h2>Scenario results</h2><button id="failures" aria-pressed="false">Show failures</button></div>
<p id="count" role="status"></p>
${report.results.map((scenario) => `<details data-pass="${scenario.pass}" ${scenario.pass ? '' : 'open'}>
<summary>${escape(scenario.title)} <span class="status ${scenario.pass ? 'good' : 'bad'}">${scenario.pass ? 'Pass' : 'Fail'}</span></summary>
<ol>${scenario.steps.map((step) => `<li><h3>${escape(step.label)}</h3><p class="kicker">${escape(trace(step))} · Model script ${escape(step.faults.join(' → ') || 'empty')}</p>
${step.error ? `<p class="bad">${escape(step.error)}</p>` : ''}
<dl>${step.checks.map((check) => `<dt>${escape(check.field)} <span class="${check.pass ? 'good' : 'bad'}">${check.pass ? '✓' : '✗'}</span></dt><dd>Expected ${show(check.expected)}<br>Observed ${show(check.actual)}</dd>`).join('')}</dl></li>`).join('')}</ol></details>`).join('')}
</main>
<script>
const toggle = document.querySelector('#failures');
const count = document.querySelector('#count');
const rows = [...document.querySelectorAll('[data-pass]')];
function filter(failures) {
  toggle.setAttribute('aria-pressed', String(failures));
  let visible = 0;
  for (const row of rows) {
    row.hidden = failures && row.dataset.pass === 'true';
    if (!row.hidden) visible++;
  }
  count.textContent = visible + ' of ' + rows.length + ' scenarios shown';
}
toggle.addEventListener('click', () => filter(toggle.getAttribute('aria-pressed') !== 'true'));
filter(false);
</script></html>`;
}
