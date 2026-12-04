// Every delay the module uses, in one place.
//
// The values are the field-tested ones from the original Node-RED subflow. Tests call
// setScale() to shrink them all by the same factor (they use 1/20), so the
// 25 s scenarios run in about a second against a real local HTTP server
// without faking the clock. Production code never calls setScale().
"use strict";

const BASE = {
    maxAge: 25000,              // a job must finish within 25 s of arriving
    minLeft: 5000,              // don't start a queued job with less than this left
    stuck: 35000,               // release a running job that never reported back
    settle: 2000,               // wait after a command before reading status back
    slowSettle: 7000,           // the settle time for fan and night commands
                                // (cmd.slowSettle): the unit echoes the written
                                // fan value for ~3-5 s before showing its real one
    recheck: 5000,              // for commands with cmd.recheck (mode): wait after the
                                // first confirmation, then read again. A unit that
                                // doesn't support a mode shows it at first, then
                                // changes back within ~5 s (seen with fanonly)
    requestTimeout: 4000,       // give up on a single HTTP request
    retryDelays: [2000, 4000, 8000], // waits before retrying an unanswered request
    requestGap: 250             // minimum pause between two requests to the same AC
};

let scale = 1; // 1 in production; tests set 1/20

function setScale(s) {
    if (!(s > 0)) throw new Error("timing scale must be > 0");
    scale = s;
}

// Current values (scaled). Read at the moment of use, not cached.
function get() {
    const scaled = {};
    for (const [key, value] of Object.entries(BASE)) {
        scaled[key] = Array.isArray(value) ? value.map(v => v * scale) : value * scale;
    }
    return scaled;
}

// Times a command is sent before giving up when the AC doesn't show the change:
// the first send plus one resend. (The original subflow allowed 3; 2 means a
// unit that is misbehaving isn't sent the same command repeatedly.)
const MAX_SENDS = 2;

// Times a command the AC explicitly refuses (success: false) is sent before
// giving up: a refusal is an answer, not a hiccup, so it is retried only once.
// (Unanswered requests use retryDelays instead.) Equal to MAX_SENDS, but
// a separate rule.
const MAX_REFUSED_SENDS = 2;

// Jobs allowed to wait behind the running one, per AC. More than this means a
// flow is flooding the AC (e.g. a loop); extra jobs are refused at once.
const MAX_QUEUED = 10;

module.exports = { get, setScale, MAX_SENDS, MAX_REFUSED_SENDS, MAX_QUEUED };
