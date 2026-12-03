// Smoke test: both nodes load, and a status read from the fake AC reaches the output.
"use strict";

const assert = require("assert");
const helper = require("node-red-node-test-helper");
const unitNode = require("../nodes/velair-unit.js");
const acNode = require("../nodes/velair-ac.js");
const { FakeAC } = require("./fake-ac");

helper.init(require.resolve("node-red"));

function flow(host, extra) {
    return [
        Object.assign({ id: "u1", type: "velair-unit", name: "Test AC", host: host, tempUnit: "C" }, extra || {}),
        { id: "n1", type: "velair-ac", unit: "u1", action: "topic", wires: [["out"]] },
        { id: "out", type: "helper" },
        { id: "c1", type: "catch", scope: ["n1"], uncaught: false, wires: [["err"]] },
        { id: "err", type: "helper" }
    ];
}

describe("velair nodes: smoke", function () {
    let ac;

    beforeEach(async function () { ac = await FakeAC.start(); });
    afterEach(async function () {
        await helper.unload();
        await ac.stop();
    });

    it("loads both nodes", async function () {
        await helper.load([unitNode, acNode], flow(ac.host));
        const n1 = helper.getNode("n1");
        assert.strictEqual(n1.type, "velair-ac");
        assert.strictEqual(helper.getNode("u1").type, "velair-unit");
    });

    it("reads status and outputs it, keeping other msg properties", async function () {
        await helper.load([unitNode, acNode], flow(ac.host));
        const out = helper.getNode("out");
        const got = new Promise(resolve => out.on("input", resolve));
        helper.getNode("n1").receive({ topic: "status", keep: "me" });
        const msg = await got;
        assert.strictEqual(msg.topic, "status");
        assert.strictEqual(msg.command, null);
        assert.strictEqual(msg.keep, "me");
        assert.strictEqual(msg.payload.summary, "Test AC: OFF · cooling · 26°C (room 28°C)");
        assert.strictEqual(msg.payload.serial, "INN000000");
        assert.strictEqual(msg.payload.raw.sp, 26);
    });

    it("reports temperatures in °F when the unit is set to °F", async function () {
        await helper.load([unitNode, acNode], flow(ac.host, { tempUnit: "F" }));
        const got = new Promise(resolve => helper.getNode("out").on("input", resolve));
        helper.getNode("n1").receive({ topic: "status" });
        const msg = await got;
        assert.strictEqual(msg.payload.setpoint, 79); // 26 °C
        assert.strictEqual(msg.payload.roomTemp, 82); // 28 °C
        assert.strictEqual(msg.payload.summary, "Test AC: OFF · cooling · 79°F (room 82°F)");
    });

    it("sends bad input to Catch with kind 'input', and sends nothing to the AC", async function () {
        await helper.load([unitNode, acNode], flow(ac.host));
        await new Promise(r => setTimeout(r, 100)); // let the deploy-time check finish
        const before = ac.requests.length;
        const got = new Promise(resolve => helper.getNode("err").on("input", resolve));
        helper.getNode("n1").receive({ topic: "setpoint", payload: 40 });
        const msg = await got;
        assert.strictEqual(msg.error.message, 'setpoint must be 16-31 °C, got "40"');
        assert.strictEqual(msg.velairError.kind, "input");
        assert.strictEqual(ac.requests.length, before);
    });

    it("checks the AC on deploy and remembers its identity for headers", async function () {
        await helper.load([unitNode, acNode], flow(ac.host));
        await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(ac.requests.length, 1);
        assert.strictEqual(ac.requests[0].path, "status");
        assert.deepStrictEqual(helper.getNode("u1").unit.identity, { uid: "aa:bb:cc:00:11:22", serial: "INN000000" });
    });
});
