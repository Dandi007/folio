import { readFileSync } from "node:fs";
import { FolioError, type CaseKind, type FolioWarning } from "./types.js";
import {
  checkIndexSizeWarning, GOLDEN_ORDER_FILENAME, HISTORY_FILENAME, INDEX_FILENAME,
  validateFileBody, validateFilename,
} from "./validation.js";

type Rule = "protected" | "append_only";
type Definition = {
  metadata?: Record<string, unknown>;
  fixed_files?: boolean;
  files: Record<string, { body?: string; rule?: Rule }>;
};

const builtins: Record<string, Definition> = {
  empty: { files: {} },
  work: {
    files: {
      "index.md": {
        rule: "protected",
        body: process.env.FOLIO_DEFAULT_LOCALE?.toLowerCase() === "zh"
          ? "# {{title}}\n\n## 目标\n\n## 当前状态\n\n## 下一步\n"
          : "# {{title}}\n\n## Goal\n\n## Status\n\n## Next\n",
      },
      "golden-order.md": { rule: "append_only" },
      "history.md": { rule: "append_only" },
    },
  },
  memory: {
    fixed_files: true,
    files: { "index.md": { rule: "protected", body: "# {{title}}\n\n## Fact\n\n## How to Verify\n\n## References\n" } },
  },
  agent: { metadata: { role: "agent" }, files: { "AGENTS.md": { body: "# {{title}}\n" } } },
  user: { metadata: { role: "user" }, files: { "AGENTS.md": { body: "# {{title}}\n" } } },
  workspace: { metadata: { role: "workspace" }, files: { "AGENTS.md": { body: "# {{title}}\n" } } },
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateDefinition(name: string, def: unknown): asserts def is Definition {
  if (!object(def) || !object(def.files) || Object.keys(def).some(k => !["files", "metadata", "fixed_files"].includes(k))
    || (def.metadata !== undefined && !object(def.metadata))
    || (def.fixed_files !== undefined && typeof def.fixed_files !== "boolean")) {
    throw new Error(`Invalid template: ${name}`);
  }
  for (const [path, file] of Object.entries(def.files)) {
    validateFilename(path);
    if (!object(file) || Object.keys(file).some(k => k !== "body" && k !== "rule")
      || (file.rule !== undefined && file.rule !== "protected" && file.rule !== "append_only")
      || (def.fixed_files && !file.rule)
      || (file.rule === "append_only" && (file.body || ![GOLDEN_ORDER_FILENAME, HISTORY_FILENAME].includes(path)))) {
      throw new Error(`Invalid template file: ${name}/${path}`);
    }
    if (file.body !== undefined) validateFileBody(file.body);
  }
}

const templates = new Map(Object.entries(builtins));
const path = process.env.FOLIO_TEMPLATES_FILE;
if (path) {
  const extra: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!object(extra)) throw new Error("Expected a JSON object of named templates");
  for (const [name, def] of Object.entries(extra)) {
    if (!name.trim() || templates.has(name)) throw new Error(`Invalid or reserved template name: ${name}`);
    validateDefinition(name, def);
    templates.set(name, def);
  }
}

export const templateNames = [...templates.keys()];

export function scaffold(title: string, requestedKind?: CaseKind, template?: string, indexBody?: string) {
  const name = template ?? (requestedKind === "memory" ? "memory" : "work");
  const def = templates.get(name);
  if (!def) throw new FolioError("INVALID_INPUT", `Unknown template '${name}'`);
  // Preserve historical IDs, search scopes and namespace permissions.
  const kind: CaseKind = name === "memory" ? "memory" : "case";
  if (requestedKind !== undefined && requestedKind !== kind) {
    throw new FolioError("INVALID_INPUT", "kind and template disagree");
  }
  if (indexBody !== undefined && (!Object.hasOwn(def.files, INDEX_FILENAME)
    || def.files[INDEX_FILENAME].rule === "append_only")) {
    throw new FolioError("INVALID_INPUT", "index_body requires a writable index.md");
  }
  const rules: Record<string, Rule> = Object.create(null);
  const warnings: FolioWarning[] = [];
  const initialFiles = Object.entries(def.files).map(([filename, file]) => {
    const body = filename === INDEX_FILENAME && indexBody !== undefined
      ? indexBody : (file.body ?? "").replaceAll("{{title}}", () => title);
    const { bytes } = validateFileBody(body);
    if (file.rule) rules[filename] = file.rule;
    if (file.rule === "protected") warnings.push(...checkIndexSizeWarning(filename, bytes));
    return { filename, body };
  });
  const policy = { template: name, fixed_files: def.fixed_files ?? false, file_rules: rules };
  return { kind, policy, initialFiles, warnings, defaults: def.metadata ?? {} };
}
