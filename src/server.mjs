import { createServer } from 'node:http';
import { createWorkflow, scriptedModel } from './workflow.mjs';

const maxBody = 64 * 1024;

export function createFixtureServer({ transform = (result) => result } = {}) {
  const scenarios = new Map();
  return createServer(async (request, response) => {
    const reply = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.url !== '/workflow') return reply(404, { error: 'Unknown endpoint' });
    if (request.method !== 'POST') return reply(405, { error: 'Use POST' });

    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBody) {
          response.setHeader('connection', 'close');
          return reply(413, { error: 'Request exceeds 64 KiB' });
        }
        chunks.push(chunk);
      }
    } catch {
      if (!response.destroyed) reply(400, { error: 'Request interrupted' });
      return;
    }

    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, { error: 'Invalid JSON' });
    }
    if (typeof input?.scenario !== 'string' || !/^[A-Za-z0-9_-]{1,140}$/.test(input.scenario)) {
      return reply(422, { error: 'Invalid scenario name' });
    }
    if (!scenarios.has(input.scenario)) {
      if (scenarios.size >= 1000) return reply(429, { error: 'Restart fixture server to clear scenario state' });
      scenarios.set(input.scenario, createWorkflow(scriptedModel));
    }
    try {
      const result = await scenarios.get(input.scenario)(input);
      const observed = await transform(result, input);
      return reply(observed.status, observed.body);
    } catch {
      return reply(500, { error: 'Workflow execution failed' });
    }
  });
}
