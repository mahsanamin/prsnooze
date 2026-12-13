"use strict";

// No Origin header means a non-browser client. A proxy in front may rewrite
// Host, so the forwarded host counts too; a web page cannot set either header.
// `extra` is the owner's own list (PRSNOOZE_ALLOWED_ORIGINS), for a proxy that
// replaces the host name and passes nothing on.
function sameOriginSocket(origin, headers = {}, extra = []) {
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const allowed = [headers.host, ...String(headers["x-forwarded-host"] || "").split(","), ...extra.map(originHost)]
    .map((h) => String(h || "").trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(host);
}

// "https://snooze.example.com" or a bare "snooze.example.com:8443".
function originHost(entry) {
  const text = String(entry || "").trim();
  try { return new URL(text.includes("://") ? text : `http://${text}`).host; } catch { return ""; }
}

function parseAllowedOrigins(value) {
  return String(value || "").split(",").map((v) => v.trim()).filter(Boolean);
}

module.exports = { sameOriginSocket, parseAllowedOrigins };
