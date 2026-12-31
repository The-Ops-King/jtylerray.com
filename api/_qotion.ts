/**
 * Qotion (notes.jtylerray.com), called the way its MCP endpoint wants: one
 * JSON-RPC tools/call per request, no session.
 *
 * Env: QOTION_API_TOKEN, from Qotion, Settings, API tokens (Business
 * workspace, read_write).
 *
 * The underscore keeps Vercel from serving this file as a route.
 */

const QOTION_MCP = process.env.QOTION_MCP_URL || 'https://notes.jtylerray.com/mcp';

export async function qotion<T>(tool: string, args: unknown): Promise<T> {
  const token = process.env.QOTION_API_TOKEN;
  if (!token) throw new Error('QOTION_API_TOKEN is not set');
  const r = await fetch(QOTION_MCP, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    signal: AbortSignal.timeout(6000),
  });
  const raw = await r.text();
  if (!r.ok) throw new Error(`Qotion answered ${r.status}: ${raw.slice(0, 200)}`);
  const body = JSON.parse(raw) as {
    error?: { message?: string };
    result?: { isError?: boolean; structuredContent?: T; content?: { text?: string }[] };
  };
  const text = body.result?.content?.[0]?.text ?? '';
  if (body.error || !body.result || body.result.isError) {
    throw new Error(`Qotion refused ${tool}: ${(body.error?.message || text || 'no result').slice(0, 200)}`);
  }
  return body.result.structuredContent ?? (JSON.parse(text) as T);
}

export type Row = { id: string; url: string; title: string; properties: Record<string, unknown> };

/**
 * Counts tries per key for an hour, in this server's own memory. Vercel can
 * run more than one server and starts fresh ones, so this slows one person
 * hammering a form and nothing more. The limit that holds across servers is a
 * count of recent rows in Qotion, which each form does for itself.
 */
const hits = new Map<string, number[]>();
export function tooMany(key: string, max: number): boolean {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 3_600_000);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > max;
}

/** how many are on the books for a key, without adding one */
export const countOf = (key: string) =>
  (hits.get(key) ?? []).filter((t) => Date.now() - t < 3_600_000).length;

export const ipOf = (headers: Record<string, string | string[] | undefined>) =>
  String(headers['x-forwarded-for'] ?? '').split(',')[0].trim() || 'unknown';
