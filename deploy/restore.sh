#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
用法：deploy/restore.sh <备份目录>

从 deploy/backup.sh 生成的备份目录还原：
  1. 校验 manifest.env 中每个文件的 SHA-256；
  2. 保存当前 deploy/.env 后恢复备份中的 config.env；
  3. 停止 server/web，重建数据库并 pg_restore，清空并解包媒体目录；
  4. 重新采集状态快照并与备份 state.json 逐项比较（项目、镜头、文件校验值、账本、作业、远程作业状态，以及作品引用 lineage 与 Skill 版本绑定；旧版 9 节备份会明确提示后两节未核对）；
  5. 校验通过后启动 server/web 并等待 /health/ready。

任一步失败都会中止并保留现场；校验不一致时不会启动服务。
EOF
}

SRC=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --*) die "未知参数：$1（使用 --help 查看用法）" ;;
    *) [ -z "$SRC" ] || die "只能指定一个备份目录"; SRC="$1"; shift ;;
  esac
done
if [ -z "$SRC" ]; then
  usage >&2
  exit 1
fi
[ -d "$SRC" ] || die "备份目录不存在：$SRC"
SRC="$(cd "$SRC" && pwd)"
MANIFEST="$SRC/manifest.env"
[ -f "$MANIFEST" ] || die "缺少备份清单：$MANIFEST"

require_cmd docker
detect_compose

for file in database.dump media.tar.gz state.json config.env; do
  [ -s "$SRC/$file" ] || die "备份文件缺失或为空：$SRC/$file"
  expected="$(file_get "$MANIFEST" "file.sha256.$file" || true)"
  [ -n "$expected" ] || die "备份清单缺少 file.sha256.$file"
  actual="$(file_sha256 "$SRC/$file")"
  [ "$actual" = "$expected" ] || die "备份文件校验失败：$file（期望 $expected，实际 $actual）"
done
log "备份文件完整性校验通过。"

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
umask 077
TS="$(date -u +%Y%m%dT%H%M%SZ)"
ENV_PRE_RESTORE=""
if [ -f "$ENV_FILE" ]; then
  ENV_PRE_RESTORE="$STATE_DIR/pre-restore-$TS.env"
  cp "$ENV_FILE" "$ENV_PRE_RESTORE"
  chmod 600 "$ENV_PRE_RESTORE"
  log "已保存当前配置到 $ENV_PRE_RESTORE"
fi
cp "$SRC/config.env" "$ENV_FILE"
chmod 600 "$ENV_FILE"

TMP_STATE="$STATE_DIR/restore-state-$TS.json"
SERVICES_STOPPED=0

on_exit() {
  local code=$?
  rm -f "$TMP_STATE" 2>/dev/null || true
  if [ "$code" -ne 0 ] && [ "$SERVICES_STOPPED" = "1" ]; then
    warn "还原未完成；server/web 保持停止状态，请检查后重试或使用 $ENV_PRE_RESTORE 恢复原配置。"
  fi
}
trap on_exit EXIT

log "停止 server 与 web..."
compose stop server web >/dev/null || die "停止服务失败"
SERVICES_STOPPED=1

log "恢复数据库..."
if ! db_restore "$SRC/database.dump"; then
  die "数据库恢复失败"
fi

log "恢复媒体目录..."
if ! compose run --rm -T --no-deps server sh -c 'rm -rf /data/media/*; tar -xzf - -C /data/media' < "$SRC/media.tar.gz"; then
  die "媒体恢复失败"
fi

log "校验还原后的状态..."
compose run --rm -T --no-deps server node dist/db/backup-check.js > "$TMP_STATE" || die "还原后状态快照失败"
[ -s "$TMP_STATE" ] || die "还原后状态快照为空"
COMPARE_INPUT="$STATE_DIR/restore-compare-$TS.json"
{
  printf '{"expected":'
  cat "$SRC/state.json"
  printf ',"actual":'
  cat "$TMP_STATE"
  printf '}\n'
} > "$COMPARE_INPUT"
if ! compare_result="$(compose run --rm -T --no-deps server node dist/db/backup-check.js compare < "$COMPARE_INPUT")"; then
  rm -f "$COMPARE_INPUT"
  die "还原后状态校验不一致：$compare_result（数据库与媒体已恢复，但服务保持停止；请核对备份与实例）"
fi
rm -f "$COMPARE_INPUT"
case "$compare_result" in
  *unverified:*) warn "旧版 9 节备份快照：${compare_result}（作品引用与 Skill 版本节未包含在旧备份中，未做逐行摘要核对）" ;;
esac
log "还原校验通过：镜头、文件校验值、账本与远程作业状态与备份一致（${compare_result}）。"

log "启动服务..."
compose up -d server web || die "服务启动失败"
if ! wait_ready; then
  die "服务健康检查未通过"
fi
SERVICES_STOPPED=0

{
  printf 'RESTORED_FROM=%s\n' "$SRC"
  printf 'RESTORED_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$STATE_DIR/last-restore.env"
chmod 600 "$STATE_DIR/last-restore.env"
log "还原完成：$SRC"
