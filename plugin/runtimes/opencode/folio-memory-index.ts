// OpenCode plugin: inject tenant-scoped Folio <memory-index> into system prompt.
// Cached per sessionID; silently degrades if Folio service is unreachable.

const URL_BASE = process.env["FOLIO_URL"] ?? "http://127.0.0.1:5630";

function readToken(): string {
  const env = process.env["FOLIO_TOKEN"];
  if (env) return env;
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const os = require("node:os") as typeof import("node:os");
    return fs.readFileSync(`${os.homedir()}/.config/folio/token`, "utf8").trim();
  } catch {
    return "";
  }
}

export const FolioMemoryIndexPlugin = async () => {
  const bySession = new Map<string, string>();
  const token = readToken();

  async function fetchIndex(): Promise<string> {
    if (!token) return "";
    try {
      const res = await fetch(`${URL_BASE}/v1/memory/index.md`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return "";
      return await res.text();
    } catch {
      return "";
    }
  }

  return {
    "experimental.chat.system.transform": async (input: { sessionID?: string }, output: { system: string[] }) => {
      const key = input.sessionID;
      let index = key ? bySession.get(key) : undefined;
      if (index === undefined) {
        index = await fetchIndex();
        if (key) bySession.set(key, index);
      }
      if (index) output.system.push(index);
    },
  };
};
