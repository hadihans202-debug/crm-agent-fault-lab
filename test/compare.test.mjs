import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { compareReplayReports, failedScenarios } from '../src/compare.mjs';
import { firstFailureRepro, httpTarget, replay } from '../src/runner.mjs';
import { renderReport } from '../src/report.mjs';
import { createWorkflow, scriptedModel } from '../src/workflow.mjs';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const suitePath = path('../examples/crm-agent.json');
const suite = JSON.parse(await readFile(suitePath, 'utf8'));
const reference = () => createWorkflow(scriptedModel);
const redelivery = { scenarioId: 'redelivery' };

function changeResponse(transform) {
  return (id) => {
    const process = reference();
    let step = 0;
    return async (request) => transform(await process(request), id, ++step);
  };
}

function runCli(relative, ...args) {
  const child = spawn(process.execPath, [path(relative), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { output += chunk; });
  }
  return once(child, 'close').then(([code]) => ({ code, output }));
}

test('compares field evidence on a delivery that was already failing', async () => {
  const baseline = await replay(suite, changeResponse((result, _id, step) => {
    if (step === 2) {
      result.status = 503;
      result.body.outcome = 'queued';
      result.body.attempts = 2;
    }
    return result;
  }), redelivery);
  const candidate = await replay(suite, changeResponse((result, _id, step) => {
    if (step === 2) {
      result.body.outcome = 'review';
      result.body.attempts = 2;
      result.body.effects.push({ type: 'assign_queue', queue: 'sales' });
    }
    return result;
  }), redelivery);
  const comparison = compareReplayReports(baseline, candidate);
  assert.deepEqual(comparison.counts, { regressed: 1, fixed: 1, persistent: 1, changed: 1, unverified: 0 });
  const evidence = comparison.scenarios[0].changes;
  assert.deepEqual(evidence.map(({ field, kind }) => [field, kind]), [
    ['status', 'fixed'], ['outcome', 'changed'], ['attempts', 'persistent'], ['effects', 'regressed'],
  ]);
  assert.deepEqual(evidence[3], {
    step: 2, label: candidate.results[0].steps[1].label, field: 'effects', kind: 'regressed',
    expected: [], baseline: [], candidate: [{ type: 'assign_queue', queue: 'sales' }],
  });
});

test('separates transport failure from business assertions', async () => {
  const unavailable = () => () => { throw new Error('fixture unavailable'); };
  const baseline = await replay(suite, reference, { scenarioId: 'low-confidence' });
  const missing = await replay(suite, unavailable, { scenarioId: 'low-confidence' });
  const candidate = await replay(suite, changeResponse((result) => ({ ...result, body: { ...result.body, effects: [] } })), { scenarioId: 'low-confidence' });
  const lost = compareReplayReports(baseline, missing);
  assert.deepEqual(lost.scenarios[0].changes.map(({ field, kind }) => [field, kind]), [['transport', 'regressed']]);
  const recovered = compareReplayReports(missing, candidate);
  assert.deepEqual(recovered.scenarios[0].changes.map(({ field, kind }) => [field, kind]), [
    ['transport', 'fixed'], ['effects', 'unverified'],
  ]);
});

test('accepts a filtered run against a full baseline and rejects mismatched fixture bodies', async () => {
  const baseline = await replay(suite, reference);
  const candidate = await replay(suite, reference, redelivery);
  assert.deepEqual(compareReplayReports(baseline, candidate).scenarios[0].changes, []);

  const reordered = structuredClone(suite);
  const step = reordered.scenarios.find(({ id }) => id === 'redelivery').steps[0];
  step.request = Object.fromEntries(Object.entries(step.request).reverse());
  const sameFixture = await replay(reordered, reference, redelivery);
  assert.deepEqual(compareReplayReports(baseline, sameFixture).scenarios[0].changes, []);

  step.request.body.source = 'New Intake Form';
  const wrongFixture = await replay(reordered, reference, redelivery);
  assert.throws(() => compareReplayReports(baseline, wrongFixture), /Fixture changed for redelivery/);
  assert.throws(() => compareReplayReports({ results: [{ ...candidate.results[0], fingerprint: undefined }] }, candidate), /missing fixture digest/);
  assert.throws(() => compareReplayReports(candidate, baseline), /Baseline has no evidence/);
});

test('a reproduction prefers newly failing deliveries over older failures', async () => {
  const droppedReview = (result, id) => {
    if (id === 'low-confidence') result.body.effects = [];
    return result;
  };
  const baseline = await replay(suite, changeResponse(droppedReview));
  const candidate = await replay(suite, changeResponse((result, id, step) => {
    if (id === 'redelivery' && step === 2) result.body.effects.push({ type: 'assign_queue' });
    return droppedReview(result, id);
  }));
  candidate.comparison = compareReplayReports(baseline, candidate);
  const repro = firstFailureRepro(suite, candidate);
  assert.equal(repro.scenarios[0].id, 'redelivery');
  assert.equal(repro.scenarios[0].steps.length, 2);
  const html = renderReport(candidate);
  assert.match(html, /Baseline comparison/);
  assert.match(html, /New failures/);
  assert.match(html, /Still failing/);
});

test('CLI compares live HTTP endpoints and reruns a selected case against the saved report', async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'crm-compare-'));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const files = ['comparison.html', 'comparison.json', 'repro.json'].map((file) => join(dir, file));
  const remote = await runCli('../examples/compare-staging.mjs', ...files);
  assert.equal(remote.code, 1, remote.output);
  assert.match(remote.output, /FIXED low-confidence \/ delivery 1 \/ effects/);
  assert.match(remote.output, /REGRESSED redelivery \/ delivery 2 \/ effects/);
  const report = JSON.parse(await readFile(files[1], 'utf8'));
  assert.deepEqual(report.comparison.counts, { regressed: 1, fixed: 3, persistent: 0, changed: 0, unverified: 0 });
  assert.match(await readFile(files[0], 'utf8'), /Baseline comparison/);
  const repro = JSON.parse(await readFile(files[2], 'utf8'));
  assert.equal(repro.scenarios[0].id, 'redelivery');

  const saved = join(dir, 'saved-baseline.json');
  await writeFile(saved, JSON.stringify(report));
  const repaired = await runCli('../fault-lab.mjs', '--suite', suitePath, '--case', 'redelivery', '--baseline-report', saved);
  assert.equal(repaired.code, 0, repaired.output);
  assert.match(repaired.output, /FIXED redelivery \/ delivery 2 \/ effects/);
  const args = ['../fault-lab.mjs', '--suite', suitePath, '--rerun-failed', saved];
  const list = await runCli(...args, '--list');
  assert.equal(list.code, 0);
  assert.match(list.output.trim(), /^redelivery  .+$/);
  const retry = await runCli(...args, '--baseline-report', saved);
  assert.equal(retry.code, 0);
  assert.match(retry.output, /FIXED redelivery \/ delivery 2 \/ effects/);
  assert.match(retry.output, /1\/1 scenarios passed/);
  assert.equal((await runCli(...args, '--case', 'redelivery')).code, 2);
});

test('reruns all failed contracts including transport failures in fixture order', async () => {
  const report = await replay(suite, changeResponse((result, id, step) => {
    if (id === 'low-confidence') throw new Error('timeout');
    if (id === 'redelivery' && step === 1) result.status = 500;
    return result;
  }));
  report.results.reverse();
  const selected = failedScenarios(suite, JSON.parse(JSON.stringify(report)));
  assert.deepEqual(selected.scenarios.map(({ id }) => id), ['low-confidence', 'redelivery']);
  assert.equal(selected.scenarios[1].steps.length, 3);
  assert.equal((await replay(selected, reference)).passed, 2);
});

test('rejects stale, inconsistent or empty rerun selections', async () => {
  const report = await replay(suite, reference, redelivery);
  assert.throws(() => failedScenarios(suite, report), /No failed/);
  const changed = structuredClone(suite);
  changed.scenarios.find(({ id }) => id === 'redelivery').steps.reverse();
  assert.throws(() => failedScenarios(changed, report), /changed fixture/);
  report.results[0].pass = false;
  assert.throws(() => failedScenarios(suite, report), /Inconsistent scenario/);
  report.results[0].steps[0].checks[0].pass = false;
  assert.throws(() => failedScenarios(suite, report), /Invalid replay evidence/);
});

test('sends an explicit bearer token to loopback and refuses cleartext remote auth', async (context) => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ seen: request.headers.authorization }));
  }).listen(0, '127.0.0.1');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const make = httpTarget('http://127.0.0.1:' + server.address().port, 2000, { bearerToken: 'test-credential' });
  assert.deepEqual(await make('scenario')({}), { status: 200, body: { seen: 'Bearer test-credential' } });
  assert.throws(() => httpTarget('http://staging.example', 2000, { bearerToken: 'test-credential' }), /requires HTTPS/);
});
