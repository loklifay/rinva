# Security policy

## Supported versions

Fixes ship only for the latest release. Versions follow the calendar
(`YYYY.M.D`); the latest one is on the
[Releases](https://github.com/loklifay/rinva/releases/latest) page and in the
About window.

## Reporting a vulnerability

Use a [private GitHub report][advisory]: the **Security** tab → **Report a
vulnerability**. The conversation stays private, and the report is published
only after a fix is out.

[advisory]: https://github.com/loklifay/rinva/security/advisories/new

Please do not open a public issue or discussion for a vulnerability: a working
attack becomes known before the fix reaches users.

What helps to sort it out faster:

- the app version and the Windows build;
- what exactly an attacker gains: reading other files, running code, spoofing
  an update;
- where the data comes from: an opened file, an archive, a cloud API response,
  the update manifest;
- a sample file, if the issue is triggered by specific bytes.

You will get an answer within a week. The fix goes into the next release, and
the report itself will say when to expect it.

## What counts as a vulnerability

The app opens arbitrary user files and goes online for updates and for the
cloud background removal APIs. That sets the trust boundaries:

- **File parsing.** EXIF, XMP and IPTC records, RAW headers and ZIP
  directories are parsed by our own code. A record that makes the app read
  past the end of the file, loop forever or run out of memory is a
  vulnerability.
- **Updates.** The installer is checked against its signature with the public
  key built into the app. A way to slip in an update past this check is a
  vulnerability.
- **Cloud provider API keys.** They are stored encrypted with DPAPI and never
  handed back out, the WebView included. A way to read a key is a
  vulnerability.
- **Background removal plugin.** It is loaded only from the folder next to
  `rinva.exe`. A way to make the app load the library from anywhere else is a
  vulnerability.
- **WebView2 boundaries.** The CSP forbids third-party script sources; a bypass
  that runs foreign code in the app window is a vulnerability.

Not vulnerabilities: a crash on a deliberately broken file without reading or
writing out of bounds (that is a bug, so a regular issue), scanner warnings
about dependencies that are never built on Windows (such as the GTK and GLib
bindings Tauri uses on Linux, which stay in `Cargo.lock` because it covers
every platform), and a missing Authenticode signature on builds made without a
certificate.

## Local processing

Images go nowhere except two places, and the user turns on both: cloud
background removal (remove.bg, carve.photos) and downloading models for local
background removal. There is no telemetry.
