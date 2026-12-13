#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { replay, httpTarget, firstFailureRepro, selectScenarios } from './src/runner.mjs';
import { createFixtureServer } from './src/server.mjs';
import { createWorkflow, scriptedModel } from './src/workflow.mjs';
import { renderReport } from './src/report.mjs';

const help = 'Usage: node fault-lab.mjs --suite FILE [--url URL] [--timeout MS] [--case ID | --list] [--json FILE] [--html FILE] [--repro FILE] | --serve [--port PORT]';

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, serve: { type: 'boolean' }, port: { type: 'string' },
    url: { type: 'string' }, timeout: { type: 'string' }, suite: { type: 'string' },
    json: { type: 'string' }, html: { type: 'string' }, repro: { type: 'string' },
    case: { type: 'string' }, list: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(help);
  } else if (values.serve) {
    const port = Number(values.port ?? 3737);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
    const server = createFixtureServer();
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    console.log('Fixture workflow listening on http://127.0.0.1:' + server.address().port + '/workflow');
  } else {
    if (!values.suite) throw new Error(help);
    const timeout = Number(values.timeout ?? 3000);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000) throw new Error('Invalid timeout');
    const suite = JSON.parse(await readFile(values.suite, 'utf8'));
    if (values.list) {
      for (const scenario of selectScenarios(suite, values.case)) console.log(scenario.id + '  ' + scenario.title);
    } else {
      const run = randomUUID();
      const send = values.url && httpTarget(values.url, timeout);
      let index = 0;
      const target = send ? () => send(run + '-' + index++) : () => createWorkflow(scriptedModel);
      const result = await replay(suite, target, { scenarioId: values.case });
      if (values.json) await writeFile(values.json, JSON.stringify(result, null, 2) + '\n');
      if (values.html) await writeFile(values.html, renderReport(result));
      if (values.repro) {
        const fixture = firstFailureRepro(suite, result);
        if (fixture) {
          await writeFile(values.repro, JSON.stringify(fixture, null, 2) + '\n');
          console.log('Reproduction fixture: ' + values.repro);
        }
      }
      for (const scenario of result.results) {
        console.log((scenario.pass ? 'PASS ' : 'FAIL ') + scenario.title);
        for (const step of scenario.steps.filter((item) => !item.pass)) {
          const differences = step.checks.filter((check) => !check.pass).map((check) => check.field);
          console.log('  ' + step.label + ': ' + (step.error ?? differences.join(', ')));
        }
      }
      console.log(result.passed + '/' + result.results.length + ' scenarios passed');
      process.exitCode = result.pass ? 0 : 1;
    }
  }
} catch (error) {
  console.error('CRM Agent Fault Lab: ' + error.message);
  process.exitCode = 2;
}
