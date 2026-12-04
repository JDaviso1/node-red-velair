// The queue and state machine (lib/unit.js) against the fake AC.
//
// Ports the 15 module scenarios of the original subflow's test script
// (numbered R1-R15 below, in its order), plus tests for what is new in the module.
// All delays run at 1/20 speed: 25 s deadline = 1.25 s, 4 s timeout = 200 ms.
"use strict";

const assert = require("assert");
const timing = require("../lib/timing");
const { Unit } = require("../lib/unit");
const { FakeAC } = require("./fake-ac");

const SCALE = 1 / 20;
const SLACK = 150; // ms of scheduling jitter allowed on timing assertions
const UID = "aa:bb:cc:00:11:22";

describe("unit: queue and state machine", function () {
    this.timeout(10000);
    let ac, unit, warns;

    before(() => timing.setScale(SCALE));
    after(() => timing.setScale(1));

    async function setup(acOpts, unitOpts) {
        ac = await FakeAC.start(acOpts);
        warns = [];
        unit = new Unit(Object.assign({
            host: ac.host, name: "Test AC",
            log: { debug() {}, trace() {}, warn: m => warns.push(m) }
        }, unitOpts || {}));
    }
    afterEach(async function () {
        if (unit) unit.close();
        if (ac) await ac.stop();
        unit = ac = null;
    });

    const t = () => timing.get();
    const calls = () => ac.requests.map(r => r.method + " " + r.path);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    async function failure(promise) {
        try { await promise; } catch (e) { return e; }
        throw new Error("expected the job to fail");
    }
    // Run a job and measure how long it took.
    async function timed(promise) {
        const start = Date.now();
        let err = null, result = null;
        try { result = await promise; } catch (e) { err = e; }
        return { err, result, ms: Date.now() - start };
    }

    // ---- R1-R15: the reference scenarios ----

    it("R1 status read: one GET, decoded status", async function () {
        await setup();
        const { status, command } = await unit.submit("status");
        assert.deepStrictEqual(calls(), ["GET status"]);
        assert.deepStrictEqual(
            [status.power, status.on, status.mode, status.setpoint, status.roomTemp, status.fan, status.night],
            ["off", false, "cooling", 26, 28, 1, false]); // the AC's fs 2 is fan 1 (moon)
        assert.strictEqual(status.summary, "Test AC: OFF · cooling · 26°C (room 28°C)");
        assert.strictEqual(status.firmware, "20.0.0");
        assert.strictEqual(command, null);
    });

    it("R2 power on: lookup, POST with identity headers, read-back after the settle time, confirmed", async function () {
        await setup();
        const { status, command } = await unit.submit("power", "on");
        assert.deepStrictEqual(calls(), ["GET status", "POST power/on", "GET status"]);
        assert.strictEqual(ac.requests[1].headers["x-uid"], UID);
        assert.strictEqual(ac.requests[1].headers["x-serial"], "INN000000");
        assert.ok(ac.requests[2].at - ac.requests[1].at >= t().settle - 5, "read-back waits for the AC to apply");
        assert.strictEqual(status.power, "on");
        assert.strictEqual(command, "power on");
    });

    it("R3 every command sends the right request and is confirmed", async function () {
        const cases = [
            ["power", false, "power/off", "", s => s.ps === 0, { ps: 1 }],
            ["mode", " Heating ", "set/mode/heating", "", s => s.wm === 0, { ps: 1 }],
            ["mode", "fanonly", "set/mode/fanonly", "", s => s.wm === 4, { ps: 1 }],
            ["mode", "auto", "set/mode/auto", "", s => s.wm === 5, { ps: 1 }],
            ["setpoint", "24", "set/setpoint", "p_temp=24", s => s.sp === 24],
            ["setpoint", 23.6, "set/setpoint", "p_temp=24", s => s.sp === 24],
            ["fan", 0, "set/fan", "value=0", s => s.fs === 0, { ps: 1 }],
            ["fan", 1, "set/fan", "value=1", s => s.fs === 2, { ps: 1 }], // status numbering swaps 1 and 2
            ["night", "on", "set/feature/night", "value=1", s => s.nm === 1]
        ];
        for (const [topic, payload, path, body, check, state] of cases) {
            await setup({ state: state || {} });
            await unit.submit(topic, payload);
            const post = ac.requests[1];
            assert.strictEqual(post.method + " " + post.path, "POST " + path, topic);
            assert.strictEqual(post.body, body, topic);
            assert.ok(check(ac.state), topic + " not applied");
            unit.close(); await ac.stop();
        }
        unit = ac = null;
    });

    it("R4 bad input is rejected without contacting the AC", async function () {
        await setup();
        const bad = [["setpoint", 35], ["setpoint", 15], ["setpoint", "abc"], ["setpoint", ""], ["setpoint", true],
            ["fan", 4], ["fan", -1], ["mode", "cold"], ["mode", "dehumidification"], ["power", "maybe"],
            ["night", 2], ["reboot", 1], [undefined, "on"]];
        for (const [topic, payload] of bad) {
            const e = await failure(unit.submit(topic, payload));
            assert.strictEqual(e.kind, "input", `${topic}=${payload}`);
        }
        assert.strictEqual(ac.requests.length, 0);
        const noIp = new Unit({ host: "", name: "x" });
        const e = await failure(noIp.submit("status"));
        assert.match(e.message, /IP address not set/);
        assert.strictEqual(e.kind, "input");
    });

    it("R5 AC briefly unreachable (module reboot): retried and succeeds", async function () {
        await setup();
        ac.hangFor(5000 * SCALE);
        const { status } = await unit.submit("power", "on");
        assert.strictEqual(status.power, "on");
        assert.ok(calls().filter(c => c === "GET status").length >= 3, "lookup was retried");
    });

    it("R6 AC down: fails with 'AC not reachable' within the deadline, without sending the command; queue freed", async function () {
        await setup({ blackhole: true });
        const r = await timed(unit.submit("power", "on"));
        assert.strictEqual(r.err.message, "AC not reachable");
        assert.strictEqual(r.err.kind, "device");
        assert.strictEqual(r.err.info.stage, "lookup");
        assert.ok(r.ms <= t().maxAge + SLACK, "took " + r.ms + " ms");
        assert.ok(!calls().includes("POST power/on"), "never sent the command blind");
        assert.match(unit.lastStatus.text, /^unreachable \(127\.0\.0\.1:\d+\)$/);
        ac.blackhole = false;
        await unit.submit("status"); // next job runs
    });

    it("R6b connection refused: also 'AC not reachable'", async function () {
        await setup({ down: true });
        const e = await failure(unit.submit("status"));
        assert.strictEqual(e.message, "AC not reachable");
        assert.ok(ac.requests.length >= 2, "retried");
    });

    it("R7 command silently ignored once: resent and then confirmed", async function () {
        await setup({ ignore: 1 });
        const { status } = await unit.submit("setpoint", 22);
        assert.deepStrictEqual(calls(), ["GET status", "POST set/setpoint", "GET status", "POST set/setpoint", "GET status"]);
        assert.strictEqual(status.setpoint, 22);
    });

    it("R8 command always ignored: 2 sends (one resend), then 'not confirmed' with the AC's actual status", async function () {
        await setup({ ignore: 99 });
        const r = await timed(unit.submit("setpoint", 22));
        assert.strictEqual(calls().filter(c => c === "POST set/setpoint").length, 2);
        assert.strictEqual(r.err.message, "setpoint 22°C not confirmed: AC shows setpoint=26");
        assert.strictEqual(r.err.kind, "device");
        assert.strictEqual(r.err.info.status.setpoint, 26);
        assert.strictEqual(r.err.info.attempts, 2);
        assert.ok(r.ms <= t().maxAge + SLACK);
    });

    it("R9 AC refuses the command: retried once (2 sends), then reported as refused", async function () {
        await setup({ refuse: true });
        const e = await failure(unit.submit("power", "on"));
        assert.strictEqual(e.message, "AC refused power on");
        assert.strictEqual(e.info.stage, "command");
        assert.strictEqual(e.info.attempts, 2);
        assert.strictEqual(ac.commands.length, 2);
        assert.ok(!calls().slice(1).includes("GET status"), "never verified a refused command");
    });

    it("R10 any unit at the address is accepted; its own UID/serial go in the headers", async function () {
        // The reference refused a different UID; the module has no expected-UID
        // setting (users must give the AC a fixed IP), so this is what's left.
        await setup({ uid: "AA:BB:CC:DD:EE:FF", serial: "INN999999" });
        await unit.submit("power", "on");
        assert.strictEqual(ac.requests[1].headers["x-uid"], "AA:BB:CC:DD:EE:FF");
        assert.strictEqual(ac.requests[1].headers["x-serial"], "INN999999");
        // A different unit now answers: the headers follow it.
        ac.uid = "aa:bb:cc:44:55:66"; ac.serial = "INN111111";
        await unit.submit("status");
        await unit.submit("status");
        assert.strictEqual(ac.requests[4].headers["x-uid"], "aa:bb:cc:44:55:66");
    });

    it("R11 heating/cooling disabled and hotel-mode limits refuse the command up front", async function () {
        await setup({ state: { heatingDisabled: 1 } });
        let e = await failure(unit.submit("mode", "heating"));
        assert.strictEqual(e.message, "heating is disabled on this unit");
        assert.strictEqual(e.kind, "input");
        assert.ok(!calls().some(c => c.startsWith("POST")));

        ac.state.heatingDisabled = 0; ac.state.coolingDisabled = 1;
        e = await failure(unit.submit("mode", "cooling"));
        assert.strictEqual(e.message, "cooling is disabled on this unit");

        ac.state.coolingDisabled = 0; ac.state.hotelMode = 1; ac.state.wm = 1;
        e = await failure(unit.submit("setpoint", 30));
        assert.strictEqual(e.message, "hotel mode limits the setpoint to 22-28 °C");
        ac.state.wm = 0;
        e = await failure(unit.submit("setpoint", 25));
        assert.strictEqual(e.message, "hotel mode limits the setpoint to 16-24 °C");
        ac.state.wm = 1;
        const { status } = await unit.submit("setpoint", 25);
        assert.strictEqual(status.setpoint, 25);
        assert.strictEqual(calls().filter(c => c.startsWith("POST")).length, 1);
    });

    it("AC off: mode is refused without sending; fan and setpoint work and the AC stays off", async function () {
        await setup({ echoFor: t().settle + 100 }); // the fake starts off (ps 0)
        const e = await failure(unit.submit("mode", "auto"));
        assert.strictEqual(e.message, "the AC is off: turn it on before changing the mode");
        assert.strictEqual(e.kind, "input");
        assert.strictEqual(e.info.stage, "lookup");
        assert.ok(!calls().some(c => c.startsWith("POST")), "nothing sent");

        let { status } = await unit.submit("fan", 3);
        assert.deepStrictEqual([status.fan, status.on], [3, false]);
        ({ status } = await unit.submit("fan", 1)); // the swapped value, while off
        assert.deepStrictEqual([status.fan, status.raw.fs, status.on], [1, 2, false]);
        ({ status } = await unit.submit("setpoint", 24));
        assert.deepStrictEqual([status.setpoint, status.on], [24, false]);
        assert.deepStrictEqual(ac.commands, ["set/fan value=3", "set/fan value=1", "set/setpoint p_temp=24"], "each sent once");
    });

    it("mode: read again after the recheck wait; a mode the unit drops is 'not confirmed'", async function () {
        await setup({ state: { ps: 1 }, unsupportedModes: ["fanonly"], revertAfter: t().settle + 100 });
        const ok = await timed(unit.submit("mode", "auto"));
        assert.strictEqual(ok.result.status.mode, "auto");
        assert.ok(ok.ms >= t().settle + t().recheck - 5, "waited for the recheck");
        assert.deepStrictEqual(calls(), ["GET status", "POST set/mode/auto", "GET status", "GET status"]);

        ac.requests.length = 0;
        const e = await failure(unit.submit("mode", "fanonly"));
        assert.strictEqual(e.message, "mode fanonly not confirmed: AC changed back, shows mode=5");
        assert.strictEqual(e.kind, "device");
        assert.strictEqual(e.info.stage, "verify");
        assert.strictEqual(e.info.status.mode, "auto");
        assert.deepStrictEqual(ac.commands, ["set/mode/fanonly"], "not resent");
    });

    it("power on/off: a momentary unknown mode (wm 2) is reported as the mode seen at lookup; raw keeps it", async function () {
        await setup({ state: { ps: 1 }, powerGlitch: 1000 });
        const { status } = await unit.submit("power", "off");
        assert.strictEqual(status.mode, "cooling");
        assert.strictEqual(status.summary, "Test AC: OFF · cooling · 26°C (room 28°C)");
        assert.strictEqual(status.raw.wm, 2);
        // a plain status read still shows what the AC says
        assert.strictEqual((await unit.submit("status")).status.mode, "unknown(2)");
    });

    it("fan: checked after the slow settle, in the commands' numbering; the echo causes no resend", async function () {
        // The fake echoes the written value for longer than the normal settle
        // time but less than the slow one, like the real unit.
        await setup({ state: { ps: 1 }, echoFor: t().settle + 100 });
        for (const f of [0, 1, 2, 3]) {
            ac.requests.length = 0;
            const r = await timed(unit.submit("fan", f));
            assert.ifError(r.err);
            assert.strictEqual(r.result.status.fan, f, "output fan " + f);
            assert.strictEqual(r.result.status.raw.fs, { 0: 0, 1: 2, 2: 1, 3: 3 }[f], "raw keeps the AC's value");
            assert.deepStrictEqual(ac.commands, ["set/fan value=" + f], "sent once");
            assert.ok(r.ms >= t().slowSettle - 5, "waited for the slow settle");
        }
    });

    it("fan: a change the AC doesn't make is resent once, then reported in the commands' numbering", async function () {
        await setup({ state: { ps: 1, fs: 1 }, ignore: 99 }); // fs 1 = fan 2 (one fan)
        const e = await failure(unit.submit("fan", 3));
        assert.strictEqual(e.message, "fan 3 not confirmed: AC shows fan=2");
        assert.strictEqual(e.info.status.fan, 2);
        assert.strictEqual(ac.commands.length, 2);
    });

    it("night: on moves the fan to 1 (moon), off to 0 (AUTO); the returned status shows it", async function () {
        await setup({ state: { ps: 1, fs: 1 }, echoFor: t().settle + 100 });
        let { status } = await unit.submit("night", "on");
        assert.deepStrictEqual([status.night, status.fan], [true, 1]);
        ({ status } = await unit.submit("night", "off"));
        assert.deepStrictEqual([status.night, status.fan], [false, 0]);
        assert.strictEqual(ac.commands.length, 2, "no resends");
    });

    it("R12 simultaneous commands run one at a time, in order, and all succeed", async function () {
        await setup();
        const results = await Promise.all([
            unit.submit("power", "on"), unit.submit("setpoint", 24), unit.submit("fan", 3)]);
        assert.deepStrictEqual(calls(), ["GET status", "POST power/on", "GET status", "GET status", "POST set/setpoint",
            "GET status", "GET status", "POST set/fan", "GET status"]);
        assert.deepStrictEqual(results.map(r => r.command), ["power on", "setpoint 24°C", "fan 3"]);
    });

    it("R13 jobs stuck behind a dead AC give up by their own deadline; none starts with < 5 s left", async function () {
        await setup({ blackhole: true });
        const results = await Promise.all([
            timed(unit.submit("power", "on")), timed(unit.submit("status")), timed(unit.submit("fan", 1))]);
        results.forEach(r => {
            assert.ok(r.err, "should fail");
            assert.ok(r.ms <= t().maxAge + SLACK, r.err.message + " took " + r.ms + " ms");
        });
        assert.strictEqual(results[0].err.message, "AC not reachable");
        assert.strictEqual(results[1].err.message, "AC not reachable");
        assert.strictEqual(results[2].err.message, "timed out waiting for earlier AC commands");
        // Job 1: 3 tries; job 2: 1 try with ~7 s left; job 3 never started (~3 s left).
        assert.strictEqual(ac.requests.length, 4);
    });

    it("R14 a job that never finishes is released after 35 s with a warning", async function () {
        await setup();
        const run = unit.run;
        unit.run = function () { unit.run = run; return new Promise(() => {}); }; // hangs forever
        const r = await timed(unit.submit("status"));
        assert.match(r.err.message, /never finished/);
        assert.strictEqual(r.err.kind, "internal");
        assert.ok(r.ms >= t().stuck - 5);
        assert.ok(warns.some(w => /never finished; releasing the queue/.test(w)));
        await unit.submit("status"); // queue released
    });

    it("R15 unexpected exception: internal error, and the queue keeps working", async function () {
        await setup();
        const run = unit.run;
        unit.run = function () { unit.run = run; throw new Error("boom"); }; // synchronous throw
        let e = await failure(unit.submit("power", "on"));
        assert.strictEqual(e.message, "internal error: boom");
        assert.strictEqual(e.kind, "internal");
        await unit.submit("status");

        const check = unit.checkAllowed;
        unit.checkAllowed = function () { unit.checkAllowed = check; throw new TypeError("bad"); }; // mid-job
        e = await failure(unit.submit("power", "on"));
        assert.strictEqual(e.message, "internal error: bad");
        await unit.submit("status");
    });

    // ---- new in the module ----

    it("°F: 76 °F is sent as 24 °C, confirmed by reading back 24 °C, output in °F", async function () {
        await setup({}, { fahrenheit: true });
        const { status, command } = await unit.submit("setpoint", 76);
        assert.strictEqual(ac.requests[1].body, "p_temp=24");
        assert.strictEqual(command, "setpoint 76°F");
        assert.strictEqual(status.setpoint, 75); // 24 °C = 75.2 °F
        assert.strictEqual(status.roomTemp, 82);
    });

    it("°F: errors show °F values", async function () {
        await setup({ ignore: 99 }, { fahrenheit: true });
        let e = await failure(unit.submit("setpoint", 72));
        assert.strictEqual(e.message, "setpoint 72°F not confirmed: AC shows setpoint=79");
        assert.strictEqual(e.info.status.setpoint, 79);
        ac.state.hotelMode = 1;
        e = await failure(unit.submit("setpoint", 86));
        assert.strictEqual(e.message, "hotel mode limits the setpoint to 72-82 °F");
    });

    it("redeploy mid-command: running and queued jobs fail, nothing more is sent, no timers left", async function () {
        await setup();
        const first = timed(unit.submit("power", "on"));
        const second = timed(unit.submit("status"));
        while (ac.commands.length === 0) await wait(5); // the POST has arrived; now in the settle wait
        unit.close();
        const [a, b] = await Promise.all([first, second]);
        assert.strictEqual(a.err.message, "node redeployed");
        assert.strictEqual(b.err.message, "node redeployed");
        const sent = ac.requests.length;
        await wait(t().settle + t().requestTimeout + 50);
        assert.strictEqual(ac.requests.length, sent, "nothing sent after close");
        assert.match((await failure(unit.submit("status"))).message, /node redeployed/);
    });

    it("redeploy while a request is hanging cancels it", async function () {
        await setup({ blackhole: true });
        const job = timed(unit.submit("status"));
        while (ac.requests.length === 0) await wait(5);
        unit.close();
        const r = await job;
        assert.strictEqual(r.err.message, "node redeployed");
        assert.ok(r.ms < t().requestTimeout, "didn't wait for the request timeout");
    });

    it("status line: progress goes to the sending node, the outcome to every node", async function () {
        await setup();
        const seen = [], progress = [];
        unit.addListener(s => seen.push(s.text));
        await unit.submit("setpoint", 24, s => progress.push(s.text));
        assert.deepStrictEqual(progress, ["setpoint 24°C…", "setpoint 24°C sent, checking"]);
        assert.deepStrictEqual(seen, ["checking…", "ready · OFF · cooling · 24°C (room 28°C)"]);
        await failure(unit.submit("fan", 9, s => progress.push(s.text)));
        assert.strictEqual(progress[2], `fan must be 0-3, got "9"`);
        assert.strictEqual(seen.length, 2, "bad input isn't broadcast");
    });

    // ---- robustness (unattended running) ----

    it("a status line that throws doesn't stall the queue or escape as an unhandled rejection", async function () {
        const escaped = [];
        const onUnhandled = e => escaped.push(e);
        process.on("unhandledRejection", onUnhandled);
        try {
            await setup();
            unit.addListener(() => { throw new Error("status broke"); });
            await unit.submit("status", null, () => { throw new Error("progress broke"); });
            await unit.submit("power", "on");
            ac.refuse = true;
            await failure(unit.submit("power", "off"));
            ac.refuse = false;
            await unit.submit("status");
            await wait(20);
            assert.strictEqual(escaped.length, 0);
            assert.ok(warns.some(w => /status update failed: status broke/.test(w)));
        } finally {
            process.removeListener("unhandledRejection", onUnhandled);
        }
    });

    it("a wall-clock jump (Pi syncing its time after a power cut) doesn't expire jobs", async function () {
        await setup({ ignore: 1 }); // a resend, so the deadline is checked mid-job
        const realNow = Date.now;
        try {
            const job = unit.submit("setpoint", 22);
            Date.now = () => realNow() + 3 * 24 * 3600 * 1000; // 3 days forward
            const queued = unit.submit("status"); // arrives after the jump
            const { status } = await job;
            assert.strictEqual(status.setpoint, 22);
            await queued;
            Date.now = () => realNow() - 3 * 24 * 3600 * 1000; // and back
            await unit.submit("status");
        } finally {
            Date.now = realNow;
        }
    });

    it("a malformed identity from the AC is not sent as headers (no lock-out)", async function () {
        await setup({ uid: "café☃", serial: "INN\n000" });
        await unit.submit("status");
        await unit.submit("status");
        assert.strictEqual(unit.identity, null);
        assert.ok(!("x-uid" in ac.requests[1].headers));
        // a good unit at the address again: its identity is used
        ac.uid = UID; ac.serial = "INN000000";
        await unit.submit("status");
        await unit.submit("status");
        assert.strictEqual(ac.requests[3].headers["x-uid"], UID);
    });

    it("at most 10 jobs wait per AC; more are refused at once", async function () {
        await setup({ blackhole: true });
        const jobs = [];
        for (let i = 0; i < 11; i++) jobs.push(unit.submit("status").catch(e => e)); // 1 running + 10 waiting
        const shown = [];
        const extra = await failure(unit.submit("fan", 1, s => shown.push(s.text)));
        assert.strictEqual(extra.message, "too many queued AC commands");
        assert.strictEqual(extra.kind, "device");
        assert.deepStrictEqual(shown, ["too many queued AC commands"]);
        unit.close();
        await Promise.all(jobs);
    });

    it("leaves a gap of at least 250 ms between requests", async function () {
        await setup();
        await Promise.all([unit.submit("status"), unit.submit("status"), unit.submit("power", "on")]);
        const gap = timing.get().requestGap;
        for (let i = 1; i < ac.requests.length; i++) {
            assert.ok(ac.requests[i].at - ac.requests[i - 1].at >= gap - 2, `request ${i} came too soon`);
        }
    });

    it("an unreadable payload or topic is an input error, not an exception", async function () {
        await setup();
        let e = await failure(unit.submit("mode", Object.create(null)));
        assert.strictEqual(e.kind, "input");
        assert.match(e.message, /unreadable command/);
        e = await failure(unit.submit(Object.create(null), 1));
        assert.strictEqual(e.kind, "input");
        assert.strictEqual(ac.requests.length, 0);
    });

    it("a missing IP address shows on the status line after deploy", async function () {
        const u = new Unit({ host: "", name: "x" });
        const seen = [];
        u.addListener(s => seen.push(s.text));
        u.start();
        await wait(10);
        assert.strictEqual(seen[seen.length - 1], "IP address not set on the Velair unit");
        u.close();
    });
});
