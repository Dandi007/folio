# Folio 生产部署与 `docstore` 迁移 Runbook

## 1. 启动生产容器

```bash
cd deploy
cp .env.example .env
# 按需修改 .env 中的 FOLIO_DATA_DIR / FOLIO_LISTEN_PORT
mkdir -p "${FOLIO_DATA_DIR:-./data}"
docker compose up -d --build
curl -fsS http://127.0.0.1:5630/healthz
```

> 默认只绑定 `127.0.0.1:5630`，对外网或 tailnet 暴露请经 TLS 反向代理（如 `edge-gateway` / Caddy / Nginx）转发至 `/mcp`（及 `/healthz`）。

---

## 2. 多租户 Token 运维

所有 Token 在数据库内**仅保存 SHA-256 哈希**，明文只在签发时输出一次：

```bash
# 签发读写 Token
docker compose exec -T folio node dist/cli.js token issue \
  --db /data/folio.db --tenant personal --actor user:qinglin --scope write --label main-cli --json

# 签发只读 Token（仅暴露 folio_list / folio_search / folio_read）
docker compose exec -T folio node dist/cli.js token issue \
  --db /data/folio.db --tenant personal --actor agent:observer --scope read --ttl 90d --json

# 列出与吊销 Token
docker compose exec -T folio node dist/cli.js token list --db /data/folio.db --tenant personal --json
docker compose exec -T folio node dist/cli.js token revoke --db /data/folio.db --id <token_id> --json
```

---

## 3. SQLite 热备份与索引重建

SQLite 运行在 WAL 模式，热备请使用 SQLite 在线备份命令（勿直接 `cp` 正在写入的 `.db` 遗漏 `-wal`）：

```bash
# 在线热备（原子一致性快照）
docker compose exec -T folio node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync("/data/folio.db");
  const out = "/data/folio-backup-" + new Date().toISOString().slice(0, 10) + ".db";
  db.exec(`VACUUM INTO '\''${out}'\''`);
'

# 如需重建 FTS5 全文索引
docker compose exec -T folio node dist/cli.js rebuild-index --db /data/folio.db --json
```

---

## 4. 从现有 `docstore` 迁移到 Folio（含 Offline Holdout 门禁）

### 第 1 步：只读导出现网 `docstore` WF 数据
```bash
# 严格只读流式导出 NDJSON（支持 GB 级数据），绝不修改现网 docstore MongoDB
MONGO_CONTAINER=<docstore-mongo-container> DOCSTORE_DB=docstore \
  bash deploy/export-docstore.sh /tmp/docstore-live-export.ndjson
```

### 第 2 步：Offline Holdout 隔离演练（上线前必过）
在临时空库上跑 `--dry-run` 与隔离导入校验（不影响生产）：
```bash
TMP_HOLD="$(mktemp -d /tmp/folio-holdout-XXXXXX)"
docker run --rm --network=none -v "${TMP_HOLD}:/data" -v /tmp/docstore-live-export.ndjson:/tmp/export.ndjson:ro folio-server:latest \
  node dist/cli.js migrate-docstore --db /data/folio.db --input /tmp/export.ndjson --dry-run --json

docker run --rm --network=none -v "${TMP_HOLD}:/data" -v /tmp/docstore-live-export.ndjson:/tmp/export.ndjson:ro folio-server:latest \
  node dist/cli.js migrate-docstore --db /data/folio.db --input /tmp/export.ndjson --json > "${TMP_HOLD}/report.json"
```
核对报告中的 `cases_imported`、`files_imported` 与 `path_mappings`（确认嵌套 `/` 路径已无冲突扁平化、原 `wf-*` ID 完整保留），抽样用 `folio-cli case show` 与 MCP 搜索验证中文检索与账本续号。

### 第 3 步：正式导入与切流
1. 暂停向旧 `docstore` 的 WF 写入（短切流窗口）；
2. 再执行一次只读导出拿到最新全量快照；
3. 对生产 Folio 容器执行 `migrate-docstore` 并签发个人 / Raft 各席 Token；
4. 切换客户端（T3 Code / Claude Code / Codex / Raft）MCP 配置指向 Folio `/mcp` 并安装 `plugin/skills/ckpt`；
5. 旧 `docstore` 的 `wf` 切为只读保留观察期（Wiki 与 Memory Card 不受影响）。
