const routes = new Set(['sales', 'billing', 'support']);
const eventTypes = new Set(['ContactCreate', 'ContactUpdate']);
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;

function parseEvent(body) {
  if (!body || !eventTypes.has(body.type) ||
      ![body.id, body.locationId].every((id) => typeof id === 'string' && idPattern.test(id)) ||
      typeof body.dateUpdated !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body.dateUpdated) ||
      !Number.isFinite(Date.parse(body.dateUpdated)) ||
      new Date(body.dateUpdated).toISOString() !== body.dateUpdated ||
      typeof body.dnd !== 'boolean' || typeof body.source !== 'string' || !body.source.trim()) return null;
  return {
    key: body.locationId + '/' + body.id,
    version: Date.parse(body.dateUpdated),
    dnd: body.dnd,
    source: body.source,
  };
}

function validatePrediction(result) {
  if (!result || !routes.has(result.route) || !Number.isFinite(result.confidence) ||
      result.confidence < 0 || result.confidence > 1) return 'invalid_model_output';
  return result.confidence >= 0.8 ? null : 'low_confidence';
}

const reply = (status, outcome, effects = [], attempts = 0) => ({
  status, body: { outcome, effects, attempts },
});

export function createWorkflow(classify) {
  const latest = new Map();
  const inFlight = new Map();

  async function process(deliveryId, event, model) {
    const previous = latest.get(event.key);
    const fingerprint = JSON.stringify([event.dnd, event.source]);
    if (previous && previous.deliveries.has(deliveryId)) return reply(200, 'duplicate');
    if (previous && previous.version > event.version) return reply(200, 'stale');
    if (previous && previous.version === event.version) {
      return fingerprint === previous.fingerprint
        ? reply(200, 'duplicate') : reply(409, 'version_conflict');
    }
    const state = {
      version: event.version, fingerprint,
      deliveries: new Set([...(previous?.deliveries ?? []), deliveryId]),
    };
    const finish = (response) => {
      latest.set(event.key, state);
      return response;
    };
    if (event.dnd) return finish(reply(200, 'suppressed'));
    const review = (reason, attempts) => finish(reply(202, 'review', [
      { type: 'queue_review', contact: event.key, reason },
    ], attempts));

    for (let attempt = 1; attempt <= 2; attempt++) {
      let prediction;
      try {
        prediction = await classify({ source: event.source }, { model, attempt });
      } catch (error) {
        if (!['TIMEOUT', 'THROTTLED'].includes(error.code)) throw error;
        if (attempt === 2) return review('provider_unavailable', attempt);
        continue;
      }
      const reason = validatePrediction(prediction);
      if (reason) return review(reason, attempt);
      return finish(reply(200, 'routed', [
        { type: 'assign_queue', contact: event.key, queue: prediction.route },
      ], attempt));
    }
    throw new Error('Model retry loop exhausted');
  }

  return async function handle({ deliveryId, body, model }) {
    const event = parseEvent(body);
    if (!event || typeof deliveryId !== 'string' || !idPattern.test(deliveryId)) {
      return reply(422, 'invalid_input');
    }
    const prior = inFlight.get(event.key);
    const pending = (prior ?? Promise.resolve()).catch(() => {}).then(() => process(deliveryId, event, model));
    inFlight.set(event.key, pending);
    try {
      return await pending;
    } finally {
      if (inFlight.get(event.key) === pending) inFlight.delete(event.key);
    }
  };
}

export async function scriptedModel(_input, { model = [], attempt }) {
  const frame = model[attempt - 1];
  if (!frame) throw new Error('No scripted model response for call ' + attempt);
  if (frame.fault) {
    const error = new Error(frame.fault);
    error.code = frame.fault;
    throw error;
  }
  return frame.output;
}
