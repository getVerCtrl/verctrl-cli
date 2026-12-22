# shop-assistant: the verCtrl demo fixture

A fictional online shop's support agent ("Example Shop") with six tools: `get_order`, `verify_customer`,
`start_return`, `refund`, `search_products`, `get_price_list`. Nothing here refers to a real company.

It is the acceptance test for the open-source CLI (and later for the cloud), the public live example,
and the first seed for the change ledger.

- `prompts/system.md`: the baseline instructions (v13). `variants/after/` holds the change under test:
  a model swap (`model-a` → `model-b`) plus friendlier instructions (v14).
- `.verctrl/twins/`: hand-written stateful twins for `start_return` and `refund`.
- `.verctrl/fixture-models.mjs`: **simulated models**. Deterministic functions that stand in for AI
  models, so the fixture runs with no keys and no network. Every report says so.
- `scripts/generate-traces.mjs`: 2,000 synthetic conversations in English and Arabic.

Run it:

```sh
node scripts/generate-traces.mjs
npx verctrl traces import traces/
npx verctrl world build
npx verctrl commit -m "baseline"
cp -r variants/after/. .           # the change: model swap + friendlier prompt
npx verctrl eval                  # blocks: returns after 14 days are accepted again
```
