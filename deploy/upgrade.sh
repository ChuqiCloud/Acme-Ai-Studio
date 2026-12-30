#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
用法：deploy/upgrade.sh <新版本号>

升级前自动备份数据库与配置；构建新镜像并执行迁移、启动与健康检查。
任一升级步骤失败会自动恢复上一版本与升级前数据库快照，退出码 2；
升级前置步骤（参数、环境文件、备份、构建）失败退出码 1，实例保持不变。
EOF
}

NEW_VERSION=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --*) die "未知参数：$1（使用 --help 查看用法）" ;;
    *)
      [ -z "$NEW_VERSION" ] || die "只能指定一个新版本号"
      NEW_VERSION="$1"
      shift
      ;;
  esac
done
if [ -z "$NEW_VERSION" ]; then
  usage >&2
  exit 1
fi
validate_version "$NEW_VERSION"

require_cmd docker
detect_compose
[ -f "$ENV_FILE" ] || die "未找到 $ENV_FILE；请先运行 deploy/install.sh 或从 deploy/.env.example 复制"

CURRENT_VERSION="$(env_get ACME_VERSION || true)"
[ -n "$CURRENT_VERSION" ] || CURRENT_VERSION="$(read_repo_version || true)"
[ -n "$CURRENT_VERSION" ] || die "无法确定当前版本（$ENV_FILE 缺少 ACME_VERSION）"
[ "$NEW_VERSION" != "$CURRENT_VERSION" ] || die "当前已是 $CURRENT_VERSION，无需升级"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$STATE_DIR" "$BACKUP_DIR"
chmod 700 "$STATE_DIR" "$BACKUP_DIR"
ENV_BACKUP="$BACKUP_DIR/pre-upgrade-$TS-$CURRENT_VERSION.env"
DUMP="$BACKUP_DIR/pre-upgrade-$TS-$CURRENT_VERSION.dump"

log "备份配置到 $ENV_BACKUP ..."
cp "$ENV_FILE" "$ENV_BACKUP"
chmod 600 "$ENV_BACKUP"

log "备份数据库到 $DUMP ..."
if ! db_dump "$DUMP" || [ ! -s "$DUMP" ]; then
  rm -f "$DUMP"
  die "数据库备份失败，升级中止（当前实例未改动）"
fi
chmod 600 "$DUMP"

rollback() {
  local reason="$1"
  warn "升级到 $NEW_VERSION 失败（$reason），开始回滚到 $CURRENT_VERSION ..."
  env_set ACME_VERSION "$CURRENT_VERSION"
  compose stop server web >/dev/null 2>&1 || true
  if db_restore "$DUMP"; then
    if compose up -d server web && wait_ready; then
      warn "已回滚到 $CURRENT_VERSION；数据库已恢复到 $DUMP，原配置备份在 $ENV_BACKUP"
      exit 2
    fi
  fi
  die "回滚未成功，请手动处理：恢复配置 $ENV_BACKUP，恢复数据库 $DUMP"
}

log "构建新版本镜像（$NEW_VERSION）..."
env_set ACME_VERSION "$NEW_VERSION"
if ! compose build server web; then
  env_set ACME_VERSION "$CURRENT_VERSION"
  die "镜像构建失败，已恢复配置为 $CURRENT_VERSION（当前实例未改动）"
fi

log "执行数据库迁移..."
if ! compose run --rm --no-deps server node dist/db/cli.js; then
  rollback "数据库迁移失败"
fi

log "启动新版本服务..."
if ! compose up -d server web; then
  rollback "新版本启动失败"
fi
if ! wait_ready; then
  compose logs --tail 80 server >&2 || true
  rollback "新版本健康检查未通过"
fi

cat > "$STATE_FILE" <<EOF
PREVIOUS_VERSION=$CURRENT_VERSION
CURRENT_VERSION=$NEW_VERSION
LAST_BACKUP=$DUMP
ENV_BACKUP=$ENV_BACKUP
UPGRADED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
chmod 600 "$STATE_FILE"
log "升级完成：$CURRENT_VERSION -> $NEW_VERSION"
log "如需回退请运行 deploy/rollback.sh（数据库备份：$DUMP）"
