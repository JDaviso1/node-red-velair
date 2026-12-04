// Turns the unit's status reply into the module's public status object
// (msg.payload of every successful message; documented in the node's help and
// the README, so changing a field name is a breaking change).
// Ported from the original Node-RED subflow, plus °F output.
"use strict";

// The unit's "wm" working-mode codes.
const MODE_NAMES = { 0: "heating", 1: "cooling", 3: "dehumidification", 4: "fanonly", 5: "auto" };

// Fan speeds: commands (set/fan) and the wall panel use 0 AUTO, 1 minimum
// (moon), 2 medium (one fan), 3 maximum (two fans). The status field "fs"
// reports 1 and 2 the other way round (seen on Wi-Fi firmware 20.0.0: fan 1
// sent, moon on the panel, fs 2 in the status). The output's "fan" uses the
// command numbering, so what you send is what you read back. The swap is its
// own inverse, so the same table converts both ways.
const FAN_SWAP = { 0: 0, 1: 2, 2: 1, 3: 3 };

// A fan value between the status's and the commands' numbering. Values
// outside 0-3 pass through unchanged.
function swapFan(n) {
    return FAN_SWAP[n] !== undefined ? FAN_SWAP[n] : n;
}

// Whole °C -> whole °F. Non-numbers pass through unchanged.
function cToF(c) {
    const n = Number(c);
    if (c === null || c === undefined || c === "" || !Number.isFinite(n)) return c;
    return Math.round(n * 9 / 5 + 32);
}

// A field from the AC as a finite number, or null when it is missing, empty,
// a boolean or not a number. (Number("") and Number(null) would be 0.)
function num(x) {
    if (x === null || x === undefined || typeof x === "boolean" || (typeof x === "string" && x.trim() === "")) return null;
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
}

// Room temperatures outside this range (°C) are treated as a sensor fault.
const ROOM_MIN = -20, ROOM_MAX = 60;

// reply: the whole JSON reply of GET status; r = reply.RESULT
// opts: { name, fahrenheit }
// Values that are missing or don't make sense come out as null; `raw` keeps
// exactly what the AC sent.
function decode(reply, opts) {
    const name = (opts && opts.name) || "Velair AC";
    const fahrenheit = !!(opts && opts.fahrenheit);
    const r = reply.RESULT;           // the AC's fields: ps, wm, sp, t, fs, nm, a, wifi_signal...
    const on = Number(r.ps) === 1;
    const mode = MODE_NAMES[r.wm] !== undefined ? MODE_NAMES[r.wm] : "unknown(" + r.wm + ")";
    const degrees = fahrenheit ? "°F" : "°C";
    let room = num(r.t);
    if (room !== null && (room < ROOM_MIN || room > ROOM_MAX)) room = null;
    const sp = num(r.sp);
    const setpoint = fahrenheit ? cToF(sp) : sp;
    const roomTemp = fahrenheit ? cToF(room) : room;
    const show = v => (v === null ? "?" : v + degrees);           // for the summary text
    const str = v => (typeof v === "string" ? v : undefined);  // identity fields must be text
    return {
        name: name,
        power: on ? "on" : "off",
        on: on,
        mode: mode,
        setpoint: setpoint,
        roomTemp: roomTemp,
        fan: num(r.fs) === null ? null : swapFan(num(r.fs)),
        night: Number(r.nm) === 1,
        alarms: Array.isArray(r.a) ? r.a : [],
        wifiSignal: num(r.wifi_signal),
        summary: `${name}: ${on ? "ON" : "OFF"} · ${mode} · ${show(setpoint)} (room ${show(roomTemp)})`,
        serial: reply.setup ? str(reply.setup.serial) : undefined,
        ip: reply.net ? str(reply.net.ip) : undefined,
        firmware: reply.sw ? str(reply.sw.V) : undefined,
        raw: r
    };
}

module.exports = { decode, cToF, num, swapFan, MODE_NAMES, ROOM_MIN, ROOM_MAX };
