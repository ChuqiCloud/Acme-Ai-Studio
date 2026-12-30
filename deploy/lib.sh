#!/usr/bin/env bash
# Shared helpers for the deploy scripts. Source this file; do not run it directly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${ACME_ENV_FILE:-$SCRIPT_DIR/.env}"
STATE_DIR="${ACME_STATE_DIR:-$SCRIPT_DIR/.state}"
STATE_FILE="$STATE_DIR/state.env"
BACKUP_DIR="${ACME_BACKUP_DIR:-$STATE_DIR/backups}"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"

log() { printf '[acme] %s\n' "$*"; }
warn() { printf '[acme] %s\n' "$*" >&2; }
die() { printf '[acme] ERROR: %s\n' "$*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1，请先安装"
}

detect_compose() {
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  else
    die "未找到 docker compose（需要 Docker Compose v2 或 docker-compose）"
  fi
}

compose() {
  ( cd "$SCRIPT_DIR" && "${COMPOSE_CMD[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@" )
}

file_get() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 1
  KEY="$key" awk '
    BEGIN { k = ENVIRON["KEY"]; found = 0 }
    index($0, k "=") == 1 { v = substr($0, length(k) + 2); sub(/\r$/, "", v); last = v; found = 1 }
    END { if (!found) exit 1; print last }
  ' "$file"
}

env_get() { file_get "$ENV_FILE" "$1"; }
state_get() { file_get "$STATE_FILE" "$1"; }

env_set() {
  local key="$1" value="$2" tmp
  [ -f "$ENV_FILE" ] || : > "$ENV_FILE"
  tmp="${ENV_FILE}.tmp.$$"
  KEY="$key" VALUE="$value" awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"]; replaced = 0 }
    index($0, k "=") == 1 { if (!replaced) { print k "=" v; replaced = 1 }; next }
    { print }
    END { if (!replaced) print k "=" v }
  ' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

rand_hex() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  elif [ -r /dev/urandom ] && command -v od >/dev/null 2>&1; then
    od -An -tx1 -N "$bytes" /dev/urandom | tr -d ' \n'
  else
    node --input-type=module -e "import { randomBytes } from 'node:crypto'; process.stdout.write(randomBytes(Number(process.argv[1])).toString('hex'))" "$bytes"
  fi
}

file_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | sed 's/^.*= //'
  else
    die "缺少 sha256 工具（sha256sum/shasum/openssl）"
  fi
}

read_repo_version() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" | head -n 1
}

validate_version() {
  printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$' || die "版本号格式无效：$1（示例：0.2.0）"
}

validate_identifier() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*$' || die "配置项 $2 含非法字符：$1（仅允许字母、数字、下划线）"
}

wait_postgres() {
  local timeout="${ACME_READY_TIMEOUT:-120}" interval="${ACME_POLL_INTERVAL:-2}" elapsed=0 user db
  user="$(env_get POSTGRES_USER)" || die ".env 缺少 POSTGRES_USER"
  db="$(env_get POSTGRES_DB)" || die ".env 缺少 POSTGRES_DB"
  while [ "$elapsed" -lt "$timeout" ]; do
    if compose exec -T postgres pg_isready -U "$user" -d "$db" >/dev/null 2>&1; then
      return 0
    fi
    sleep "$interval"
    elapsed=$((elapsed + interval))
  done
  return 1
}

wait_ready() {
  local timeout="${ACME_READY_TIMEOUT:-120}" interval="${ACME_POLL_INTERVAL:-2}" elapsed=0
  local probe="fetch('http://127.0.0.1:8787/health/ready').then(r=>r.json()).then(j=>process.exit(j.checks&&j.checks.database==='ok'?0:1)).catch(()=>process.exit(1))"
  while [ "$elapsed" -lt "$timeout" ]; do
    if compose exec -T server node -e "$probe" >/dev/null 2>&1; then
      return 0
    fi
    sleep "$interval"
    elapsed=$((elapsed + interval))
  done
  return 1
}

db_dump() {
  local out="$1" user db
  user="$(env_get POSTGRES_USER)" || die ".env 缺少 POSTGRES_USER"
  db="$(env_get POSTGRES_DB)" || die ".env 缺少 POSTGRES_DB"
  validate_identifier "$user" POSTGRES_USER
  validate_identifier "$db" POSTGRES_DB
  compose exec -T postgres pg_dump -U "$user" -d "$db" --format=custom --no-owner > "$out"
}

db_restore() {
  local file="$1" user db
  [ -s "$file" ] || { warn "备份文件不存在或为空：$file"; return 1; }
  user="$(env_get POSTGRES_USER)" || die ".env 缺少 POSTGRES_USER"
  db="$(env_get POSTGRES_DB)" || die ".env 缺少 POSTGRES_DB"
  validate_identifier "$user" POSTGRES_USER
  validate_identifier "$db" POSTGRES_DB
  compose exec -T postgres psql -U "$user" -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE);" \
    -c "CREATE DATABASE \"$db\" OWNER \"$user\";" || return 1
  compose exec -T postgres pg_restore -U "$user" -d "$db" --no-owner --exit-on-error < "$file" || return 1
}

bootstrap_admin() {
  local username="$1" password="$2" display="${3:-}"
  local script
  script="let body='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{body+=c});process.stdin.on('end',async()=>{try{const payload={username:process.env.ACME_BOOTSTRAP_USERNAME,password:body};if(process.env.ACME_BOOTSTRAP_DISPLAY)payload.displayName=process.env.ACME_BOOTSTRAP_DISPLAY;const res=await fetch('http://127.0.0.1:8787/v1/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});if(res.status===200||res.status===201){console.log('BOOTSTRAPPED');process.exit(0)}if(res.status===409){console.log('ALREADY_INITIALIZED');process.exit(0)}const text=await res.text();console.error('bootstrap failed: '+res.status+' '+text);process.exit(1)}catch(err){console.error('bootstrap request failed: '+err.message);process.exit(1)}});"
  printf '%s' "$password" | compose exec -T \
    -e ACME_BOOTSTRAP_USERNAME="$username" \
    -e ACME_BOOTSTRAP_DISPLAY="$display" \
    server node -e "$script"
}
