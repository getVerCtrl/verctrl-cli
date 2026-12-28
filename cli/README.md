<p align="center"><a href="https://verctrl.com"><img src="https://raw.githubusercontent.com/getVerCtrl/verctrl-cli/main/assets/hero.png" alt="verCtrl: change your AI app without breaking it" width="100%"></a></p>

# verctrl

**Change your AI app without breaking it.** verCtrl remembers exactly how your app is built, rehearses every change against hundreds of real
situations from your own users, and shows you what got better and what broke, before you publish.
Open source, and it runs on your own machine.

- **Your real conversations**, not invented test questions.
- **Rules in plain English**, such as "Never promise a delivery date".
- **A safe copy of your agent's world**: tools answer from recordings.
- **Runs on your machine**, with your own model keys. No account and no telemetry.

[Full guide on GitHub](https://github.com/getVerCtrl/verctrl-cli#readme) · [Docs](https://verctrl.com/docs/) · [Live examples](https://verctrl.com/demo)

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

## Try it in 60 seconds, no keys needed

```sh
curl -fsSL https://verctrl.com/docs/shop-assistant.tar.gz | tar -xz
cd shop-assistant

node scripts/generate-traces.mjs      # 2,000 synthetic conversations
npx verctrl traces import traces/     # import them, personal data masked
npx verctrl world build               # build the simulated world
npx verctrl commit -m "baseline"      # pin the version that works

cp -r variants/after/. .              # a "friendlier" prompt and a new model
npx verctrl eval                      # blocked, exit code 1
npx verctrl show --worse              # every conversation that got worse
```

<p align="center"><img src="https://raw.githubusercontent.com/getVerCtrl/verctrl-cli/main/assets/report.png" alt="The HTML report: 200 situations replayed, 173 the same, 6 better, 17 worse" width="800"></p>

## Use it on your own agent

Node 22 or later. In your agent's repository:

```sh
verctrl init                                     # finds your prompt, tools and model
verctrl traces import exports/                   # OpenTelemetry, Langfuse, LangSmith or a chat log
verctrl rules add "Never promise a delivery date"
verctrl world build
verctrl commit -m "baseline"
# change the prompt, the model, a tool...
verctrl eval                                     # exit code 1 when the change breaks a rule
verctrl show --worse                             # every conversation that got worse
```

No recorded conversations yet? Rehearse with made-up customers:

```sh
verctrl world build --made-up 100 --about "Answers order and refund questions for an online shop"
```

Set your model provider's key first, in your shell or the project's `.env`: `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY` or `GEMINI_API_KEY`.
`verctrl eval --dry-run` shows the number of model calls and the estimated cost before you spend
anything.

## Track every model, and try the next one

The model is read from your code, so changing one word in one file shows up as a change:

```sh
verctrl versions --models          # every model your app has used: when, who changed it, how it did
verctrl compare <model> <model>    # your app on other models: same, better, worse and price
verctrl rollback                   # back to the version before
```

Guide: https://verctrl.com/docs/models

## In CI

```sh
verctrl ci github    # or gitlab: writes the check and shares your masked situations with it
```

Any other CI: `npx --yes verctrl eval --ci`.

Exit codes: `0` pass, `1` blocked, `2` usage error, `3` infrastructure error. Recipes for GitHub Actions
and GitLab CI: https://verctrl.com/docs/ci

## Your data

No account and no telemetry. Rehearsals call only your model provider and the sandbox addresses you
configure. Personal data is masked when conversations are imported. Nothing is sent to verCtrl unless
you log in and pass `--push`.

Docs: https://verctrl.com/docs/ · Security reports: security@verctrl.com · Licence: Apache 2.0
