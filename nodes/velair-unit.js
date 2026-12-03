// velair-unit: configuration node, one per AC.
// Holds the unit's settings and the shared Unit object (queue, identity,
// status line). The logic lives in lib/unit.js.
//
// Lifecycle: on deploy Node-RED creates config nodes before the canvas nodes
// that use them, so this.unit exists when a velair-ac node starts. On
// redeploy (or when the settings change) Node-RED closes this node and every
// node that uses it, then creates new ones: Unit.close() fails any job still
// waiting or running with "node redeployed".
"use strict";

const { Unit } = require("../lib/unit");

module.exports = function (RED) {
    function VelairUnitNode(config) {
        RED.nodes.createNode(this, config);
        // Kept on the node for Node-RED's own use (labels, debugging); the
        // Unit gets its own trimmed copies.
        this.name = config.name;
        this.host = config.host;

        this.unit = new Unit({
            host: config.host,
            name: config.name,
            fahrenheit: config.tempUnit === "F",
            log: this
        });
        // Deploy-time check: read status once so canvas nodes show the AC's state.
        this.unit.start();

        // (removed is true when the node was deleted rather than redeployed;
        // either way everything must stop.)
        this.on("close", (removed, done) => {
            this.unit.close();
            done();
        });
    }

    RED.nodes.registerType("velair-unit", VelairUnitNode);
};
