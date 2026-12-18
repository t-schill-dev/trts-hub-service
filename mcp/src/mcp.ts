// A small MCP server over JSON-RPC (Streamable HTTP, one reply per request, no streaming). Two tools only:
// list the leads the owner reserved for Claude, and leave a status report that waits for the owner's OK in the hub.
// The connector never sends mail and never changes a lead: the hub keeps every report waiting until the owner applies it.

export type Hub = {
  leads(): Promise<unknown>;
  report(items: unknown[]): Promise<unknown>;
};

const STATUSES = ['drafted', 'sent', 'replied', 'opted_out', 'bounced', 'skipped'];

const TOOLS = [
  {
    name: 'list_outreach_leads',
    description:
      'List the cold leads the owner reserved for outreach. For each: organizationId, organizationName, contactName, contactEmail, and fit (why they were chosen). Also returns the opt-out line that must end every email. Use Gmail to save one draft per lead, never send.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'report_outreach_status',
    description:
      'Leave a status report for the owner. The report waits in the hub until the owner presses Apply; nothing changes before that. status is one of: drafted (saved a Gmail draft), sent, replied, opted_out (they asked to stop), bounced, skipped.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            properties: {
              organizationId: { type: 'string' },
              status: { type: 'string', enum: STATUSES },
              subject: { type: 'string', maxLength: 200 },
              body: { type: 'string', maxLength: 8000 },
              note: { type: 'string', maxLength: 300 },
            },
            required: ['organizationId', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
const ok = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result });
const fail = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Keep only the fields the hub knows, so odd text from a chat cannot carry extra fields through. */
export function cleanItems(raw: unknown): unknown[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) return null;
  const out: unknown[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') return null;
    const x = r as Record<string, unknown>;
    if (typeof x.organizationId !== 'string' || typeof x.status !== 'string' || !STATUSES.includes(x.status)) return null;
    const item: Record<string, unknown> = { organizationId: x.organizationId, status: x.status };
    if (typeof x.subject === 'string') item.subject = x.subject.slice(0, 200);
    if (typeof x.body === 'string') item.body = x.body.slice(0, 8000);
    if (typeof x.note === 'string') item.note = x.note.slice(0, 300);
    out.push(item);
  }
  return out;
}

async function callTool(hub: Hub, name: string, args: any) {
  try {
    if (name === 'list_outreach_leads') return text(JSON.stringify(await hub.leads()));
    if (name === 'report_outreach_status') {
      const items = cleanItems(args?.items);
      if (!items) return text('The report is not valid. Send 1 to 30 items, each with organizationId and a status.', true);
      await hub.report(items);
      return text('Report received. It waits in the hub until the owner presses Apply. Nothing has changed yet.');
    }
    return text(`Unknown tool ${name}.`, true);
  } catch (e) {
    return text(e instanceof Error ? e.message : 'The hub did not accept that.', true);
  }
}

export async function handleMcp(request: Request, hub: Hub): Promise<Response> {
  if (request.method === 'GET') return new Response('Use POST.', { status: 405, headers: { Allow: 'POST' } });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  let msg: Rpc | Rpc[];
  try { msg = (await request.json()) as Rpc | Rpc[]; } catch { return json(fail(null, -32700, 'Parse error'), 400); }
  const one = async (m: Rpc) => {
    if (m.method === undefined || m.id === undefined) return null; // a notification: no reply
    switch (m.method) {
      case 'initialize':
        return ok(m.id, { protocolVersion: m.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'trts-hub-outreach', version: '1.0.0' } });
      case 'ping': return ok(m.id, {});
      case 'tools/list': return ok(m.id, { tools: TOOLS });
      case 'tools/call': return ok(m.id, await callTool(hub, String(m.params?.name ?? ''), m.params?.arguments));
      default: return fail(m.id, -32601, 'Method not found');
    }
  };
  if (Array.isArray(msg)) {
    const replies = (await Promise.all(msg.map(one))).filter((r) => r !== null);
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const reply = await one(msg);
  return reply ? json(reply) : new Response(null, { status: 202 });
}
