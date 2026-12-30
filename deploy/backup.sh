#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
用法：deploy/backup.sh [备份目录]

生成一致性备份（默认 deploy/.state/backups/backup-<UTC 时间>/）：
  1. 短暂停止 server/web，冻结数据库与媒体写入；
  2. 采集状态快照 state.json（项目、镜头、文件校验值、账本、作业、远程作业状态、作品引用与 Skill 版本绑定）并校验媒体对象；
  3. pg_dump 数据库、打包 /data/media、复制 deploy/.env（权限 600）；
  4. 写入 manifest.env（各文件 SHA-256）；
  5. 重新启动 server/web 并等待 /health/ready。

还原使用 deploy/restore.sh <备份目录>。
EOF
}

OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --*) die "未知参数：$1（使用 --help 查看用法）" ;;
    *) [ -z "$OUT" ] || die "只能指定一个备份目录"; OUT="$1"; shift ;;
  esac
done

require_cmd docker
detect_compose
[ -f "$ENV_FILE" ] || die "未找到 $ENV_FILE；请先安装或配置 deploy/.env"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$STATE_DIR" "$BACKUP_DIR"
chmod 700 "$STATE_DIR" "$BACKUP_DIR"
[ -n "$OUT" ] || OUT="$BACKUP_DIR/backup-$TS"
[ ! -e "$OUT" ] || die "备份目录已存在：$OUT"
TMP_OUT="$OUT.partial"
rm -rf "$TMP_OUT"
mkdir -p "$TMP_OUT"
chmod 700 "$TMP_OUT"
umask 077

SERVICES_STOPPED=0
FINALIZED=0

resume_services() {
  if [ "$SERVICES_STOPPED" = "1" ]; then
    compose up -d server web >/dev/null 2>&1 || true
    if wait_ready >/dev/null 2>&1; then
      SERVICES_STOPPED=0
      return 0
    fi
    return 1
  fi
  return 0
}

on_exit() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    if [ "$SERVICES_STOPPED" = "1" ]; then
      warn "备份失败，正在恢复服务..."
      resume_services || warn "服务未能恢复就绪，请检查 docker compose logs"
    fi
    if [ "$FINALIZED" != "1" ]; then
      rm -rf "$TMP_OUT"
    fi
  fi
}
trap on_exit EXIT

log "停止 server 与 web 以获得一致快照..."
compose stop server web >/dev/null || die "停止服务失败"
SERVICES_STOPPED=1

log "采集状态快照并校验媒体对象..."
compose run --rm -T --no-deps server node dist/db/backup-check.js > "$TMP_OUT/state.json" || die "状态快照失败"
[ -s "$TMP_OUT/state.json" ] || die "状态快照为空"
if ! compose run --rm -T --no-deps server node dist/db/backup-check.js check < "$TMP_OUT/state.json" >/dev/null; then
  die "媒体校验未通过（缺失或校验值不一致），已中止备份"
fi

log "导出数据库..."
if ! db_dump "$TMP_OUT/database.dump" || [ ! -s "$TMP_OUT/database.dump" ]; then
  die "数据库备份失败"
fi
chmod 600 "$TMP_OUT/database.dump"

log "打包媒体目录..."
compose run --rm -T --no-deps server tar -czf - -C /data/media . > "$TMP_OUT/media.tar.gz" || die "媒体打包失败"
[ -s "$TMP_OUT/media.tar.gz" ] || die "媒体包为空"
chmod 600 "$TMP_OUT/media.tar.gz"

cp "$ENV_FILE" "$TMP_OUT/config.env"
chmod 600 "$TMP_OUT/config.env"
chmod 600 "$TMP_OUT/state.json"

log "写入备份清单..."
{
  printf 'format=1\n'
  printf 'created_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'acme_version=%s\n' "$(env_get ACME_VERSION || true)"
  printf 'file.sha256.database.dump=%s\n' "$(file_sha256 "$TMP_OUT/database.dump")"
  printf 'file.sha256.media.tar.gz=%s\n' "$(file_sha256 "$TMP_OUT/media.tar.gz")"
  printf 'file.sha256.state.json=%s\n' "$(file_sha256 "$TMP_OUT/state.json")"
  printf 'file.sha256.config.env=%s\n' "$(file_sha256 "$TMP_OUT/config.env")"
} > "$TMP_OUT/manifest.env"
chmod 600 "$TMP_OUT/manifest.env"

mv "$TMP_OUT" "$OUT"
chmod 700 "$OUT"
FINALIZED=1

log "恢复服务..."
if ! compose up -d server web; then
  die "备份已保存到 $OUT，但服务启动失败，请手动运行 docker compose up -d server web"
fi
if ! wait_ready; then
  die "备份已保存到 $OUT，但服务健康检查未通过，请检查 docker compose logs server"
fi
SERVICES_STOPPED=0

{
  printf 'LAST_BACKUP=%s\n' "$OUT"
  printf 'BACKED_UP_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$STATE_DIR/latest-backup.env"
chmod 600 "$STATE_DIR/latest-backup.env"

# Non-secret freshness summary for the operations dashboard (P5-04). Only timestamps, the
# backup directory name and the manifest hash are written -- never secrets or dump contents.
# 0755 is intentional: the directory holds ONLY the non-secret latest-backup.json (0644) and must
# be traversable by the container's non-root `node` user via the read-only bind mount.
mkdir -p "$STATE_DIR/ops"
chmod 755 "$STATE_DIR/ops"
{
  printf '{\n'
  printf '  "createdAt": "%s",\n' "$(file_get "$OUT/manifest.env" created_at || date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "lastBackupDirName": "%s",\n' "$(basename "$OUT")"
  printf '  "acmeVersion": "%s",\n' "$(env_get ACME_VERSION || true)"
  printf '  "manifestSha256": "%s",\n' "$(file_sha256 "$OUT/manifest.env")"
  printf '  "manifestVerified": true\n'
  printf '}\n'
} > "$STATE_DIR/ops/latest-backup.json"
chmod 644 "$STATE_DIR/ops/latest-backup.json"

log "备份完成：$OUT"
printf '%s\n' "$OUT"
