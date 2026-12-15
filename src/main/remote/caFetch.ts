// Extra-CA trust for the desktop's own remote-host fetches.
//
// Electron's main-process fetch rides Node's bundled CA list and ignores the
// OS store (and, on several Electron lines, NODE_EXTRA_CA_CERTS too — electron/
//electron#41590), so a self-signed or private-CA remote that the browser trusts
// is "unreachable" here. When a CA bundle is present this wraps fetch and, for
// https: origins, speaks node:https with that CA as the agent's trust root.
// Everything else — headers, body, abort signal, stream shape — keeps the
// fetch contract the callers already rely on (readBoundedJson, authHeaders).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

/** The extra-CA bundle to trust, or undefined when none is configured. */
export function loadExtraCa(): string | undefined {
  const file = process.env.WMUX_REMOTE_CA_CERTS
    || path.join(os.homedir(), '.wmux', 'tls-ca.pem');
  try {
    const bytes = fs.readFileSync(file);
    return bytes.length > 0 ? bytes.toString('utf8') : undefined;
  } catch {
    return undefined;
  }
}

function rawHeadersOf(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const headers = init?.headers;
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[String(key)] = String(value);
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) out[key] = value;
  return out;
}

/** fetch that trusts `ca` for https: origins; any other URL passes through. */
export function wrapFetchWithCa(base: typeof fetch, ca: string): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return base(input, init);
    }
    if (url.protocol !== 'https:') return base(input, init);
    const headers = rawHeadersOf(init);
    const req = https.request({
      host: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: init?.method ?? 'GET',
      headers,
      agent: new https.Agent({ ca, keepAlive: false }),
      // The server's cert is verified against `ca` alone; the OS store stays
      // out of it either way.
      servername: url.hostname.includes(':') ? undefined : url.hostname,
    });
    const signal = init?.signal;
    const onAbort = () => req.destroy();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (typeof init?.body === 'string') req.write(init.body);
    req.end();
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.once('response', resolve);
      req.once('error', reject);
    });
    const code = res.statusCode ?? 0;
    const chunks: Uint8Array[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        res.on('data', (d: Buffer) => { chunks.push(d); controller.enqueue(d); });
        res.on('end', () => controller.close());
        res.on('error', (e) => controller.error(e));
      },
      cancel() { res.destroy(); },
    });
    const json = async (): Promise<unknown> => {
      if (code >= 200 && code < 300 && chunks.length === 0 && !stream.locked) {
        await new Promise<void>((resolve, reject) => {
          res.once('end', resolve);
          res.once('error', reject);
        });
      }
      return JSON.parse(Buffer.concat(chunks, chunks.reduce((n, c) => n + c.byteLength, 0)).toString('utf8'));
    };
    return {
      ok: code >= 200 && code < 300,
      status: code,
      headers: new Headers(res.headers as Record<string, string>),
      body: stream,
      json,
    } as unknown as Response;
  };
  return wrapped as typeof fetch;
}