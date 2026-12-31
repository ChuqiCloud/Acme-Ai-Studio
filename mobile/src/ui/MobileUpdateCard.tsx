import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  cancelMobileApkDownload,
  checkMobileOnlineUpdate,
  downloadAndVerifyMobileApk,
  startMobileApkInstall,
  type MobileDownloadState,
  type MobileUpdateCandidate,
} from '../lib/mobileUpdateService';
import { theme } from './theme';

function formatMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

interface Props {
  compact?: boolean;
  onClose?: () => void;
}

/**
 * Self-contained phone update card: automatic check on mount + manual recheck, download progress,
 * SHA-256 verification and native install handoff.
 */
export function MobileUpdateCard({ compact = false, onClose }: Props) {
  const [checking, setChecking] = useState(true);
  const [candidate, setCandidate] = useState<MobileUpdateCandidate | null>(null);
  const [currentVersion, setCurrentVersion] = useState('');
  const [currentMeta, setCurrentMeta] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [dl, setDl] = useState<MobileDownloadState>({ phase: 'idle', bytesWritten: 0, totalBytes: 0, message: null, localFileUri: null });
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await checkMobileOnlineUpdate();
      setCandidate(res.candidate);
      setCurrentVersion(res.currentVersion);
      setCurrentMeta('versionCode ' + res.currentVersionCode + (res.currentReleaseTag ? ' · ' + res.currentReleaseTag : ''));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void runCheck();
  }, [runCheck]);

  const onDownload = useCallback(async (preferMirrors: boolean) => {
    if (!candidate) return;
    setStatusMsg(null);
    try {
      await downloadAndVerifyMobileApk(candidate, setDl, preferMirrors);
    } catch {
      // state already updated by onProgress
    }
  }, [candidate]);

  const onInstall = useCallback(async () => {
    if (!dl.localFileUri) return;
    setDl((prev) => ({ ...prev, phase: 'installing' }));
    try {
      const res = await startMobileApkInstall(dl.localFileUri);
      setStatusMsg(res.message);
      setDl((prev) => ({ ...prev, phase: res.launched ? 'ready' : 'ready' }));
    } catch (err) {
      setDl((prev) => ({ ...prev, phase: 'ready' }));
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }, [dl.localFileUri]);

  const busy = dl.phase === 'downloading' || dl.phase === 'verifying' || dl.phase === 'installing';
  const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.bytesWritten / dl.totalBytes) * 100)) : 0;

  return (
    <View style={styles.card} accessibilityLabel="应用版本更新">
      <View style={styles.headerRow}>
        <Text style={styles.title}>{compact ? '检查更新' : '版本更新'}</Text>
        <Pressable onPress={() => void runCheck()} disabled={checking || busy} accessibilityRole="button" style={styles.linkBtn}>
          <Text style={styles.linkText}>{checking ? '检查中…' : '重新检查'}</Text>
        </Pressable>
      </View>
      <Text style={styles.muted}>当前版本 v{currentVersion || '…'}{currentMeta ? ' · ' + currentMeta : ''} · 签名清单在线验证</Text>

      {checking ? (
        <View style={styles.row}><ActivityIndicator color={theme.color.accent} /><Text style={styles.muted}>正在连接更新服务器并验证签名…</Text></View>
      ) : null}

      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      {candidate && !checking ? (
        <View style={styles.body}>
          {candidate.updateAvailable ? (
            <>
              <Text style={styles.newVersion}>
                发现新版本 {candidate.releaseTag ?? 'v' + candidate.version}（{formatMb(candidate.size)}）
              </Text>
              <Text style={styles.muted}>安装包已通过官方 Ed25519 签名验证，下载完成后还会再次核对 SHA-256 与安卓证书签名。</Text>

              {dl.phase === 'idle' || dl.phase === 'error' ? (
                <View style={styles.actionsCol}>
                  <Pressable style={styles.primaryBtn} onPress={() => void onDownload(false)} accessibilityRole="button">
                    <Text style={styles.primaryBtnText}>{dl.phase === 'error' ? '重试下载并安装' : '一键下载更新'}</Text>
                  </Pressable>
                  <Pressable style={styles.secondaryBtn} onPress={() => void onDownload(true)} accessibilityRole="button">
                    <Text style={styles.secondaryBtnText}>下载太慢？走加速镜像下载（同样强制验哈希）</Text>
                  </Pressable>
                </View>
              ) : null}

              {busy ? (
                <View style={styles.progressBox}>
                  <View style={styles.row}>
                    <ActivityIndicator size="small" color={theme.color.accent} />
                    <Text style={styles.progressText}>
                      {dl.phase === 'verifying' ? '正在校验安装包…' : dl.phase === 'installing' ? '正在打开系统安装…' : '下载中 ' + pct + '%'}
                    </Text>
                  </View>
                  <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: pct + '%' }]} />
                  </View>
                  <View style={styles.progressFooter}>
                    <Text style={styles.muted}>{formatMb(dl.bytesWritten)} / {formatMb(candidate.size)}</Text>
                    {dl.phase === 'downloading' ? (
                      <Pressable onPress={() => { cancelMobileApkDownload(); setDl((prev) => ({ ...prev, phase: 'idle', message: null })); }} accessibilityRole="button">
                        <Text style={styles.linkText}>取消下载</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ) : null}

              {dl.phase === 'ready' && dl.localFileUri ? (
                <View style={styles.actionsCol}>
                  <Pressable style={styles.primaryBtn} onPress={() => void onInstall()} accessibilityRole="button">
                    <Text style={styles.primaryBtnText}>立即安装（覆盖更新保留数据）</Text>
                  </Pressable>
                  {statusMsg ? null : (
                    <Pressable style={styles.secondaryBtn} onPress={() => void onDownload(false)} accessibilityRole="button">
                      <Text style={styles.secondaryBtnText}>重新下载安装包</Text>
                    </Pressable>
                  )}
                </View>
              ) : null}

              {statusMsg ? <Text style={styles.okText}>{statusMsg}</Text> : null}
              {dl.message && dl.phase !== 'ready' ? <Text style={styles.muted}>{dl.message}</Text> : null}
            </>
          ) : (
            <Text style={styles.okText}>当前已是最新版本（v{candidate.version}），无需升级。</Text>
          )}
        </View>
      ) : null}

      {onClose ? (
        <Pressable style={styles.closeBtn} onPress={onClose} accessibilityRole="button">
          <Text style={styles.secondaryBtnText}>关闭</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, backgroundColor: theme.color.surface, borderBottomWidth: 1, borderBottomColor: theme.color.border, gap: 8 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700' },
  body: { gap: 8, marginTop: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm },
  newVersion: { color: '#f0c97a', fontSize: theme.font.md, fontWeight: '700' },
  okText: { color: theme.color.ok, fontSize: theme.font.sm, lineHeight: 20 },
  errorText: { color: '#ff8a80', fontSize: theme.font.sm, lineHeight: 20 },
  linkBtn: { paddingHorizontal: 8, paddingVertical: 4 },
  linkText: { color: theme.color.accent, fontSize: theme.font.sm },
  actionsCol: { gap: 8, marginTop: 6 },
  primaryBtn: { backgroundColor: theme.color.accent, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  primaryBtnText: { color: '#06121f', fontWeight: '700', fontSize: theme.font.sm },
  secondaryBtn: { backgroundColor: theme.color.surfaceRaised, borderRadius: 12, paddingVertical: 10, alignItems: 'center' },
  secondaryBtnText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  progressBox: { gap: 6, marginTop: 6 },
  progressTrack: { height: 6, borderRadius: 3, backgroundColor: theme.color.surfaceRaised, overflow: 'hidden' },
  progressFill: { height: 6, backgroundColor: theme.color.accent },
  progressText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  progressFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  closeBtn: { marginTop: 4, alignSelf: 'flex-start', paddingVertical: 6, paddingHorizontal: 12 },
});
