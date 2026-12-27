# Contributing

Thank you for wanting to help. Before you write any code, a fair warning.

## Ideas first, code rarely

Rinva is built by one person with strong opinions about how it should look and
behave. **Pull requests are rarely merged as they are.** More often a good one
is read, closed, and its idea is reimplemented to fit the rest of the code. This
is not a judgement on your work. It is the cheapest way to keep one consistent
design.

What helps the most:

- **Bug reports** with steps to reproduce, the version and the Windows build.
  Use the [bug form](https://github.com/loklifay/rinva/issues/new/choose).
- **Ideas**, with the problem they solve rather than only the solution. Post
  them in [Discussions › Ideas](https://github.com/loklifay/rinva/discussions/new?category=ideas).
- **Files that open wrong**: a RAW photo without a preview, odd metadata, an
  archive that fails. Describe the file, and attach it only if it is yours to
  share and shows nothing private.
- **Testing on hardware we lack**: several monitors with different scaling,
  network drives, unusual cameras.

## If you still want to send a pull request

1. Open an issue first and wait for a "yes, go ahead". A pull request without
   one may be closed unread. A typo or an obvious one- or two-line fix is the
   exception and can be sent right away.
2. Keep it small and about one thing.
3. Run the checks listed in the pull request template before pushing. Follow the
   style of the code around your change, and keep comments rare and short.
4. Every new UI string goes into both `src/lib/i18n/en.json` and
   `src/lib/i18n/ru.json`. The Russian one may stay in English if you cannot
   translate it.
5. A new dependency must have a permissive license. Copyleft ones, even weak,
   are not accepted, and `cargo deny` checks this for Rust crates.

## Licensing of contributions

Every contribution is made under the
[Contributor License Agreement](CLA.md). In short: you keep your copyright, and
the project may distribute your work under any license it chooses, while it
always stays available under an open source one. You agree by ticking the box in
the pull request.

## Security

Never report a vulnerability in a public issue, discussion or pull request. See
[SECURITY.md](SECURITY.md).
