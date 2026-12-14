import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createFixtureServer } from '../src/server.mjs';

const baseline = createFixtureServer({ transform(result, input) {
  if (result.body.outcome === 'review' && result.body.effects[0]?.reason === 'low_confidence') {
    return { status: 200, body: { outcome: 'routed', attempts: result.body.attempts, effects: [
      { type: 'assign_queue', contact: input.body.locationId + '/' + input.body.id, queue: 'sales' },
    ] } };
  }
  return result;
} });
const candidate = createFixtureServer({ transform(result, input) {
  if (result.body.outcome === 'duplicate' && input.deliveryId === 'evt-g') {
    result.body.effects.push({
      type: 'assign_queue', contact: input.body.locationId + '/' + input.body.id, queue: 'sales',
    });
  }
  return result;
} });

const servers = [baseline, candidate];
const endpoint = (server) => 'http://127.0.0.1:' + server.address().port + '/workflow';
const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const [html = 'comparison.html', json, repro] = process.argv.slice(2);

try {
  await Promise.all(servers.map((server) => once(server.listen(0, '127.0.0.1'), 'listening')));
  const child = spawn(process.execPath, [
    path('../fault-lab.mjs'), '--suite', path('./crm-agent.json'),
    '--baseline-url', endpoint(baseline), '--url', endpoint(candidate), '--html', html,
    ...(json ? ['--json', json] : []), ...(repro ? ['--repro', repro] : []),
  ], { stdio: 'inherit' });
  const [status] = await once(child, 'exit');
  process.exitCode = status ?? 2;
} finally {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
}
