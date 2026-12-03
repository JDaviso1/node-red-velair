// Input validation (lib/validate.js), ported from check-command.js.
"use strict";

const assert = require("assert");
const { parse } = require("../lib/validate");

describe("validate", function () {
    it("accepts the power forms and is case/space tolerant", function () {
        for (const v of [true, "on", "ON ", "1", 1, "yes"]) assert.deepStrictEqual(parse(" Power", v).cmd.want, { ps: 1 });
        for (const v of [false, "off", "0", 0, "no"]) assert.deepStrictEqual(parse("power", v).cmd.want, { ps: 0 });
        assert.strictEqual(parse("power", "maybe").ok, false);
    });

    it("accepts the four app modes, not dehumidification", function () {
        assert.deepStrictEqual(parse("mode", "Heating").cmd.want, { wm: 0 });
        assert.deepStrictEqual(parse("mode", "fanonly").cmd.want, { wm: 4 });
        assert.strictEqual(parse("mode", "dehumidification").ok, false);
    });

    it("rounds setpoints and enforces 16-31 °C", function () {
        assert.deepStrictEqual(parse("setpoint", "23.6").cmd.form, { p_temp: 24 });
        for (const bad of [15, 32, true, "", null, "abc"]) assert.strictEqual(parse("setpoint", bad).ok, false, String(bad));
    });

    it("converts °F setpoints to whole °C (61-88 °F)", function () {
        const r = parse("setpoint", 76, { fahrenheit: true });
        assert.deepStrictEqual(r.cmd.form, { p_temp: 24 });
        assert.deepStrictEqual(r.cmd.want, { sp: 24 });
        assert.strictEqual(r.cmd.label, "setpoint 76°F");
        assert.strictEqual(parse("setpoint", 61, { fahrenheit: true }).cmd.setpoint, 16);
        assert.strictEqual(parse("setpoint", 88, { fahrenheit: true }).cmd.setpoint, 31);
        assert.strictEqual(parse("setpoint", 60, { fahrenheit: true }).ok, false);
        assert.strictEqual(parse("setpoint", 24, { fahrenheit: true }).ok, false);
    });

    it("validates fan 0-3 and night on/off", function () {
        assert.deepStrictEqual(parse("fan", "3").cmd.form, { value: 3 });
        assert.strictEqual(parse("fan", 4).ok, false);
        assert.deepStrictEqual(parse("night", "on").cmd.form, { value: 1 });
    });

    it("treats status as a read and rejects unknown topics", function () {
        assert.deepStrictEqual(parse("STATUS"), { ok: true, topic: "status", cmd: null });
        assert.match(parse("reboot", 1).error, /unknown action "reboot"/);
    });
});
