// Flags sign-in verification calls that reached Supabase from outside Cloudflare's address ranges.
// Every legitimate call comes from the API Worker, so one from elsewhere means someone went around it.
// Run by .github/workflows/direct-auth-calls.yml. Needs SUPABASE_ACCESS_TOKEN (secret) and SUPABASE_PROJECT_REF (variable).
import { pathToFileURL } from 'node:url';

/** "1.2.3.4" or an IPv6 address to a BigInt, plus its bit length. Returns null when it is not an address. */
export function parseIp(text) {
  const s = String(text).trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const parts = s.split('.').map(Number);
    if (parts.some((n) => n > 255)) return null;
    return { bits: 32, value: parts.reduce((acc, n) => (acc << 8n) | BigInt(n), 0n) };
  }
  if (!/^[0-9a-fA-F:.]+$/.test(s) || !s.includes(':')) return null;
  let head = s;
  let tail = '';
  if (s.includes('::')) [head, tail] = s.split('::');
  const toGroups = (part) => (part === '' ? [] : part.split(':'));
  const h = toGroups(head);
  const t = toGroups(tail);
  const missing = 8 - h.length - t.length;
  if (s.includes('::') ? missing < 0 : missing !== 0) return null;
  const groups = [...h, ...Array(s.includes('::') ? missing : 0).fill('0'), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return { bits: 128, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

/** True when the address lies inside one of the ranges, each written like "173.245.48.0/20". */
export function inRanges(ip, ranges) {
  const a = parseIp(ip);
  if (!a) return false;
  for (const range of ranges) {
    const [base, len] = range.split('/');
    const b = parseIp(base);
    if (!b || b.bits !== a.bits) continue;
    const prefix = BigInt(Number(len));
    const shift = BigInt(a.bits) - prefix;
    if (a.value >> shift === b.value >> shift) return true;
  }
  return false;
}

/** The rows whose address is missing or outside the ranges. */
export function outsiders(rows, ranges) {
  return rows.filter((r) => !r.ip || !inRanges(r.ip, ranges));
}

const QUERY = `select cast(timestamp as string) as at, r.path as path, h.cf_connecting_ip as cf_ip, h.x_real_ip as real_ip
from edge_logs cross join unnest(metadata) as m cross join unnest(m.request) as r cross join unnest(r.headers) as h
where r.path like '/auth/v1/verify%' order by timestamp desc limit 1000`;

async function main() {
  const { SUPABASE_ACCESS_TOKEN: token, SUPABASE_PROJECT_REF: ref } = process.env;
  if (!token || !ref) {
    console.log('::notice::Set the secret SUPABASE_ACCESS_TOKEN and the variable SUPABASE_PROJECT_REF to run this check. Nothing was checked.');
    return;
  }
  const hours = Number(process.env.WINDOW_HOURS ?? 26);
  const end = new Date();
  const start = new Date(end.getTime() - hours * 3_600_000);
  const [v4, v6] = await Promise.all(
    ['https://www.cloudflare.com/ips-v4', 'https://www.cloudflare.com/ips-v6'].map(async (u) => {
      const res = await fetch(u);
      if (!res.ok) throw new Error(`could not read ${u}: ${res.status}`);
      return (await res.text()).split('\n').map((l) => l.trim()).filter(Boolean);
    }),
  );
  const ranges = [...v4, ...v6];
  const url = new URL(`https://api.supabase.com/v1/projects/${ref}/analytics/endpoints/logs.all`);
  url.searchParams.set('sql', QUERY);
  url.searchParams.set('iso_timestamp_start', start.toISOString());
  url.searchParams.set('iso_timestamp_end', end.toISOString());
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Supabase logs answered ${res.status}`);
  const body = await res.json();
  const rows = (body.result ?? []).map((r) => ({ at: r.at, path: r.path, ip: r.cf_ip || r.real_ip || '' }));
  const bad = outsiders(rows, ranges);
  console.log(`${rows.length} verify calls in the last ${hours} hours; ${bad.length} from outside Cloudflare.`);
  if (bad.length) {
    for (const r of bad.slice(0, 20)) console.log(`${r.at} ${r.path} from ${r.ip || 'unknown address'}`);
    console.log('::error::Sign-in verification calls reached Supabase without going through the Worker.');
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exitCode = 1;
  });
}
