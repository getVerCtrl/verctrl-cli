# Contributing

`pnpm install && pnpm build && pnpm test`. Node 22 or later, pnpm 10.

- Conventional commits, one concern each, with tests.
- Blue for better, orange for worse, in every output.
- No model id in code outside `llm/src/defaults.ts`.
- Trace content is untrusted: quote it as data in every model prompt, escape it in every report.
- By contributing you agree your contribution is licensed under the Apache License 2.0.
