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
npx verctrl init                                     # finds your prompt, tools and model
npx verctrl traces import exports/                   # OpenTelemetry, Langfuse, LangSmith or a chat log
npx verctrl rules add "Never promise a delivery date"
npx verctrl world build
npx verctrl commit -m "baseline"
# change the prompt, the model, a tool...
npx verctrl eval                                     # exit code 1 when the change breaks a rule
npx verctrl show --worse                             # every conversation that got worse
```

No recorded conversations yet? Rehearse with made-up customers:

```sh
npx verctrl world build --made-up 100 --about "Answers order and refund questions for an online shop"
```

Set your model provider's key first, in your shell or the project's `.env`: `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY` or `GEMINI_API_KEY`.
`npx verctrl eval --dry-run` shows the number of model calls and the estimated cost before you spend
anything.

## Track every model, and try the next one

The model is read from your code, so changing one word in one file shows up as a change:

```sh
npx verctrl log --models               # every model your app has used: when, who changed it, how it did
npx verctrl compare <model> <model>    # your app on other models: same, better, worse and price
npx verctrl rollback                   # back to the version before
```

Guide: https://verctrl.com/docs/models

## In CI

```sh
npx verctrl ci github    # or gitlab: writes the check and shares your masked situations with it
```

Any other CI: `npx --yes verctrl eval --ci`.

Exit codes: `0` pass, `1` blocked, `2` usage error, `3` infrastructure error. Recipes for GitHub Actions
and GitLab CI: https://verctrl.com/docs/ci

## Your data

No account and no telemetry. Rehearsals call only your model provider and the sandbox addresses you
configure. Personal data is masked when conversations are imported. Nothing is sent to verCtrl unless
you log in and pass `--push`.

Docs: https://verctrl.com/docs/ · Security reports: security@verctrl.com · Licence: Apache 2.0
