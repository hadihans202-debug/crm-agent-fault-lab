import { isDeepStrictEqual } from 'node:util';
import { fingerprint, validateSuite } from './runner.mjs';

const fields = ['status', 'outcome', 'attempts', 'effects'];

function indexReport(report, label) {
  if (!Array.isArray(report?.results) || !report.results.length) {
    throw new Error(label + ' must be a Fault Lab JSON report with at least one scenario');
  }
  const scenarios = new Map();
  for (const scenario of report.results) {
    if (typeof scenario?.id !== 'string' || scenarios.has(scenario.id) ||
        typeof scenario.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(scenario.fingerprint) ||
        !Array.isArray(scenario.steps) || !scenario.steps.length) {
      throw new Error(label + ' has an invalid scenario or missing fixture digest. Regenerate the JSON report.');
    }
    scenarios.set(scenario.id, scenario);
  }
  return scenarios;
}

function validateStep(step, id) {
  if (typeof step?.label !== 'string' || !Array.isArray(step.checks) || step.checks.length !== fields.length ||
      step.checks.some((check, index) => check?.field !== fields[index] || typeof check.pass !== 'boolean' ||
        !Object.hasOwn(check, 'expected') || check.pass !== isDeepStrictEqual(check.actual, check.expected)) ||
      (step.error !== undefined && (typeof step.error !== 'string' || !step.error.trim()))) {
    throw new Error('Invalid replay evidence for ' + id);
  }
}

// Select whole fixtures so retries see the original state and later deliveries
// can expose follow-on failures. Never replay request data from a report.
export function failedScenarios(suite, report) {
  validateSuite(suite);
  const recorded = indexReport(report, 'Previous run');
  const fixtures = new Map(suite.scenarios.map((scenario) => [scenario.id, scenario]));
  const failed = new Set();
  for (const [id, result] of recorded) {
    const fixture = fixtures.get(id);
    if (!fixture || fingerprint(fixture) !== result.fingerprint || fixture.steps.length !== result.steps.length) {
      throw new Error('Missing or changed fixture for ' + id + '. Replay the suite to refresh the report.');
    }
    for (const [index, step] of result.steps.entries()) {
      const location = id + ', delivery ' + (index + 1);
      validateStep(step, location);
      const { label, expected } = fixture.steps[index];
      if (label !== step.label || step.checks.some((check) => !isDeepStrictEqual(check.expected,
        check.field === 'status' ? expected.status : expected.body[check.field]))) {
        throw new Error('Contract mismatch for ' + location);
      }
      const pass = !step.error && step.checks.every((check) => check.pass);
      if (pass !== step.pass) throw new Error('Inconsistent delivery verdict for ' + location);
      if (!pass) failed.add(id);
    }
    if (result.pass !== !failed.has(id)) throw new Error('Inconsistent scenario verdict for ' + id);
  }
  if (report.passed !== recorded.size - failed.size || report.pass !== (failed.size === 0)) {
    throw new Error('Inconsistent previous run totals');
  }
  if (!failed.size) throw new Error('No failed scenarios in the previous run');
  return { scenarios: suite.scenarios.filter(({ id }) => failed.has(id)) };
}

export function compareReplayReports(baseline, candidate) {
  const before = indexReport(baseline, 'Baseline');
  const after = indexReport(candidate, 'Candidate');
  const counts = { regressed: 0, fixed: 0, persistent: 0, changed: 0, unverified: 0 };
  const scenarios = [];

  for (const [id, current] of after) {
    const previous = before.get(id);
    if (!previous) throw new Error('Baseline has no evidence for scenario ' + id);
    if (previous.fingerprint !== current.fingerprint || previous.steps.length !== current.steps.length) {
      throw new Error('Fixture changed for ' + id + '. Replay the baseline using this suite.');
    }
    const changes = [];
    for (const [index, candidateStep] of current.steps.entries()) {
      const baselineStep = previous.steps[index];
      const location = id + ', delivery ' + (index + 1);
      validateStep(baselineStep, location);
      validateStep(candidateStep, location);
      if (baselineStep.label !== candidateStep.label) throw new Error('Delivery labels differ for ' + location);

      function add(kind, field, expected, baselineActual, candidateActual) {
        counts[kind]++;
        changes.push({
          step: index + 1, label: candidateStep.label, kind, field,
          expected, baseline: baselineActual, candidate: candidateActual,
        });
      }

      const oldError = baselineStep.error;
      const newError = candidateStep.error;
      if (oldError || newError) {
        const kind = !oldError ? 'regressed' : !newError ? 'fixed' : oldError === newError ? 'persistent' : 'changed';
        add(kind, 'transport', 'Response available', oldError ?? 'Response available', newError ?? 'Response available');
      }
      for (const [checkIndex, observed] of candidateStep.checks.entries()) {
        const prior = baselineStep.checks[checkIndex];
        if (!isDeepStrictEqual(prior.expected, observed.expected)) {
          throw new Error('Contract expectations differ for ' + location + ' (' + observed.field + ')');
        }
        // A missing response says nothing about the target's business behavior.
        if (newError || (observed.pass && (prior.pass || oldError))) continue;
        const kind = oldError ? 'unverified' : prior.pass ? 'regressed' : observed.pass ? 'fixed'
          : isDeepStrictEqual(prior.actual, observed.actual) ? 'persistent' : 'changed';
        add(kind, observed.field, observed.expected, prior.actual, observed.actual);
      }
    }
    scenarios.push({ id, title: current.title, changes });
  }
  return { counts, scenarios };
}
