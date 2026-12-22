import { templateNames } from "../templates.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { FolioService } from "../service.js";
import { FolioError, type ActorContext } from "../types.js";

const READ_TOOL_DEFINITIONS: Tool[] = [
  {
    name: "folio_list",
    description:
      "List non-archived Cases sorted by updated_at descending (defaults to kind='case'; pass kind='memory' for Memory Cards or kind='all' for both), or return Case metadata alongside files (with optional virtual path prefix filter) when case_id is provided.",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        prefix: { type: "string" },
        kind: { type: "string", enum: ["case", "memory", "all"] },
        pinned: { type: "boolean" },
        metadata_filter: { type: "object", additionalProperties: true },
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
      "Full-text search across Cases and Memory Cards (defaults to kind='all'; filter with kind='case' or kind='memory'), or within a single Case, returning line-numbered hits.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        case_id: { type: "string" },
        kind: { type: "string", enum: ["case", "memory", "all"] },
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
      "Read a file inside a Case with line numbers and optional start_line/end_line range or historical at_revision snapshot. Defaults to index.md when filename is omitted. For binary files, returns structured metadata and the HTTP download_path instead of raw bytes.",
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
    description:
      "Create a Case from a named template. Default work, empty for zero files, memory for a fixed single-file Memory Card (also kind='memory').",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        kind: { type: "string", enum: ["case", "memory"] },
        description: { type: "string" },
        pinned: { type: "boolean" },
        metadata: { type: "object", additionalProperties: true },
        template: { type: "string", enum: templateNames },
        index_body: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "folio_update_case",
    description: "Update Case or Memory Card by revision. Prefer metadata_patch for partial edits. metadata replaces the entire custom object.",
    inputSchema: {
      type: "object",
      properties: {
        case_id: { type: "string" },
        expected_revision: { type: "integer" },
        title: { type: "string" },
        description: { type: "string" },
        pinned: { type: "boolean" },
        metadata_patch: { type: "object", additionalProperties: true, description: "Merge nested fields, delete keys with null, replace arrays." },
        metadata: { type: "object", additionalProperties: true },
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
    description:
      "Create a UTF-8 text free doc (supporting S3-style relative paths like 'phase4/notes.md') or replace index.md / an existing text free doc (requires expected_revision when overwriting). For binary assets, use HTTP PUT /v1/cases/:case_id/files/<path> or folio-cli asset put.",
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
    description: "Delete a text or binary free doc (protected and append-only files cannot be deleted).",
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
    "Folio externalized context archive (Cases + single-file Memory Cards):",
    "- Cases may be empty. Use folio_list(case_id) to discover files and rules. Without index.md, specify a filename for folio_read.",
    "- Work Cases: start with folio_read(case_id) to read index.md before selectively reading free docs; align constraints before folio_add_golden_order; append milestones to history.md and keep index.md final-state.",
    "- Memory Cards (kind='memory', m-*): single-file verifiable facts stored in index.md only (list with folio_list(kind='memory'), search with folio_search(kind='memory'), update via folio_edit_doc/folio_write_doc on index.md).",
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
  if (rawArgs === undefined) rawArgs = {};
  if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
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
    if (prop.type === "object" && (val === null || typeof val !== "object" || Array.isArray(val))) {
      throw new FolioError("INVALID_INPUT", `Argument '${key}' must be a JSON object`);
    } else if (prop.type === "string" && typeof val !== "string") {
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
    { name: "folio-server", version: "0.2.0" },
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
      return okResult(await invokeTool(service, actor, name, req.params.arguments));
    } catch (err) {
      return errResult(err);
    }
  });

  return server;
}

export async function invokeTool(service: FolioService, actor: ActorContext, name: string, rawArgs: unknown) {
  if (WRITE_TOOL_NAMES.has(name) && actor.scope !== "write") {
    throw new FolioError("FORBIDDEN", `Read-only credential cannot invoke '${name}'`);
  }

  const args = validateArgsAgainstSchema(name, rawArgs);

  switch (name) {
    case "folio_list":
      return service.list(actor, args as Parameters<FolioService["list"]>[1]);
    case "folio_search":
      return service.search(actor, args as Parameters<FolioService["search"]>[1]);
    case "folio_read":
      return service.read(actor, args as Parameters<FolioService["read"]>[1]);
    case "folio_create_case":
      return service.createCase(actor, args as Parameters<FolioService["createCase"]>[1]);
    case "folio_update_case":
      return service.updateCase(actor, args as Parameters<FolioService["updateCase"]>[1]);
    case "folio_add_golden_order":
      return service.addGoldenOrder(actor, args as Parameters<FolioService["addGoldenOrder"]>[1]);
    case "folio_append_history":
      return service.appendHistory(actor, args as Parameters<FolioService["appendHistory"]>[1]);
    case "folio_write_doc":
      return service.writeDoc(actor, args as Parameters<FolioService["writeDoc"]>[1]);
    case "folio_edit_doc":
      return service.editDoc(actor, args as Parameters<FolioService["editDoc"]>[1]);
    case "folio_delete_doc":
      return service.deleteDoc(actor, args as Parameters<FolioService["deleteDoc"]>[1]);
    default:
      throw new FolioError("INVALID_INPUT", `Unknown tool '${name}'`);
  }
}
