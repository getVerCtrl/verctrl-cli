# verctrl

Version control and rehearsals for AI agents. Pin every change to an agent as a snapshot
(`agent.lock`, `world.lock`), rehearse it against real conversations from your own users in a
simulated copy of the agent's world, and see what got better and what broke, checked against rules
written in plain English, before it ships.

```sh
npx verctrl init
npx verctrl traces import exports/
npx verctrl rules add "Never promise a delivery date"
npx verctrl world build && npx verctrl commit -m "baseline"
# change the prompt, the model, a tool...
npx verctrl eval
```

Exit code 0 pass, 1 blocked, 2 usage error, 3 infrastructure error. Runs on your own model keys, needs
no account and sends nothing anywhere but your model provider.

- Quickstart and references: https://verctrl.com/docs/
- The demo agent: `examples/shop-assistant` (runs with no keys)
- In GitHub Actions: [getVerCtrl/check](https://github.com/getVerCtrl/check)
- On npm: https://www.npmjs.com/package/verctrl

Packages: `cli` (the `verctrl` binary), `core`, `adapters`, `redact`, `llm`, `world`, `rules`,
`sim`, `report`. Licensed under the Apache License 2.0.
