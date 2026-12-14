# CRM Agent Fault Lab

A release check for AI workflows triggered by CRM webhooks. Replay the same delivery sequence against the current and proposed workflow. Find out which HTTP statuses, model attempts, routing decisions, and CRM writes changed before updating the trigger.

## Quick start

From the repository root, run these commands with Node.js 22 or newer. The local demo needs no dependencies or credentials.

```sh
node --test
node fault-lab.mjs --suite examples/crm-agent.json --html replay.html --json replay.json
```

Expect **12/12 scenarios passed**. Open `replay.html` locally and expand a scenario to inspect its expected and actual results.

### Try the HTTP adapter

Start the fixture server in one terminal and run the second command in another.

```sh
node fault-lab.mjs --serve
```

```sh
node fault-lab.mjs --suite examples/crm-agent.json --url http://127.0.0.1:3737/workflow
```

The runner exits **0** when all scenarios pass, **1** for a failed or unreachable workflow, and **2** for invalid input or configuration.

To see a specific failure, run `node examples/reproduce-duplicate.mjs duplicate-bug.html`. The seeded bug returns the expected HTTP status but emits an extra `assign_queue` effect. The script exits 1 and writes the exact difference to the HTML report.

![Screenshot of the sample report](preview.png)

[Baseline comparison](comparison.html) · [Replay report](demo.html) · [Duplicate bug report](duplicate-bug.html) · [CRM agent scenarios](examples/crm-agent.json)

## The bug it demonstrates

An automation may return 200 on both the original webhook and a retry while assigning a queue twice. CRM Agent Fault Lab checks the effects of each individual delivery. The sample suite also verifies that an older contact update cannot undo a newer opt-out, a hallucinated destination goes to review, and a model outage can exhaust its retry budget.

The default suite has **12 scenarios and 18 webhook deliveries**. It runs locally with synthetic inputs and scripted model replies.

## Compare a staging release

Use a staging copy of each workflow with a separate fixture sink for actions that would normally update a CRM or message a customer.

```sh
node fault-lab.mjs --suite examples/crm-agent.json \
  --baseline-url "$CURRENT_WEBHOOK" --baseline-token-env CURRENT_QA_TOKEN \
  --url "$PROPOSED_WEBHOOK" --token-env PROPOSED_QA_TOKEN \
  --html comparison.html --json comparison.json --repro first-regression.json
```

`--baseline-url` runs first. Each target gets an independent scenario namespace, and deliveries within a scenario stay in order. The bearer flags are optional and accept environment variable names. Remote bearer credentials require HTTPS. For a version that’s offline, generate a JSON run while it’s available, then pass `--baseline-report baseline.json` instead of `--baseline-url`. The report contains a fixture digest for each scenario. A changed payload, delivery order, model script, or expected value requires a refreshed baseline. You can filter the candidate with `--case ID` while using a full baseline report.

The comparison tracks a new failure at the field level, even when that delivery already failed for another reason. If an old request failed in transit, a new response can confirm recovery but cannot establish whether a failing business assertion is new. The report marks that field as lacking baseline evidence. Any failed candidate contract still exits 1. A baseline mismatch or invalid snapshot exits 2.

Run the same workflow locally with two loopback staging endpoints:

```sh
node examples/compare-staging.mjs comparison.html comparison.json first-regression.json
```

The candidate fixes low-confidence routing to a live queue. It also returns the right HTTP status while accidentally assigning a queue twice on redelivery. The example exits 1 and keeps both findings in the report. The reproduction contains the initial assignment and exact retry, so the target reaches the failing state on a fresh run.

## Rerun every failed scenario

Use the `comparison.json` from the local comparison above to check the repair against the built-in workflow.

```sh
node fault-lab.mjs --suite examples/crm-agent.json --rerun-failed comparison.json --list
node fault-lab.mjs --suite examples/crm-agent.json --rerun-failed comparison.json --baseline-report comparison.json --html repaired.html
```

The preview lists only `redelivery`. The rerun executes all three deliveries and reports `FIXED redelivery / delivery 2 / effects` and **1/1 scenarios passed**. For staging, add the same `--url` and optional `--token-env` used for the candidate.

`--rerun-failed` accepts a full or filtered Fault Lab JSON report. It selects all previously failed scenarios, including transport failures, and replays the complete original fixtures in suite order. With `--baseline-report` you also see which fields recovered. Use `--case` separately. An all-passing report, inconsistent evidence or a changed recorded fixture exits 2 before replay. Run the full suite before release to cover scenarios outside this selection.

## Triage a failing scenario

```sh
node fault-lab.mjs --suite examples/crm-agent.json --list
node fault-lab.mjs --suite examples/crm-agent.json --case redelivery
node examples/reproduce-duplicate.mjs duplicate-bug.html repro.json
node fault-lab.mjs --suite repro.json
```

On a failed run, `--repro FILE` writes a standalone fixture from the first delivery through the failure. A baseline comparison prioritizes the first newly failing field, then falls back to the first candidate failure. Keeping the setup events preserves the contact state and delivery history the bug depends on. The seeded example writes the same format. Its exported fixture passes against the repaired reference. If your original target was a staging webhook, pass its URL again when rerunning the fixture.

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

`test/` runs the fixtures through the in-process and HTTP targets, checks concurrent deliveries, and verifies that a live staging comparison distinguishes a new side effect from a fix. Additional tests cover snapshot compatibility, unavailable baselines, and delivery replay from exported evidence.
