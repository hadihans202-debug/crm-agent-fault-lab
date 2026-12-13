import { isDeepStrictEqual } from 'node:util';

export function validateSuite(suite) {
  if (!Array.isArray(suite?.scenarios) || !suite.scenarios.length) throw new Error('Supply a nonempty scenarios array');
  const ids = new Set();
  for (const scenario of suite.scenarios) {
    if (typeof scenario?.id !== 'string' || !scenario.id.trim() || ids.has(scenario.id) ||
        typeof scenario.title !== 'string' || !scenario.title.trim() ||
        !Array.isArray(scenario.steps) || !scenario.steps.length) throw new Error('Invalid or duplicate scenario');
    ids.add(scenario.id);
    for (const step of scenario.steps) {
      if (typeof step?.label !== 'string' || !step.request || typeof step.request !== 'object' ||
          !Array.isArray(step.request.model) || !Number.isInteger(step.expected?.status) ||
          typeof step.expected?.body?.outcome !== 'string' ||
          !Array.isArray(step.expected?.body?.effects) ||
          !Number.isInteger(step.expected?.body?.attempts) || step.expected.body.attempts < 0) {
        throw new Error(scenario.id + ': invalid step or expected response');
      }
    }
  }
}

export function selectScenarios(suite, scenarioId) {
  validateSuite(suite);
  if (scenarioId === undefined) return suite.scenarios;
  const scenario = suite.scenarios.find(({ id }) => id === scenarioId);
  if (!scenario) throw new Error('Unknown scenario ' + scenarioId);
  return [scenario];
}

export function firstFailureRepro(suite, result) {
  const failed = result.results.find((scenario) => !scenario.pass);
  if (!failed) return undefined;
  const scenario = suite.scenarios.find(({ id }) => id === failed.id);
  const firstFailure = failed.steps.findIndex((step) => !step.pass);
  if (!scenario || firstFailure < 0 || firstFailure >= scenario.steps.length) {
    throw new Error('Replay results do not match the fixture suite');
  }
  return { scenarios: [{ ...scenario, steps: scenario.steps.slice(0, firstFailure + 1) }] };
}

export async function replay(suite, target, { scenarioId } = {}) {
  const results = [];
  for (const scenario of selectScenarios(suite, scenarioId)) {
    const send = await target(scenario.id);
    const steps = [];
    for (const step of scenario.steps) {
      let observed;
      let error;
      try {
        observed = await send(step.request);
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
      }
      const checks = ['status', 'outcome', 'attempts', 'effects'].map((field) => {
        const expected = field === 'status' ? step.expected.status : step.expected.body[field];
        const actual = field === 'status' ? observed?.status : observed?.body?.[field];
        return { field, expected, actual, pass: isDeepStrictEqual(actual, expected) };
      });
      steps.push({
        label: step.label, pass: !error && checks.every((check) => check.pass), checks,
        ...(error ? { error } : {}),
        faults: step.request.model.map((frame) => frame?.fault ?? 'response'),
      });
    }
    results.push({ id: scenario.id, title: scenario.title, pass: steps.every((step) => step.pass), steps });
  }
  const passed = results.filter((scenario) => scenario.pass).length;
  return { pass: passed === results.length, passed, results };
}

export function httpTarget(endpoint, timeoutMs) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) endpoint with no embedded credentials');
  }
  return (scenario) => async (event) => {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...event, scenario }),
    });
    try {
      return { status: response.status, body: await response.json() };
    } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      throw new Error('HTTP ' + response.status + ' returned invalid JSON');
    }
  };
}
