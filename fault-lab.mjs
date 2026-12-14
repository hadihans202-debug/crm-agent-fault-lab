#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { replay, httpTarget, firstFailureRepro, selectScenarios } from './src/runner.mjs';
import { compareReplayReports, failedScenarios } from './src/compare.mjs';
import { createFixtureServer } from './src/server.mjs';
import { createWorkflow, scriptedModel } from './src/workflow.mjs';
import { renderReport } from './src/report.mjs';

const help = `Usage: node fault-lab.mjs --suite FILE [--url URL] [--baseline-url URL | --baseline-report FILE]
  [--token-env VARIABLE] [--baseline-token-env VARIABLE] [--timeout MS]
  [--case ID | --rerun-failed REPORT] [--list] [--json FILE] [--html FILE] [--repro FILE]
  node fault-lab.mjs --serve [--port PORT]`;

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

function targetFor(url, timeout, tokenEnv) {
  if (!url) {
    if (tokenEnv !== undefined) throw new Error('A token environment variable requires an HTTP endpoint');
    return () => createWorkflow(scriptedModel);
  }
  const bearerToken = tokenEnv === undefined ? undefined : process.env[tokenEnv];
  if (tokenEnv !== undefined && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv) || !bearerToken?.trim())) {
    throw new Error('The requested bearer token environment variable is invalid or unset');
  }
  const send = httpTarget(url, timeout, { bearerToken });
  const run = randomUUID();
  let index = 0;
  return () => send(run + '-' + index++);
}

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, serve: { type: 'boolean' }, port: { type: 'string' },
    url: { type: 'string' }, timeout: { type: 'string' }, suite: { type: 'string' },
    'baseline-url': { type: 'string' }, 'baseline-report': { type: 'string' },
    'token-env': { type: 'string' }, 'baseline-token-env': { type: 'string' },
    json: { type: 'string' }, html: { type: 'string' }, repro: { type: 'string' },
    case: { type: 'string' }, 'rerun-failed': { type: 'string' }, list: { type: 'boolean' },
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
    const previous = values['rerun-failed'];
    if (previous !== undefined && values.case !== undefined) throw new Error('Use either --case or --rerun-failed');
    const fixtures = await readJson(values.suite);
    const suite = previous === undefined ? fixtures : failedScenarios(fixtures, await readJson(previous));
    if (values.list) {
      for (const scenario of selectScenarios(suite, values.case)) console.log(scenario.id + '  ' + scenario.title);
    } else {
      const baselineUrl = values['baseline-url'];
      const baselineFile = values['baseline-report'];
      if (baselineUrl !== undefined && baselineFile !== undefined) {
        throw new Error('Use either --baseline-url or --baseline-report');
      }
      if (values['baseline-token-env'] !== undefined && !baselineUrl) {
        throw new Error('--baseline-token-env requires --baseline-url');
      }
      const options = { scenarioId: values.case };
      const candidateTarget = targetFor(values.url, timeout, values['token-env']);
      const baseline = baselineFile !== undefined ? await readJson(baselineFile) : baselineUrl !== undefined
        ? await replay(suite, targetFor(baselineUrl, timeout, values['baseline-token-env']), options)
        : undefined;
      const result = await replay(suite, candidateTarget, options);
      if (baseline !== undefined) result.comparison = compareReplayReports(baseline, result);
      if (values.json) await writeFile(values.json, JSON.stringify(result, null, 2) + '\n');
      if (values.html) await writeFile(values.html, renderReport(result));
      if (values.repro) {
        const fixture = firstFailureRepro(suite, result);
        if (fixture) {
          await writeFile(values.repro, JSON.stringify(fixture, null, 2) + '\n');
          console.log('Reproduction fixture: ' + values.repro);
        }
      }
      if (result.comparison) {
        for (const scenario of result.comparison.scenarios) {
          for (const change of scenario.changes.filter(({ kind }) => kind !== 'persistent')) {
            console.log(change.kind.toUpperCase() + ' ' + scenario.id + ' / delivery ' + change.step + ' / ' + change.field);
          }
        }
        const totals = Object.entries(result.comparison.counts).map(([kind, count]) => count + ' ' + kind);
        console.log('Baseline comparison: ' + totals.join(' · '));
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
