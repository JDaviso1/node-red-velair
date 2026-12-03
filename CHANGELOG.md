# Changelog

## Unreleased
- `velair-unit` configuration node and `velair-ac` node: status reads and commands (power, mode, setpoint, fan, night) with per-unit queue, read-back verification (one resend), retries and deadlines; °C/°F; errors via Catch with `msg.velairError`.
- Built for unattended running: monotonic deadlines, guarded status updates, queue cap (10) and 250 ms request gap, odd status values reported as `null`.
- Fan and mode commands are refused while the AC is off (on the tested unit a fan change is dropped and a mode change switches it on); mode commands are checked again after 5 s, since a unit that doesn't support a mode changes back; power commands no longer report the unit's momentary `unknown(2)` mode.
- Example flow (Import → Examples): link nodes for other flows and HTTP endpoints (`GET /velair/ac/status`, `POST /velair/ac/:action/:value`) with JSON replies.
