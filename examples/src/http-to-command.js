// ============================================================================
// Velair AC example · HTTP → COMMAND
// ----------------------------------------------------------------------------
// Turns a request from one of the two HTTP In nodes into a command for the
// Velair AC node:
//   GET  /velair/ac/status          -> topic "status"
//   POST /velair/ac/:action/:value  -> topic = action, payload = value
//        e.g. POST .../setpoint/24 -> topic "setpoint", payload "24"
// The action and value aren't checked here; the Velair AC node does that,
// and bad input is answered with a 400.
//
// It also starts a 30 s safety timer for the request. If nothing has answered
// it by then (normally impossible: every command ends within 25 s), output 2
// answers with HTTP 504, so a phone Shortcut is never left waiting.
//
// Output 1 -> Velair AC node: the command (msg.res travels with it, so the
//             result can be returned to the caller by "Make HTTP reply")
// Output 2 -> HTTP Response: the 504 safety-net reply
// ============================================================================

const DEADLINE = 30000;
// Express route parameters from the HTTP In node's URL pattern.
const params = (msg.req && msg.req.params) || {};
if (params.action === undefined) {
    // The status route has no parameters.
    msg.topic = "status";
    msg.payload = "";
} else {
    msg.topic = String(params.action);
    msg.payload = params.value;
}

// msg.res is Node-RED's wrapper around the HTTP response; res._res is the
// underlying response, whose headersSent flag says whether it was answered.
const res = msg.res;
setTimeout(() => {
    if (res && res._res && !res._res.headersSent) {
        node.warn("Velair AC: no reply within 30 s for " + msg.topic + "; answering 504");
        node.send([null, {
            res: res, statusCode: 504, headers: { "Content-Type": "application/json" },
            payload: { ok: false, error: "no answer from the AC flow within 30 s", summary: "AC error: no answer within 30 s" }
        }]);
    }
}, DEADLINE);

return [msg, null];
