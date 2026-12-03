// One HTTP request to the unit's local API, with Node's built-in fetch.
//
// Never throws: timeouts and connection errors come back as a result object,
// because for this module they are reasons to retry, not Node-RED errors.
//
// request(host, { method, path, form, identity, timeout, signal }) resolves to
//   { statusCode, body, error, cancelled }
//     statusCode  HTTP status, or 0 when no reply arrived (timeout, refused...)
//     body        parsed JSON when the reply was JSON, else the text
//     error       short text when no reply arrived ("timeout", "ECONNREFUSED"...)
//     cancelled   true when opts.signal aborted it (node redeployed)
//
// The 4 s timeout and the caller's cancel signal are combined by hand:
// AbortSignal.any() would do it, but only exists from Node 20.3.
"use strict";

// The unit's API prefix. v1 is what the official app uses for every call we
// make (v2 exists only for Wi-Fi setup calls, which this module never makes).
const API = "/api/v/1/";

async function request(host, opts) {
    const method = opts.method || "GET";
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    // The official app identifies the unit with these two headers on every
    // request. Status reads work without them; commands were only ever tested
    // with them, so send them once we know them.
    if (opts.identity) {
        headers["X-UID"] = opts.identity.uid;
        headers["X-serial"] = opts.identity.serial;
    }
    const outer = opts.signal;
    if (outer && outer.aborted) return { statusCode: 0, body: null, error: "cancelled", cancelled: true };

    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, opts.timeout);
    const onCancel = () => ctl.abort();
    if (outer) outer.addEventListener("abort", onCancel, { once: true });

    const init = { method, headers, signal: ctl.signal };
    if (method === "POST") init.body = new URLSearchParams(opts.form || {}).toString();

    let res, text;
    try {
        res = await fetch("http://" + host + API + opts.path, init);
        text = await res.text();
    } catch (e) {
        if (outer && outer.aborted) return { statusCode: 0, body: null, error: "cancelled", cancelled: true };
        return { statusCode: 0, body: null, error: timedOut ? "timeout" : String((e && e.cause && e.cause.code) || (e && e.message) || e) };
    } finally {
        clearTimeout(timer);
        if (outer) outer.removeEventListener("abort", onCancel);
    }
    // Unknown paths return an HTML "Not found" page; keep such text as is,
    // so the caller can tell it isn't a JSON reply and report it.
    let body = text;
    try { body = JSON.parse(text); } catch (e) { /* not JSON: keep the text */ }
    return { statusCode: res.status, body, error: null };
}

module.exports = { request };
