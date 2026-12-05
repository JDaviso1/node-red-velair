// A fake Velair AC on a real local HTTP port, for tests.
//
//   const ac = await FakeAC.start({ state: { sp: 24 } });
//   ac.host            "127.0.0.1:<port>", for the velair-unit node
//   ac.requests        every request received: { method, path, body, headers, at }
//   ac.state           the unit's RESULT fields; commands change it
//   await ac.stop();
//
// Behaviour switches (set any time; counters count down as requests arrive):
//   blackhole: true     accept the connection but never answer (client times out)
//   hangFor(ms)         like blackhole, for the next ms only (a module reboot)
//   down: true          close the connection immediately (connection error)
//   dropFirst: N        drop (close) the next N requests, then answer normally
//   ignore: N           accept the next N commands with success:true but don't apply them
//   refuse: true        answer commands with success:false (status reads still work)
//   uid / serial        identity reported in replies
//   httpStatus: code    answer every request with this HTTP status and an HTML body
//   unsupportedModes: ["fanonly"]   accept and show these modes, then change
//                       back to the previous mode revertAfter ms later (as
//                       the real i16 VSD does with fanonly)
//   revertAfter: ms     default 200
//   powerGlitch: ms     after power on/off, report wm 2 (not a mode) for ms,
//                       as the real unit does for a moment
//   echoFor: ms         after a fan or night command, keep reporting the
//                       old-looking fs for ms (the written fan value, or the
//                       previous fs for night), as the real unit does for ~3-5 s
//
// Like the real unit (Wi-Fi firmware 20.0.0), state.fs uses the status's
// numbering: set/fan 1 (moon) -> fs 2, set/fan 2 (one fan) -> fs 1. Night on
// sets the fan to the moon (fs 2), night off to AUTO (fs 0).
"use strict";

const http = require("http");

const DEFAULT_STATE = {
    ps: 0, wm: 1, sp: 26, t: 28, fs: 2, nm: 0, fr: 0, a: [],
    heatingDisabled: 0, coolingDisabled: 0, hotelMode: 0,
    wifi_signal: -58, uptime: 1000
};
const MODES = { heating: 0, cooling: 1, fanonly: 4, auto: 5 };
const FAN_SWAP = { 0: 0, 1: 2, 2: 1, 3: 3 };

class FakeAC {
    constructor(opts) {
        opts = opts || {};
        this.uid = opts.uid || "aa:bb:cc:00:11:22";
        this.serial = opts.serial || "INN000000";
        this.name = opts.name || "Test AC";
        this.state = Object.assign({}, DEFAULT_STATE, opts.state || {});
        this.blackhole = !!opts.blackhole;
        this.hangUntil = 0;
        this.down = !!opts.down;
        this.dropFirst = opts.dropFirst || 0;
        this.ignore = opts.ignore || 0;
        this.refuse = !!opts.refuse;
        this.httpStatus = opts.httpStatus || 0;
        this.unsupportedModes = opts.unsupportedModes || [];
        this.revertAfter = opts.revertAfter || 200;
        this.powerGlitch = opts.powerGlitch || 0;
        this.pendingRevert = null;   // { wm, at }: a mode change the unit will drop
        this.glitchUntil = 0;        // Date.now() until which status shows wm 2
        this.echoFor = opts.echoFor || 0;
        this.echo = null;            // { fs, until }: fs to report instead of the real one
        this.requests = [];
        this.sockets = new Set();
        this.server = http.createServer((req, res) => this.handle(req, res));
        this.server.on("connection", s => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
    }

    static async start(opts) {
        const ac = new FakeAC(opts);
        await new Promise(resolve => ac.server.listen(0, "127.0.0.1", resolve));
        ac.port = ac.server.address().port;
        ac.host = "127.0.0.1:" + ac.port;
        return ac;
    }

    async stop() {
        for (const s of this.sockets) s.destroy();
        await new Promise(resolve => this.server.close(resolve));
    }

    // Commands received (POSTs), as "path body" strings, e.g. "set/setpoint p_temp=24".
    get commands() {
        return this.requests.filter(r => r.method === "POST").map(r => (r.path + " " + r.body).trim());
    }

    hangFor(ms) {
        this.hangUntil = Date.now() + ms;
    }

    reply(extra, success) {
        return Object.assign({
            success: success !== false,
            sw: { V: "20.0.0" },
            UID: this.uid,
            deviceType: "001",
            setup: { serial: this.serial, name: this.name }
        }, extra || {});
    }

    handle(req, res) {
        let body = "";
        req.on("data", c => { body += c; });
        req.on("end", () => {
            const path = req.url.replace(/^\/api\/v\/1\//, "");
            this.requests.push({ method: req.method, path, body, headers: req.headers, at: Date.now() });

            if (this.blackhole || Date.now() < this.hangUntil) return; // never answer
            if (this.down) return req.socket.destroy();
            if (this.dropFirst > 0) { this.dropFirst--; return req.socket.destroy(); }
            if (this.httpStatus) {
                res.writeHead(this.httpStatus, { "Content-Type": "text/html" });
                return res.end("Error " + this.httpStatus);
            }

            const send = obj => {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(obj));
            };

            this.applyPendingRevert();
            if (req.method === "GET" && path === "status") {
                const shown = Object.assign({}, this.state);
                if (Date.now() < this.glitchUntil) shown.wm = 2;
                if (this.echo && Date.now() < this.echo.until) shown.fs = this.echo.fs;
                return send(this.reply({
                    net: { ip: "192.168.0.50", sub: "255.255.255.0", gw: "192.168.0.1", dhcp: 1 },
                    RESULT: shown
                }));
            }
            if (req.method === "POST") {
                const form = Object.fromEntries(new URLSearchParams(body));
                const change = this.commandEffect(path, form);
                if (change === undefined) return this.notFound(res, req.url);
                if (!this.refuse) {
                    if (this.ignore > 0) this.ignore--;
                    else this.apply(path, change);
                }
                return send(this.reply({}, !this.refuse));
            }
            this.notFound(res, req.url);
        });
    }

    apply(path, change) {
        const before = this.state.wm;
        if (this.echoFor && (path === "set/fan" || path === "set/feature/night")) {
            const shownFs = path === "set/fan" ? FAN_SWAP[change.fs] : this.state.fs;
            this.echo = { fs: shownFs, until: Date.now() + this.echoFor };
        }
        Object.assign(this.state, change);
        if (path.startsWith("power/") && this.powerGlitch) this.glitchUntil = Date.now() + this.powerGlitch;
        const m = /^set\/mode\/(\w+)$/.exec(path);
        if (m && this.unsupportedModes.includes(m[1])) {
            this.pendingRevert = { wm: before, at: Date.now() + this.revertAfter };
        }
    }

    applyPendingRevert() {
        if (this.pendingRevert && Date.now() >= this.pendingRevert.at) {
            this.state.wm = this.pendingRevert.wm;
            this.pendingRevert = null;
        }
    }

    // What a command does to the state, or undefined for an unknown path.
    commandEffect(path, form) {
        if (path === "power/on") return { ps: 1 };
        if (path === "power/off") return { ps: 0 };
        let m = /^set\/mode\/(\w+)$/.exec(path);
        if (m && m[1] in MODES) {
            const wm = MODES[m[1]];
            if ((wm === 0 && this.state.heatingDisabled) || (wm === 1 && this.state.coolingDisabled)) return {};
            return { wm };
        }
        if (path === "set/setpoint") return { sp: Number(form.p_temp) };
        if (path === "set/fan") return { fs: FAN_SWAP[Number(form.value)] };
        if (path === "set/feature/night") return { nm: Number(form.value), fs: Number(form.value) === 1 ? 2 : 0 };
        return undefined;
    }

    notFound(res, url) {
        // Plain text, so the echoed path can't be read as HTML (the real unit sends HTML).
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found: " + url);
    }
}

module.exports = { FakeAC };
