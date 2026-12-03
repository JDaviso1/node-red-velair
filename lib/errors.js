// The one error type the module raises, and the names it uses.
//
// Both KIND and STAGE values reach users in msg.velairError (Catch flows test
// them, e.g. to answer HTTP 400 vs 502), so they are part of the public
// output: don't rename them.
"use strict";

// What went wrong.
const KIND = {
    INPUT: "input",       // refused before anything was sent to the AC
    DEVICE: "device",     // the AC didn't answer, refused, or didn't apply the command
    INTERNAL: "internal"  // a bug in this module, or the node was redeployed
};

// Which part of a job it happened in.
const STAGE = {
    QUEUE: "queue",       // refused at the queue (too many waiting)
    STATUS: "status",     // a plain status read
    LOOKUP: "lookup",     // the status read before a command
    COMMAND: "command",   // sending the command
    VERIFY: "verify"      // reading the status back to check the command
};

class VelairError extends Error {
    // message     the error text (msg.error.message)
    // kind        a KIND value
    // info        extra fields for msg.velairError (topic, stage, attempts...)
    // statusText  optional shorter text for the node's status line, e.g.
    //             "unreachable (192.168.0.50)"; the message is used otherwise
    constructor(message, kind, info, statusText) {
        super(message);
        this.name = "VelairError";
        this.kind = kind;
        this.info = Object.assign({ kind: kind }, info || {});
        if (statusText !== undefined) this.statusText = statusText;
    }

    // Node-RED builds msg.error.message from err.toString(); keep it to the
    // plain text (e.g. "AC not reachable") so flows can show it as is.
    toString() {
        return this.message;
    }
}

module.exports = { VelairError, KIND, STAGE };
