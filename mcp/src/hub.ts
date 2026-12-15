// Calls the hub's connector routes. The shared secret proves this Worker is the connector; the admin id says which
// approved owner the request is for (it comes from the OAuth sign-in, never from Claude's own words).
export function hubClient(hubApi: string, secret: string, adminId: string, fetcher: typeof fetch = fetch) {
  const headers = { 'x-connector-secret': secret, 'x-admin-id': adminId, 'Content-Type': 'application/json' };
  const call = async (path: string, init: RequestInit) => {
    const r = await fetcher(`${hubApi}/api/connector${path}`, { ...init, headers });
    const data = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) {
      const why: Record<string, string> = {
        connector_off: 'The connector is switched off in the hub. Ask the owner to switch it on.',
        conflict: 'The hub has too many reports waiting. Ask the owner to apply or set some aside.',
        unauthorized: 'The hub did not accept this connection. Reconnect it.',
      };
      throw new Error(why[data.error ?? ''] ?? `The hub answered ${r.status}.`);
    }
    return data;
  };
  return {
    leads: () => call('/leads', { method: 'GET' }),
    report: (items: unknown[]) => call('/reports', { method: 'POST', body: JSON.stringify({ items }) }),
  };
}
