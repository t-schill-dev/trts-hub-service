import { describe, expect, it, vi } from 'vitest';
import { handleMcp, cleanItems } from '../src/mcp';
import { hubClient } from '../src/hub';
import { signApproval, verifyApproval } from '../src/approval';

const rpc = (body: unknown) => new Request('https://x.example/mcp', { method: 'POST', body: JSON.stringify(body) });
const ORG = '00000000-0000-4000-8000-000000000001';

describe('MCP tools', () => {
  it('lists exactly two tools', async () => {
    const r = await handleMcp(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), { leads: vi.fn(), report: vi.fn() });
    const names = ((await r.json()) as any).result.tools.map((t: any) => t.name);
    expect(names).toEqual(['list_outreach_leads', 'report_outreach_status']);
  });
  it('answers initialize and stays silent on notifications', async () => {
    const hub = { leads: vi.fn(), report: vi.fn() };
    const i = await handleMcp(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }), hub);
    expect(((await i.json()) as any).result.serverInfo.name).toBe('trts-hub-outreach');
    expect((await handleMcp(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), hub)).status).toBe(202);
  });
  it('returns leads from the hub and sends a cleaned report', async () => {
    const hub = { leads: vi.fn(async () => ({ leads: [{ organizationId: ORG }] })), report: vi.fn(async () => ({})) };
    const l = await handleMcp(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_outreach_leads', arguments: {} } }), hub);
    expect(((await l.json()) as any).result.content[0].text).toContain(ORG);
    const r = await handleMcp(rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'report_outreach_status', arguments: { items: [{ organizationId: ORG, status: 'sent', extra: 'drop me' }] } } }), hub);
    expect(((await r.json()) as any).result.isError).toBe(false);
    expect(hub.report).toHaveBeenCalledWith([{ organizationId: ORG, status: 'sent' }]);
  });
  it('rejects a bad report without calling the hub', async () => {
    const hub = { leads: vi.fn(), report: vi.fn() };
    const r = await handleMcp(rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'report_outreach_status', arguments: { items: [{ organizationId: ORG, status: 'deleted' }] } } }), hub);
    expect(((await r.json()) as any).result.isError).toBe(true);
    expect(hub.report).not.toHaveBeenCalled();
    expect(cleanItems([])).toBeNull();
  });
  it('shows the hub reason when the switch is off', async () => {
    const fake = vi.fn(async () => new Response(JSON.stringify({ error: 'connector_off' }), { status: 409 })) as unknown as typeof fetch;
    const hub = hubClient('https://hub.example', 's3cret', '11111111-1111-4111-8111-111111111111', fake);
    const r = await handleMcp(rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_outreach_leads' } }), hub);
    expect(((await r.json()) as any).result.content[0].text).toContain('switched off');
    const call = (fake as any).mock.calls[0];
    expect(call[0]).toBe('https://hub.example/api/connector/leads');
    expect(call[1].headers['x-connector-secret']).toBe('s3cret');
    expect(call[1].headers['x-admin-id']).toBe('11111111-1111-4111-8111-111111111111');
  });
});

describe('approval signature', () => {
  it('accepts a fresh signature and refuses an old or altered one', async () => {
    const sig = await signApproval('k', 'req1', 'adm', 1000);
    expect(await verifyApproval('k', 'req1', 'adm', 1000, sig, 900)).toBe(true);
    expect(await verifyApproval('k', 'req1', 'adm', 1000, sig, 1001)).toBe(false);
    expect(await verifyApproval('k', 'req2', 'adm', 1000, sig, 900)).toBe(false);
  });
});
