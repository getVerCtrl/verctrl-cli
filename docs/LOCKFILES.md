# Lockfiles

For apps that use AI themselves: `agent.lock` says exactly what the app's AI is made of, and `world.lock` what it is tested
against. A project that only records its history has neither.

`agent.lock` and `world.lock` are YAML, written by the CLI, never by hand. JSON Schemas:
`oss/core/schemas/agent-lock.schema.json`, `world-lock.schema.json` (also `config.schema.json`,
`rules.schema.json`).

## Hashing

A lockfile's identity is the sha256 of its **canonical form**: keys sorted at every level, undefined
values dropped, block YAML, no comments, LF line endings (`canonicalYaml` in `oss/core`). Comments in the
file (the header line) are not part of the hash. Text components (prompts, policies, knowledge) are
hashed after normalising line endings and trailing whitespace. Full hashes (`sha256:<64 hex>`) in files;
the first 5 hex characters in UIs (`agent@4f1c9`). Any component change changes the hash; re-committing
unchanged inputs gives the same hash on every machine and every day (`pinned_at` carries over while the
model is unchanged).

## agent.lock v1

```yaml
version: 1
agent: shop-assistant
model: { provider: anthropic, name: <model id>, pinned_at: 2026-08-12, params: { temperature: 0.2 } }
prompt:
  system: sha256:…        # hash of all prompt files, in order
  version: v14            # incremented whenever the prompt hash changes
  files: [{ path: prompts/system.md, hash: sha256:… }]
tools: [{ name: get_order, version: "1.0", schema: sha256:… }]   # sorted by name
knowledge: [{ id: catalogue, documents: 1240, snapshot: sha256:… }]
context: { policies: [{ name: returns, hash: sha256:… }] }
config: { top_k: 8 }
deps: { lockfile: sha256:… }      # or null
evals: { rules: 12, hash: sha256:… }  # or null with no rules
code: [{ path: src/agent.ts, hash: sha256:…, models: [<model id>] }]   # only with components.code or model.from
```

- `provider`: `anthropic`, `openai`, `google`, `openai-compatible`, or `fixture` (simulated demo models).
- `name`: the resolved model id. When it comes from an env var that is not set, the recorded one stays; with none
  recorded it is written as `$AGENT_MODEL` and `commit` warns.
- `code`: the source files that choose a model, and every model each one names (since 0.1.6). A lock without it
  hashes as before.
- Tool `version`: the tool file's own `version` field, else carried from the previous lock, else `1.0`.
  `schema` is the hash of `{ name, description, input_schema }`.
- `knowledge.documents`: files, or items when a file is a JSON array (or an object holding one).

## world.lock v1

```yaml
version: 1
world: w-118          # w-N, incremented when the world changes
agent: shop-assistant
parent: w-117
scenarios: { count: 4812, from_incidents: 1204, index: sha256:… }
tool_twins:
  - { name: get_order, kind: replay, schema: sha256:… }
  - { name: start_return, kind: custom, source: sha256:… }
  - { name: refund, kind: stateful, model: sha256:… }      # cloud world builder
counterparty: { kind: simulated, prompt: sha256:…, model: <provider/model> }
verifiers: { count: 31, index: sha256:… }
calibration: { calibrated_at: null, error: null, window_weeks: null, method: null }
```

`world build` keeps the same world id when nothing changed. The scenario index is the hash of every
scenario's id and content hash, so a change in how scenarios are built (for example the language a
conversation is detected in) changes the world, as it should. Calibration is written by the cloud.

## Local layout

```
agent.lock, world.lock          committed
.verctrl/history/               gitignored: the recorded prompts and changes, never uploaded
.verctrl/config.yaml            committed, human-edited
.verctrl/rules.yaml             committed
.verctrl/twins/                 committed
.verctrl/scenarios/             gitignored: redacted traces, scenarios, incidents, the local token map
  scenarios.jsonl               committed with scenarios.commit: true (`verctrl ci` turns it on)
.verctrl/blobs/                 gitignored: content-addressed files of every snapshot + snapshots.jsonl
.verctrl/cache/                 gitignored: model-call cache (llm/) and episode cache (episodes/)
.verctrl/runs/<run-id>/         gitignored: report.json, report.html, episodes.jsonl, calls.jsonl
```
