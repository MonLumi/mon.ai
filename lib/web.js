// Web research (WebSearch / WebFetch) for public vendor docs only. Queries and URLs leave this machine,
// so each call is checked: no client codes, org names, client domains or hostnames from profiles, no
// emails, IPs, GUIDs or token-like strings, and WebFetch only reaches public https hosts.
import { db } from './db.js';
import { config } from './config.js';
import * as clients from './clients.js';

const PRIVATE_HOST = /^(localhost|.*\.(local|internal|lan|corp|home|localhost|test)|\[?::1\]?|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/i;
// The vendor's own and shared-platform names are fine to search for.
const ALLOW = new Set(['dataweavers', 'dataweavers.io', 'saas.dataweavers.io', 'sitecore', 'azure', 'cloudflare']);
const PATTERNS = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/, 'an email address'],
  [/\b\d{1,3}(\.\d{1,3}){3}\b/, 'an IP address'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'a GUID (subscription, tenant or resource ID)'],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/, 'a token-like string'],
  [/\b(key|token|secret|password|sig|code)=/i, 'a credential parameter'],
];

let cache = { at: 0, terms: [] };

/** Words that identify a client: codes, aliases, Zendesk org names, zones, monitoring names, profile hostnames. */
function terms() {
  if (Date.now() - cache.at < 60_000) return cache.terms;
  const ws = config.get('workspace');
  const out = new Set();
  const add = (t) => {
    const s = String(t || '').trim().toLowerCase();
    if (s.length >= 3 && !ALLOW.has(s)) out.add(s);
  };
  for (const [k, v] of Object.entries(ws.orgAliases || {})) { add(k); add(v); }
  for (const [k, zones] of Object.entries(ws.clientZones || {})) { add(k); (zones || []).forEach(add); }
  for (const [k, names] of Object.entries(ws.clientMonitoring || {})) { add(k); (names || []).forEach(add); }
  for (const p of clients.list()) add(p.code);
  for (const p of clients.all()) for (const h of p.text.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi) || []) if (!/\.(md|json|ya?ml|js|ts|cs|ps1|config)$/i.test(h)) add(h);
  try {
    for (const r of db.prepare('SELECT DISTINCT org, org_name FROM tickets').all()) { add(r.org); add(r.org_name); }
  } catch { /* no tickets yet */ }
  out.delete('unassigned');
  cache = { at: Date.now(), terms: [...out] };
  return cache.terms;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Why this text must not leave the machine, or null when it is fine. */
export function leak(text) {
  const t = String(text || '');
  for (const [re, what] of PATTERNS) if (re.test(t)) return `it contains ${what}`;
  const low = t.toLowerCase();
  const hit = terms().find((w) => new RegExp(`(^|[^a-z0-9])${esc(w)}([^a-z0-9]|$)`).test(low));
  return hit ? 'it names a client (code, org, domain or hostname)' : null;
}

/** Decision for canUseTool: null to allow, else the reason to deny. */
export function check(name, input = {}) {
  const rule = 'Web research is for public vendor docs only: use generic product terms (e.g. "Azure Front Door 502 origin timeout"), never client names, domains, hostnames, IDs, IPs or ticket text.';
  if (name === 'WebSearch') {
    const why = leak(input.query) || leak([...(input.allowed_domains || []), ...(input.blocked_domains || [])].join(' '));
    return why ? `Search blocked: ${why}. ${rule}` : null;
  }
  if (name === 'WebFetch') {
    let u;
    try { u = new URL(String(input.url || '')); } catch { return 'WebFetch needs a full https URL.'; }
    if (u.protocol !== 'https:') return 'WebFetch: https URLs only.';
    if (u.username || u.password) return 'WebFetch: no credentials in URLs.';
    if (PRIVATE_HOST.test(u.hostname) || !u.hostname.includes('.')) return 'WebFetch: public hosts only.';
    if (u.search.length > 200) return 'WebFetch: the query string is too long for a docs page.';
    const why = leak(decodeURIComponent(u.href)) || leak(input.prompt);
    return why ? `Fetch blocked: ${why}. ${rule}` : null;
  }
  return `${name} is not a web tool.`;
}

export const TOOLS = ['WebSearch', 'WebFetch'];
