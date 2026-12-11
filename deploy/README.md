# Folio 生产部署与 `docstore` 迁移 Runbook

> 下文所有命令均默认在**仓库根目录**执行，统一经 `docker compose -f deploy/compose.yaml` 调用，避免目录切换导致的路径错位。

## 1. 启动生产容器

```bash
cp deploy/.env.example deploy/.env
# 按需修改 deploy/.env（建议将 FOLIO_DATA_DIR 设为宿主机绝对路径；若保持默认 ./data，Compose 会解析为 deploy/data）
set -a && source deploy/.env && set +a

# 注意：容器镜像以 UID 1000（node 用户）运行；如宿主机 UID 非 1000，请确保数据目录对 UID 1000 可写
DATA_HOST_DIR="${FOLIO_DATA_DIR:-./data}"
[[ "${DATA_HOST_DIR}" = /* ]] || DATA_HOST_DIR="deploy/${DATA_HOST_DIR#./}"
mkdir -m 0700 -p "${DATA_HOST_DIR}"
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
curl -fsS "http://${FOLIO_BIND_ADDR:-127.0.0.1}:${FOLIO_LISTEN_PORT:-5630}/healthz"
```

> 默认只绑定 `127.0.0.1:5630` 且强制启用 `FOLIO_AUTH_MODE=token`。对外网或 tailnet 暴露请经 TLS 反向代理（如 `edge-gateway` / Caddy / Nginx）转发至 `/mcp`（及 `/healthz`）。单机无鉴权场景请使用 `--stdio` 模式，勿用 Docker Compose 暴露无鉴权 HTTP。

---

## 2. 多租户 Token 运维

所有 Token 在数据库内**仅保存 SHA-256 哈希**，明文只在签发时输出一次：

```bash
# 签发读写 Token
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js token issue \
  --db /data/folio.db --tenant personal --actor user:qinglin --scope write --label main-cli --json

# 签发只读 Token（仅暴露 folio_list / folio_search / folio_read）
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js token issue \
  --db /data/folio.db --tenant personal --actor agent:observer --scope read --ttl 90d --json

# 列出与吊销 Token
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js token list --db /data/folio.db --tenant personal --json
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js token revoke --db /data/folio.db --id <token_id> --json
```

---

## 3. SQLite 在线热备与索引重建

SQLite 运行在 `WAL` + `synchronous=FULL` 模式。热备请使用 SQLite 在线 `VACUUM INTO`（勿直接 `cp` 正在写入的 `.db` 遗漏 `-wal`）；目标文件名带完整 UTC 时间戳，同一天可安全执行多次：

```bash
# 在线热备（原子一致性快照，每次生成唯一文件名）
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync("/data/folio.db");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const out = `/data/folio-backup-${ts}.db`;
  db.exec(`VACUUM INTO '\''${out}'\''`);
  db.close();
  console.log("Backup written:", out);
'

# 如需重建外部内容 FTS5 全文索引
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js rebuild-index --db /data/folio.db --json
```

---

## 4. 从现有 `docstore` 迁移到 Folio（含 Offline Holdout 字节级门禁）

### 第 1 步：只读私密导出现网 `docstore` WF 数据
```bash
# 严格只读（仅执行 .find() 游标）、umask 077 原子落盘（0600 权限，失败不破坏旧快照），空库自动报错退出
mkdir -m 0700 -p deploy/backups
MONGO_CONTAINER=<docstore-mongo-container> DOCSTORE_DB=docstore \
  bash deploy/export-docstore.sh deploy/backups/docstore-live-export.ndjson
```

### 第 2 步：Offline Holdout 隔离演练与全量 SHA-256 校验（上线前必过）
使用当前宿主机 UID（`--user "$(id -u):$(id -g)"`）在断网隔离容器与临时空库上跑 `--dry-run`、全量导入及逐租户逐文件 SHA-256 校验（不影响生产）：
```bash
TMP_HOLD="$(mktemp -d "${PWD}/deploy/backups/holdout-XXXXXX")"
chmod 0700 "${TMP_HOLD}"

docker run --rm --network=none --user "$(id -u):$(id -g)" \
  -v "${TMP_HOLD}:/work" \
  -v "${PWD}/deploy/backups/docstore-live-export.ndjson:/work/export.ndjson:ro" \
  folio-server:latest \
  node dist/cli.js migrate-docstore --db /work/folio.db --input /work/export.ndjson --dry-run --json > "${TMP_HOLD}/dryrun.json"

docker run --rm --network=none --user "$(id -u):$(id -g)" \
  -v "${TMP_HOLD}:/work" \
  -v "${PWD}/deploy/backups/docstore-live-export.ndjson:/work/export.ndjson:ro" \
  folio-server:latest \
  node dist/cli.js migrate-docstore --db /work/folio.db --input /work/export.ndjson --json > "${TMP_HOLD}/report.json"

# 必过门禁：逐租户校验 Case 数、wf-* ID、status->archived、历史 updated_at 与 100% 封面/材料 SHA-256（任意差异即非零退出）
bash deploy/verify-migration.sh deploy/backups/docstore-live-export.ndjson "${TMP_HOLD}/folio.db" folio-server:latest

# 演练完成后清理临时目录
rm -rf "${TMP_HOLD}"
```

### 第 3 步：新建库验证后再原子切流（严禁向半成品库直接重试）
> **中断恢复原则**：流式 NDJSON 导入会先分批提交 Case 再写入材料。若导入中途因主机重启/OOM 中断，**绝不要直接对半成品库重跑 `migrate-docstore`**（否则已有 Case 会被跳过而漏导其未写入的材料）；必须删除半成品新库（或回退到导入前快照）后从干净空库重新导入，经 `verify-migration.sh` 100% 通过后再切流。

1. 暂停向旧 `docstore` 的 WF 写入（短切流窗口），再执行一次第 1 步导出拿到最终全量快照；
2. 参照第 2 步将最终快照导入一份**全新暂存库** `deploy/backups/folio-cutover.db`，并跑 `bash deploy/verify-migration.sh` 确认 `error_count: 0`；
3. 若 Folio 生产容器已在运行，先执行在线热备后 `docker compose --env-file deploy/.env -f deploy/compose.yaml stop folio`；
4. 将校验通过的 `folio-cutover.db` 原子移入 `${FOLIO_DATA_DIR}/folio.db`（并清理旧 `-wal`/`-shm`，确保属主 UID 1000 可读写），启动容器并签发个人 / Raft 各席 Token；
5. 切换客户端（T3 Code / Claude Code / Codex / Raft）MCP 配置指向 Folio `/mcp` 并安装 `plugin/skills/ckpt`；
6. 旧 `docstore` 的 `wf` 切为只读保留观察期（Wiki 与 Memory Card 不受影响），切流稳定后妥善归档或安全删除 `deploy/backups/docstore-live-export.ndjson`。
