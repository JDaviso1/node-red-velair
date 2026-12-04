// Input validation: turns a (topic, value) pair into a job description.
// Ported from the original Node-RED subflow, plus °F support.
//
// parse(topic, value, { fahrenheit }) returns either
//   { ok: true, topic, cmd }   cmd is null for a status read, otherwise
//       { path, form, label, want, mode?, setpoint? }
//         path/form  the unit API request, e.g. "set/setpoint", { p_temp: 24 }
//         want       status fields that prove the command worked, e.g. { sp: 24 }
//         label      text for status lines and errors, e.g. "setpoint 24°C"
//         recheck    true: read status once more a few seconds after the
//                    first confirmation (mode: an unsupported mode is shown,
//                    then dropped)
//         needsOn    true: refused while the AC is off (mode: would switch
//                    the AC on; fan: until tested while off)
//         slowSettle true: verify only after timing.slowSettle (fan, night:
//                    the status echoes the written fan value at first)
//   { ok: false, error }       bad input; nothing must be sent to the AC
"use strict";

const { swapFan } = require("./convert");

// Mode names accepted -> the unit's "wm" (working mode) code. Dehumidification
// (3) exists on the unit, but the Velair app doesn't offer it, so neither do we.
const MODES = { heating: 0, cooling: 1, fanonly: 4, auto: 5 };

// Setpoint range the Velair app allows, and the same range in °F
// (61 °F -> 16 °C and 88 °F -> 31 °C after rounding). SETPOINT_C is also the
// range unit.js applies in hotel mode outside heating/cooling.
const SETPOINT_C = [16, 31];
const SETPOINT_F = [61, 88];

// true/false, "on"/"off", "1"/"0", "yes"/"no" (any case) -> true, false or null.
function toBool(x) {
    if (typeof x === "boolean") return x;
    const s = String(x).toLowerCase().trim();
    if (["on", "true", "1", "yes"].includes(s)) return true;
    if (["off", "false", "0", "no"].includes(s)) return false;
    return null;
}

// Number or numeric string -> whole number within min..max, else null.
// Booleans and empty values are refused (Number(true) would be 1).
function toInt(x, min, max) {
    if (x === null || x === undefined || typeof x === "boolean" || String(x).trim() === "") return null;
    const n = Number(x);
    if (!Number.isFinite(n)) return null;
    const r = Math.round(n);
    return (r >= min && r <= max) ? r : null;
}

// Whole °F -> whole °C, as sent to the unit.
function fToC(f) {
    return Math.round((f - 32) * 5 / 9);
}

// rawTopic and value come straight from a message (msg.topic, msg.payload),
// so they can be anything: undefined, numbers, objects. The error text quotes
// the raw value so the user sees exactly what was refused.
function parse(rawTopic, value, opts) {
    const fahrenheit = !!(opts && opts.fahrenheit);
    const topic = String(rawTopic === undefined || rawTopic === null ? "" : rawTopic).toLowerCase().trim();
    const fail = error => ({ ok: false, error, topic, value });
    let cmd = null;

    switch (topic) {
        case "status":
            break;

        case "power": {
            const on = toBool(value);
            if (on === null) return fail(`power must be on or off, got "${value}"`);
            cmd = { path: on ? "power/on" : "power/off", form: null, label: "power " + (on ? "on" : "off"), want: { ps: on ? 1 : 0 } };
            break;
        }

        case "mode": {
            const m = String(value).toLowerCase().trim();
            if (!(m in MODES)) return fail(`mode must be ${Object.keys(MODES).join(", ")}, got "${value}"`);
            // cmd.mode lets unit.js refuse heating/cooling when disabled on the AC.
            cmd = { path: "set/mode/" + m, form: null, label: "mode " + m, mode: m, want: { wm: MODES[m] },
                    recheck: true, needsOn: true };
            break;
        }

        case "setpoint": {
            const [lo, hi] = fahrenheit ? SETPOINT_F : SETPOINT_C;
            const degrees = fahrenheit ? "°F" : "°C";
            const t = toInt(value, lo, hi);
            if (t === null) return fail(`setpoint must be ${lo}-${hi} ${degrees}, got "${value}"`);
            // The unit only knows whole °C, so that's what is sent and verified.
            // The label keeps the user's own value and unit ("setpoint 76°F").
            const c = fahrenheit ? fToC(t) : t;
            cmd = { path: "set/setpoint", form: { p_temp: c }, label: "setpoint " + t + degrees, setpoint: c, want: { sp: c } };
            break;
        }

        case "fan": {
            const f = toInt(value, 0, 3);
            if (f === null) return fail(`fan must be 0-3, got "${value}"`);
            // want is in the status's numbering, where 1 and 2 are swapped.
            cmd = { path: "set/fan", form: { value: f }, label: "fan " + f, want: { fs: swapFan(f) },
                    needsOn: true, slowSettle: true };
            break;
        }

        case "night": {
            const on = toBool(value);
            if (on === null) return fail(`night must be on or off, got "${value}"`);
            // Night also changes the fan (on: minimum, off: AUTO); slowSettle
            // makes the returned status show the fan it settled on.
            cmd = { path: "set/feature/night", form: { value: on ? 1 : 0 }, label: "night " + (on ? "on" : "off"), want: { nm: on ? 1 : 0 },
                    slowSettle: true };
            break;
        }

        default:
            return fail(`unknown action "${rawTopic}" (use power, mode, setpoint, fan, night or status)`);
    }

    return { ok: true, topic, cmd };
}

module.exports = { parse, toBool, toInt, fToC, MODES, SETPOINT_C, SETPOINT_F };
