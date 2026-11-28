/**
 * Private Streamable HTTP MCP adapter for the original Open Generative AI app.
 *
 * This endpoint does not alter any existing Studio routes. It forwards requests
 * to the same Muapi backend used by the application.
 *
 * Required Render environment variables:
 *   MCP_ACCESS_TOKEN - a long random token used ONLY for this MCP connection
 *   MUAPI_KEY        - your Muapi key (never send it to the client)
 *
 * This implements stateless JSON-RPC MCP over HTTP, not OAuth. The MCP client
 * must support a custom Bearer token to use this endpoint.
 */
import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MUAPI_BASE = 'https://api.muapi.ai/api/v1';
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = { name: 'open-generative-ai-private', version: '0.1.0' };

const TOOLS = [
  {
    name: 'list_models',
    description: 'List available Muapi models and their advertised information. Check a model endpoint and pricing before generating.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'submit_generation',
    description: 'Submit an image, video, audio, or other supported model generation job. This may consume Muapi credits. Use a model endpoint and JSON parameters from the provider model documentation. Returns a request ID for status polling.',
    inputSchema: {
      type: 'object',
      properties: {
        model_endpoint: { type: 'string', description: 'Exact single path component after /api/v1/, taken from the chosen Muapi model API page.' },
        parameters: { type: 'object', description: 'Provider-specific JSON request body, including prompt or image_url when required.' },
      },
      required: ['model_endpoint', 'parameters'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_generation',
    description: 'Check the status and result of a submitted Muapi generation using its request_id.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The Muapi request_id returned by submit_generation.' },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
];

function jsonRpc(id, result) {
  return NextResponse.json({ jsonrpc: '2.0', id, result }, { headers: { 'Cache-Control': 'no-store' } });
}

function jsonError(id, code, message, status = 200) {
  return NextResponse.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

function equalSecret(actual, expected) {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authenticate(request) {
  const expected = process.env.MCP_ACCESS_TOKEN;
  if (!expected) {
    return { error: NextResponse.json({ error: 'MCP server is not configured' }, { status: 503 }) };
  }
  const authorization = request.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!equalSecret(token, expected)) {
    return {
      error: NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="Open Generative AI MCP"', 'Cache-Control': 'no-store' } },
      ),
    };
  }
  return { ok: true };
}

async function callMuapi(endpoint, options = {}) {
  if (!process.env.MUAPI_KEY) throw new Error('Muapi credentials are not configured');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const response = await fetch(`${MUAPI_BASE}/${endpoint}`, {
      ...options,
      headers: {
        'x-api-key': process.env.MUAPI_KEY,
        accept: 'application/json',
        ...(options.body ? { 'content-type': 'application/json' } : {}),
      },
      cache: 'no-store',
      signal: controller.signal,
    });
    const responseText = await response.text();
    let data;
    try { data = JSON.parse(responseText); }
    catch { data = { message: 'Provider returned non-JSON data' }; }
    if (!response.ok) {
      // Return provider status without disclosing its credential or request headers.
      throw new Error(`Muapi returned HTTP ${response.status}: ${JSON.stringify(data).slice(0, 600)}`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function toolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

async function callTool(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Tool arguments must be a JSON object');
  }
  if (name === 'list_models') {
    return toolResult(await callMuapi('models'));
  }
  if (name === 'submit_generation') {
    if (process.env.MCP_ENABLE_PAID_GENERATION !== 'true') throw new Error('Generation disabled by default to prevent charges.');
    const { model_endpoint: model, parameters } = args;
    // A single endpoint slug only: do not turn this into an unrestricted API proxy.
    if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,79}$/.test(model)) {
      throw new Error('Invalid model_endpoint. Use the exact model endpoint slug from the Muapi docs.');
    }
    const forbidden = new Set(['keys', 'users', 'account', 'billing', 'payments', 'upload_file', 'models', 'predictions', 'webhooks']);
    if (forbidden.has(model)) throw new Error('This endpoint is not a generation model');
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      throw new Error('parameters must be a JSON object');
    }
    const body = JSON.stringify(parameters);
    if (body.length > 100000) throw new Error('Request parameters are too large; use hosted file URLs instead of inline files');
    return toolResult(await callMuapi(model, { method: 'POST', body }));
  }
  if (name === 'check_generation') {
    const id = args.request_id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) {
      throw new Error('Invalid request_id');
    }
    return toolResult(await callMuapi(`predictions/${encodeURIComponent(id)}/result`));
  }
  throw new Error('Unknown MCP tool');
}

export async function POST(request) {
  const auth = authenticate(request);
  if (auth.error) return auth.error;

  const length = Number(request.headers.get('content-length') || 0);
  if (length > 120000) return jsonError(null, -32600, 'Request too large', 413);
  let rpc;
  try {
    const body = await request.text();
    if (body.length > 120000) return jsonError(null, -32600, 'Request too large', 413);
    rpc = JSON.parse(body);
  } catch {
    return jsonError(null, -32700, 'Parse error', 400);
  }
  if (!rpc || Array.isArray(rpc) || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return jsonError(null, -32600, 'Invalid JSON-RPC request', 400);
  }

  const { id, method, params = {} } = rpc;
  // Notifications must not receive a JSON-RPC response.
  if (id === undefined) return new Response(null, { status: 202 });

  switch (method) {
    case 'initialize':
      return jsonRpc(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    case 'ping':
      return jsonRpc(id, {});
    case 'tools/list':
      return jsonRpc(id, { tools: TOOLS.filter(t => t.name !== 'submit_generation' || process.env.MCP_ENABLE_PAID_GENERATION === 'true') });
    case 'tools/call': {
      const tool = params && TOOLS.find((t) => t.name === params.name);
      if (!tool) return jsonError(id, -32602, 'Unknown tool');
      try {
        return jsonRpc(id, await callTool(params.name, params.arguments || {}));
      } catch (error) {
        return jsonRpc(id, {
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool failed' }],
          isError: true,
        });
      }
    }
    default:
      return jsonError(id, -32601, 'Method not found');
  }
}

export async function GET(request) {
  const auth = authenticate(request);
  if (auth.error) return auth.error;
  // Stateless MCP server: no long-lived SSE stream.
  return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE' } });
}

export async function DELETE(request) {
  const auth = authenticate(request);
  if (auth.error) return auth.error;
  return new Response(null, { status: 204 });
}
