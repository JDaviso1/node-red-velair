// Rebuilds the function-node code in examples/velair-ac-http.json from the
// plain .js files in examples/src/, so the example's code can be edited, read
// and diffed as normal JavaScript.
//
//   npm run build:example      after editing a file in examples/src/
//
// Only the code of the function nodes listed in SOURCES is replaced; the rest
// of the flow (layout, wiring, node descriptions) is edited in the JSON
// itself, e.g. by importing it into Node-RED, changing it, and exporting it.
// test/example_spec.js fails if the JSON and examples/src/ are out of step.
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const FLOW = path.join(ROOT, "examples", "velair-ac-http.json");
const SRC = path.join(ROOT, "examples", "src");

// Function node name -> source file in examples/src/.
const SOURCES = {
    "HTTP → command": "http-to-command.js",
    "Make HTTP reply": "make-http-reply.js",
    "Crash → HTTP 500": "crash-http-500.js",
    "Error → payload": "error-to-payload.js"
};

// The example flow's JSON text with every listed function's code taken from
// its source file. Throws if a listed node is missing from the flow.
function build() {
    const flow = JSON.parse(fs.readFileSync(FLOW, "utf8"));
    for (const [name, file] of Object.entries(SOURCES)) {
        const node = flow.find(n => n.type === "function" && n.name === name);
        if (!node) throw new Error(`function node "${name}" not found in ${FLOW}`);
        node.func = fs.readFileSync(path.join(SRC, file), "utf8");
    }
    return JSON.stringify(flow, null, 4) + "\n";
}

module.exports = { build, FLOW, SRC, SOURCES };

if (require.main === module) {
    fs.writeFileSync(FLOW, build());
    console.log("rebuilt " + path.relative(ROOT, FLOW));
}
