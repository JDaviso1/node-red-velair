// Status decoding (lib/convert.js): odd values from the AC degrade to null.
"use strict";

const assert = require("assert");
const { decode, num } = require("../lib/convert");

const reply = result => ({ success: true, UID: "aa:bb:cc:00:11:22", setup: { serial: "INN000000" }, sw: { V: "20.0.0" },
    net: { ip: "192.168.0.50" }, RESULT: Object.assign({ ps: 1, wm: 1, sp: 24, t: 27, fs: 2, nm: 0, a: [], wifi_signal: -58 }, result) });

describe("convert: decoding odd status values", function () {
    it("num(): finite numbers only", function () {
        assert.deepStrictEqual([num(24), num("24"), num(" 7 "), num(-58)], [24, 24, 7, -58]);
        for (const bad of [null, undefined, "", "  ", true, false, "abc", NaN, Infinity, {}, "1e999"]) {
            assert.strictEqual(num(bad), null, String(bad));
        }
    });

    it("a room temperature outside -20..60 °C is a sensor fault: null", function () {
        assert.strictEqual(decode(reply({ t: -127 })).roomTemp, null);
        assert.strictEqual(decode(reply({ t: 255 })).roomTemp, null);
        assert.strictEqual(decode(reply({ t: 60 })).roomTemp, 60);
        assert.strictEqual(decode(reply({ t: -20 })).roomTemp, -20);
    });

    it("missing or non-numeric fields come out as null, and the summary shows '?'", function () {
        const s = decode(reply({ sp: undefined, t: "", fs: "x", wifi_signal: null }), { name: "Test AC" });
        assert.deepStrictEqual([s.setpoint, s.roomTemp, s.fan, s.wifiSignal], [null, null, null, null]);
        assert.strictEqual(s.summary, "Test AC: ON · cooling · ? (room ?)");
        assert.strictEqual(s.raw.fs, "x", "raw keeps what the AC sent");
    });

    it("°F: nulls stay null, numbers convert", function () {
        const s = decode(reply({ t: 999, sp: "24" }), { name: "Test AC", fahrenheit: true });
        assert.strictEqual(s.roomTemp, null);
        assert.strictEqual(s.setpoint, 75);
        assert.strictEqual(s.summary, "Test AC: ON · cooling · 75°F (room ?)");
    });

    it("fan: the status's 1 and 2 are swapped into the commands' numbering; raw keeps the AC's value", function () {
        const fans = [0, 1, 2, 3, "2"].map(fs => decode(reply({ fs })).fan);
        assert.deepStrictEqual(fans, [0, 2, 1, 3, 1]);
        assert.strictEqual(decode(reply({ fs: 2 })).raw.fs, 2);
    });

    it("numeric strings become numbers; non-array alarms become []; non-string ids are dropped", function () {
        const r = reply({ fs: "3", a: "E1" });
        r.setup.serial = 12345; r.sw = null; r.net = { ip: 7 };
        const s = decode(r);
        assert.strictEqual(s.fan, 3);
        assert.deepStrictEqual(s.alarms, []);
        assert.deepStrictEqual([s.serial, s.firmware, s.ip], [undefined, undefined, undefined]);
    });
});
