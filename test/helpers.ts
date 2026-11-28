import { SecretStore, StateStore } from '../src/connections';

export class MemoryState implements StateStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string, defaultValue: T): T {
    return this.data.has(key) ? (structuredClone(this.data.get(key)) as T) : defaultValue;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
}

export class MemorySecrets implements SecretStore {
  readonly data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key);
  }
  async store(key: string, value: string) {
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Handler = (req: RecordedRequest) => { status?: number; json?: unknown; text?: string } | undefined;

/** A fake fetch that records requests and answers from a handler. */
export function fakeFetch(handler: Handler): { fetchFn: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    const req: RecordedRequest = { url: String(input), method: init?.method ?? 'GET', headers, body: init?.body as string | undefined };
    requests.push(req);
    const res = handler(req);
    if (!res) {
      return new Response(JSON.stringify({ error_code: 'NOT_FOUND', message: `no fake for ${req.method} ${req.url}` }), { status: 404 });
    }
    return new Response(res.text ?? JSON.stringify(res.json ?? {}), { status: res.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

/** A JWT-shaped string (not signed) with the given exp. */
export function fakeJwt(exp: number, extra: Record<string, unknown> = {}): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp, ...extra })}.c2lnbmF0dXJlLXBhcnQ`;
}
