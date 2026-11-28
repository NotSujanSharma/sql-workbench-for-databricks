import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { errorText } from '../errors';
import { AiContext, callTool, TOOLS } from './tools';

const MAX_BODY_BYTES = 1024 * 1024;

const INSTRUCTIONS =
  'Tools for querying Databricks SQL warehouses and browsing Unity Catalog through the user\'s saved VS Code connections. ' +
  'Queries are checked to be read-only and run with a timeout and a row limit. Use list_catalogs, list_schemas, list_tables and ' +
  'describe_table (no warehouse needed) before writing SQL, and use three-part names (catalog.schema.table). ' +
  'Send one statement per run_query call, and add LIMIT when exploring: warehouse time costs money.';

function buildServer(ctx: AiContext, version: string): McpServer {
  const server = new McpServer({ name: 'databricks-sql', version }, { instructions: INSTRUCTIONS });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: tool.readOnly, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        const result = await callTool(tool.name, args, ctx, 'MCP');
        return { content: [{ type: 'text' as const, text: result.text }], isError: result.isError };
      },
    );
  }
  return server;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (!res.headersSent) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
  }
  res.end(JSON.stringify(body));
}

/**
 * MCP over Streamable HTTP, bound to 127.0.0.1 on a random port and protected by a
 * random bearer token that only VS Code knows. It runs inside the extension, so it
 * uses the same saved connections and auto-refreshed credentials.
 */
export class DatabricksSqlMcpServer {
  readonly token = randomBytes(32).toString('base64url');
  private server?: Server;
  private starting?: Promise<string>;
  requestCount = 0;

  constructor(
    private readonly ctx: AiContext,
    private readonly version: string,
  ) {}

  get url(): string | undefined {
    const address = this.server?.address() as AddressInfo | null | undefined;
    return address ? `http://127.0.0.1:${address.port}/mcp` : undefined;
  }

  start(): Promise<string> {
    if (this.url) {
      return Promise.resolve(this.url);
    }
    this.starting ??= new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          this.ctx.log(`[MCP] request failed: ${errorText(err)}`);
          sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        resolve(this.url!);
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? '';
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = this.server?.address() as AddressInfo | undefined;
    // Only accept requests addressed to our loopback port (blocks DNS rebinding).
    const allowedHosts = address ? [`127.0.0.1:${address.port}`, `localhost:${address.port}`] : [];
    if (!allowedHosts.includes(req.headers.host ?? '')) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    if (!this.authorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path !== '/mcp') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no sessions to delete.
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: (err as Error).message }, id: null });
      return;
    }
    this.requestCount++;
    const server = buildServer(this.ctx, this.version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
