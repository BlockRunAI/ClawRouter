# ClawRouter Desktop 0.1.4 Preview

Brings Desktop from ClawRouter 0.12.278 to 0.12.354.

## From ClawRouter 0.12.279 to 0.12.354

- **A quick resend is not charged twice.** If a client hangs up after paying and
  sends the same request again within 30 seconds of the answer, it gets that
  answer instead of paying again.
- **Spend limits count every paid call**, including lost replies, long calls and
  parallel payments.
- **New models,** and retired ones point to their replacements.
- **Circle's Arc** is a third network you can pay on, with the same address as
  Base.

The full list is in `CHANGELOG.md`.

## Desktop fixes

- **Quitting stops everything.** The Codex bridge used to keep running after you
  quit, so connecting Codex after the next launch could fail with "Port 8403 is
  occupied".
- **The window shows the router as soon as it is up.** It said "Router offline"
  with no models for about 18 seconds after launch.
- Changing the payment network applies without restarting Desktop.
- Connecting Codex keeps `config.toml` valid when it already has its own model
  settings or another tool's ClawRouter tables.

## Upgrading from 0.1.3

Quit ClawRouter, then replace the app in Applications. Your wallet and
connections are kept. If connecting Codex says port 8403 is occupied, the old
version's bridge is still running: restart your Mac once.

## Download

macOS Apple Silicon: download the DMG, open it, and drag ClawRouter to Applications.
The ZIP contains the same app. Intel Mac and Windows packages are not included.

## macOS preview notice

This build is ad-hoc signed, **not Apple Developer ID signed or notarized**.
macOS may block the first launch because it cannot verify the developer. If you
trust this official download, use System Settings → Privacy & Security → Open
Anyway after the blocked launch. Do not disable Gatekeeper or clear quarantine.

## Validation scope

111 automated tests passed; 1 skipped. The packaged app was also run on an
Apple Silicon Mac with an empty home folder: the router started, a free model
answered, Codex connected through the bridge, quitting closed both ports, the
next launch connected again, and disconnecting restored `config.toml` exactly.
Codex itself was a stand-in command.

Not tested: a paid call, an upgrade over an installed 0.1.3, the first-launch
block on a downloaded copy, and the other agents.
