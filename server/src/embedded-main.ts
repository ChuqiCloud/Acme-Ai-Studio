import { timingSafeEqual, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig, SERVER_VERSION } from './config.js';
import { createSqliteDatabase } from './db/sqlite.js';
import { createLocalMediaStore } from './media/store.js';
import { createSecretBoxFromEnv } from './secrets.js';
import { createWorkerLoop } from './runtime.js';
import { bootstrapAdmin, insertSession } from './domain/identity.js';
import { DomainError } from './domain/errors.js';
import { P2PHost } from './p2p/host.js';
import { hashToken } from './domain/identity.js';

function hashTokenSafe(token: string): string {
  return token.length > 0 ? hashToken(token) : '';
}

/**
 * Embedded server entry point for the desktop app (Tauri sidecar process).
 *
 * Differences from standalone src/main.ts:
 * - Always uses local SQLite + local media storage inside the user's app-data directory.
 * - Runs the background worker loop unconditionally (WORKER_ENABLED defaults to 1 in loadConfig
 *   when forced here via process.env.WORKER_ENABLED='1').
 * - Exposes POST /__acme_local/session, reachable ONLY from loopback and ONLY when the caller
 *   presents the random per-launch setup key delivered over stdin by the Rust parent process.
 *   It creates a real, revocable auth_session row in SQLite — it never bypasses auth on any /v1 route.
 * - Writes one structured readiness line to stdout: ACME_LOCAL_SERVER_READY <json>.
 */

export interface EmbeddedStartupInput {
  setupKey: string;
  dataDir: string;
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('::ffff:127.');
}

export function safeKeyEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length || ab.length < 16) return false;
  return timingSafeEqual(ab, bb);
}

export function registerLocalSessionRoute(app: FastifyInstance, database: ReturnType<typeof createSqliteDatabase>, setupKey: string): void {
  app.post('/__acme_local/session', async (request, reply) => {
    if (!isLoopbackAddress(request.ip)) {
      throw new DomainError('FORBIDDEN', 'local session endpoint is only reachable from this computer');
    }
    const headerKey = typeof request.headers['x-acme-local-key'] === 'string' ? request.headers['x-acme-local-key'] : '';
    if (!safeKeyEqual(headerKey, setupKey)) {
      throw new DomainError('UNAUTHORIZED', 'invalid local setup key');
    }
    // Reuse or create the dedicated local administrator row (real auth_session, real revocation).
    const existingUsers = await database.query<{ id: string }>(
      "SELECT id FROM app_user WHERE username = 'local' AND status = 'active' LIMIT 1",
    );
    let userId: string;
    if (existingUsers.rows.length === 0) {
      const total = await database.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM app_user');
      const count = Number(total.rows[0]?.n ?? 0);
      if (count === 0) {
        const admin = await bootstrapAdmin(database, {
          username: 'local',
          password: randomBytes(24).toString('base64url'),
          displayName: '本机工作台',
          sessionTtlMs: 365 * 24 * 60 * 60 * 1000,
        });
        userId = admin.user.id;
      } else {
        // A user already created their own admin via the normal bootstrap flow; issue a session
        // for the first active admin rather than silently inventing a second identity.
        const firstAdmin = await database.query<{ id: string }>(
          "SELECT id FROM app_user WHERE status = 'active' ORDER BY created_at ASC LIMIT 1",
        );
        userId = firstAdmin.rows[0]!.id;
      }
    } else {
      userId = existingUsers.rows[0]!.id;
    }
    const issued = await database.transaction(async (tx) => {
      return insertSession(tx, userId, new Date(), 365 * 24 * 60 * 60 * 1000);
    });
    const userRow = await database.query<{
      username: string; display_name: string; instance_role: 'admin' | 'member';
    }>('SELECT username, display_name, instance_role FROM app_user WHERE id = ?', [userId]);
    const u = userRow.rows[0]!;
    reply.code(200);
    return {
      token: issued.token,
      csrfToken: issued.csrfToken,
      expiresAt: issued.record.expiresAt,
      user: { id: userId, username: u.username, displayName: u.display_name, instanceRole: u.instance_role },
      session: { id: issued.record.id },
    };
  });
}

export async function startEmbeddedServer(input: EmbeddedStartupInput) {
  process.env.SQLITE_PATH = input.dataDir + '/acme.sqlite';
  process.env.MEDIA_STORAGE_DIR = input.dataDir + '/media';
  process.env.SECRET_KEY_FILE = input.dataDir + '/master.key';
  process.env.WORKER_ENABLED = '1';
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
  if (input.ffmpegPath) process.env.ACME_FFMPEG_PATH = input.ffmpegPath;
  if (input.ffprobePath) process.env.ACME_FFPROBE_PATH = input.ffprobePath;

  const config = loadConfig();
  const database = createSqliteDatabase(config.database.kind === 'sqlite' ? config.database.path : input.dataDir + '/acme.sqlite');
  await database.migrate();
  const mediaStore = createLocalMediaStore(config.mediaStorageDir);
  const secretBox = createSecretBoxFromEnv();
  const app = buildApp({
    version: SERVER_VERSION,
    logLevel: config.logLevel,
    database,
    mediaStore,
    secretBox,
    ops: { mediaStorageDir: config.mediaStorageDir },
    render: {
      ...(input.ffmpegPath !== undefined ? { ffmpegPath: input.ffmpegPath } : {}),
      ...(input.ffprobePath !== undefined ? { ffprobePath: input.ffprobePath } : {}),
    },
  });
  const actualPortRef = { port: 0 };
  const p2pHostRef: { host: P2PHost | null } = { host: null };
  registerLocalSessionRoute(app, database, input.setupKey);
  app.get('/__acme_local/status', async (request, reply) => {
    if (!isLoopbackAddress(request.ip)) throw new DomainError('FORBIDDEN', 'loopback only');
    const token = typeof request.headers.authorization === 'string' ? request.headers.authorization.replace(/^Bearer\s+/i, '') : '';
    const sessions = await database.query<{ user_id: string }>('SELECT user_id FROM auth_session WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?', [hashTokenSafe(token), new Date().toISOString()]);
    if (!token || sessions.rows.length === 0) throw new DomainError('UNAUTHORIZED', 'authentication required');
    reply.code(200);
    return {
      port: actualPortRef.port,
      bindHost,
      p2p: p2pHostRef.host ? p2pHostRef.host.status() : null,
    };
  });

  const workerLoop = createWorkerLoop({
    database,
    mediaStore,
    secretBox,
    config: config.worker,
    log: (level, message, details) => app.log[level](details ?? {}, message),
  });
  await workerLoop.start();
  const { registerWorkerWakeHandler } = await import('./domain/jobs.js');
  registerWorkerWakeHandler(() => { workerLoop.wake(); });

  // Embedded server binds loopback-only by default; phone access goes through the encrypted
  // P2P tunnel (WebRTC or AES-GCM relay) or requires explicit ACME_LOCAL_ALLOW_LAN=1 opt-in.
  const bindHost = process.env.ACME_LOCAL_ALLOW_LAN === '1' ? '0.0.0.0' : '127.0.0.1';
  const port = Number(process.env.ACME_LOCAL_PORT ?? '0');
  await app.listen({ host: bindHost, port: Number.isInteger(port) && port >= 0 && port < 65536 ? port : 0 });
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  actualPortRef.port = actualPort;

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'embedded server shutting down');
    try { await workerLoop.stop(); } catch { /* best effort */ }
    try { await app.close(); } catch { /* best effort */ }
    try { await database.close(); } catch { /* best effort */ }
    process.exit(0);
  };
  mkdirSync(input.dataDir, { recursive: true });
  const linkSecretFile = input.dataDir + '/p2p-link-secret';
  let effectiveLinkSecret = process.env.ACME_P2P_LINK_SECRET || '';
  try {
    if (existsSync(linkSecretFile)) {
      const saved = readFileSync(linkSecretFile, 'utf8').trim();
      if (saved.length >= 32) effectiveLinkSecret = saved;
    }
    if (effectiveLinkSecret.length < 32) effectiveLinkSecret = randomBytes(24).toString('hex');
    writeFileSync(linkSecretFile, effectiveLinkSecret + '\n', { mode: 0o600 });
  } catch { /* fall back to process-provided secret */ }
  process.env.ACME_P2P_LINK_SECRET = effectiveLinkSecret;

  let p2pHost: P2PHost | null = null;
  if (effectiveLinkSecret.length >= 32) {
    p2pHost = new P2PHost({
      linkSecret: effectiveLinkSecret,
      dataDir: input.dataDir,
      internalPort: actualPort,
    });
  }
  p2pHostRef.host = p2pHost;

  const baseShutdown = shutdown;
  const shutdownAll = async (signal: string) => {
    if (p2pHost !== null) { p2pHost.close(); p2pHost = null; }
    await baseShutdown(signal);
  };
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.on('SIGINT', () => { void shutdownAll('SIGINT'); });
  process.on('SIGTERM', () => { void shutdownAll('SIGTERM'); });

  return { app, database, workerLoop, p2pHost, port: actualPort, shutdown: shutdownAll };
}

async function readFirstStdinLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for startup key on stdin')), 15_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        process.stdin.pause();
        resolve(buf.slice(0, idx).trim());
      }
    });
    process.stdin.on('error', (err) => { clearTimeout(timer); reject(err); });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      if (buf.trim().length > 0) resolve(buf.trim());
      else reject(new Error('stdin closed before startup key was delivered'));
    });
    process.stdin.resume();
  });
}

if (process.env.ACME_EMBEDDED_SERVER === '1') {
  const raw = await readFirstStdinLine();
  const parsed = JSON.parse(raw) as Partial<EmbeddedStartupInput>;
  if (typeof parsed.setupKey !== 'string' || parsed.setupKey.length < 24) {
    throw new Error('Embedded server requires a strong setupKey via stdin');
  }
  if (typeof parsed.dataDir !== 'string' || parsed.dataDir.trim().length === 0) {
    throw new Error('Embedded server requires dataDir via stdin');
  }
  const started = await startEmbeddedServer({
    setupKey: parsed.setupKey,
    dataDir: parsed.dataDir,
    ...(typeof parsed.ffmpegPath === 'string' ? { ffmpegPath: parsed.ffmpegPath } : {}),
    ...(typeof parsed.ffprobePath === 'string' ? { ffprobePath: parsed.ffprobePath } : {}),
  });
  // Only the numeric port is announced on stdout (never secrets, which would end up in log files).
  process.stdout.write('ACME_LOCAL_SERVER_READY ' + JSON.stringify({ port: started.port }) + '\n');
}
