// Signed approval for the Claude connector. The owner approves the connection on the hub; the hub signs
// "this owner approved request R until time T" with a secret shared with the connector Worker (HMAC SHA-256).
// The connector checks the signature before it finishes the sign-in. A leaked link is useless after two minutes.

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

async function hmac(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

/** Compare two strings without stopping at the first difference. */
export function sameText(given: string, expected: string): boolean {
  const a = enc.encode(given);
  const b = enc.encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export const APPROVAL_SECONDS = 120;

export async function signApproval(secret: string, req: string, adminId: string, expiresAt: number): Promise<string> {
  return hmac(secret, `approve|${req}|${adminId}|${expiresAt}`);
}

export async function verifyApproval(secret: string, req: string, adminId: string, expiresAt: number, sig: string, nowSeconds: number): Promise<boolean> {
  if (!Number.isFinite(expiresAt) || expiresAt < nowSeconds) return false;
  return sameText(sig, await signApproval(secret, req, adminId, expiresAt));
}
