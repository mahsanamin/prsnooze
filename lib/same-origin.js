"use strict";

// No Origin header means a non-browser client. A proxy in front may rewrite
// Host, so the forwarded host counts too; a web page cannot set either header.
function sameOriginSocket(origin, headers = {}) {
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const allowed = [headers.host, ...String(headers["x-forwarded-host"] || "").split(",")]
    .map((h) => String(h || "").trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(host);
}

module.exports = { sameOriginSocket };
