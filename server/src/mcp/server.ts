import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { FolioService } from "../service.js";
import { FolioError, type ActorContext } from "../types.js";

const READ_TOOL_DEFINITIONS: Tool[] = [
  {
    name: "folio_list",
    description:
      "List non-archived Cases sorted by updated_at descending (when case_id is omitted), or return Case metadata alongside all flat files inside a Case (including index.md, golden-order.md, history.md, and free docs).",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        updated_since: { type: "string" },
        tag: { type: "string" },
        include_archived: { type: "boolean" },
        limit: { type: "integer" },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "folio_search",
    description:
      "Full-text search across Cases or within a single Case (covering index.md, ledgers, and free docs), returning line-numbered hits.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        case_id: { type: "string" },
        include_archived: { type: "boolean" },
        limit: { type: "integer" },
      },
      required: ["q"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_read",
    description:
      "Read a file inside a Case with line numbers and optional start_line/end_line range or historical at_revision snapshot. Defaults to index.md when filename is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        filename: { type: "string" },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
        at_revision: { type: "integer" },
      },
      required: ["case_id"],
      additionalProperties: false,
    },
  },
];

const WRITE_TOOL_DEFINITIONS: Tool[] = [
  {
    name: "folio_create_case",
    description: "Create a new Case and scaffold index.md, golden-order.md, and history.md.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        index_body: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_update_case",
    description: "Update Case-level metadata (title, archived, tags) with optimistic revision CAS.",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        expected_revision: { type: "integer" },
        title: { type: "string" },
        archived: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["case_id", "expected_revision"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_add_golden_order",
    description: "Append a numbered human-intent entry to golden-order.md (append-only, supports supersedes).",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        title: { type: "string" },
        quote: { type: "string" },
        source: { type: "string" },
        points: { type: "array", items: { type: "string" } },
        supersedes: { type: "array", items: { type: "integer" } },
      },
      required: ["case_id", "title", "quote"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_append_history",
    description: "Append a numbered process chunk to history.md (append-only).",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
      },
      required: ["case_id", "title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_write_doc",
    description: "Create a free doc or replace index.md / an existing free doc (requires expected_revision when overwriting).",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        filename: { type: "string" },
        body: { type: "string" },
        expected_revision: { type: "integer" },
      },
      required: ["case_id", "filename", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_edit_doc",
    description: "Apply targeted atomic edits [{ old, new }] to index.md or a free doc with expected_revision CAS.",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        filename: { type: "string" },
        expected_revision: { type: "integer" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old: { type: "string" },
              new: { type: "string" },
            },
            required: ["old", "new"],
            additionalProperties: false,
          },
        },
      },
      required: ["case_id", "filename", "expected_revision", "edits"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_delete_doc",
    description: "Delete a free doc (protected first-class files index.md, golden-order.md, history.md cannot be deleted).",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        filename: { type: "string" },
        expected_revision: { type: "integer" },
      },
      required: ["case_id", "filename", "expected_revision"],
      additionalProperties: false,
    },
  },
];

const WRITE_TOOL_NAMES = new Set(WRITE_TOOL_DEFINITIONS.map((t) => t.name));

function buildInstructions(actor: ActorContext): string {
  const base = [
    "Folio externalized context archive:",
    "- Start with folio_read(case_id) to read the one-page index.md before selectively reading free docs.",
    "- Distill and align human constraints before calling folio_add_golden_order.",
    "- On milestones or handoffs, append progress to history.md, update authoritative free docs, and refresh index.md to final state.",
  ];
  if (actor.scope !== "write") {
    base.push("- Read-only session: inspect and apply existing context only; do not attempt writes.");
  }
  return base.join("\n");
}

function okResult(payload: Record<string, unknown>) {
  return {
    isError: false,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

function errResult(err: unknown) {
  if (err instanceof FolioError) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(err.toPayload()) }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ code: "INVALID_INPUT", message }) }],
  };
}

const ALL_TOOL_SCHEMAS = new Map(
  [...READ_TOOL_DEFINITIONS, ...WRITE_TOOL_DEFINITIONS].map((t) => [t.name, t.inputSchema]),
);

function validateArgsAgainstSchema(toolName: string, rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) {
    return {};
  }
  if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new FolioError("INVALID_INPUT", "Tool arguments must be a JSON object");
  }
  const args = rawArgs as Record<string, unknown>;
  const schema = ALL_TOOL_SCHEMAS.get(toolName) as
    | {
        required?: string[];
        properties?: Record<string, { type?: string; items?: { type?: string } }>;
      }
    | undefined;
  if (!schema) return args;

  for (const reqKey of schema.required ?? []) {
    if (args[reqKey] === undefined) {
      throw new FolioError("INVALID_INPUT", `Missing required argument '${reqKey}'`);
    }
  }

  const props = schema.properties ?? {};
  for (const [key, val] of Object.entries(args)) {
    if (!Object.hasOwn(props, key)) {
      throw new FolioError("INVALID_INPUT", `Unknown argument '${key}' for tool '${toolName}'`);
    }
    if (val === undefined) continue;
    const prop = props[key];
    if (!prop || !prop.type) continue;
    if (prop.type === "string" && typeof val !== "string") {
      throw new FolioError("INVALID_INPUT", `Argument '${key}' must be a string`);
    } else if (prop.type === "boolean" && typeof val !== "boolean") {
      throw new FolioError("INVALID_INPUT", `Argument '${key}' must be a boolean`);
    } else if (prop.type === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
      throw new FolioError("INVALID_INPUT", `Argument '${key}' must be an integer`);
    } else if (prop.type === "array") {
      if (!Array.isArray(val)) {
        throw new FolioError("INVALID_INPUT", `Argument '${key}' must be an array`);
      }
      if (key === "edits") {
        for (let i = 0; i < val.length; i++) {
          const item = val[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new FolioError("INVALID_INPUT", `edits[${i}] must be an object with 'old' and 'new'`);
          }
          for (const ek of Object.keys(item as Record<string, unknown>)) {
            if (ek !== "old" && ek !== "new") {
              throw new FolioError("INVALID_INPUT", `Unknown property '${ek}' in edits[${i}]`);
            }
          }
        }
      }
    }
  }
  return args;
}

export function createFolioMcpServer(service: FolioService, actor: ActorContext): Server {
  const server = new Server(
    { name: "folio-server", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions: buildInstructions(actor),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools =
      actor.scope !== "write"
        ? READ_TOOL_DEFINITIONS
        : [...READ_TOOL_DEFINITIONS, ...WRITE_TOOL_DEFINITIONS];
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;

    try {
      if (WRITE_TOOL_NAMES.has(name) && actor.scope !== "write") {
        throw new FolioError("FORBIDDEN", `Read-only credential cannot invoke '${name}'`);
      }

      const args = validateArgsAgainstSchema(name, req.params.arguments);

      switch (name) {
        case "folio_list":
          return okResult(service.list(actor, args as Parameters<FolioService["list"]>[1]));
        case "folio_search":
          return okResult(service.search(actor, args as Parameters<FolioService["search"]>[1]));
        case "folio_read":
          return okResult(service.read(actor, args as Parameters<FolioService["read"]>[1]));
        case "folio_create_case":
          return okResult(service.createCase(actor, args as Parameters<FolioService["createCase"]>[1]));
        case "folio_update_case":
          return okResult(service.updateCase(actor, args as Parameters<FolioService["updateCase"]>[1]));
        case "folio_add_golden_order":
          return okResult(service.addGoldenOrder(actor, args as Parameters<FolioService["addGoldenOrder"]>[1]));
        case "folio_append_history":
          return okResult(service.appendHistory(actor, args as Parameters<FolioService["appendHistory"]>[1]));
        case "folio_write_doc":
          return okResult(service.writeDoc(actor, args as Parameters<FolioService["writeDoc"]>[1]));
        case "folio_edit_doc":
          return okResult(service.editDoc(actor, args as Parameters<FolioService["editDoc"]>[1]));
        case "folio_delete_doc":
          return okResult(service.deleteDoc(actor, args as Parameters<FolioService["deleteDoc"]>[1]));
        default:
          throw new FolioError("INVALID_INPUT", `Unknown tool '${name}'`);
      }
    } catch (err) {
      return errResult(err);
    }
  });

  return server;
}
