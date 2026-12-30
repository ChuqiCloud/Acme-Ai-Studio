import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEPLOY = join(ROOT, 'deploy');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const hasBash = spawnSync('bash', ['-c', 'exit 0'], { encoding: 'utf8' }).status === 0;

const FAKE_DOCKER = `#!/usr/bin/env bash
set -u
printf 'docker' >> "$FAKE_DOCKER_LOG"
for arg in "$@"; do printf ' %s' "$arg" >> "$FAKE_DOCKER_LOG"; done
printf '\\n' >> "$FAKE_DOCKER_LOG"

if [ "${'${1:-}'}" = "compose" ] && [ "${'${2:-}'}" = "version" ]; then
  echo "Docker Compose version v2.29.0"
  exit 0
fi

envfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--env-file" ]; then envfile="$arg"; fi
  prev="$arg"
done
version=""
if [ -n "$envfile" ] && [ -f "$envfile" ]; then
  version="$(grep '^ACME_VERSION=' "$envfile" | tail -n 1 | cut -d= -f2- || true)"
fi

case "$*" in
  *" build server web"*) exit 0 ;;
  *" up -d postgres"*) exit 0 ;;
  *" up -d server web"*) exit 0 ;;
  *" stop server web"*) exit 0 ;;
  *" logs "*) exit 0 ;;
esac

if printf '%s\\n' "$@" | grep -q '^run$'; then
  if printf '%s\\n' "$@" | grep -q 'backup-check.js'; then
    if printf '%s\\n' "$@" | grep -q '^compare$'; then
      cat >/dev/null 2>&1 || true
      if [ -n "${'${FAKE_RESTORE_MISMATCH:-}'}" ]; then
        echo 'MISMATCH shots'
        exit 1
      fi
      echo 'MATCH'
      exit 0
    fi
    if printf '%s\\n' "$@" | grep -q '^check$'; then
      cat >/dev/null 2>&1 || true
      if [ -n "${'${FAKE_CHECK_FAIL:-}'}" ]; then
        echo 'FAIL media missing'
        exit 1
      fi
      echo 'OK'
      exit 0
    fi
    if [ -n "${'${FAKE_STATE_FILE:-}'}" ] && [ -f "$FAKE_STATE_FILE" ]; then
      cat "$FAKE_STATE_FILE"
    else
      echo '{"version":"2026-12-31.p5-02","generatedAt":"2026-01-01T00:00:00.000Z","ok":true,"shots":{"count":1,"digest":"abc"}}'
    fi
    exit 0
  fi
  if printf '%s\\n' "$@" | grep -q '^sh$'; then
    cat >/dev/null 2>&1 || true
    exit 0
  fi
  if printf '%s\\n' "$@" | grep -q '^tar$'; then
    printf 'FAKE-MEDIA-TAR\n'
    exit 0
  fi
  if [ -n "${'${FAKE_MIGRATE_FAIL_VERSION:-}'}" ] && [ "$version" = "$FAKE_MIGRATE_FAIL_VERSION" ]; then
    echo "migration failed: simulated" >&2
    exit 1
  fi
  echo '{"engine":"postgres","applied":[],"skipped":[]}'
  exit 0
fi

if printf '%s\\n' "$@" | grep -q '^exec$'; then
  if [ -n "${'${FAKE_DUMP_FAIL:-}'}" ] && printf '%s\\n' "$@" | grep -q '^pg_dump$'; then exit 1; fi
  if printf '%s\\n' "$@" | grep -q '^pg_isready$'; then exit 0; fi
  if printf '%s\\n' "$@" | grep -q '^pg_dump$'; then printf 'FAKE-PG-DUMP\\n'; exit 0; fi
  if printf '%s\\n' "$@" | grep -q '^psql$'; then exit 0; fi
  if printf '%s\\n' "$@" | grep -q '^pg_restore$'; then cat >/dev/null 2>&1 || true; exit 0; fi
  if printf '%s\\n' "$@" | grep -q 'auth/bootstrap'; then
    cat >/dev/null 2>&1 || true
    echo 'BOOTSTRAPPED'
    exit 0
  fi
  if printf '%s\\n' "$@" | grep -q 'health/ready'; then
    if [ -n "${'${FAKE_UNHEALTHY_VERSION:-}'}" ] && [ "$version" = "$FAKE_UNHEALTHY_VERSION" ]; then exit 1; fi
    exit 0
  fi
fi

echo "fake docker: unexpected command: $*" >&2
exit 1
`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'acme-deploy-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acme-ai-studio', version: '0.2.0' }, null, 2));
  cpSync(DEPLOY, join(dir, 'deploy'), {
    recursive: true,
    filter: (src) => !/[\\/]deploy[\\/](\.env|\.state)([\\/]|$)/.test(src),
  });
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const fakeDocker = join(bin, 'docker');
  writeFileSync(fakeDocker, FAKE_DOCKER);
  chmodSync(fakeDocker, 0o755);
  return {
    dir,
    bin,
    log: join(dir, 'docker.log'),
    deploy: join(dir, 'deploy'),
    envFile: join(dir, 'deploy', '.env'),
  };
}

function runScript(box, script, args = [], extraEnv = {}) {
  return spawnSync('bash', [join(box.deploy, script), ...args], {
    cwd: box.dir,
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${box.bin}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_DOCKER_LOG: box.log,
      ACME_READY_TIMEOUT: '2',
      ACME_POLL_INTERVAL: '1',
      ...extraEnv,
    },
  });
}

function installedSandbox() {
  const box = sandbox();
  const result = runScript(box, 'install.sh', ['--version', '0.2.0', '--admin-password', 'super-secret-pass']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  writeFileSync(box.log, '');
  return box;
}

function assertInOrder(haystack, needles) {
  let cursor = 0;
  for (const needle of needles) {
    const index = haystack.indexOf(needle, cursor);
    assert.ok(index >= 0, `expected "${needle}" after offset ${cursor} in:\n${haystack}`);
    cursor = index + needle.length;
  }
}

test('docker-compose.yml defines postgres, server and web with health-gated startup', () => {
  const compose = read('deploy/docker-compose.yml');
  assert.match(compose, /^name: acme-studio$/m);
  for (const service of ['postgres', 'server', 'web']) {
    assert.match(compose, new RegExp(`^  ${service}:$`, 'm'), `missing service ${service}`);
  }
  const postgresBlock = compose.split(/^  server:$/m)[0];
  assert.doesNotMatch(postgresBlock, /^\s+ports:/m, 'postgres must not publish a host port');
  assert.match(postgresBlock, /image: postgres:16-alpine/);
  assert.match(postgresBlock, /pg_isready/);
  assert.match(postgresBlock, /pgdata:\/var\/lib\/postgresql\/data/);

  const serverBlock = compose.split(/^  server:$/m)[1].split(/^  web:$/m)[0];
  assert.match(serverBlock, /dockerfile: deploy\/Dockerfile/);
  assert.match(serverBlock, /DATABASE_URL: postgres:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@postgres:5432\/\$\{POSTGRES_DB\}/);
  assert.match(serverBlock, /ACME_SECRET_KEY: \$\{ACME_SECRET_KEY:\?/);
  assert.match(serverBlock, /health\/ready/);
  assert.match(serverBlock, /condition: service_healthy/);
  assert.match(serverBlock, /media:\/data/);

  const webBlock = compose.split(/^  web:$/m)[1].split(/^volumes:$/m)[0];
  assert.match(webBlock, /dockerfile: deploy\/Dockerfile\.web/);
  assert.match(webBlock, /ACME_SITE_ADDRESS/);
  assert.match(webBlock, /ACME_TLS_DIRECTIVE/);
  assert.match(webBlock, /\$\{ACME_HTTP_PORT:-80\}:80/);
  assert.match(webBlock, /\$\{ACME_HTTPS_PORT:-443\}:443/);
  assert.match(webBlock, /condition: service_healthy/);
  assert.match(webBlock, /caddy_data:\/data/);
  assert.match(webBlock, /caddy_config:\/config/);

  for (const volume of ['pgdata:', 'media:', 'caddy_data:', 'caddy_config:']) {
    assert.match(compose, new RegExp(`^  ${volume}`, 'm'), `missing volume ${volume}`);
  }
});

test('Caddyfile terminates TLS, proxies the API and serves the SPA', () => {
  const caddy = read('deploy/Caddyfile');
  assert.match(caddy, /\{\$ACME_SITE_ADDRESS:localhost\}/);
  assert.match(caddy, /tls \{\$ACME_TLS_DIRECTIVE:internal\}/);
  assert.match(caddy, /handle \/v1\/\* \{\s+reverse_proxy server:8787/);
  assert.match(caddy, /handle \/health\/\* \{\s+reverse_proxy server:8787/);
  assert.match(caddy, /handle \/openapi\.json \{\s+reverse_proxy server:8787/);
  assert.match(caddy, /root \* \/srv\/web/);
  assert.match(caddy, /try_files \{path\} \/index\.html/);
  assert.match(caddy, /file_server/);
});

test('server image builds TypeScript, prunes dev dependencies, keeps migrations and runs as node', () => {
  const dockerfile = read('deploy/Dockerfile');
  assert.match(dockerfile, /^FROM node:24-alpine AS build$/m);
  assert.match(dockerfile, /^FROM node:24-alpine AS runtime$/m);
  assert.match(dockerfile, /COPY server\/package\.json server\/package-lock\.json \.\//);
  assert.match(dockerfile, /RUN npm ci/);
  assert.match(dockerfile, /RUN npm run build && npm prune --omit=dev/);
  // dist/db/migrate.js resolves ../../migrations, so /app/migrations sits next to /app/dist
  assert.match(dockerfile, /^WORKDIR \/app$/m);
  assert.match(dockerfile, /COPY --chown=node:node server\/migrations \.\/migrations/);
  assert.match(dockerfile, /MEDIA_STORAGE_DIR=\/data\/media/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^EXPOSE 8787$/m);
  assert.match(dockerfile, /^CMD \["node", "dist\/main\.js"\]$/m);
  assert.match(dockerfile, /apk add --no-cache ffmpeg/);
  assert.match(dockerfile, /WORKER_ENABLED=1/);
  assert.match(dockerfile, /SECRET_KEY_FILE=\/data\/master\.key/);
});

test('web image builds the Vite app and serves it through Caddy', () => {
  const dockerfile = read('deploy/Dockerfile.web');
  assert.match(dockerfile, /^FROM node:24-alpine AS build$/m);
  assert.match(dockerfile, /^FROM caddy:2-alpine AS runtime$/m);
  assert.match(dockerfile, /COPY web\/package\.json web\/package-lock\.json \.\//);
  assert.match(dockerfile, /RUN npm ci/);
  assert.match(dockerfile, /RUN npm run build/);
  assert.match(dockerfile, /COPY deploy\/Caddyfile \/etc\/caddy\/Caddyfile/);
  assert.match(dockerfile, /COPY --from=build \/app\/dist \/srv\/web/);
  assert.match(dockerfile, /^EXPOSE 80 443$/m);
});

test('.env.example documents every variable without real secrets', () => {
  const envExample = read('deploy/.env.example');
  const keys = [
    'ACME_VERSION',
    'POSTGRES_USER',
    'POSTGRES_PASSWORD',
    'POSTGRES_DB',
    'ACME_SECRET_KEY',
    'ACME_SITE_ADDRESS',
    'ACME_TLS_DIRECTIVE',
    'ACME_HTTP_PORT',
    'ACME_HTTPS_PORT',
    'LOG_LEVEL',
    'VENDOR_BASE_URL',
    'WORKER_ENABLED',
    'VENDOR_TIMEOUT_MS',
    'ACME_MIN_DESKTOP_VERSION',
    'ACME_LATEST_DESKTOP_VERSION',
    'ACME_DOWNLOAD_DESKTOP_URL',
    'ACME_MIN_MOBILE_VERSION',
    'ACME_LATEST_MOBILE_VERSION',
    'ACME_DOWNLOAD_MOBILE_URL',
  ];
  for (const key of keys) assert.match(envExample, new RegExp(`^${key}=`, 'm'), `missing ${key}`);
  const values = envExample
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => line.slice(line.indexOf('=') + 1));
  assert.ok(values.every((value) => !/^[0-9a-fA-F]{32,}$/.test(value)), 'example env must not contain generated hex secrets');
});

test('.dockerignore and .gitignore exclude local state and secrets', () => {
  const dockerignore = read('.dockerignore').split(/\r?\n/);
  for (const pattern of ['**/node_modules', '.git', '**/dist', 'deploy/.env', 'deploy/.state', '.studio', 'mobile', 'desktop', 'docs', 'tests']) {
    assert.ok(dockerignore.includes(pattern), `missing ${pattern} in .dockerignore`);
  }
  const gitignore = read('.gitignore').split(/\r?\n/);
  assert.ok(gitignore.includes('deploy/.state/'), 'deploy/.state/ must be gitignored');
});

test('deploy shell scripts use LF line endings and a bash shebang', () => {
  for (const script of ['deploy/lib.sh', 'deploy/install.sh', 'deploy/upgrade.sh', 'deploy/rollback.sh', 'deploy/backup.sh', 'deploy/restore.sh']) {
    const text = read(script);
    assert.ok(!text.includes('\r'), `${script} must use LF line endings`);
    assert.match(text, /^#!\/usr\/bin\/env bash\n/);
  }
});

test('deploy scripts pass bash syntax check', { skip: !hasBash }, () => {
  for (const script of ['deploy/lib.sh', 'deploy/install.sh', 'deploy/upgrade.sh', 'deploy/rollback.sh', 'deploy/backup.sh', 'deploy/restore.sh']) {
    const result = spawnSync('bash', ['-n', join(ROOT, script)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
  }
});

test('install.sh generates a private env file, builds, migrates, waits for readiness and bootstraps the admin', { skip: !hasBash }, () => {
  const box = sandbox();
  try {
    const result = runScript(box, 'install.sh', [
      '--version', '0.2.0',
      '--admin-user', 'Admin',
      '--admin-password', 'super-secret-pass',
      '--site', 'studio.example.test',
      '--tls', 'internal',
      '--https-port', '8443',
    ]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const envText = readFileSync(box.envFile, 'utf8');
    assert.match(envText, /^ACME_VERSION=0\.2\.0$/m);
    assert.match(envText, /^POSTGRES_USER=acme$/m);
    assert.match(envText, /^POSTGRES_DB=acme_studio$/m);
    assert.match(envText, /^POSTGRES_PASSWORD=[0-9a-f]{48}$/m);
    assert.match(envText, /^ACME_SECRET_KEY=[0-9a-f]{64}$/m);
    assert.match(envText, /^ACME_SITE_ADDRESS=studio\.example\.test$/m);
    assert.match(envText, /^ACME_TLS_DIRECTIVE=internal$/m);
    assert.match(envText, /^ACME_HTTPS_PORT=8443$/m);
    assert.equal(statSync(box.envFile).mode & 0o777, 0o600);
    assert.ok(!envText.includes('super-secret-pass'), 'admin password must not be written to .env');
    const log = readFileSync(box.log, 'utf8');
    assertInOrder(log, [
      ' build server web',
      ' up -d postgres',
      'pg_isready',
      ' run --rm --no-deps server node dist/db/cli.js',
      ' up -d server web',
      'health/ready',
      'auth/bootstrap',
    ]);
    assert.match(result.stdout, /https:\/\/studio\.example\.test:8443/);
    assert.match(result.stdout, /已创建管理员 admin/);
    assert.equal(existsSync(join(box.deploy, '.state', 'initial-admin.txt')), false);

    const again = runScript(box, 'install.sh', ['--admin-password', 'another-secret-pass']);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /已存在/);
    assert.equal(readFileSync(box.envFile, 'utf8'), envText);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('install.sh generates an admin password and stores it once with 0600', { skip: !hasBash }, () => {
  const box = sandbox();
  try {
    const result = runScript(box, 'install.sh', ['--site', 'localhost']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const match = result.stdout.match(/初始密码（仅显示一次）：([0-9a-f]{24})/);
    assert.ok(match, result.stdout);
    const adminFile = join(box.deploy, '.state', 'initial-admin.txt');
    const content = readFileSync(adminFile, 'utf8');
    assert.equal(content, `username=admin\npassword=${match[1]}\n`);
    assert.equal(statSync(adminFile).mode & 0o777, 0o600);
    assert.match(result.stdout, /https:\/\/localhost\b/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('upgrade.sh backs up the database and env, builds, migrates and records rollback state', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const result = runScript(box, 'upgrade.sh', ['0.3.0']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(readFileSync(box.envFile, 'utf8'), /^ACME_VERSION=0\.3\.0$/m);
    const backups = readdirSync(join(box.deploy, '.state', 'backups'));
    const dumpName = backups.find((name) => /^pre-upgrade-.*-0\.2\.0\.dump$/.test(name));
    const envName = backups.find((name) => /^pre-upgrade-.*-0\.2\.0\.env$/.test(name));
    assert.ok(dumpName, `dump backup missing in ${backups.join(', ')}`);
    assert.ok(envName, `env backup missing in ${backups.join(', ')}`);
    const dumpPath = join(box.deploy, '.state', 'backups', dumpName);
    assert.equal(readFileSync(dumpPath, 'utf8').trim(), 'FAKE-PG-DUMP');
    assert.equal(statSync(dumpPath).mode & 0o777, 0o600);
    const stateText = readFileSync(join(box.deploy, '.state', 'state.env'), 'utf8');
    assert.match(stateText, /^PREVIOUS_VERSION=0\.2\.0$/m);
    assert.match(stateText, /^CURRENT_VERSION=0\.3\.0$/m);
    assert.match(stateText, /^LAST_BACKUP=.*pre-upgrade-.*-0\.2\.0\.dump$/m);
    assert.match(stateText, /^ENV_BACKUP=.*pre-upgrade-.*-0\.2\.0\.env$/m);
    assert.match(stateText, /^UPGRADED_AT=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
    assert.equal(statSync(join(box.deploy, '.state', 'state.env')).mode & 0o777, 0o600);
    assertInOrder(readFileSync(box.log, 'utf8'), [
      'pg_dump',
      ' build server web',
      ' run --rm --no-deps server node dist/db/cli.js',
      ' up -d server web',
      'health/ready',
    ]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('upgrade.sh rolls back to the previous version when migrations fail', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const result = runScript(box, 'upgrade.sh', ['0.4.0'], { FAKE_MIGRATE_FAIL_VERSION: '0.4.0' });
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(readFileSync(box.envFile, 'utf8'), /^ACME_VERSION=0\.2\.0$/m);
    assert.equal(existsSync(join(box.deploy, '.state', 'state.env')), false);
    const log = readFileSync(box.log, 'utf8');
    const migrateIndex = log.indexOf('dist/db/cli.js');
    assert.ok(migrateIndex >= 0, log);
    const after = log.slice(migrateIndex);
    assert.match(after, / stop server web/);
    assert.match(after, / exec -T postgres psql /);
    assert.match(after, /pg_restore/);
    assert.match(after, / up -d server web/);
    assert.match(result.stderr, /回滚到 0\.2\.0/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('upgrade.sh rolls back when the new version never becomes healthy', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const result = runScript(box, 'upgrade.sh', ['0.5.0'], { FAKE_UNHEALTHY_VERSION: '0.5.0' });
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(readFileSync(box.envFile, 'utf8'), /^ACME_VERSION=0\.2\.0$/m);
    assert.equal(existsSync(join(box.deploy, '.state', 'state.env')), false);
    const log = readFileSync(box.log, 'utf8');
    assert.match(log, /pg_restore/);
    assert.match(log, / stop server web/);
    assert.match(result.stderr, /健康检查未通过/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('rollback.sh restores the previous version and database snapshot after a successful upgrade', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const up = runScript(box, 'upgrade.sh', ['0.3.0']);
    assert.equal(up.status, 0, up.stderr + up.stdout);
    writeFileSync(box.log, '');
    const result = runScript(box, 'rollback.sh');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(readFileSync(box.envFile, 'utf8'), /^ACME_VERSION=0\.2\.0$/m);
    assert.equal(existsSync(join(box.deploy, '.state', 'state.env')), false);
    const log = readFileSync(box.log, 'utf8');
    assert.match(log, / stop server web/);
    assert.match(log, / exec -T postgres psql /);
    assert.match(log, /pg_restore/);
    assert.match(log, / up -d server web/);
    const second = runScript(box, 'rollback.sh');
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /没有可回滚/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('scripts reject unsafe versions, usernames and missing state', { skip: !hasBash }, () => {
  const box = sandbox();
  try {
    const badVersion = runScript(box, 'install.sh', ['--version', '0.3.0; rm -rf /', '--admin-password', 'super-secret-pass']);
    assert.notEqual(badVersion.status, 0);
    assert.match(badVersion.stderr, /版本号格式无效/);
    const badUser = runScript(box, 'install.sh', ['--admin-user', 'a', '--admin-password', 'super-secret-pass']);
    assert.notEqual(badUser.status, 0);
    assert.match(badUser.stderr, /管理员用户名/);
    const badPassword = runScript(box, 'install.sh', ['--admin-password', 'short']);
    assert.notEqual(badPassword.status, 0);
    assert.match(badPassword.stderr, /管理员密码/);
    assert.equal(existsSync(box.envFile), false);
    const noEnv = runScript(box, 'upgrade.sh', ['0.3.0']);
    assert.notEqual(noEnv.status, 0);
    assert.match(noEnv.stderr, /未找到/);
    const noState = runScript(box, 'rollback.sh');
    assert.notEqual(noState.status, 0);
    assert.match(noState.stderr, /没有可回滚/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function manifestMap(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) map.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return map;
}

test('backup.sh captures a consistent snapshot, checks the manifest and records the latest backup', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const envBefore = readFileSync(box.envFile, 'utf8');
    const result = runScript(box, 'backup.sh');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const backupDir = result.stdout.trim().split(/\r?\n/).pop();
    assert.match(backupDir, /[\\/]deploy[\\/]\.state[\\/]backups[\\/]backup-\d{8}T\d{6}Z$/, backupDir);
    assert.equal(statSync(backupDir).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(backupDir, 'database.dump'), 'utf8').trim(), 'FAKE-PG-DUMP');
    assert.equal(readFileSync(join(backupDir, 'media.tar.gz'), 'utf8').trim(), 'FAKE-MEDIA-TAR');
    assert.equal(readFileSync(join(backupDir, 'config.env'), 'utf8'), envBefore);
    assert.match(readFileSync(join(backupDir, 'state.json'), 'utf8'), /"ok":true/);
    const map = manifestMap(readFileSync(join(backupDir, 'manifest.env'), 'utf8'));
    assert.equal(map.get('format'), '1');
    assert.match(map.get('created_at') ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(map.get('acme_version'), '0.2.0');
    for (const file of ['database.dump', 'media.tar.gz', 'state.json', 'config.env']) {
      assert.equal(map.get(`file.sha256.${file}`), sha256(join(backupDir, file)), `sha256 for ${file}`);
      assert.equal(statSync(join(backupDir, file)).mode & 0o777, 0o600, `mode for ${file}`);
    }
    assert.equal(statSync(join(backupDir, 'manifest.env')).mode & 0o777, 0o600);
    const latestPath = join(box.deploy, '.state', 'latest-backup.env');
    const latest = readFileSync(latestPath, 'utf8');
    assert.ok(latest.split(/\r?\n/).includes(`LAST_BACKUP=${backupDir}`), latest);
    assert.match(latest, /^BACKED_UP_AT=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
    assert.equal(statSync(latestPath).mode & 0o777, 0o600);
    assertInOrder(readFileSync(box.log, 'utf8'), [
      ' stop server web',
      'backup-check.js',
      'backup-check.js check',
      'pg_dump',
      ' tar -czf',
      ' up -d server web',
      'health/ready',
    ]);
    assert.match(result.stdout, /备份完成/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('restore.sh verifies the manifest, restores env/database/media and compares state before starting services', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const envBefore = readFileSync(box.envFile, 'utf8');
    const backup = runScript(box, 'backup.sh');
    assert.equal(backup.status, 0, backup.stderr + backup.stdout);
    const backupDir = backup.stdout.trim().split(/\r?\n/).pop();
    appendFileSync(box.envFile, 'LOG_LEVEL=debug\n');
    writeFileSync(box.log, '');
    const result = runScript(box, 'restore.sh', [backupDir]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(box.envFile, 'utf8'), envBefore);
    assertInOrder(readFileSync(box.log, 'utf8'), [
      ' stop server web',
      ' exec -T postgres psql ',
      'pg_restore',
      ' tar -xzf',
      'backup-check.js',
      ' compare',
      ' up -d server web',
      'health/ready',
    ]);
    assert.match(result.stdout, /还原校验通过/);
    const stateDir = join(box.deploy, '.state');
    assert.match(readFileSync(join(stateDir, 'last-restore.env'), 'utf8'), /^RESTORED_FROM=/m);
    const pre = readdirSync(stateDir).filter((name) => name.startsWith('pre-restore-'));
    assert.equal(pre.length, 1, pre.join(', '));
    assert.match(readFileSync(join(stateDir, pre[0]), 'utf8'), /^LOG_LEVEL=debug$/m);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('restore.sh refuses a backup whose files do not match the manifest before touching the instance', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const envBefore = readFileSync(box.envFile, 'utf8');
    const backup = runScript(box, 'backup.sh');
    assert.equal(backup.status, 0, backup.stderr + backup.stdout);
    const backupDir = backup.stdout.trim().split(/\r?\n/).pop();
    appendFileSync(join(backupDir, 'database.dump'), '\ntampered\n');
    writeFileSync(box.log, '');
    const result = runScript(box, 'restore.sh', [backupDir]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /校验失败/);
    assert.equal(readFileSync(box.envFile, 'utf8'), envBefore);
    const log = readFileSync(box.log, 'utf8');
    assert.ok(!log.includes(' stop server web'), log);
    assert.ok(!log.includes('pg_restore'), log);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('restore.sh keeps services stopped and reports the mismatch when the restored state differs', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const backup = runScript(box, 'backup.sh');
    assert.equal(backup.status, 0, backup.stderr + backup.stdout);
    const backupDir = backup.stdout.trim().split(/\r?\n/).pop();
    writeFileSync(box.log, '');
    const result = runScript(box, 'restore.sh', [backupDir], { FAKE_RESTORE_MISMATCH: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /校验不一致/);
    const log = readFileSync(box.log, 'utf8');
    assert.ok(log.includes(' compare'), log);
    assert.ok(!log.includes(' up -d server web'), log);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('backup.sh removes the partial directory and restarts services when the database dump fails', { skip: !hasBash }, () => {
  const box = installedSandbox();
  try {
    const result = runScript(box, 'backup.sh', [], { FAKE_DUMP_FAIL: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /正在恢复服务/);
    const backups = readdirSync(join(box.deploy, '.state', 'backups')).filter((name) => name.startsWith('backup-'));
    assert.deepEqual(backups, []);
    assertInOrder(readFileSync(box.log, 'utf8'), [' stop server web', 'pg_dump', ' up -d server web', 'health/ready']);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test('container and CLI health probes read checks.database (the actual /health/ready shape)', () => {
  for (const rel of ['deploy/Dockerfile', 'deploy/docker-compose.yml', 'deploy/lib.sh', 'deploy/README.md']) {
    const text = read(rel);
    assert.ok(!text.includes("j.database==='ok'"), rel + ' must not probe non-existent top-level j.database');
  }
  assert.match(read('deploy/Dockerfile'), /j\.checks&&j\.checks\.database==='ok'/);
  assert.match(read('deploy/docker-compose.yml'), /j\.checks&&j\.checks\.database==='ok'/);
  assert.match(read('deploy/lib.sh'), /j\.checks&&j\.checks\.database==='ok'/);
  assert.ok(read('deploy/docker-compose.yml').includes('./.state/ops:/ops/state:ro'), 'ops summary directory mounted read-only');
  assert.match(read('deploy/backup.sh'), /chmod 755 "\$STATE_DIR\/ops"/);
});
