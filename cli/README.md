# verctrl

Version control and rehearsals for AI agents.

Change an agent's prompt, model or tools, and verctrl replays real conversations from your own users
against the old and the new version, in a simulated copy of the agent's world. You see what got better
and what broke, checked against rules written in plain English, before you ship.

## Start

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

Set your model provider's key first: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`.
`npx verctrl eval --dry-run` shows the number of model calls and the estimated cost before you spend
anything.

## Try the demo, no keys needed

```sh
curl -fsSL https://verctrl.com/docs/shop-assistant.tar.gz | tar -xz
cd shop-assistant
```

Then follow the [developer quickstart](https://verctrl.com/docs/quickstart-developers).

## In CI

```sh
npx --yes verctrl eval --ci
```

Exit codes: `0` pass, `1` blocked, `2` usage error, `3` infrastructure error. Recipes for GitHub Actions
and GitLab CI: https://verctrl.com/docs/ci

## Your data

No account and no telemetry. Rehearsals call only your model provider and the sandbox addresses you
configure. Personal data is masked when conversations are imported. Nothing is sent to verCtrl unless
you log in and pass `--push`.

Docs: https://verctrl.com/docs/ · Security reports: security@verctrl.com · Licence: Apache 2.0
