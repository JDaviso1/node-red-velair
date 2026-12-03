// The nodes wired into Node-RED: commands, Catch errors, shared units.
"use strict";

const assert = require("assert");
const helper = require("node-red-node-test-helper");
const timing = require("../lib/timing");
const unitNode = require("../nodes/velair-unit.js");
const acNode = require("../nodes/velair-ac.js");
const { FakeAC } = require("./fake-ac");

helper.init(require.resolve("node-red"));

describe("velair nodes: commands through Node-RED", function () {
    this.timeout(10000);
    let ac;

    before(() => timing.setScale(1 / 20));
    after(() => timing.setScale(1));
    beforeEach(async function () { ac = await FakeAC.start(); });
    afterEach(async function () {
        await helper.unload();
        await ac.stop();
    });

    function flow(nodes) {
        return [
            { id: "u1", type: "velair-unit", name: "Test AC", host: ac.host, tempUnit: "C" },
            { id: "out", type: "helper" },
            { id: "c1", type: "catch", scope: null, uncaught: false, wires: [["err"]] },
            { id: "err", type: "helper" }
        ].concat(nodes);
    }
    const next = id => new Promise(resolve => helper.getNode(id).once("input", resolve));
    const settled = () => new Promise(r => setTimeout(r, 50)); // let the deploy-time check finish

    it("confirms a command and outputs the status, keeping msg.res", async function () {
        await helper.load([unitNode, acNode], flow([{ id: "n1", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] }]));
        await settled();
        const got = next("out");
        helper.getNode("n1").receive({ topic: "setpoint", payload: 24, res: { tag: "http" } });
        const msg = await got;
        assert.strictEqual(msg.command, "setpoint 24°C");
        assert.strictEqual(msg.payload.setpoint, 24);
        assert.strictEqual(msg.topic, "status");
        assert.strictEqual(msg.res.tag, "http");
    });

    it("fixed actions ignore msg.topic (and the payload for power on/off)", async function () {
        await helper.load([unitNode, acNode], flow([
            { id: "n1", type: "velair-ac", unit: "u1", action: "power-on", wires: [["out"]] },
            { id: "n2", type: "velair-ac", unit: "u1", action: "fan", wires: [["out"]] }]));
        await settled();
        let got = next("out");
        helper.getNode("n1").receive({ topic: "whatever", payload: "off" });
        assert.strictEqual((await got).command, "power on");
        got = next("out");
        helper.getNode("n2").receive({ topic: "mode", payload: 1 });
        assert.strictEqual((await got).command, "fan 1");
    });

    it("AC problems go to Catch with velairError.kind 'device' and the original msg", async function () {
        ac.refuse = true;
        await helper.load([unitNode, acNode], flow([{ id: "n1", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] }]));
        await settled();
        const got = next("err");
        helper.getNode("n1").receive({ topic: "power", payload: "on", res: { tag: "http" } });
        const msg = await got;
        assert.strictEqual(msg.error.message, "AC refused power on");
        assert.strictEqual(msg.velairError.kind, "device");
        assert.strictEqual(msg.velairError.stage, "command");
        assert.strictEqual(msg.res.tag, "http");
        assert.strictEqual(msg.topic, "power");
    });

    it("unit refusals go to Catch with kind 'input'", async function () {
        ac.state.hotelMode = 1;
        await helper.load([unitNode, acNode], flow([{ id: "n1", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] }]));
        await settled();
        const got = next("err");
        helper.getNode("n1").receive({ topic: "setpoint", payload: 30 });
        const msg = await got;
        assert.strictEqual(msg.velairError.kind, "input");
        assert.strictEqual(ac.commands.length, 0);
    });

    it("two canvas nodes on the same AC take turns", async function () {
        await helper.load([unitNode, acNode], flow([
            { id: "n1", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] },
            { id: "n2", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] }]));
        await settled();
        ac.requests.length = 0;
        const outs = [];
        const both = new Promise(resolve => helper.getNode("out").on("input", m => { outs.push(m.command); if (outs.length === 2) resolve(); }));
        helper.getNode("n1").receive({ topic: "power", payload: "on" });
        helper.getNode("n2").receive({ topic: "fan", payload: 3 });
        await both;
        assert.deepStrictEqual(outs, ["power on", "fan 3"]);
        assert.deepStrictEqual(ac.requests.map(r => r.method + " " + r.path),
            ["GET status", "POST power/on", "GET status", "GET status", "POST set/fan", "GET status"]);
    });
});
