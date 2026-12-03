// ============================================================================
// Velair AC example · CRASH → HTTP 500  (safety net)
// ----------------------------------------------------------------------------
// The "HTTP helpers" Catch node sends a msg here when "HTTP → command" or
// "Make HTTP reply" or "Error → payload" throws an exception (a bug). The caller gets an immediate
// HTTP 500 instead of waiting for the 30 s safety-net 504.
// Messages without an HTTP caller, or already answered, are dropped.
// ============================================================================

if (!msg.res || (msg.res._res && msg.res._res.headersSent)) return null;
// The Catch node puts the exception in msg.error.
const text = "internal error: " + ((msg.error && msg.error.message) || "unknown");
return {
    res: msg.res, statusCode: 500, headers: { "Content-Type": "application/json" },
    payload: { ok: false, error: text, summary: "AC error: " + text }
};
