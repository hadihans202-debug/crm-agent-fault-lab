import { readFile, writeFile } from 'node:fs/promises';
import { firstFailureRepro, replay } from '../src/runner.mjs';
import { createWorkflow, scriptedModel } from '../src/workflow.mjs';
import { renderReport } from '../src/report.mjs';

const suite = JSON.parse(await readFile(new URL('./crm-agent.json', import.meta.url)));
const result = await replay(suite, () => {
  const workflow = createWorkflow(scriptedModel);
  return async (delivery) => {
    const response = await workflow(delivery);
    if (response.body.outcome === 'duplicate' && delivery.deliveryId === 'evt-g') {
      response.body.effects.push({
        type: 'assign_queue',
        contact: delivery.body.locationId + '/' + delivery.body.id,
        queue: 'sales',
      });
    }
    return response;
  };
});

const output = process.argv[2] ?? 'duplicate-bug.html';
await writeFile(output, renderReport(result));
const fixture = firstFailureRepro(suite, result);
if (process.argv[3] && fixture) await writeFile(process.argv[3], JSON.stringify(fixture, null, 2) + '\n');
const failed = result.results.filter(({ pass }) => !pass);
console.log(failed.map(({ title }) => title).join('\n') || 'No scenarios failed');
console.log('Report: ' + output);
process.exitCode = result.pass ? 0 : 1;
