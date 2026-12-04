// Everything the module knows and does for one AC: owned by a velair-unit
// configuration node, shared by every velair-ac node that points at it.
// It knows nothing about Node-RED: the nodes call submit() and get a promise
// back, which makes it testable on its own (test/unit_spec.js).
//
//   - the job queue: one request to the AC at a time, in arrival order
//   - the state machine that runs each job (ported from the original
//     Node-RED subflow)
//   - the unit's identity (UID + serial, sent as X-UID / X-serial headers)
//   - the status line shown on every canvas node that uses this AC
//
// A job is either a status read, or a command:
//
//   lookup   GET status: is the AC reachable, and will it accept this command
//            (heating/cooling disabled, hotel-mode setpoint limits)?
//   command  POST the command. {"success":true} only means "received", so...
//   settle   wait 2 s, then...
//   verify   GET status and compare with cmd.want. Not applied? Resend once
//            (MAX_SENDS = 2) if time allows, else "... not confirmed: AC shows ...".
//
// A request the AC doesn't answer is retried after 2, 4 and 8 s, as long as
// the job's 25 s deadline allows (this rides through the Wi-Fi module's
// occasional reboots). A command the AC explicitly refuses (success: false)
// is sent at most twice: a refusal is an answer, not a hiccup. Commands are
// absolute ("on", "24 °C"), never toggles, so repeating one is always safe.
//
// Built to run unattended for months:
//   - deadlines use a monotonic clock, so a wall-clock jump (a Pi without a
//     real-time clock syncing its time after a power cut) can't expire jobs
//   - nothing that reports a result can throw out of this file: an escaped
//     exception would make Node-RED exit, taking every other flow with it
//   - at most MAX_QUEUED jobs wait per AC, with a minimum gap between
//     requests, so a looping flow can't hammer the AC's small web server
//
// Words used below:
//   job      one message's work: a status read or a command (see submit())
//   stage    which request of a job is being made (STAGE in errors.js):
//            status (plain read), lookup, command, verify. Also reported to
//            users in msg.velairError.stage.
//   settle   the 2 s the AC gets to apply a command before it is checked
//   report   resolving or rejecting a job's promise (once: job.reported)
//   state    the AC's status fields (the reply's RESULT: ps, wm, sp, t...)
//   requests requestWithRetries() -> requestOnce() -> client.request()
//
// Error styles differ by layer, on purpose: validate.js returns { ok, error }
// (bad input is expected, not exceptional), client.js never throws (a
// failed request is a reason to retry), and this file throws VelairError,
// which the canvas node passes to Node-RED with done(err).
"use strict";

const client = require("./client");
const timing = require("./timing");
const { parse, SETPOINT_C } = require("./validate");
const { decode, cToF, swapFan, MODE_NAMES } = require("./convert");
const { VelairError, KIND, STAGE } = require("./errors");

const HOST_RE = /^[A-Za-z0-9.\-]+(:\d+)?$/;
// What the AC's identity must look like before it is sent back as headers.
// Anything else (e.g. a non-ASCII character) would make every fetch() throw
// before sending, i.e. "AC not reachable" until the next redeploy.
const UID_RE = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const SERIAL_RE = /^[\x21-\x7e]{1,64}$/;

// Hotel mode narrows the setpoint range by working mode ("wm"), with limits
// from the official app: heating (0) 16-24 °C, cooling (1) 22-28 °C.
// Other modes keep the normal setpoint range.
const HOTEL_LIMITS = { 0: [16, 24], 1: [22, 28] };

// Friendly names for the fields checked by verify, used in "not confirmed" text.
const FIELDS = { ps: "power", wm: "mode", sp: "setpoint", fs: "fan", nm: "night" };

// Monotonic milliseconds: never jumps when the system clock is set. Only
// differences between two now() values mean anything (it isn't a date).
const now = () => performance.now();
const noop = () => {};
// The text of anything thrown, Error or not.
const messageOf = e => (e && e.message) || e;
// The error every unfinished job gets when the config node closes.
const redeployed = topic => new VelairError("node redeployed", KIND.INTERNAL, { topic });
// Detail text kept from an unexpected reply, for troubleshooting.
const DETAIL_MAX = 200;

// A job, as queued by submit():
//   id        number, for log lines
//   topic     "status" | "power" | "mode" | "setpoint" | "fan" | "night"
//   cmd       null for a status read, else from validate.parse():
//             { path, form, label, want, mode?, setpoint? }
//   deadline  now() + 25 s: the job must be finished by then
//   progress  callback for the sending node's status line
//   resolve / reject   the promise submit() returned
//   abort     AbortController: cancels its request and waits (redeploy,
//             stuck-job release)
//   reported  true once resolve or reject has been called (report())
//   watchdog  timer of the stuck-job release, while the job runs

class Unit {
    // opts: { host, name, fahrenheit, log }
    //   log: an object with debug/trace/warn (the config node)
    constructor(opts) {
        this.host = String(opts.host || "").trim();
        this.name = String(opts.name || "").trim() || "Velair AC";
        this.fahrenheit = !!opts.fahrenheit;
        this.log = opts.log || { debug: noop, trace: noop, warn: noop };

        this.identity = null;            // { uid, serial } from the latest good reply
        this.queue = [];                 // jobs waiting to run
        this.running = null;             // the job being run, or null
        this.seq = 0;                    // job numbers, for logs
        this.closed = false;
        this.listeners = new Set();      // status-line callbacks of the canvas nodes
        this.lastStatus = { fill: "grey", shape: "ring", text: "checking…" };
        this.lastRequestEnd = -Infinity; // now() when the last request finished
    }

    // Run fn, logging instead of throwing: for code that reports results.
    safely(what, fn) {
        try {
            return fn();
        } catch (e) {
            try { this.log.warn("Velair AC: " + what + " failed: " + messageOf(e)); } catch (e2) { /* nothing left to do */ }
            return undefined;
        }
    }

    // ================================================================ status line

    // Canvas nodes register here to show the AC's state (after every job).
    addListener(fn) {
        this.listeners.add(fn);
        this.safely("status update", () => fn(this.lastStatus));
    }

    removeListener(fn) {
        this.listeners.delete(fn);
    }

    // Show a status on every canvas node of this AC, and remember it for
    // nodes that register later.
    broadcast(fill, shape, text) {
        const s = { fill, shape, text };
        this.lastStatus = s;
        for (const fn of this.listeners) this.safely("status update", () => fn(s));
    }

    // Progress of one job: only shown on the node that sent it.
    progress(job, fill, shape, text) {
        this.safely("status update", () => job.progress({ fill, shape, text }));
    }

    // A job's outcome: shown on every node of this AC.
    showOutcome(err, result) {
        if (err) {
            this.broadcast("red", "dot", err.statusText || err.message);
        } else {
            const s = result.status;
            this.broadcast(s.on ? "green" : "grey", "dot", "ready · " + s.summary.replace(this.name + ": ", ""));
        }
    }

    // Read status once so every canvas node shows whether the AC is there.
    // Queued outcomes show on the status line by themselves; a refusal before
    // queueing (no IP address set) is shown here.
    start() {
        this.submit("status").catch(e => {
            if (e && e.kind === KIND.INPUT) this.broadcast("red", "ring", e.message);
        });
    }

    // ================================================================ queue (queue.js)

    // Validate and queue a command. Resolves to { status, command }, rejects
    // with a VelairError. Bad input is rejected here: nothing is queued or sent.
    // progress(statusObj) is called with this job's progress (optional).
    //   topic   "status" | "power" | "mode" | "setpoint" | "fan" | "night"
    //           (msg.topic; case and spaces don't matter)
    //   value   the setting, e.g. "on", "cooling", 24 (msg.payload)
    submit(topic, value, progress) {
        progress = progress || noop;
        if (this.closed) return Promise.reject(redeployed(topic));

        // Refused before queueing: shown on the sending node only.
        const refuse = (text, kind, info) => {
            this.safely("status update", () => progress({ fill: "red", shape: "ring", text }));
            return Promise.reject(new VelairError(text, kind, info));
        };
        if (!HOST_RE.test(this.host)) return refuse("IP address not set on the Velair unit", KIND.INPUT, { topic });
        let parsed;
        try {
            parsed = parse(topic, value, { fahrenheit: this.fahrenheit });
        } catch (e) {
            // A value that can't even be turned into text (e.g. Object.create(null)).
            return refuse("unreadable command: topic or payload can't be read as text", KIND.INPUT, {});
        }
        if (!parsed.ok) return refuse(parsed.error, KIND.INPUT, { topic: parsed.topic, value: parsed.value });
        if (this.queue.length >= timing.MAX_QUEUED) {
            return refuse("too many queued AC commands", KIND.DEVICE, { topic: parsed.topic, stage: STAGE.QUEUE });
        }

        // The promise's resolve/reject are stored in the job and called when
        // the job finishes, possibly much later (see report()).
        return new Promise((resolve, reject) => {
            this.queue.push({
                id: ++this.seq,
                topic: parsed.topic,
                cmd: parsed.cmd,
                deadline: now() + timing.get().maxAge, // from arrival, not from start
                progress,
                resolve,
                reject,
                abort: new AbortController(),
                reported: false
            });
            this.next();
        });
    }

    // Start the next job if nothing is running. Jobs that no longer have
    // enough time left (they waited behind a slow or unreachable AC) are
    // failed instead of started.
    next() {
        while (!this.running && !this.closed && this.queue.length) {
            const job = this.queue.shift();
            if (now() + timing.get().minLeft > job.deadline) {
                this.report(job, new VelairError("timed out waiting for earlier AC commands", KIND.DEVICE, { topic: job.topic }));
                continue;
            }
            this.startJob(job);
        }
    }

    // Mark the job as running and run it in the background. next() is called
    // again when it ends (endRunningJob()), whatever happens.
    startJob(job) {
        this.running = job;
        // Safety net: release a job that never finishes. Every request has its
        // own timeout, so this shouldn't happen; if it does, the queue must
        // not stay blocked.
        job.watchdog = setTimeout(() => this.releaseStuckJob(job), timing.get().stuck);
        // Run it. Any exception, even a synchronous one, fails just this job
        // and the queue moves on. (Starting from Promise.resolve() turns a
        // synchronous throw in run() into a rejection.) The final catch is a
        // last resort: nothing may escape as an unhandled rejection.
        Promise.resolve()
            .then(() => this.run(job))
            .then(result => this.endRunningJob(job, null, result),
                  err => this.endRunningJob(job, err instanceof VelairError ? err
                      : new VelairError("internal error: " + messageOf(err), KIND.INTERNAL, { topic: job.topic })))
            .catch(e => this.safely("job cleanup", () => {
                this.log.warn("Velair AC: job " + job.id + " cleanup failed: " + messageOf(e));
                if (this.running === job) { clearTimeout(job.watchdog); this.running = null; }
                this.next();
            }));
    }

    releaseStuckJob(job) {
        this.safely("stuck-job release", () => {
            this.log.warn("Velair AC: job " + job.id + " never finished; releasing the queue");
            job.abort.abort();
            this.endRunningJob(job, new VelairError("internal error: AC job never finished", KIND.INTERNAL, { topic: job.topic }));
        });
    }

    // The running job is over: free the queue, report the outcome, start the
    // next job. Also called by the watchdog, in which case run() may still
    // finish later; that second call finds the job no longer running and
    // already reported, and only calls next() (harmless).
    endRunningJob(job, err, result) {
        if (this.running === job) {
            clearTimeout(job.watchdog);
            this.running = null;
        }
        this.report(job, err, result);
        this.next();
    }

    // Report a job's outcome, once. The status line is best effort; the
    // promise is always resolved or rejected, so the message always gets its
    // done().
    report(job, err, result) {
        if (job.reported) return;
        job.reported = true;
        this.safely("status update", () => this.showOutcome(err, result));
        if (err) job.reject(err);
        else job.resolve(result);
    }

    // ================================================================ state machine (handle-reply.js)

    // A job from start to end. Resolves to { status, command } or throws a
    // VelairError. Tests replace this method to simulate a hang or a bug.
    async run(job) {
        if (!job.cmd) {
            const reply = await this.readStatus(job, STAGE.STATUS);
            return this.result(job, reply);
        }
        // lookup: reachable, and will the unit accept this command?
        const state = (await this.readStatus(job, STAGE.LOOKUP)).RESULT;
        this.checkAllowed(job, state);
        job.lookupState = state;
        return this.sendAndVerify(job);
    }

    // Refuse commands the unit is set up to ignore, rather than send them and
    // then report "not confirmed". "input" errors: nothing was sent.
    checkAllowed(job, state) {
        const cmd = job.cmd;
        const refuse = text => { throw new VelairError(text, KIND.INPUT, { topic: job.topic, stage: STAGE.LOOKUP }); };
        if (cmd.mode === "heating" && Number(state.heatingDisabled) === 1) refuse("heating is disabled on this unit");
        if (cmd.mode === "cooling" && Number(state.coolingDisabled) === 1) refuse("cooling is disabled on this unit");
        if (cmd.setpoint !== undefined && Number(state.hotelMode) === 1) {
            const [lo, hi] = HOTEL_LIMITS[Number(state.wm)] || SETPOINT_C;
            if (cmd.setpoint < lo || cmd.setpoint > hi) {
                refuse(`hotel mode limits the setpoint to ${this.toUserTemp(lo)}-${this.toUserTemp(hi)} ${this.degrees()}`);
            }
        }
        // Tested on a real unit: a fan change made while the AC is off is
        // dropped a few seconds later, and a mode change switches the AC on.
        // Only refused when the AC clearly says it is off.
        if (cmd.needsOn && Number(state.ps) === 0) {
            refuse(job.topic === "fan"
                ? "the AC is off: the fan can only be set while it's on"
                : "the AC is off: turn it on before changing the mode");
        }
    }

    // command -> settle -> verify, resending once if the AC doesn't show the
    // change and there is time for another round (the settle time plus two
    // request timeouts: the POST and the read-back).
    async sendAndVerify(job) {
        const t = timing.get();
        const cmd = job.cmd;
        for (let sends = 1; ; sends++) {
            if (sends === 1) this.progress(job, "blue", "ring", cmd.label + "…");
            await this.requestWithRetries(job, STAGE.COMMAND);
            this.progress(job, "blue", "dot", cmd.label + " sent, checking");
            const settle = cmd.slowSettle ? t.slowSettle : t.settle;
            await this.sleep(job, settle);

            const reply = await this.readStatus(job, STAGE.VERIFY);
            const wrong = this.mismatchedFields(cmd, reply.RESULT);
            if (wrong.length === 0) return this.confirmed(job, reply, sends);

            const shows = this.describeFields(wrong, reply.RESULT);
            const timeForAnother = now() + settle + 2 * t.requestTimeout < job.deadline;
            if (sends < timing.MAX_SENDS && timeForAnother) {
                this.progress(job, "yellow", "ring", `${cmd.label} not applied (${shows}), resending`);
                continue;
            }
            throw new VelairError(`${cmd.label} not confirmed: AC shows ${shows}`, KIND.DEVICE,
                { topic: job.topic, stage: STAGE.VERIFY, attempts: sends, status: this.decode(reply) });
        }
    }

    // The AC shows the change. Commands with cmd.recheck (mode) are read once
    // more after a few seconds, if the deadline allows: a unit that doesn't
    // support a mode shows it at first and then changes back. Resending
    // wouldn't help (the unit decides), so that is reported at once.
    async confirmed(job, reply, sends) {
        const t = timing.get();
        const cmd = job.cmd;
        if (!cmd.recheck || now() + t.recheck + t.requestTimeout > job.deadline) return this.result(job, reply);

        this.progress(job, "blue", "dot", cmd.label + " applied, checking it holds");
        await this.sleep(job, t.recheck);
        const again = await this.readStatus(job, STAGE.VERIFY);
        const wrong = this.mismatchedFields(cmd, again.RESULT);
        if (wrong.length === 0) return this.result(job, again);
        throw new VelairError(`${cmd.label} not confirmed: AC changed back, shows ${this.describeFields(wrong, again.RESULT)}`,
            KIND.DEVICE, { topic: job.topic, stage: STAGE.VERIFY, attempts: sends, status: this.decode(again) });
    }

    // The status fields the command should have changed but didn't, e.g.
    // ["sp"]; [] when everything matches. Compared as numbers (the AC may
    // send "24" or 24), always in °C.
    mismatchedFields(cmd, state) {
        return Object.keys(cmd.want).filter(k => Number(state[k]) !== cmd.want[k]);
    }

    // Those fields as the AC shows them, for messages: "setpoint=26" (in °F
    // when the unit is set to °F; the fan in the commands' numbering).
    describeFields(fields, state) {
        return fields.map(k => {
            const value = k === "sp" ? this.toUserTemp(state[k]) : k === "fs" ? swapFan(state[k]) : state[k];
            return `${FIELDS[k] || k}=${value}`;
        }).join(", ");
    }

    // A whole-°C value from the AC in the user's chosen temperature unit.
    toUserTemp(celsius) {
        return this.fahrenheit ? cToF(celsius) : celsius;
    }

    degrees() {
        return this.fahrenheit ? "°F" : "°C";
    }

    // GET status (with retries) and check the reply has a RESULT.
    async readStatus(job, stage) {
        const reply = await this.requestWithRetries(job, stage);
        if (!reply.RESULT || typeof reply.RESULT !== "object") {
            throw new VelairError("status reply has no RESULT", KIND.DEVICE, { topic: job.topic, stage });
        }
        return reply;
    }

    // ================================================================ requests

    // One request for the given stage, retried after 2, 4, 8 s while the
    // deadline allows; a refused command only once (MAX_REFUSED_SENDS).
    // Resolves to the reply object (success: true).
    //   "answered"  HTTP 200 with a JSON object: the AC is there. Then
    //               success !== true means it refused; anything else
    //               (timeout, connection error, HTML, other status) means
    //               "not reachable".
    async requestWithRetries(job, stage) {
        const t = timing.get();
        let tries = 0, refusals = 0;
        for (;;) {
            await this.waitForGap(job);
            const res = await this.requestOnce(job, stage);
            const reply = res.body;
            const answered = res.statusCode === 200 && reply !== null && typeof reply === "object";
            if (answered && reply.success === true) {
                this.learnIdentity(reply);
                return reply;
            }

            tries++;
            if (answered) refusals++;
            const delay = t.retryDelays[tries - 1];
            const reason = answered ? "AC refused " + (stage === STAGE.COMMAND ? job.cmd.label : "status read") : "AC not reachable";
            this.log.debug(`job ${job.id} ${stage}: ${res.error || "HTTP " + res.statusCode}${answered ? " (success: " + reply.success + ")" : ""}`);

            // Give up when retries are used up, or when waiting and trying
            // again could run past the job's deadline.
            const refusedTooOften = stage === STAGE.COMMAND && refusals >= timing.MAX_REFUSED_SENDS;
            const outOfTime = delay === undefined || now() + delay + t.requestTimeout > job.deadline;
            if (refusedTooOften || outOfTime) throw this.giveUp(job, stage, reason, res, tries, answered);

            this.progress(job, "yellow", "ring", `${reason}, retry ${tries} in ${+(delay / 1000).toFixed(1)}s`);
            await this.sleep(job, delay);
        }
    }

    // Give the AC's small web server a breather between requests.
    async waitForGap(job) {
        const pause = this.lastRequestEnd + timing.get().requestGap - now();
        if (pause > 0) await this.sleep(job, pause);
    }

    // Send one HTTP request for the stage: POST the command, or GET status.
    // Resolves to client.request()'s result; throws only when cancelled.
    // lastRequestEnd is updated even on failure, so the gap also applies
    // after a timeout.
    async requestOnce(job, stage) {
        const isCommand = stage === STAGE.COMMAND;
        this.log.trace(`job ${job.id} ${stage}: ${isCommand ? "POST " + job.cmd.path : "GET status"}`);
        let res;
        try {
            res = await client.request(this.host, {
                method: isCommand ? "POST" : "GET",
                path: isCommand ? job.cmd.path : "status",
                form: isCommand ? job.cmd.form : null,
                identity: this.identity,
                timeout: timing.get().requestTimeout,
                signal: job.abort.signal
            });
        } finally {
            this.lastRequestEnd = now();
        }
        if (res.cancelled || job.abort.signal.aborted) throw redeployed(job.topic);
        return res;
    }

    // The error for a request that won't be retried again. detail keeps the
    // start of what came back (or the connection error) for troubleshooting.
    // When the AC didn't answer at all, the status line gets the shorter
    // "unreachable (<ip>)".
    giveUp(job, stage, reason, res, tries, answered) {
        const reply = res.body;
        const detail = res.statusCode === 0 ? res.error : (typeof reply === "string" ? reply : JSON.stringify(reply));
        const info = { topic: job.topic, stage, attempts: tries, detail: String(detail).slice(0, DETAIL_MAX) };
        return new VelairError(reason, KIND.DEVICE, info, answered ? undefined : "unreachable (" + this.host + ")");
    }

    // Remember the UID (MAC) and serial from every good reply, for the
    // X-UID / X-serial headers. Refreshed each time, so the headers always
    // match whatever unit currently answers at this address. There is no
    // "expected unit" check: users must give the AC a fixed IP (see README).
    // Only well-formed values are kept; otherwise no headers are sent.
    learnIdentity(reply) {
        const uid = reply.UID, serial = reply.setup && reply.setup.serial;
        if (uid === undefined && serial === undefined) return; // reply without identity: keep what we have
        const valid = typeof uid === "string" && UID_RE.test(uid) && typeof serial === "string" && SERIAL_RE.test(serial);
        this.identity = valid ? { uid, serial } : null;
    }

    // The public status object for a status reply (see convert.js).
    // reply.rawResult, when present, is the AC's own RESULT (see
    // withSteadyMode()): status.raw always shows exactly what the AC sent.
    decode(reply) {
        const status = decode(reply, { name: this.name, fahrenheit: this.fahrenheit });
        if (reply.rawResult) status.raw = reply.rawResult;
        return status;
    }

    // What a successful job resolves to. command is the confirmed command's
    // label (e.g. "setpoint 24°C"), null for a status read.
    result(job, reply) {
        return { status: this.decode(this.withSteadyMode(job, reply)), command: job.cmd ? job.cmd.label : null };
    }

    // Right after power on/off the real unit briefly reports a working mode
    // that isn't one (wm 2), so the confirmed status would say "unknown(2)".
    // Switching power doesn't change the mode: for power commands, an unknown
    // mode is replaced by the one seen at lookup. The decoded status's raw
    // still points at the AC's own fields (see decode()).
    withSteadyMode(job, reply) {
        const r = reply.RESULT, before = job.lookupState;
        if (!job.cmd || job.cmd.want.ps === undefined || !before) return reply;
        if (MODE_NAMES[r.wm] !== undefined || MODE_NAMES[before.wm] === undefined) return reply;
        return Object.assign({}, reply, { RESULT: Object.assign({}, r, { wm: before.wm }), rawResult: r });
    }

    // A wait that redeploy can cancel.
    sleep(job, ms) {
        return new Promise((resolve, reject) => {
            const signal = job.abort.signal;
            if (signal.aborted) return reject(redeployed(job.topic));
            const onAbort = () => { clearTimeout(timer); reject(redeployed(job.topic)); };
            const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
            signal.addEventListener("abort", onAbort, { once: true });
        });
    }

    // ================================================================ redeploy

    // Fail every queued and running job, cancel the running request and any
    // wait, and stop accepting jobs. No timers are left behind.
    close() {
        this.closed = true;
        const jobs = this.queue.splice(0);
        if (this.running) {
            clearTimeout(this.running.watchdog);
            jobs.unshift(this.running);
            this.running = null;
        }
        for (const job of jobs) {
            job.abort.abort();
            if (job.reported) continue;
            job.reported = true;
            job.reject(redeployed(job.topic));
        }
        this.listeners.clear();
    }
}

module.exports = { Unit };
