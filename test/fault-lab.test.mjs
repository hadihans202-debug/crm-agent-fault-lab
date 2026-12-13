import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { replay, httpTarget, firstFailureRepro, selectScenarios } from '../src/runner.mjs';
import { createFixtureServer } from '../src/server.mjs';
import { createWorkflow, scriptedModel } from '../src/workflow.mjs';
import { renderReport } from '../src/report.mjs';

const suite = JSON.parse(await readFile(new URL('../examples/crm-agent.json', import.meta.url)));
const example = suite.scenarios[0].steps[0].request;
const reference = () => createWorkflow(scriptedModel);

test('CRM agent meets the full 12-scenario contract', async () => {
  const result = await replay(suite, reference);
  assert.equal(result.passed, 12);
  assert.equal(result.results.flatMap(({ steps }) => steps).length, 18);
});

test('regression test detects a duplicate queue assignment on webhook retry', async () => {
  const result = await replay(suite, () => {
    const run = reference();
    return async (delivery) => {
      const result = await run(delivery);
      if (result.body.outcome === 'duplicate') result.body.effects.push({ type: 'assign_queue' });
      return result;
    };
  });
  assert.equal(result.passed, 11);
  assert.equal(result.results.find(({ id }) => id === 'redelivery').pass, false);
  const failed = result.results.find(({ id }) => id === 'redelivery').steps[1];
  assert.equal(failed.checks.find(({ field }) => field === 'effects').pass, false);
  assert.match(renderReport(result), /data-pass="false"/);
});

test('same-contact parallel deliveries serialize before applying the same effect', async () => {
  let calls = 0;
  let release;
  const block = new Promise((resolve) => { release = resolve; });
  const process = createWorkflow(async () => {
    calls++;
    await block;
    return { route: 'sales', confidence: .9 };
  });
  const first = process(example);
  const second = process(example);
  release();
  const result = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(result.map(({ body }) => body.outcome), ['routed', 'duplicate']);
});

test('different contacts execute independently', async () => {
  let release;
  const block = new Promise((resolve) => { release = resolve; });
  const process = createWorkflow(async ({ source }) => {
    if (source === 'blocked') await block;
    return { route: 'sales', confidence: .9 };
  });
  const pending = process({ ...example, body: { ...example.body, source: 'blocked' } });
  try {
    const unrelated = process({ ...example, body: { ...example.body, id: 'another' } });
    assert.equal((await unrelated).body.outcome, 'routed');
  } finally {
    release();
  }
  await pending;
});

test('unexpected model failure leaves the same delivery eligible for another attempt', async () => {
  const process = reference();
  await assert.rejects(process({ ...example, model: [] }), /No scripted model response/);
  assert.equal((await process(example)).body.outcome, 'routed');
});

test('the full contract holds over HTTP with a fresh fixture server', async (context) => {
  const server = createFixtureServer().listen(0, '127.0.0.1');
  context.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/workflow';
  const result = await replay(suite, httpTarget(endpoint, 2000));
  assert.equal(result.passed, 12);

  const badJson = await fetch(endpoint, { method: 'POST', body: '{' });
  assert.equal(badJson.status, 400);
  const largeBody = await fetch(endpoint, { method: 'POST', body: 'x'.repeat(65_537) });
  assert.equal(largeBody.status, 413);
});

test('target errors stay attached to the step and fail the suite', async () => {
  const result = await replay(suite, () => async () => { throw new Error('fixture unavailable'); });
  assert.equal(result.passed, 0);
  assert.equal(result.results[0].steps[0].error, 'fixture unavailable');
});

test('single-scenario replay keeps setup steps and isolates the requested contract', async () => {
  const opened = [];
  const result = await replay(suite, (id) => {
    opened.push(id);
    return reference();
  }, { scenarioId: 'redelivery' });
  assert.equal(result.pass, true);
  assert.deepEqual(opened, ['redelivery']);
  assert.equal(result.results[0].steps.length, 3);
  assert.throws(() => selectScenarios(suite, 'typo'), /Unknown scenario/);
});

test('repro keeps setup through the first failure, reruns, and omits later steps', async () => {
  const buggy = () => {
    const workflow = reference();
    return async (input) => {
      const response = await workflow(input);
      if (response.body.outcome === 'duplicate') response.body.effects = [{ type: 'extra' }];
      return response;
    };
  };
  const failed = await replay(suite, buggy);
  const repro = firstFailureRepro(suite, failed);
  assert.equal(repro.scenarios.length, 1);
  assert.equal(repro.scenarios[0].id, 'redelivery');
  assert.equal(repro.scenarios[0].steps.length, 2);
  const badRun = await replay(repro, buggy);
  assert.deepEqual(badRun.results[0].steps.map(({ pass }) => pass), [true, false]);
  const goodRun = await replay(repro, reference);
  assert.equal(goodRun.pass, true);
  assert.equal(firstFailureRepro(repro, goodRun), undefined);
});

test('CLI writes a reusable failure prefix from a remote workflow response', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'crm-agent-repro-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const referenceWorkflow = reference();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const fixture = await referenceWorkflow(input);
    if (fixture.body.outcome === 'duplicate') fixture.body.effects = [{ type: 'unexpected_assignment' }];
    response.writeHead(fixture.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(fixture.body));
  }).listen(0, '127.0.0.1');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');

  const report = join(directory, 'repro.json');
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../fault-lab.mjs', import.meta.url)),
    '--suite', fileURLToPath(new URL('../examples/crm-agent.json', import.meta.url)),
    '--case', 'redelivery', '--repro', report,
    '--url', 'http://127.0.0.1:' + server.address().port + '/workflow',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });
  const [exit] = await once(child, 'exit');
  assert.equal(exit, 1);
  const fixture = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(fixture.scenarios[0].steps.length, 2);
  assert.equal((await replay(fixture, reference)).pass, true);
});
