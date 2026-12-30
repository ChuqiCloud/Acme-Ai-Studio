# 部署与升级（Docker Compose）

`deploy/` 提供一套自管实例的最小生产部署：PostgreSQL 16、Fastify API 服务端（含作业循环）、Caddy 2（TLS 终止 + 反向代理 + 静态 Web）。镜像从仓库根目录构建，数据保存在命名卷中。

## 前提

- Linux 主机，Docker Engine 24+ 与 Docker Compose v2（`docker compose version` 可用）。
- 对外端口（默认 80/443）可被访问；用真实域名和 ACME 证书时需要 80/443 对公网开放，且域名已解析到主机。
- 仓库根目录包含 `server/`、`web/` 源码，用于构建镜像。

## 快速安装

在仓库根目录执行：

```bash
deploy/install.sh --site studio.example.com --tls admin@example.com
```

`install.sh` 依次完成：

1. 生成 `deploy/.env`（权限 600）：随机 PostgreSQL 密码（24 字节）、随机主密钥 `ACME_SECRET_KEY`（32 字节，64 位十六进制）、站点地址与 TLS 配置。若未传 `--admin-password`，生成随机管理员密码并写入 `deploy/.state/initial-admin.txt`（权限 600），同时在终端显示一次。
2. 构建 `acme-studio-server:<ACME_VERSION>` 与 `acme-studio-web:<ACME_VERSION>` 镜像（版本默认取根 `package.json` 的 `version`）。
3. 启动 `postgres` 并等待 `pg_isready`，然后执行 `node dist/db/cli.js` 迁移数据库。
4. 启动 `server` 与 `web`，通过服务端容器内的 `node` 探测 `/health/ready`（要求返回的 `checks.database` 为 `ok`）。
5. 调用 `POST /v1/auth/bootstrap` 创建首个管理员（`--admin-user`，默认 `admin`）。实例已有用户时跳过。

安装完成后访问 `https://<站点地址>`（非 443 端口时带端口）。默认 TLS 为 Caddy 内部 CA，浏览器会提示证书不受信任，适合内网或首次验证；生产环境请改为真实域名 + ACME 邮箱，或挂载自有证书。

### 选项

| 选项 | 说明 | 默认 |
|---|---|---|
| `--version <x.y.z>` | 镜像标签与 `.env` 中的 `ACME_VERSION` | 根 `package.json` 的 `version` |
| `--admin-user <name>` | 首个管理员用户名，3–32 位小写字母/数字/`._-` | `admin` |
| `--admin-password <pw>` | 管理员密码，8–200 字符；不写入 `.env` | 随机生成并保存到 `deploy/.state/initial-admin.txt` |
| `--site <address>` | Caddy 站点地址 | `localhost` |
| `--tls <directive>` | TLS 模式（见下） | `internal` |
| `--http-port <port>` | HTTP 宿主端口 | `80` |
| `--https-port <port>` | HTTPS 宿主端口 | `443` |

`deploy/.env` 已存在时 `install.sh` 会拒绝执行：升级用 `upgrade.sh`，重新安装请先备份并移走该文件。

### 不用脚本的手动安装

```bash
cd deploy
cp .env.example .env
chmod 600 .env
# 编辑 .env：至少替换 POSTGRES_PASSWORD、ACME_SECRET_KEY、ACME_SITE_ADDRESS、ACME_TLS_DIRECTIVE
docker compose build server web
docker compose up -d
docker compose exec server node -e "fetch('http://127.0.0.1:8787/health/ready').then(r=>r.json()).then(j=>process.exit(j.checks&&j.checks.database==='ok'?0:1))"
```

启动后首次打开 Web 页面会进入「初始化管理员」流程（`POST /v1/auth/bootstrap`）；实例已有用户后该接口永久返回 409 `ALREADY_INITIALIZED`。

## TLS 模式

Caddyfile 使用 `{$ACME_SITE_ADDRESS:localhost}` 与 `tls {$ACME_TLS_DIRECTIVE:internal}`，三种常用配置：

| `ACME_TLS_DIRECTIVE` | 说明 |
|---|---|
| `internal` | Caddy 私有 CA 自动签发，适合内网、IP 或 `localhost`；客户端需信任 Caddy 根证书（`docker compose cp web:/data/caddy/pki/authorities/local/root.crt ./root.crt`）或忽略告警。 |
| `admin@example.com` | 公开 ACME 自动签发/续期（Let's Encrypt 等）；需要真实域名解析到主机且 80/443 可访问。 |
| `/etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem` | 挂载自有证书。把证书放到 `web` 服务的只读挂载（例如在 `docker-compose.yml` 的 `web.volumes` 增加 `./certs:/etc/caddy/certs:ro`）后设置该值。 |

修改 `.env` 中的 `ACME_SITE_ADDRESS` / `ACME_TLS_DIRECTIVE` 后执行 `docker compose up -d web` 即可生效（Caddy 配置通过环境变量注入，无需重建镜像）。

## 升级与回滚

```bash
deploy/upgrade.sh 0.3.0
```

`upgrade.sh` 的步骤：

1. 备份 `deploy/.env` 到 `deploy/.state/backups/pre-upgrade-<UTC 时间>-<旧版本>.env`。
2. 用 `pg_dump --format=custom --no-owner` 备份数据库到同目录的 `.dump` 文件；备份失败或文件为空则中止，实例不改动（退出码 1）。
3. 把 `.env` 的 `ACME_VERSION` 改为新版本并构建镜像；构建失败恢复旧版本号并退出 1。
4. 运行迁移 `node dist/db/cli.js`、`docker compose up -d server web`、探测 `/health/ready`。
5. 任一步骤失败自动回滚：恢复旧版本号、停止 `server`/`web`、用 `psql` 重建数据库并 `pg_restore` 升级前快照、启动旧版本并等待就绪，然后退出 **2**（已回滚）。
6. 成功后在 `deploy/.state/state.env` 记录 `PREVIOUS_VERSION`、`CURRENT_VERSION`、`LAST_BACKUP`、`ENV_BACKUP`、`UPGRADED_AT`。

最近一次成功升级可随时手动回退：

```bash
deploy/rollback.sh
```

它读取 `state.env`，停止 `server`/`web`、切回旧版本号、恢复升级前数据库快照、启动并等待就绪，成功后删除 `state.env`（备份文件保留）。没有升级记录或备份缺失时拒绝执行。

退出码约定：`0` 成功；`1` 前置步骤失败（实例未改动或只恢复了版本号）；`2` 升级失败但已自动回滚到上一版本。

## 备份与还原

备份与还原脚本覆盖配置（`deploy/.env`）、PostgreSQL 数据库、媒体目录（`/data/media`）与作业/账本状态，并在还原后逐项校验一致性。

### 备份

```bash
deploy/backup.sh                 # 输出到 deploy/.state/backups/backup-<UTC 时间>/
deploy/backup.sh /mnt/backups/a  # 或指定目录（必须不存在）
```

`backup.sh` 的流程：

1. 短暂停止 `server` 与 `web`，冻结数据库和媒体写入（`postgres` 保持运行）。
2. 在服务端容器内运行 `node dist/db/backup-check.js` 生成状态快照 `state.json`：数据库类型与版本、各表（项目、镜头、文件、媒体衍生、账本、扣费、预留、作业与作业尝试）的行数/摘要、账本与扣费汇总、作业分状态统计和远程作业摘要，以及作品引用（`artifact_lineage`、`batch_node_job`、`shot_binding`）与 Skill 版本绑定（`skill_release`、`skill_grant`、`skill_pin`、`batch_node` 版本、`quote`/`quote_item`/`quote_input`）的快照摘要；同时流式计算媒体对象 SHA-256，记录缺失或不一致的对象。`check` 子命令要求媒体全部匹配，否则中止备份。
3. `pg_dump --format=custom --no-owner` 导出 `database.dump`；在服务端容器内打包 `/data/media` 为 `media.tar.gz`；复制 `.env` 为 `config.env`。
4. 写 `manifest.env`：`format=1`、`created_at`、`acme_version` 以及四个文件的 `file.sha256.<文件名>`。
5. 备份先写入 `<目录>.partial`，全部完成后原子改名（目录权限 700，文件权限 600），并记录 `deploy/.state/latest-backup.env`（`LAST_BACKUP`、`BACKED_UP_AT`）。
6. 重新启动 `server` 与 `web` 并等待 `/health/ready`。失败时会删除未完成的 `.partial` 目录并尝试恢复服务。

备份目录内容：

| 文件 | 内容 |
|---|---|
| `database.dump` | `pg_dump --format=custom` 快照。 |
| `media.tar.gz` | `/data/media` 的 tar.gz 归档。 |
| `state.json` | 备份时刻的状态快照与媒体校验结果。 |
| `config.env` | 备份时刻的 `deploy/.env`（含密钥，权限 600）。 |
| `manifest.env` | 各文件 SHA-256 与元数据。 |

每次备份完成后还会在 `deploy/.state/ops/latest-backup.json` 写入一份不含密钥与数据的摘要（备份时间、目录名、版本、manifest 的 SHA-256 与校验通过标记，权限 644）。Compose 仅把这个目录只读挂载到 `server` 容器的 `/ops/state`（`ACME_OPS_BACKUP_DIR=/ops/state`），供「运维基线」面板读取备份新鲜度，不会把数据库 dump 或 `config.env` 挂载进应用容器。

### 还原

```bash
deploy/restore.sh deploy/.state/backups/backup-20260101T000000Z
```

`restore.sh` 的流程：

1. 校验 `manifest.env` 中四个文件的 SHA-256 与大小；任何不匹配都会在改动实例之前退出。
2. 把当前 `deploy/.env` 复制到 `deploy/.state/pre-restore-<UTC 时间>.env`（权限 600），再用备份的 `config.env` 覆盖 `deploy/.env`。
3. 停止 `server` 与 `web`；用 `psql` 删除并重建数据库，`pg_restore --no-owner --exit-on-error` 导入 `database.dump`；清空 `/data/media` 并解包 `media.tar.gz`。
4. 重新采集状态快照，与备份的 `state.json` 用 `backup-check.js compare` 逐节比较（忽略采集时间与数据库类型）：模式版本、项目、镜头、文件、媒体、账本、扣费、预留、作业与远程作业，以及作品引用 `lineage` 和 Skill 版本绑定 `skills`（共 11 节）。不一致时打印差异节名并**保持服务停止**，不做自动启动。若还原的是 P5-05 之前生成的旧版 9 节备份，比较输出为 `MATCH (unverified: lineage,skills)`，脚本会打印告警明确提示「作品引用与 Skill 版本节未在旧备份中逐行核对」，不会静默声称这两节已验证。
5. 一致后启动 `server` 与 `web`，等待 `/health/ready`，并写 `deploy/.state/last-restore.env`（`RESTORED_FROM`、`RESTORED_AT`）。

还原会覆盖 `deploy/.env`、数据库和媒体卷，请在执行前确认目标实例。校验失败或中途退出时，可用 `deploy/.state/pre-restore-<时间>.env` 恢复原配置，并在排查后重试。

### 还原到新主机

1. 在新主机拉取同一版本仓库并准备好 Docker。
2. 把备份目录复制到新主机（保持目录结构，文件权限 600）。
3. 在仓库根目录运行 `deploy/restore.sh <备份目录>`：它不需要已有 `deploy/.env`（备份里的 `config.env` 会作为新配置写入），也不需要先运行 `install.sh`。
4. 还原后按需调整 `deploy/.env` 中的 `ACME_SITE_ADDRESS`/`ACME_TLS_DIRECTIVE` 与端口，再 `docker compose up -d web` 重建入口。

### 演练建议

- 在开发实例用 SQLite 时也可直接运行 `node server/dist/db/backup-check.js report`、`check < state.json`、`compare` 验证状态模块（见 `server/README.md`）。
- 在生产主机上，升级前先运行 `deploy/backup.sh`，记录输出路径；升级后用 `deploy/restore.sh` 在测试实例演练，确认 `state.json` 比较通过且 `/health/ready` 正常。

## 数据与配置

| 位置 | 内容 |
|---|---|
| `deploy/.env` | 部署配置（权限 600，已在 `.gitignore` 与 `.dockerignore` 中排除）。 |
| `deploy/.state/` | 升级状态 `state.env`、升级前备份 `backups/`、完整备份目录与 `latest-backup.env`/`last-restore.env`、首次安装的 `initial-admin.txt`（均已忽略）。 |
| 卷 `pgdata` | PostgreSQL 数据目录。 |
| 卷 `media` | 媒体文件（容器内 `/data/media`），由 `node` 用户写入。 |
| 卷 `caddy_data`、`caddy_config` | Caddy 证书与配置状态。 |

容器内服务端以非 root 用户 `node` 运行，`HOST=0.0.0.0` 仅绑定在 Compose 内部网络；`postgres` 不发布宿主端口，`web` 是唯一对外入口。`ACME_SECRET_KEY` 为必填（Compose 用 `${ACME_SECRET_KEY:?...}` 强制），未设置时不会启动，也不会回退到容器内密钥文件。

环境变量含义见 `deploy/.env.example` 与 `server/src/config.ts`：`DATABASE_URL` 由 Compose 拼接，`MEDIA_STORAGE_DIR=/data/media`；`VENDOR_BASE_URL` 为空时后台作业循环默认关闭，配置供应商地址后需同时设置 `WORKER_ENABLED=1` 才会领取作业。

## 健康检查与排查

- `GET /health/live`：进程存活、版本号与客户端更新策略。
- `GET /health/ready`：数据库 `ping`，返回 JSON 形如 `{"status":"ready","checks":{"database":"ok"}}`，当 `status === 'ready'` 且 `checks.database === 'ok'` 时才算就绪；Compose 健康检查、`Dockerfile` HEALTHCHECK 与 `wait_ready` 都检查 `checks.database === 'ok'`。
- 查看日志：`docker compose -f deploy/docker-compose.yml logs -f server`（或 `web`、`postgres`）。
- 修改 `.env` 后：`docker compose -f deploy/docker-compose.yml up -d` 重建受影响的服务；修改 `deploy/Caddyfile` 后需重建 `web` 镜像（`docker compose build web && docker compose up -d web`）。
- 端口占用：在 `.env` 调整 `ACME_HTTP_PORT`/`ACME_HTTPS_PORT` 后 `docker compose up -d web`。
- 首次管理员密码丢失：在实例尚无其他用户时可移走 `deploy/.env` 并清空卷重装；已有用户时请通过管理员在 Web 端创建新管理员或重置。

## 本地开发（不用 Docker）

本机开发继续使用 SQLite，不需要 PostgreSQL：在 `server/` 运行 `npm ci && npm run build && npm start`，默认使用 `server/.studio/acme.sqlite` 与 `.studio/media`（可用 `SQLITE_PATH`、`MEDIA_STORAGE_DIR` 覆盖）。Compose 部署固定使用 PostgreSQL 16。

## 验证范围

`tests/deploy.test.mjs` 检查 Compose 服务/卷/健康检查/端口隔离、Caddy 代理与 SPA 回退、两个 Dockerfile 的构建与非 root 运行、`.env.example` 无真实密钥、忽略规则与脚本 LF/shebang；在具备 bash 的环境（CI 的 Ubuntu 任务）里，用 PATH 前置的假 `docker` 脚本验证 `install.sh`、`upgrade.sh`（成功、迁移失败回滚、健康检查失败回滚）、`rollback.sh`、`backup.sh`（快照/清单/权限/顺序、导出失败时清理 partial 并恢复服务）、`restore.sh`（清单校验、配置/DB/媒体还原、状态比较通过后启动；篡改备份在改动前拒绝；状态不一致时保持服务停止）与参数校验。CI 的 `deploy-config` 任务额外运行 `docker compose config -q` 校验 Compose 文件。真实的 `docker compose build/up`（拉取基础镜像、构建镜像、启动容器、Caddy 签发证书）未在本地或 CI 执行，需要在目标主机上首次安装时验证。
