<!--
Pull requests are rarely merged as they are, CONTRIBUTING.md explains why.
Please open an issue first and link it below.
-->

## What changes

<!-- One or two sentences: what was wrong and what it is now. -->

## Why this way

<!-- What else was considered and why this was chosen. -->

Related issue: #

## Checks

All eight steps, the same ones CI runs:

- [ ] `pnpm lint`
- [ ] `pnpm format:check`
- [ ] `pnpm check`
- [ ] `pnpm test:unit`
- [ ] `cargo fmt -- --check` (in `src-tauri`)
- [ ] `cargo clippy --all-targets --locked -- -D warnings` (in `src-tauri`)
- [ ] `cargo test --locked` (in `src-tauri`)
- [ ] `cargo deny --locked check bans licenses sources`, if dependencies changed

## Also

- [ ] New behavior is covered by a test, an integration test where possible
- [ ] New UI strings are added to both `en` and `ru`
- [ ] Comments explain "why" and do not retell the code
- [ ] The commit title is a single-line Conventional Commit
- [ ] I have read and agree to the [Contributor License Agreement](https://github.com/loklifay/rinva/blob/main/CLA.md)
