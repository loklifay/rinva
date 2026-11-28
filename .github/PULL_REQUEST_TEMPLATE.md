<!--
Rinva is developed by its author, and outside pull requests are rarely
accepted: a change agreed on in an issue first is reviewed faster than ready
code that may run against what is already planned. Open an issue before you
write code.

A typo or an obvious one- or two-line fix is the exception and can be sent
right away.
-->

## What changes

<!-- One or two sentences: what was wrong and what it is now. -->

## Why this way

<!--
What else was considered and why this was chosen. The less obvious the change,
the more the "why" matters: it also goes into the code comment.
-->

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
