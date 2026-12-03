// ============================================================================
// Velair AC example · MAKE HTTP REPLY
// ----------------------------------------------------------------------------
// Receives the Velair AC node's status output and the errors from
// "Error → payload" and, for messages that came in through HTTP, builds the
// JSON reply.
//
// Messages without msg.res (commands from link-ins and inject buttons) are
// dropped here: they have no HTTP caller. So are messages whose request was
// already answered (e.g. by the 30 s safety net), because answering twice
// would make the HTTP Response node throw an error.
//
// Reply (always JSON, always with "ok" and a ready-to-show "summary"):
//   status            -> 200 { ok: true, command, power, mode, setpoint, ..., summary }
//   kind "input"      -> 400 { ok: false, error, summary }   bad/disallowed command
//   kind "device"     -> 502 { ok: false, error, summary }   AC unreachable, refused,
//                                                              not confirmed
//                            (+ "status" = what the AC shows, for "not confirmed")
//   kind "internal"   -> 500 { ok: false, error, summary }   bug
// The large "raw" object (the unit's full status) is left out of HTTP replies.
// ============================================================================

if (!msg.res || (msg.res._res && msg.res._res.headersSent)) return null;

const p = msg.payload || {};
if (p.error) {
    msg.statusCode = p.kind === "input" ? 400 : p.kind === "internal" ? 500 : 502;
    msg.payload = { ok: false, error: p.error, summary: "AC error: " + p.error };
    if (p.status) {
        msg.payload.status = Object.assign({}, p.status);
        delete msg.payload.status.raw;
    }
} else {
    msg.statusCode = 200;
    msg.payload = Object.assign({ ok: true, command: msg.command || null }, p);
    delete msg.payload.raw;
}
// Replace (not add to) msg.headers: this sets the reply's headers.
msg.headers = { "Content-Type": "application/json" };
return msg;
