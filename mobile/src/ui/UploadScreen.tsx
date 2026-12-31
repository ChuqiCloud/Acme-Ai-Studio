import { useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { File } from 'expo-file-system';
import type { ApiClient } from '../lib/api';
import { describeApiError, shouldOfferRetry } from '../lib/errors';
import { UploadCancelledError, runResumableUpload, type UploadProgress } from '../lib/uploadDriver';
import { MAX_PART_BYTES, checkUploadCandidate, contentTypeForName, formatBytes } from '../lib/uploadPlan';
import type { UploadCompleteResult } from '../lib/types';
import { createDeviceUploadSource } from '../native/files';
import { theme } from './theme';

export interface UploadScreenProps {
  partSizeOverride?: number;
  api: ApiClient;
  projectId: string;
  onDone(result: UploadCompleteResult): void;
  onBack(): void;
}

interface LocalPick {
  uri: string;
  name: string;
  contentType: string;
  byteSize: number;
}

function pickToLocal(asset: ImagePicker.ImagePickerAsset): LocalPick | null {
  const fallback = 'upload-' + Date.now() + '.jpg';
  const name = asset.fileName !== null && asset.fileName !== undefined && asset.fileName.length > 0 ? asset.fileName : fallback;
  let byteSize = asset.fileSize ?? 0;
  if (byteSize === 0) {
    try {
      byteSize = new File(asset.uri).size ?? 0;
    } catch {
      byteSize = 0;
    }
  }
  const contentType = asset.mimeType !== undefined && asset.mimeType.length > 0 ? asset.mimeType : contentTypeForName(name);
  return { uri: asset.uri, name, contentType, byteSize };
}

/**
 * Camera / gallery upload (P4-03). Picks one image, validates it against the server's allowlist
 * and size cap, then drives the resumable chunked upload. An interrupted upload keeps its server
 * session; picking the same file again resumes it instead of starting over.
 */
export function UploadScreen(props: UploadScreenProps) {
  const { api, projectId } = props;
  const [pick, setPick] = useState<LocalPick | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [result, setResult] = useState<UploadCompleteResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  async function choose(source: 'camera' | 'library'): Promise<void> {
    setError(null);
    setNotice(null);
    try {
      if (source === 'camera') {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          setError('需要相机权限才能拍照上传。');
          return;
        }
      } else {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          setError('需要相册权限才能选择图片。');
          return;
        }
      }
      const picked = source === 'camera'
        ? await ImagePicker.launchCameraAsync({ quality: 0.9, mediaTypes: ['images'] })
        : await ImagePicker.launchImageLibraryAsync({ quality: 0.9, mediaTypes: ['images'] });
      if (picked.canceled || picked.assets.length === 0) return;
      const first = picked.assets[0];
      if (first === undefined) return;
      const local = pickToLocal(first);
      if (local === null) {
        setError('无法读取所选文件。');
        return;
      }
      const check = checkUploadCandidate(local);
      if (!check.ok) {
        setError(check.detail);
        return;
      }
      setPick({ ...local, contentType: check.contentType });
      setResult(null);
      setProgress(null);
    } catch (cause) {
      setError(describeApiError(cause));
    }
  }

  async function start(): Promise<void> {
    if (pick === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const chunkSize = Math.min(props.partSizeOverride ?? MAX_PART_BYTES, Math.max(1, pick.byteSize));
      const source = await createDeviceUploadSource({ ...pick, chunkSize });
      const completed = await runResumableUpload({
        projectId, source, api, signal: controller.signal, onProgress: setProgress,
      });
      setResult(completed);
      setNotice(completed.replayed ? '这份文件之前已上传完成，已找回原记录。' : '上传完成。');
      props.onDone(completed);
    } catch (cause) {
      if (cause instanceof UploadCancelledError) {
        setNotice('已暂停：服务端会话保留，重新选择同一文件可继续。');
      } else {
        setError(describeApiError(cause) + (shouldOfferRetry(cause) ? '（可重试，已传分块会跳过）' : ''));
      }
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  }

  function pause(): void {
    abortRef.current?.abort();
  }

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回项目">
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.title}>上传素材</Text>
      </View>
      <Text style={styles.muted}>从相机拍摄或相册选择一张图上传到当前项目。大文件按 4 MB 分块上传，中断后可续传。</Text>

      <View style={styles.pickRow}>
        <Pressable style={[styles.pickBtn, busy ? styles.disabled : null]} onPress={() => void choose('camera')} disabled={busy} accessibilityRole="button" accessibilityLabel="拍照上传">
          <Text style={styles.pickBtnText}>📷 拍照</Text>
        </Pressable>
        <Pressable style={[styles.pickBtn, busy ? styles.disabled : null]} onPress={() => void choose('library')} disabled={busy} accessibilityRole="button" accessibilityLabel="从相册选择">
          <Text style={styles.pickBtnText}>🖼 相册</Text>
        </Pressable>
      </View>

      {pick === null ? null : (
        <View style={styles.card}>
          <Text style={styles.cardTitle} numberOfLines={1}>{pick.name}</Text>
          <Text style={styles.muted}>{pick.contentType} · {formatBytes(pick.byteSize)}</Text>
        </View>
      )}

      {progress === null ? null : (
        <View style={styles.progressBox} accessibilityRole="progressbar" accessibilityLabel="上传进度">
          <Text style={styles.muted}>
            {progress.phase === 'matching' ? '检查可续传会话…' : progress.phase === 'completing' ? '合并分块…' : progress.phase === 'done' ? '已完成' : '上传中'}
            {' '}({progress.percent}% · {formatBytes(progress.receivedBytes)} / {formatBytes(progress.totalBytes)})
            {progress.resumed ? ' · 已续传' : ''}
          </Text>
          <View style={styles.bar}><View style={[styles.barFill, { width: progress.percent + '%' }]} /></View>
        </View>
      )}

      {error === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
      {notice === null ? null : <Text style={styles.okText}>{notice}</Text>}

      {pick === null ? null : (
        <View style={styles.actions}>
          <Pressable style={[styles.primary, busy ? styles.disabled : null]} onPress={() => void start()} disabled={busy} accessibilityRole="button" accessibilityLabel="开始上传">
            {busy ? <ActivityIndicator color={theme.color.bg} /> : <Text style={styles.primaryText}>开始上传</Text>}
          </Pressable>
          {busy ? (
            <Pressable style={styles.ghost} onPress={pause} accessibilityRole="button" accessibilityLabel="暂停上传">
              <Text style={styles.ghostText}>暂停</Text>
            </Pressable>
          ) : null}
        </View>
      )}
      {result === null ? null : (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>已上传到项目</Text>
          <Text style={styles.muted}>文件编号 {result.fileId.slice(0, 8)} · 校验 {result.checksum.slice(0, 12)}…</Text>
        </View>
      )}
      {Platform.OS === 'web' ? <Text style={styles.muted}>网页端预览仅支持手动路径；请在 iOS 或 Android 上使用相机与相册。</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, marginBottom: theme.space.md },
  backBtn: { minHeight: theme.touch.minHeight, minWidth: theme.touch.minWidth, justifyContent: 'center' },
  backText: { color: theme.color.accent, fontSize: theme.font.md },
  title: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm },
  pickRow: { flexDirection: 'row', gap: theme.space.md, marginTop: theme.space.lg },
  pickBtn: { flex: 1, backgroundColor: theme.color.surface, borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.md, minHeight: 64, alignItems: 'center', justifyContent: 'center' },
  pickBtnText: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '600' },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, marginTop: theme.space.md },
  cardTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', marginBottom: theme.space.xs },
  progressBox: { marginTop: theme.space.lg },
  bar: { height: 8, backgroundColor: theme.color.surfaceRaised, borderRadius: 4, marginTop: theme.space.sm, overflow: 'hidden' },
  barFill: { height: 8, backgroundColor: theme.color.accent },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginTop: theme.space.md },
  okText: { color: '#8fe0b4', fontSize: theme.font.sm, marginTop: theme.space.md },
  actions: { flexDirection: 'row', gap: theme.space.md, marginTop: theme.space.lg, alignItems: 'center' },
  primary: { flex: 1, backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center' },
  primaryText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  disabled: { opacity: 0.6 },
  ghost: { minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.lg, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm },
  ghostText: { color: theme.color.text, fontSize: theme.font.md },
});
