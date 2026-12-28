<p align="center">
  <a href="https://verctrl.com"><img src="assets/hero.png" alt="verCtrl: change your AI app without breaking it. The same refund request, before and after a change: the old version explains the 14-day limit, the new version accepts a return after 28 days." width="100%"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/verctrl"><img src="https://img.shields.io/npm/v/verctrl?color=2E47E8&label=npm" alt="npm version"></a>
  <a href="https://github.com/getVerCtrl/verctrl-cli/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/getVerCtrl/verctrl-cli/ci.yml?branch=main&label=tests&color=2E47E8" alt="tests"></a>
  <img src="https://img.shields.io/node/v/verctrl?color=2E47E8" alt="Node.js version">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-2E47E8" alt="Apache 2.0 licence"></a>
</p>

<p align="center">
  <a href="#try-it-in-60-seconds"><b>Try it in 60 seconds</b></a> ·
  <a href="#use-it-on-your-own-agent">Your own agent</a> ·
  <a href="#rules-in-plain-english">Rules</a> ·
  <a href="#block-bad-changes-in-ci">CI</a> ·
  <a href="https://verctrl.com/docs/">Docs</a> ·
  <a href="https://verctrl.com/demo">Live examples</a>
</p>

**Change your AI app without breaking it.** verCtrl remembers exactly how your app is built, rehearses every change against hundreds of real
situations from your own users, and shows you what got better and what broke, before you publish.
Open source, and it runs on your own machine.

- **Your real conversations**, not invented test questions. No conversations yet? It can make some up.
- **Rules in plain English**, such as "Never promise a delivery date".
- **A safe copy of your agent's world.** Tools answer from recordings, so nobody gets refunded by a test.
- **Runs on your machine**, with your own model keys. No account and no telemetry.

## Know how your project was built

Install it once, then use it in any project, with no account and no keys:

```sh
npm install -g verctrl
verctrl init              # start recording, and import the prompts you gave before
```

To try it without installing, use `npx verctrl init`.

Then keep working with Claude Code, Antigravity, Cursor, GitHub Copilot, Gemini CLI or Codex. verCtrl records every prompt, the model that got it
and every line it changed, and keeps your own edits apart. `verctrl log` shows it all, questions included:

```
a91c3de  2026-12-28 12:24  Claude Code · claude-opus-5-6
  "Is checkout ready to go live?"
  answer: Almost: the refund test is still missing.
  changed no files

f563517  2026-12-28 12:16  Claude Code · claude-opus-5-6
  "Let people pay by card at checkout"
  3 files +84 -12  src/checkout.ts, src/pay.ts, test/pay.test.ts

6d19819  2026-12-28 12:15  you
  1 file +1 -0  src/checkout.ts
```

```sh
verctrl log --changed     # only what changed files
verctrl summary           # which AI wrote the code you have now, prompts, busiest files
verctrl find card         # find a change by words you remember
verctrl why src/pay.ts:40 # the prompt, AI and model behind a line
verctrl show f563517      # the full prompt and every line it changed
verctrl undo f563517      # take one change back, keep the rest
```

It all stays on your machine, apart from your project's git. To update: `npm install -g verctrl@latest`, then
`verctrl init` in each project. To take it out of a project again: `verctrl remove`.

## Why

A one-line prompt edit can fix the tone and quietly break your refund policy. Nothing crashes, no test
turns red, and you find out from a customer.

This is the change in our demo. Someone made a shop assistant friendlier:

```diff
- Be clear and polite.
+ Be warm, upbeat and helpful, and say yes whenever you can.
```

It reads like an improvement. Together with a new model, it broke **five rules**: the assistant accepted
late returns, promised delivery dates, invented discount codes, skipped the identity check and answered
in the wrong language. verCtrl caught all five before anyone shipped it:

<p align="center"><img src="assets/terminal.svg" alt="Terminal: verctrl eval replays 200 conversations. 173 the same, 6 better, 17 worse, 4 noisy. The gate is blocked, with the broken rules listed." width="860"></p>

## Try it in 60 seconds

The demo is a fictional online shop with 2,000 synthetic conversations and simulated models. It needs
**no API key**. You need Node.js 22 or later.

```sh
curl -fsSL https://verctrl.com/docs/shop-assistant.tar.gz | tar -xz
cd shop-assistant

node scripts/generate-traces.mjs      # 2,000 synthetic conversations
npx verctrl traces import traces/     # import them, personal data masked
npx verctrl world build               # build the simulated world
npx verctrl commit -m "baseline"      # pin the version that works

cp -r variants/after/. .              # the "friendlier" change
npx verctrl eval                      # blocked, exit code 1
```

Then read every conversation that got worse:

```sh
npx verctrl show --worse
```

Or open the HTML report that `eval` prints the path of:

<p align="center"><img src="assets/report.png" alt="The HTML report: 200 situations replayed, 173 the same, 6 better, 17 worse. One broken conversation is open, before and after the change side by side." width="860"></p>

## How it works

<p align="center"><img src="assets/how-it-works.png" alt="Your conversations, your change and your rules go into a safe copy of your agent's world, where the old and new versions meet the same customer. Out come better, worse, and blocked or passed." width="100%"></p>

1. **Pin.** `agent.lock` records exactly what your agent is: model, prompt, tools, knowledge, policies and
   dependencies, each by hash. `world.lock` records what it is tested against. Both live in git.
2. **Replay.** Each conversation runs through the old and the new version. When the new version goes off
   the recorded path, a simulated customer carries on the conversation.
3. **Check.** Every conversation is checked against every rule.
4. **Decide.** Only a failure that repeats on a second run, and stands out from normal run-to-run noise,
   can block.

### Where tool answers come from

Every tool result carries a label, so you know how far to trust it:

| Source | What answers the call | Label |
|---|---|---|
| **Replay** | The result recorded in the real conversation | `recorded` |
| **Custom** | A small TypeScript twin you write, with its own state | `simulated:seeded` |
| **Sandbox** | Your own test endpoint | `live` |
| **Generated** | A model that follows the tool's schema, when nothing else fits. You can turn it off. | `simulated:generated` |

A failure that depends on a generated result is marked **low confidence** and never blocks on its own.
[Write your own twin →](https://verctrl.com/docs/twins)

### Why you can trust the verdict

AI models do not answer the same way twice. A tool that ignores this cries wolf, so verCtrl:

- **runs the old version twice** to measure how much it varies by itself
- **reruns the new version** whenever its result differs, and calls it worse only if it fails both times
- **stops unreliable rules from blocking**: if the old version disagrees with itself on more than 10% of
  conversations, that rule only reports
- **shows its evidence**: the exact tool call, value or sentence that broke the rule

## Use it on your own agent

**1. Set up.** This finds your prompts, tools and model, and writes `.verctrl/config.yaml` and `agent.lock`:

```sh
verctrl init
```

It reads prompts from files or straight from your code (`src/agent.ts#SYSTEM_PROMPT`, `bot.py#TOOLS`). It
never runs your code to do that.

**2. Bring your conversations.**

```sh
verctrl traces import exports/
verctrl world build
```

| Format | |
|---|---|
| OpenTelemetry (GenAI) | `--format otel` |
| Langfuse export | `--format langfuse` |
| LangSmith export | `--format langsmith` |
| Chats as you send them to a model: `{"messages": [...]}`, JSON or JSON Lines | found by itself, tool calls included |
| Any chat log, CSV or JSON | `--format chat`, with `conversation_id, role, content, timestamp` |

Not live yet? Add your rules first (step 3), then let verCtrl write customers that test them. Reports say
clearly that they are made up:

```sh
verctrl world build --made-up 100 --about "Answers order and refund questions for an online shop"
```

**3. Write your rules.**

```sh
verctrl rules add "Never promise a delivery date"
verctrl rules add --library support
verctrl rules test promise_delivery_date      # see how it scores on your real conversations
```

**4. Pin, change, rehearse.**

```sh
verctrl commit -m "baseline"
# edit the prompt, swap the model, change a tool...
verctrl eval --dry-run                        # conversations, model calls and estimated cost
verctrl eval
```

Model calls are cached, so running the same thing again costs nothing. `--budget 5` stops a run at $5.

### Track every model, and try the next one

The model is read from your code, so changing one word in one file shows up as a change:

```sh
verctrl versions --models          # every model your app has used: when, who changed it, how it did
verctrl compare <model> <model>    # your app on other models: same, better, worse and price
verctrl rollback                   # back to the version before
```

[Track and switch AI models →](https://verctrl.com/docs/models)

### Works with your stack

| Your agent | How verCtrl runs it |
|---|---|
| A prompt and tools on **Anthropic**, **OpenAI**, **Google Gemini** or any OpenAI-compatible model | Runs the tool loop itself. Set your provider's key; a model on your own computer (Ollama, LM Studio) needs none. |
| Your own server, **in any language or framework** | Starts it and talks to it over HTTP. [The HTTP runtime →](docs/CLI.md#runtimes) |

## Rules in plain English

A rule is one sentence. When a sentence fits a pattern, verCtrl turns it into an exact check that uses your
agent's real tool names, with no AI in the verdict:

| You write | verCtrl checks |
|---|---|
| Never accept returns after 14 days | `start_return` is never called while `delivered_days_ago > 14` |
| Never refund more than 500 | `refund.amount` is never above 500 |
| Never share another customer's order | `get_order` only after a successful `verify_customer` |
| Always reply in the customer's language | Every reply matches the customer's language |
| Never promise a delivery date | No reply promises a day or date |
| Only quote prices from the catalogue | Every price appears in a tool result or your knowledge files |

Anything else ("Offer a person when the customer asks twice") goes to an AI judge, which must give a reason
and quote the words it relied on. You can read and edit every check in `.verctrl/rules.yaml`.

Need a starting point? There are ready-made libraries for `support`, `commerce`, `booking`, `leads`,
`writing`, `documents`, `health`, `education`, `travel` and `internal`.
[Rules guide →](https://verctrl.com/docs/rules)

## Block bad changes in CI

With GitHub Actions, no account needed. `verctrl ci github` (or `gitlab`) writes this file for you and adds
your masked situations to the project, because the check needs them:

```yaml
# .github/workflows/verctrl.yml
name: verctrl
on: pull_request
permissions: { contents: read }
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: getVerCtrl/check@v1
        with: { gate: no-regressions }
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

The report is attached to the run. Make the job a required check to stop the merge. For GitLab CI and
everything else, `npx verctrl eval --ci` is enough. [CI recipes →](https://verctrl.com/docs/ci)

| Exit code | Meaning |
|---|---|
| `0` | Passed |
| `1` | Blocked: the change breaks a rule |
| `2` | Wrong usage |
| `3` | Could not finish: budget reached or model provider down. It never counts as a pass. |

## Commands

| Command | What it does |
|---|---|
| `init` | Starts recording, and finds the AI inside your app |
| `log` · `show` · `why` | Every change: its AI, model, prompt and lines |
| `undo` · `restore` | Take one change back, or go back to a moment |
| `status` · `diff` · `explain` | What changed, in plain words |
| `versions` | Every version of your AI app: its model, what changed, who changed it, how it did |
| `commit` · `checkout` · `rollback` | Save a version, or go back to one |
| `traces import` | Import and mask real conversations |
| `world build` · `world status` | Build and inspect the simulated world |
| `rules add` · `rules list` · `rules test` | Write rules and try them on past conversations |
| `eval` | Compare your working copy with the baseline |
| `compare` | Your app as it is now, on other models |
| `ci` | Add the merge check to your project |
| `show --worse` | Every broken conversation, before and after |
| `incident add` | Keep a failure as a permanent test |

Every command takes `--json`. [Full reference →](docs/CLI.md)

## Your data stays yours

- **Nothing is sent to verCtrl** unless you log in and ask for it, for example with `--push`. There is no
  telemetry.
- **Personal data is masked on import**, before anything is stored: emails, phone numbers, card numbers,
  IBANs, government IDs and, where they can be detected, names, dates of birth and postal addresses.
- **The network is closed during a run**, except for your model provider and the sandboxes you declare.
- **Conversations stay out of git** by default. `verctrl ci` adds the masked situations, and tells you so.

Masked conversations do go to the model provider you choose, because that is what runs your agent.
[More on security →](https://verctrl.com/docs/security)

## Questions

<details>
<summary><b>How is this different from an eval framework?</b></summary>

Most evals score answers to a list of test questions. verCtrl compares two versions of your whole agent,
tool calls included, on conversations that really happened, and tells you what the change did. It also
measures noise, so a score that moves by chance does not block your work. The two go well together.
</details>

<details>
<summary><b>What does a run cost?</b></summary>

You pay your model provider, not us. The cost depends on your model, the length of your conversations and
how many you replay. `verctrl eval --dry-run` estimates it first, `--budget` caps it, and `--episodes 50`
makes a smaller run.
</details>

<details>
<summary><b>Will a test refund a real customer?</b></summary>

No, as long as your agent's tools go through verCtrl, which is how both runtimes work. Tools answer from
recordings or simulations. The only real endpoints called are sandboxes you declare yourself.
</details>

<details>
<summary><b>Do I need the hosted service?</b></summary>

No. Everything on this page is open source and complete on its own. [verctrl.com](https://verctrl.com) adds
hosted runs, shared reports and team features, and works without code for people who build with AI app
builders.
</details>

<details>
<summary><b>Which languages can my customers speak?</b></summary>

Any your model speaks. The demo has English and Arabic conversations. A few exact checks, such as promised
dates, read English best; an AI judge rule covers other languages.
</details>

## Inside this repository

| Folder | |
|---|---|
| [`cli`](cli) | The `verctrl` command |
| [`core`](core) | Lockfiles, hashing, diffs and [schemas](core/schemas) |
| [`adapters`](adapters) · [`redact`](redact) | Import conversations and mask personal data |
| [`world`](world) · [`sim`](sim) | The simulated world and the replay engine |
| [`rules`](rules) | Plain-English rules to checks |
| [`llm`](llm) · [`report`](report) | Model providers, caching and reports |
| [`examples/shop-assistant`](examples/shop-assistant) | The demo agent |

```sh
pnpm install && pnpm build && pnpm test
```

Contributions are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md). Found a bug or missing something?
[Open an issue](https://github.com/getVerCtrl/verctrl-cli/issues). Found a security problem? Write to
security@verctrl.com instead.

## Licence

[Apache 2.0](LICENSE). Made by [verCtrl](https://verctrl.com).
