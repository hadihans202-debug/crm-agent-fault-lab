# CRM Agent Fault Lab

A regression harness for AI workflows triggered by CRM webhooks. Replay a sequence with scripted model failures, then assert the HTTP result, business outcome, model attempt count, and exact actions emitted.

![Screenshot of the sample report](preview.png)

[Replay report](demo.html) · [Duplicate bug report](duplicate-bug.html) · [CRM agent scenarios](examples/crm-agent.json)

## The bug it demonstrates

An automation may return 200 on both the original webhook and a retry while assigning a queue twice. CRM Agent Fault Lab checks the effects of each individual delivery. The sample suite also verifies that an older contact update cannot undo a newer opt-out, a hallucinated destination goes to review, and a model outage can exhaust its retry budget.

The default suite has **12 scenarios and 18 webhook deliveries**. It runs locally with synthetic inputs and scripted model replies.

## Quick start

Requires Node.js 22+. The runner has zero dependencies.

```sh
node --test
node fault-lab.mjs --suite examples/crm-agent.json --html replay.html --json replay.json
```

To exercise the HTTP integration, run these in separate terminals:

```sh
node fault-lab.mjs --serve
```

```sh
node fault-lab.mjs --suite examples/crm-agent.json --url http://127.0.0.1:3737/workflow
```

The runner exits **0** when all scenarios pass, **1** for a failed or unreachable workflow, and **2** for invalid input or configuration.

To see a specific failure, run `node examples/reproduce-duplicate.mjs duplicate-bug.html`. The seeded bug returns the expected HTTP status but emits an extra `assign_queue` effect. The script exits 1 and writes the exact difference to the HTML report.

## Triage a failing scenario

```sh
node fault-lab.mjs --suite examples/crm-agent.json --list
node fault-lab.mjs --suite examples/crm-agent.json --case redelivery
node examples/reproduce-duplicate.mjs duplicate-bug.html repro.json
node fault-lab.mjs --suite repro.json
```

On a failed run, `--repro FILE` writes a standalone fixture for the first failing scenario, from the first delivery through the failing delivery. Keeping the setup events preserves the contact state and delivery history the bug depends on. The seeded example writes the same format. Its exported fixture passes against the repaired reference. If your original target was a staging webhook, pass its URL again when rerunning the fixture.

The repro contains the original request bodies and model frames from those steps. Review it before attaching a fixture from staging to a public issue.

## Connect another workflow

The HTTP adapter sends each step as a POST with a run-scoped `scenario` key, `deliveryId`, the CRM event in `body`, and model frames in `model`. Persist fixture state by scenario for the duration of the run. Process steps in delivery order. Your workflow should return the actual HTTP status and JSON matching this contract:

```json
{
  "outcome": "review",
  "attempts": 2,
  "effects": [
    { "type": "queue_review", "contact": "demo-east/b", "reason": "provider_unavailable" }
  ]
}
```

The synthetic CRM event uses HighLevel’s contact event field names. Delivery ID is fixture metadata. Fault frames are explicit, such as `{"fault":"TIMEOUT"}`. An output frame supplies a structured model reply such as `{"output":{"route":"support","confidence":0.94}}`. The runner checks response fields and effect objects strictly. Extra diagnostic fields at the response root are permitted. [HighLevel ContactCreate event](https://marketplace.gohighlevel.com/docs/webhook/ContactCreate/index.html)

For n8n, use a dedicated staging Webhook and Respond to Webhook node. Feed the scripted frames into the workflow’s classifier boundary and capture call counts and effects from the execution path. Route CRM and review writes to fixture sinks so repeated tests are safe. Point `--url` at the published staging webhook. [n8n Webhook](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/) · [n8n response node](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/)

## Reference implementation

`src/workflow.mjs` provides an in-memory CRM routing workflow you can run without credentials. It validates the input, checks delivery identity and event order per location and contact, applies opt-out before inference, and makes up to two provider attempts. Low-confidence and invalid replies go to review. Duplicate or stale events produce zero calls and zero outward effects. The HTTP example uses loopback and keeps test state in process. For a persistent deployment, move version state and effect recording into the same durable transaction or use an outbox.

The suite tests workflow behavior. The fixture model simulates provider outcomes, so the results measure fallback and validation logic. Use a separate suite against sampled live outputs when measuring model quality.

`test/` runs the fixtures through the in-process and HTTP targets, checks concurrent deliveries, and deliberately introduces a duplicate side effect to verify the harness catches it.

Portfolio project by Abdul Hadi, based on common AI and CRM integration failures and built with synthetic events.
