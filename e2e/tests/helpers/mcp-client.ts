import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getEnv, type TransportMode } from "./env.js";

export interface FolioWarning {
  code: string;
  message: string;
}

export interface FolioToolError {
  code: string;
  message: string;
  current_revision?: number;
  matching_lines?: number[];
  details?: {
    current_revision?: number;
    matching_lines?: number[];
    [key: string]: unknown;
  };
}

export interface ConnectOptions {
  transport?: TransportMode;
  token?: string;
  stdioDbPath?: string;
  templatesPath?: string;
  clientName?: string;
}

function parseJsonText(result: unknown): Record<string, unknown> {
  const r = result as { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };
  if (r.structuredContent && typeof r.structuredContent === "object") {
    return r.structuredContent as Record<string, unknown>;
  }
  const textBlock = r.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (!textBlock?.text) {
    throw new Error(`Expected text content in MCP tool result, got: ${JSON.stringify(result)}`);
  }
  try {
    return JSON.parse(textBlock.text) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`MCP tool result text is not valid JSON: ${textBlock.text}\nError: ${String(err)}`);
  }
}

export class FolioTestClient {
  private client: Client;
  private transport: StreamableHTTPClientTransport | StdioClientTransport;

  private constructor(client: Client, transport: StreamableHTTPClientTransport | StdioClientTransport) {
    this.client = client;
    this.transport = transport;
  }

  static async connect(opts: ConnectOptions = {}): Promise<FolioTestClient> {
    const env = getEnv();
    const mode = opts.transport ?? env.transport;
    const client = new Client(
      { name: opts.clientName ?? "folio-e2e-client", version: "0.1.0" },
      { capabilities: {} },
    );

    let transport: StreamableHTTPClientTransport | StdioClientTransport;
    if (mode === "http") {
      const token = opts.token ?? env.tokenAWrite;
      const headers: Record<string, string> = {};
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      transport = new StreamableHTTPClientTransport(new URL(env.mcpUrl), {
        requestInit: { headers },
      });
    } else {
      if (!opts.stdioDbPath) {
        throw new Error("stdioDbPath is required when connecting in stdio mode");
      }
      transport = new StdioClientTransport({
        command: "node",
        args: [env.stdioBin, "--stdio", "--db", opts.stdioDbPath],
        env: { ...process.env, ...(opts.templatesPath ? { FOLIO_TEMPLATES_FILE: opts.templatesPath } : {}), NODE_ENV: "test" } as Record<string, string>,
      });
    }

    await client.connect(transport);
    return new FolioTestClient(client, transport);
  }

  getInstructions(): string | undefined {
    return this.client.getInstructions();
  }

  async listToolNames(): Promise<string[]> {
    const res = await this.client.listTools();
    return res.tools.map((t) => t.name).sort();
  }

  async callRaw(name: string, args: Record<string, unknown> = {}) {
    return this.client.callTool({ name, arguments: args });
  }

  async callOk<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.callRaw(name, args);
    const isError = Boolean((res as { isError?: boolean }).isError);
    const parsed = parseJsonText(res);
    if (isError) {
      throw new Error(`Expected tool ${name} to succeed, but got error: ${JSON.stringify(parsed)}`);
    }
    return parsed as T;
  }

  async callErr(name: string, args: Record<string, unknown> = {}): Promise<FolioToolError> {
    const res = await this.callRaw(name, args);
    const isError = Boolean((res as { isError?: boolean }).isError);
    const parsed = parseJsonText(res);
    if (!isError) {
      throw new Error(`Expected tool ${name} to fail (isError: true), but succeeded with: ${JSON.stringify(parsed)}`);
    }
    return parsed as unknown as FolioToolError;
  }

  async close(): Promise<void> {
    try {
      await this.client.close();
    } catch {
      // ignore close error during teardown
    }
    try {
      await this.transport.close();
    } catch {
      // ignore close error during teardown
    }
  }
}

export function extractCurrentRevision(err: FolioToolError): number | undefined {
  return err.current_revision ?? err.details?.current_revision;
}

export function extractMatchingLines(err: FolioToolError): number[] | undefined {
  return err.matching_lines ?? err.details?.matching_lines;
}
