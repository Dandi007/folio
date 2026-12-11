# Folio 生产部署与 `docstore` 迁移 Runbook

> 下文所有命令均默认在**仓库根目录**执行，统一经 `docker compose -f deploy/compose.yaml` 调用，避免目录切换导致的路径错位。

## 1. 启动生产容器

```bash
cp deploy/.env.example deploy/.env
# 按需修改 deploy/.env（建议将 FOLIO_DATA_DIR 设为宿主机绝对路径；若保持默认 ./data，Compose 会解析为 deploy/data）
set -a && source deploy/.env && set +a

# 计算与 docker compose 完全一致的宿主机数据目录
DATA_HOST_DIR="${FOLIO_DATA_DIR:-./data}"
[[ "${DATA_HOST_DIR}" = /* ]] || DATA_HOST_DIR="deploy/${DATA_HOST_DIR#./}"

# 注意：容器镜像以 UID 1000（node 用户）运行；如宿主机 UID 非 1000，请确保 DATA_HOST_DIR 对 UID 1000 可写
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

SQLite 运行在 `WAL` + `synchronous=FULL` 模式。热备请使用 SQLite 在线 `VACUUM INTO`（勿直接 `cp` 正在写入的 `.db` 遗漏 `-wal`）；目标文件名带精确到毫秒的 UTC 时间戳，同一天可安全执行多次：

```bash
# 在线热备（原子一致性快照，生成唯一文件名后移至仓库外私有备份目录）
FOLIO_BACKUP_DIR="${HOME}/.local/share/folio-migration"
mkdir -m 0700 -p "${FOLIO_BACKUP_DIR}" && chmod 0700 "${FOLIO_BACKUP_DIR}"
set -a && source deploy/.env && set +a
DATA_HOST_DIR="${FOLIO_DATA_DIR:-./data}"
[[ "${DATA_HOST_DIR}" = /* ]] || DATA_HOST_DIR="deploy/${DATA_HOST_DIR#./}"

BACKUP_NAME="folio-backup-$(date -u +%Y-%m-%dT%H-%M-%S-%3NZ).db"
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync("/data/folio.db");
  const out = `/data/${process.argv[1]}`;
  db.exec(`VACUUM INTO '\''${out}'\''`);
  db.close();
' "${BACKUP_NAME}"
mv -f "${DATA_HOST_DIR}/${BACKUP_NAME}" "${FOLIO_BACKUP_DIR}/${BACKUP_NAME}"
chmod 0600 "${FOLIO_BACKUP_DIR}/${BACKUP_NAME}"
echo "Hot backup saved outside repo: ${FOLIO_BACKUP_DIR}/${BACKUP_NAME}"

# 如需重建外部内容 FTS5 全文索引
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T folio node dist/cli.js rebuild-index --db /data/folio.db --json
```

---

## 4. 从现有 `docstore` 迁移到 Folio（含 Offline Holdout 逐文件字节级门禁）

> **安全边界**：所有生产数据快照与演练临时文件一律存放在**仓库外私有目录**（如 `${HOME}/.local/share/folio-migration`，权限 `0700`），严禁写入 Git 工作树内，符合 [spec/testing.md](../spec/testing.md) §3.3 Offline Holdout 规范。

### 第 1 步：只读私密导出现网 `docstore` WF 数据
```bash
# 严格只读（仅执行 .find() 游标）、umask 077 + mktemp 原子落盘（0600 权限，失败不破坏旧快照），空库自动报错退出
FOLIO_BACKUP_DIR="${HOME}/.local/share/folio-migration"
mkdir -m 0700 -p "${FOLIO_BACKUP_DIR}" && chmod 0700 "${FOLIO_BACKUP_DIR}"

MONGO_CONTAINER=<docstore-mongo-container> DOCSTORE_DB=docstore \
  bash deploy/export-docstore.sh "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson"
```

### 第 2 步：Offline Holdout 隔离演练与逐文件 SHA-256 校验（上线前必过）
使用当前宿主机 UID（`--user "$(id -u):$(id -g)"`）在断网隔离容器与仓库外临时空库上跑 `--dry-run`、全量导入及双向租户/Case/逐文件名 SHA-256 与历史时间戳校验：
```bash
TMP_HOLD="$(mktemp -d "${FOLIO_BACKUP_DIR}/holdout-XXXXXX")"
chmod 0700 "${TMP_HOLD}"

docker run --rm --network=none --user "$(id -u):$(id -g)" \
  -v "${TMP_HOLD}:/work" \
  -v "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson:/work/export.ndjson:ro" \
  folio-server:latest \
  node dist/cli.js migrate-docstore --db /work/folio.db --input /work/export.ndjson --dry-run --json > "${TMP_HOLD}/dryrun.json"

docker run --rm --network=none --user "$(id -u):$(id -g)" \
  -v "${TMP_HOLD}:/work" \
  -v "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson:/work/export.ndjson:ro" \
  folio-server:latest \
  node dist/cli.js migrate-docstore --db /work/folio.db --input /work/export.ndjson --json > "${TMP_HOLD}/report.json"

# 必过门禁：双向核对租户/Case 集合、每份文件的精确文件名、SHA-256 与历史 updated_at（若源库有已软删父目录遗留的孤儿 doc，核查后可加 ALLOW_ORPHAN_DOCS=1）
bash deploy/verify-migration.sh "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson" "${TMP_HOLD}/folio.db" folio-server:latest

# 演练完成后清理临时目录
rm -rf "${TMP_HOLD}"
```

### 第 3 步：同文件系统新建暂存库校验后原子切流
> 流式 NDJSON 导入在单一 SQLite 事务内原子提交（中途失败自动整体回滚）。生产切流仍建议在 `${DATA_HOST_DIR}` 同文件系统内先构建并校验新库，通过后再原子替换 `folio.db`。

```bash
(
  set -euo pipefail
  FOLIO_BACKUP_DIR="${HOME}/.local/share/folio-migration"

  # 1) 加载配置并计算与 Compose 完全一致的宿主机数据目录
  set -a && source deploy/.env && set +a
  DATA_HOST_DIR="${FOLIO_DATA_DIR:-./data}"
  [[ "${DATA_HOST_DIR}" = /* ]] || DATA_HOST_DIR="deploy/${DATA_HOST_DIR#./}"
  mkdir -m 0700 -p "${DATA_HOST_DIR}"

  # 2) 暂停旧 docstore WF 写入后执行一次第 1 步导出拿到最终快照，并在 DATA_HOST_DIR 同文件系统内导入全新暂存库
  rm -f "${DATA_HOST_DIR}/folio-cutover.db" "${DATA_HOST_DIR}/folio-cutover.db-wal" "${DATA_HOST_DIR}/folio-cutover.db-shm"
  docker run --rm --network=none --user "$(id -u):$(id -g)" \
    -v "$(realpath "${DATA_HOST_DIR}"):/work" \
    -v "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson:/work/export.ndjson:ro" \
    folio-server:latest \
    node dist/cli.js migrate-docstore --db /work/folio-cutover.db --input /work/export.ndjson --json > "${FOLIO_BACKUP_DIR}/cutover-report.json"

  # 3) 仅在字节级切流门禁确认 error_count: 0 后，才执行停服、原子替换 folio.db 与拉起（校验失败绝不替换生产库）
  bash deploy/verify-migration.sh "${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson" "${DATA_HOST_DIR}/folio-cutover.db" folio-server:latest && {
    docker compose --env-file deploy/.env -f deploy/compose.yaml stop folio
    rm -f "${DATA_HOST_DIR}/folio.db-wal" "${DATA_HOST_DIR}/folio.db-shm"
    mv -f "${DATA_HOST_DIR}/folio-cutover.db" "${DATA_HOST_DIR}/folio.db"
    docker compose --env-file deploy/.env -f deploy/compose.yaml up -d folio
  }
)
```

5. 签发个人 / Raft 各席 Token，切换客户端（T3 Code / Claude Code / Codex / Raft）MCP 配置指向 Folio `/mcp` 并安装 `plugin/skills/ckpt`；
6. 旧 `docstore` 的 `wf` 切为只读保留观察期（Wiki 与 Memory Card 不受影响），切流稳定后安全删除 `${FOLIO_BACKUP_DIR}/docstore-live-export.ndjson`。
