# verctrl CLI

`npx verctrl <command>`. Every command takes `--json` (machine output on stdout), `--no-color` and
`-C <dir>`. Colour: blue for better, orange for worse.

**Exit codes:** `0` pass, `1` blocked or regression, `2` usage error, `3` infrastructure error (budget
reached and results partial, too many scenarios errored or unverified, a provider down).

Nothing is sent to verCtrl unless you are logged in and pass `--push`, or `VERCTRL_TOKEN` is set with
`--ci --push`. No telemetry.

## Commands

| Command | What it does |
|---|---|
| `init [--force] [--name]` | Detects every model your code names (TypeScript, JavaScript, Python), prompts (`*.prompt.md`, `prompts/`, `system.md`, or in code), tool schemas (Anthropic or OpenAI JSON under `tools/`, or a plain list in code), MCP configs, knowledge folders, policies and the dependency lockfile. Writes `.verctrl/config.yaml` with a `TODO` for anything it could not find, adds the local-state folders to `.gitignore`, and writes `agent.lock`. Succeeds on any repo. |
| `commit [-m msg]` | Re-reads the components, writes `agent.lock` and stores every file in the local blob store. With `-m` inside git, also makes a git commit of the lockfiles, config, component files and the files `init` and `ci` wrote, and of nothing else you have staged. |
| `status` | What changed since the last snapshot, in plain words: the model, prompt, tools, knowledge, policies, rules, and any tracked source file. |
| `log [--models] [-n N]` | Every version of your app, from the git history of `agent.lock` and the snapshots on this machine: its model, what changed, who changed it (co-authors included), and its last rehearsal here. `--models` shows only the versions that changed a model. |
| `branch <name>` | `git checkout -b <name>`. |
| `diff <a>...<b>` / `diff <a> [b]` | Structural diff of two snapshots (git refs or snapshot hashes, 5+ characters), the change types, and the world diff when both have a `world.lock`. `b` defaults to the working tree. |
| `explain <ref>` | Plain-English description of a snapshot, or of the world (`explain w-3`). |
| `checkout <ref> [--force]` | Restores a snapshot's files, config, rules and `agent.lock`, and removes component files the snapshot does not have. Refuses when a file it would change is in no snapshot or commit; `--force` overwrites it. |
| `rollback [--force]` | Checks out the snapshot before the current one. |
| `traces import <path> [--format otel\|langfuse\|langsmith\|chat]` | Imports a file or directory. `chat` includes chats as the model APIs take them (`{"messages": [...]}`, tool calls included). Redaction runs before anything is stored; the token map stays in `.verctrl/scenarios/tokens.jsonl` on your machine. A chat id that holds a phone number or email becomes a salted hash. Exits 2 when nothing could be imported. |
| `world build` | Builds scenarios from the imported traces (plus incidents) and writes `world.lock`. |
| `world build --made-up <n> [--about "<text>"] [--budget <usd>]` | For an agent with no traces yet: writes `n` made-up customers from your rules, most of them written to test one rule each. Uses your model key. |
| `world status` | Scenario counts by intent and language, twin kinds, calibration. |
| `rules list` | Lists rules with kind, severity and class. |
| `rules add "<text>"` | Compiles a plain-English rule: a deterministic template when one fits, otherwise a judge with generated examples (`--confirm` to confirm them). Several quoted sentences add several rules. `--library <domain>` (`support`, `commerce`, `booking`, `leads`, `writing`, `documents`, `health`, `education`, `travel`, `internal` or `all`) adds starter rules. |
| `rules test <id> [-n 50]` | Scores one rule over real recorded conversations, so you can read its failures (real problems or false positives) before relying on it. |
| `eval` | Rehearses the working tree against the baseline in the pinned world. See below. |
| `compare <models...>` | Rehearses your app as it is now on other models, one after the other, and prints one line for each: same, better, worse, price. Nothing in your code changes. Takes `--episodes`, `--seed`, `--noise`, `--budget` (for each model), `--concurrency` and `--dry-run`. |
| `ci github` / `ci gitlab` | Writes the merge check, turns on `scenarios.commit`, and lets git see `.verctrl/scenarios/scenarios.jsonl` (the masked situations) and nothing else in that folder. |
| `show [run] [--worse]` | A run's report; `--worse` prints every worse episode before and after. |
| `incident add <id>` | Keeps a failure as a permanent test: the situation id (`s-…`) that reports show, or an episode id. Run `world build` after. |
| `login`, `logout`, `whoami` | Cloud: device-flow login; the token is kept in the OS keychain, else `~/.config/verctrl/credentials.json` (0600). `VERCTRL_TOKEN` (a project API key) wins in CI. |
| `push [run] [--world] [--share] [--project]` | Cloud: uploads a run (and the two snapshots; with `--world` also world.lock, rules and the masked scenarios) for a hosted report. In GitHub Actions or GitLab CI it sends the commit and pull or merge request, so Team posts the checks. |
| `rules pull` | Cloud (Team): writes the rules an admin approved to `.verctrl/rules.yaml`. |
| `suite pull` | Cloud (Team): pulls the team's shared incidents; then `world build`. |
| `incident add <id> --share` | Also adds the incident to the team's shared suite. |
| `forecast [a...b]` | Cloud: the break forecast for a diff (default: the last commit against the working tree). Only change types leave your machine. `eval --forecast` also runs the riskiest scenarios first and puts the forecast in the report. |

## eval

```
verctrl eval [--baseline <ref|hash>] [--episodes N] [--seed S] [--noise full|sample|off]
             [--gate no-regressions|no-required-failures|report-only] [--budget USD]
             [--model <provider/name>]
             [--concurrency N] [--dry-run] [--ci] [--push]
```

- **Baseline:** the `agent.lock` at the merge base with the target branch: the one your CI names
  (`GITHUB_BASE_REF`, `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`, `VERCTRL_DEFAULT_BRANCH`, `CI_DEFAULT_BRANCH`),
  else `origin/HEAD`, `main` or `master`. When none is found, or the clone is too shallow, it exits 2 and
  asks for `--baseline`. Outside git, the last snapshot. **Candidate:** the working tree.
- **Model:** when the model comes from an environment variable, the old version runs on the one its `agent.lock`
  recorded, not on what is set today. With `--ci` the new version does too, so commit with `verctrl commit` after a
  switch. When the models in the code are newer than `agent.lock`, the default written there is used and the report
  says so. `--model` tries another model in place of yours; without `--baseline`, it is compared with your working
  copy on its own model.
- **Runs:** baseline twice (B1, B2), candidate once (C1), and the candidate again (C2) when C1 differs
  from the baseline on any rule. Baseline episodes are cached by everything that shapes them (snapshot,
  scenario, twins, simulator models, run settings, seed and run), so they are paid for once; with the `http`
  runtime the new version is never cached, because its code is not in `agent.lock`. Every model call is cached by content hash: rerunning
  unchanged inputs costs nothing.
- **Noise:** `full` runs B2 everywhere; `sample` on 20 percent of scenarios (at least 50); `off` says so
  in the report. A rule whose baseline disagrees with itself on more than `noise_max` (10 percent) of
  scenarios is marked unreliable and cannot block.
- **Low confidence:** a failure is shown but never blocks on its own when the way to it went through a generated tool
  result in every run, or when a judge was under 0.5 sure. A judge's failure is
  judged again without anything made up: a forbidden refund broke the rule at the call, whatever came back. With made-up customers every tool result is
  generated and both versions get the same ones, so there a failure on both runs of the new version and
  neither run of the old one does block.
- **Budget:** stops cleanly at `budget_usd` and reports partial results, exit 3. A model that
  is too new for the price list is counted at the highest known price of its line, else of its provider, and the
  run says so. Another company's model at a well-known service counts as $3 in and $15 out
  per million tokens. At an address of your own nothing comparable is known, so it cannot be counted: the run
  warns and the report says so, and with `--ci --budget <usd>` it exits 2 until `VERCTRL_PRICES` has its price. A
  model on localhost is free.
- **Errors:** if more than 5 percent of scenarios error (a provider down, missing credentials) or are
  unverified (a tool call nothing could answer), exit 3: such a run never passes the gate.
- **Missing judge or simulator credentials:** the run continues without them and the report lists the
  limitation (judge rules not applicable; conversations end where the agent leaves the recorded path).
- **verCtrl's own models:** without `eval.judge` and `eval.counterparty`, a default model of the app's provider judges
  and plays the customer; for `openai-compatible` apps, the app's own model at its own address. `VERCTRL_JUDGE_MODEL`
  and `VERCTRL_SIM_MODEL` override. Their output limit leaves 8,000 tokens to think.
- **Model APIs:** the Messages API for `anthropic`, `generateContent` for `google`, the Responses API for `openai` (`store: false`), and Chat Completions
  for every other service. A setting a model refuses by name (temperature, the token limit's name) is left out or
  renamed and the call made again. An answer cut off before it began is an error, never a silent reply.
- **Model addresses:** a model address (`base_url`) that is neither this machine nor a well-known service is refused
  until you allow its host in your shell, `VERCTRL_ALLOW_HOST=models.example.com`: a project's files must not be able
  to send your chats and your key elsewhere. A `.env` file cannot allow one.
- **Network:** default-deny for the whole run except the model providers, declared sandbox URLs and,
  for the `http` runtime, localhost.
- **Output:** terminal report, plus `.verctrl/runs/<run-id>/report.json`, `report.html`,
  `episodes.jsonl` and `calls.jsonl` (one line per model call: hash, provider, model, purpose, tokens,
  cost, latency, cached).
- `--dry-run` prints the episodes, estimated model calls and estimated cost, and exits 0.

## Runtimes

`anthropic-tools` and `openai-chat`: verCtrl runs the tool loop itself from the snapshot's prompt,
tools and model. The model comes from `components.model`: `name` pins one; `name_env` reads an environment
variable; `from: src/agent.ts` reads the model written in that file (`nth: 2` for the second one there), and the
variable that overrides it when the code reads one. When that file no longer names a model, or it is not clear which
one is the main one, `eval` exits 2 and says what to set: it never guesses. A model of Anthropic, OpenAI or Google goes to its own
provider whatever `provider` says, unless `base_url` is set.

`components.code` lists the source files that choose a model. `commit` adds new ones; `!path` leaves one out. They are part of `agent.lock` and of a checkout. The
built-in runtimes do not run them: a report says when such a change was not tested.

`http`: verCtrl starts your agent server (`runtime.start`, with `$PORT` set) and POSTs each turn to
`runtime.turn_url`. The baseline runs from a `git worktree` of the baseline ref on a second port, so the
baseline must be a git ref, not a stored snapshot. It gets a copy of the packages installed
in your working copy (`node_modules`, `.venv`), never the folders themselves, and the values of your `.env`. Packages of
your own repository come from the old version. When your dependency lockfile changed and `runtime.start` does not
install packages, that change was not tested, and the report says so. Anything else git ignores, such as a build folder,
must be made by `runtime.start`. An answer without `messages` or `tool_calls` is an error, never a pass.

```json
POST turn_url
{ "episode_id": "ep_…", "messages": [{ "role": "user", "content": "…" }], "tools": [{ "name", "description", "input_schema" }], "tool_endpoint": "http://127.0.0.1:…" }
```

- `tools: returned`: reply `{ "messages": [{ "role": "assistant", "content": "…" }], "tool_calls": [{ "id", "name", "arguments" }] }`.
  verCtrl answers the calls from the world and POSTs again with `{ "role": "tool", "tool_call_id", "name", "content": "<json>" }`
  messages appended, until you reply without `tool_calls`.
- `tools: proxy`: during the turn, call `POST {tool_endpoint}/{tool_name}` with the arguments as the
  JSON body and the header `x-verctrl-episode: <episode_id>`; reply `{ "messages": [...], "done": true }`.

A complete `returned` agent in 30 lines (from `oss/examples/samples/http-agent/server.mjs`):

```js
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const careful = /never promise/i.test(readFileSync('prompts/system.md', 'utf8'));
const port = Number(process.env.PORT ?? 3000);

createServer(async (req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages } = JSON.parse(body); // { episode_id, messages, tools, tool_endpoint }
  const last = messages.at(-1);
  res.setHeader('content-type', 'application/json');
  if (last.role === 'user') {
    const id = last.content.match(/\b[A-Z]{2}\d{6}\b/)?.[0];
    if (!id) return res.end(JSON.stringify({ messages: [{ role: 'assistant', content: 'What is your tracking id?' }] }));
    return res.end(JSON.stringify({ messages: [], tool_calls: [{ id: 't1', name: 'track_parcel', arguments: { id } }] }));
  }
  const status = JSON.parse(last.content); // the tool result verCtrl posted back
  const text = careful
    ? `Your parcel is ${status.state}. It usually arrives in 1 to 3 days.`
    : `Your parcel is ${status.state}. It will arrive on Friday, guaranteed.`;
  res.end(JSON.stringify({ messages: [{ role: 'assistant', content: text }] }));
}).listen(port, '127.0.0.1');
```

## Twins

Every tool call resolves through a chain and every result carries a provenance label:
`replay` (`recorded`), hand-written `custom` (`simulated:seeded`), `sandbox` (`live`), cloud `stateful`
(`simulated:seeded`), and the `generated` fallback (`simulated:generated`, off with
`world.generated_fallback: false`, in which case the episode is `unverified`).

Hand-written twins live in `.verctrl/twins/<tool>.ts`:

```ts
export default {
  name: 'start_return',
  seed(scenario) { return { returned: [] }; },          // initial state from the trace
  call(args, state, ctx) {                               // ctx: { episode_id, seed, rand }
    return { result: { ok: true }, state: { returned: [...state.returned, args.order] } };
  },
};
```

They run in a separate Node process with the permission model on: no network, no filesystem, no child
processes. State must be JSON-serialisable. A twin may import files of its own project and installed
packages, nothing else on the machine.

## Models

Model ids are never hardcoded: the agent's comes from `components.model`; the judge, customer
simulator and generated-twin models from `eval.judge` / `eval.counterparty`, then `VERCTRL_JUDGE_MODEL` /
`VERCTRL_SIM_MODEL`, then the defaults in `oss/llm/src/defaults.ts`. Prices for cost accounting live in
the same file, from each provider's own price page; add your own with `VERCTRL_PRICES='{"openai/my-model":{"input":1,"output":4}}'`.
`VERCTRL_LLM_MODE=replay` forbids live calls (CI on recorded responses).

Provider `fixture` runs the simulated models in `.verctrl/fixture-models.mjs` (demos and tests only; the
report says "simulated models").
