// velair-ac: canvas node. Sends one command (or status read) per message to
// the AC of its velair-unit configuration node, and outputs the AC's status.
// Errors go to Catch nodes via done(err), with msg.velairError = { kind, ... }.
"use strict";

const { KIND } = require("../lib/errors");

// Fixed actions -> [topic, payload]. A payload of undefined means "use msg.payload".
// The keys must match the Action dropdown in velair-ac.html ("topic" = from msg.topic).
const ACTIONS = {
    "power-on": ["power", "on"],
    "power-off": ["power", "off"],
    "mode": ["mode", undefined],
    "setpoint": ["setpoint", undefined],
    "fan": ["fan", undefined],
    "night": ["night", undefined],
    "status": ["status", null]
};

// The command a message asks for: from msg.topic/msg.payload, or from the
// node's fixed action.
function commandFor(action, msg) {
    if (action === "topic") return { topic: msg.topic, value: msg.payload };
    const [topic, fixedValue] = ACTIONS[action];
    return { topic, value: fixedValue === undefined ? msg.payload : fixedValue };
}

module.exports = function (RED) {
    function VelairAcNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.action = config.action || "topic";
        // config.unit is the id of the velair-unit config node; its .unit is
        // the shared Unit (lib/unit.js). Missing if none was selected.
        node.unitNode = RED.nodes.getNode(config.unit);
        const unit = node.unitNode && node.unitNode.unit;
        const showStatus = s => node.status(s);

        if (unit) unit.addListener(showStatus);
        else node.status({ fill: "red", shape: "ring", text: "no AC unit configured" });

        // Node-RED 1.0+ input signature: send() for output, done() when the
        // message is finished, done(err) to report an error to Catch nodes
        // (Node-RED then sets msg.error). Other msg properties, such as
        // msg.res from an http in node, pass through untouched.
        node.on("input", (msg, send, done) => {
            if (!unit) {
                msg.velairError = { kind: KIND.INPUT };
                done(new Error("no AC unit configured on this node"));
                return;
            }
            const { topic, value } = commandFor(node.action, msg);
            // This job's progress ("setpoint 24°C sent, checking") shows on this
            // node only; the outcome shows on every node of the same AC.
            unit.submit(topic, value, showStatus).then(
                result => {
                    msg.topic = "status";
                    msg.command = result.command;
                    msg.payload = result.status;
                    send(msg);
                    done();
                },
                err => {
                    msg.velairError = err.info || { kind: KIND.INTERNAL };
                    done(err);
                }
            ).catch(err => done(err)); // e.g. an exception thrown by send()
        });

        node.on("close", () => {
            if (unit) unit.removeListener(showStatus);
        });
    }

    RED.nodes.registerType("velair-ac", VelairAcNode);
};
