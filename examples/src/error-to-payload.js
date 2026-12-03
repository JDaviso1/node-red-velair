// ============================================================================
// Velair AC example · ERROR → PAYLOAD
// ----------------------------------------------------------------------------
// The Velair AC node reports errors to Catch nodes, with the original message:
//   msg.error.message   the error text, e.g. "AC not reachable"
//   msg.velairError     { kind, topic, stage, attempts, detail, status, ... }
//                       kind: "input"    bad or disallowed command, nothing sent
//                             "device"   AC unreachable, refused, not confirmed
//                             "internal" a bug
//
// This turns that into one simple payload, { error, kind, topic, ... }, for
// "Make HTTP reply" and for flows linked to "AC Error". msg.res (the HTTP
// request being answered) is left untouched.
// ============================================================================

const info = msg.velairError || { kind: "internal" };
const payload = Object.assign({ error: (msg.error && msg.error.message) || "unknown error" }, info);
if (payload.topic === undefined) payload.topic = msg.topic;
msg.payload = payload;
return msg;
