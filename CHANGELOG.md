# Changelog

## 0.1.2 (2026-12-03)
- Fan commands are allowed while the AC is off. Tested on a real unit: fan 3 sent while off was kept, and the panel showed it when the AC was switched on. Mode commands are still refused while off, because they switch the AC on.

## 0.1.1
- Fix: the output's `fan` was wrong for speeds 1 and 2. The AC's status reports them swapped (seen on Wi-Fi firmware 20.0.0: fan 1, the moon, reads back as 2); the node now swaps them back, so `fan` matches the commands and the wall panel. `raw.fs` keeps the AC's value.
- Fix: fan and night commands were "confirmed" from the AC's echo of the written value. They are now checked 7 s after sending, once the AC shows its real value (about 8 s per command).
- Night on/off changes the fan (on: 1, the moon; off: 0, AUTO); the confirmed status now shows it.
- Docs: removed "switching off sets the fan to 1"; the fan setting survives off/on.
- Fan commands are still refused while the AC is off, but not for the reason 0.1.0 gave: the "dropped" fan change was this same swap. Allowing them waits for a test on a real unit.

## 0.1.0 (not published to npm)
- `velair-unit` configuration node and `velair-ac` node: status reads and commands (power, mode, setpoint, fan, night) with per-unit queue, read-back verification (one resend), retries and deadlines; °C/°F; errors via Catch with `msg.velairError`.
- Built for unattended running: monotonic deadlines, guarded status updates, queue cap (10) and 250 ms request gap, odd status values reported as `null`.
- Fan and mode commands are refused while the AC is off (on the tested unit a fan change is dropped and a mode change switches it on); mode commands are checked again after 5 s, since a unit that doesn't support a mode changes back; power commands no longer report the unit's momentary `unknown(2)` mode.
- Example flow (Import → Examples): link nodes for other flows and HTTP endpoints (`GET /velair/ac/status`, `POST /velair/ac/:action/:value`) with JSON replies.
