#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
用法：deploy/rollback.sh

把最近一次成功升级回滚到升级前版本，并恢复升级前自动备份的数据库快照。
可回滚的记录由 deploy/upgrade.sh 写入 deploy/.state/state.env。
EOF
}

if [ "$#" -gt 0 ]; then
  case "$1" in
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（使用 --help 查看用法）" ;;
  esac
fi

require_cmd docker
detect_compose
[ -f "$STATE_FILE" ] || die "未找到升级记录 $STATE_FILE；没有可回滚的版本"
[ -f "$ENV_FILE" ] || die "未找到 $ENV_FILE"

PREVIOUS_VERSION="$(state_get PREVIOUS_VERSION)" || die "升级记录缺少 PREVIOUS_VERSION"
DUMP="$(state_get LAST_BACKUP)" || die "升级记录缺少 LAST_BACKUP"
ENV_BACKUP="$(state_get ENV_BACKUP || true)"
[ -s "$DUMP" ] || die "备份文件不存在或为空：$DUMP"
validate_version "$PREVIOUS_VERSION"

log "回滚到 $PREVIOUS_VERSION（数据库快照 $DUMP）..."
compose stop server web || die "停止服务失败"
env_set ACME_VERSION "$PREVIOUS_VERSION"
if ! db_restore "$DUMP"; then
  die "数据库恢复失败；请手动恢复 $DUMP"
fi
compose up -d server web || die "旧版本启动失败"
if ! wait_ready; then
  compose logs --tail 80 server >&2 || true
  die "旧版本健康检查未通过；数据库已恢复为 $DUMP"
fi
rm -f "$STATE_FILE"
log "已回滚到 $PREVIOUS_VERSION。"
if [ -n "$ENV_BACKUP" ]; then
  log "升级前配置备份：$ENV_BACKUP"
fi
