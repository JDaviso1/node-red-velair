// The example flow (examples/velair-ac-http.json): real HTTP requests to its
// endpoints, running in a test Node-RED against the fake AC; its HTTP helper
// functions run on their own (the 30 s safety timer, the crash reply); and its
// wiring. Replaces the 4 HTTP-tab tests of the original subflow's test script.
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const helper = require("node-red-node-test-helper");
const timing = require("../lib/timing");
const { FakeAC } = require("./fake-ac");

helper.init(require.resolve("node-red"));

// This module's nodes plus the core nodes the example uses. Catch is left out:
// the test helper loads it itself.
const core = p => require(path.join(path.dirname(require.resolve("@node-red/nodes/package.json")), "core", p));
const NODES = [
    require("../nodes/velair-unit.js"), require("../nodes/velair-ac.js"),
    core("function/10-function.js"), core("function/15-change.js"), core("common/20-inject.js"),
    core("common/60-link.js"), core("common/21-debug.js"), core("common/90-comment.js"),
    core("network/21-httpin.js")
];

// node-red-node-test-helper 0.3.x loads its own core modules (catch, status,
// complete) once per *node* of that type, so a flow with two Catch nodes fails
// with "catch already registered". Wrap those loaders so each runs once per
// load (each load gets a new `red`).
// Applied right before each load: every spec file's helper.init() resets them.
function loadCoreOncePerLoad() {
    const mods = helper._nodeModules || {};
    for (const type of Object.keys(mods)) {
        if (mods[type].oncePerLoad) continue;
        const load = mods[type];
        let lastRed = null;
        mods[type] = function (red) {
            if (red === lastRed) return undefined;
            lastRed = red;
            return load(red);
        };
        mods[type].oncePerLoad = true;
    }
}

const FILE = path.join(__dirname, "..", "examples", "velair-ac-http.json");
const flow = () => JSON.parse(fs.readFileSync(FILE, "utf8"));
const byName = (f, type, name) => f.find(n => n.type === type && n.name === name);

// The test helper registers http-in routes on an Express app it doesn't
// serve. This module (loaded like a node module, but registering no node)
// captures that app so the test can serve it on a local port.
let httpNodeApp = null;
function probeModule(RED) {
    httpNodeApp = RED.httpNode;
}

// Objects made inside a vm context have that context's prototypes, so compare
// their JSON rather than with deepStrictEqual.
const sameJSON = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));

// Run one function node's code outside Node-RED (as the reference tests did).
function runFn(func, msg) {
    const timers = [], warns = [], sent = [];
    const sandbox = {
        msg, console,
        node: { warn: m => warns.push(m), status: () => {}, send: o => sent.push(o) },
        env: { get: () => undefined },
        setTimeout: (f, ms) => timers.push({ f, ms })
    };
    const out = vm.runInNewContext("(function(){\n" + func + "\n})()", sandbox);
    return { out, timers, warns, sent };
}
const fakeRes = () => ({ _res: { headersSent: false } });

describe("example flow: HTTP endpoints against the fake AC", function () {
    this.timeout(10000);
    let ac, server, base;

    before(() => timing.setScale(1 / 20));
    after(() => timing.setScale(1));

    beforeEach(async function () {
        ac = await FakeAC.start();
        const f = flow();
        f.find(n => n.type === "velair-unit").host = ac.host;
        loadCoreOncePerLoad();
        await helper.load(NODES.concat([probeModule]), f);
        server = httpNodeApp.listen(0, "127.0.0.1");
        await new Promise(r => server.once("listening", r));
        base = "http://127.0.0.1:" + server.address().port + "/velair/ac/";
        await new Promise(r => setTimeout(r, 50)); // deploy-time check
        ac.requests.length = 0;
    });
    afterEach(async function () {
        await helper.unload();
        if (server) await new Promise(r => server.close(r));
        server = null;
        await ac.stop();
    });

    const call = async (method, route) => {
        const res = await fetch(base + route, { method });
        return { code: res.status, body: await res.json() };
    };

    it("GET status: 200 with the status, ok, command null, no raw", async function () {
        const r = await call("GET", "status");
        assert.strictEqual(r.code, 200);
        assert.strictEqual(r.body.ok, true);
        assert.strictEqual(r.body.command, null);
        assert.strictEqual(r.body.summary, "My AC: OFF · cooling · 26°C (room 28°C)");
        assert.strictEqual(r.body.setpoint, 26);
        assert.ok(!("raw" in r.body));
    });

    it("POST a command: 200 once confirmed", async function () {
        const r = await call("POST", "setpoint/24");
        assert.strictEqual(r.code, 200);
        assert.strictEqual(r.body.command, "setpoint 24°C");
        assert.strictEqual(r.body.setpoint, 24);
        assert.deepStrictEqual(ac.commands, ["set/setpoint p_temp=24"]);
    });

    it("bad input: 400, nothing sent to the AC", async function () {
        const r = await call("POST", "setpoint/40");
        assert.strictEqual(r.code, 400);
        assert.deepStrictEqual(r.body, {
            ok: false, error: 'setpoint must be 16-31 °C, got "40"', summary: 'AC error: setpoint must be 16-31 °C, got "40"'
        });
        assert.strictEqual(ac.requests.length, 0);
    });

    it("AC refuses: 502", async function () {
        ac.refuse = true;
        const r = await call("POST", "power/on");
        assert.strictEqual(r.code, 502);
        assert.strictEqual(r.body.error, "AC refused power on");
    });

    it("not confirmed: 502 with what the AC shows (no raw)", async function () {
        ac.ignore = 99;
        const r = await call("POST", "setpoint/22");
        assert.strictEqual(r.code, 502);
        assert.strictEqual(r.body.error, "setpoint 22°C not confirmed: AC shows setpoint=26");
        assert.strictEqual(r.body.status.setpoint, 26);
        assert.ok(!("raw" in r.body.status));
    });

    it("link-in commands: errors reach AC Error as { error, kind, topic, ... }", async function () {
        const f = flow();
        const errOut = helper.getNode(byName(f, "link out", "AC Error").id);
        const got = new Promise(resolve => errOut.on("input", resolve));
        helper.getNode(byName(f, "change", "AC Set Fan").id).receive({ payload: 9 });
        const msg = await got;
        sameJSON(msg.payload, { error: 'fan must be 0-3, got "9"', kind: "input", topic: "fan", value: 9 });
    });

    it("link-in commands: status reaches AC Status", async function () {
        const f = flow();
        const statusOut = helper.getNode(byName(f, "link out", "AC Status").id);
        const got = new Promise(resolve => statusOut.on("input", resolve));
        helper.getNode(byName(f, "change", "AC Power On").id).receive({ payload: "" });
        const msg = await got;
        assert.strictEqual(msg.command, "power on");
        assert.strictEqual(msg.payload.power, "on");
    });
});

describe("example flow: HTTP helper functions", function () {
    const f = flow();
    const func = name => byName(f, "function", name).func;

    it("HTTP → command maps routes and answers 504 if nothing replied within 30 s", function () {
        let r = runFn(func("HTTP → command"), { req: { params: { action: "setpoint", value: "24" } }, res: fakeRes() });
        assert.deepStrictEqual([r.out[0].topic, r.out[0].payload, r.out[1]], ["setpoint", "24", null]);
        r = runFn(func("HTTP → command"), { req: { params: {} }, res: fakeRes() });
        assert.strictEqual(r.out[0].topic, "status");
        assert.strictEqual(r.timers[0].ms, 30000);
        r.timers[0].f();
        assert.strictEqual(r.sent[0][1].statusCode, 504);
        const res = fakeRes();
        r = runFn(func("HTTP → command"), { req: { params: {} }, res });
        res._res.headersSent = true;
        r.timers[0].f();
        assert.strictEqual(r.sent.length, 0, "no 504 once already answered");
    });

    it("Make HTTP reply: codes, no raw, nothing for non-HTTP or already-answered messages", function () {
        const ok = runFn(func("Make HTTP reply"), { res: fakeRes(), command: "power on", payload: { power: "on", summary: "x", raw: {} } }).out;
        assert.strictEqual(ok.statusCode, 200);
        assert.strictEqual(ok.payload.ok, true);
        assert.ok(!("raw" in ok.payload));
        sameJSON(ok.headers, { "Content-Type": "application/json" });
        const codes = { input: 400, device: 502, internal: 500 };
        for (const k of Object.keys(codes)) {
            assert.strictEqual(runFn(func("Make HTTP reply"), { res: fakeRes(), payload: { error: "e", kind: k } }).out.statusCode, codes[k]);
        }
        assert.strictEqual(runFn(func("Make HTTP reply"), { payload: { power: "on" } }).out, null);
        const res = fakeRes(); res._res.headersSent = true;
        assert.strictEqual(runFn(func("Make HTTP reply"), { res, payload: { power: "on" } }).out, null);
    });

    it("Crash → HTTP 500 answers a caught error", function () {
        const r = runFn(func("Crash → HTTP 500"), { res: fakeRes(), error: { message: "bad" } }).out;
        assert.strictEqual(r.statusCode, 500);
        assert.match(r.payload.error, /bad/);
        assert.strictEqual(runFn(func("Crash → HTTP 500"), { error: { message: "bad" } }).out, null);
    });

    it("Error → payload works without velairError (kind internal)", function () {
        const r = runFn(func("Error → payload"), { topic: "power", error: { message: "boom" } }).out;
        sameJSON(r.payload, { error: "boom", kind: "internal", topic: "power" });
    });
});

describe("example flow: sources", function () {
    it("the JSON's function code matches examples/src/ (run `npm run build:example` after editing)", function () {
        const { build } = require("../scripts/build-example");
        assert.ok(fs.readFileSync(FILE, "utf8") === build(), "examples/velair-ac-http.json is out of date");
    });
});

describe("example flow: wiring", function () {
    const f = flow();
    const ids = new Set(f.map(n => n.id));
    const name = id => (f.find(n => n.id === id) || {}).name;

    it("has unique ids, and every wire, scope and unit points at an existing node", function () {
        assert.strictEqual(ids.size, f.length);
        for (const n of f) {
            (n.wires || []).forEach(port => port.forEach(w => assert.ok(ids.has(w), `${n.name}: wire to missing ${w}`)));
            (n.scope || []).forEach(s => assert.ok(ids.has(s), `${n.name}: scope has missing ${s}`));
            if (n.type === "velair-ac") assert.strictEqual(f.find(x => x.id === n.unit).type, "velair-unit");
        }
    });

    it("the Catch nodes cover the right nodes", function () {
        assert.deepStrictEqual(byName(f, "catch", "AC errors").scope.map(name), ["Velair AC"]);
        assert.deepStrictEqual(byName(f, "catch", "HTTP helpers").scope.map(name).sort(),
            ["Error → payload", "HTTP → command", "Make HTTP reply"]);
    });

    it("the HTTP endpoints keep the reference paths", function () {
        const http = f.filter(n => n.type === "http in").map(n => n.method + " " + n.url).sort();
        assert.deepStrictEqual(http, ["get /velair/ac/status", "post /velair/ac/:action/:value"]);
    });

    it("uses a dummy address and no leftovers from the subflow", function () {
        assert.strictEqual(f.find(n => n.type === "velair-unit").host, "192.168.0.50");
        const text = JSON.stringify(f);
        assert.ok(!/subflow/i.test(text), "mentions the subflow");
        assert.ok(!/expected unit|wrong unit/i.test(text), "mentions the dropped unit ID check");
    });
});
