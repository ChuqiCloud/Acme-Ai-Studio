import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { createApiClient } from '../lib/api';
import { describeApiError, shouldOfferRetry } from '../lib/errors';
import { formatPairingCode, isPairingCodePrefix, normalizePairingCode, pairingCodeFromQrPayload } from '../lib/pairing';
import { normalizeInstanceUrl, type StoredSession } from '../lib/sessionStore';
import type { PairingClaimResult } from '../lib/types';
import { theme } from './theme';
import { QrScanner } from './QrScanner';

export interface PairingScreenProps {
  /** Previously used instance URL, pre-filled when available. */
  initialInstanceUrl: string;
  /** Pre-filled pairing code (from a deep link or QR payload). */
  initialCode?: string | null;
  platform: 'ios' | 'android' | 'other';
  deviceName: string;
  onPaired(session: StoredSession): Promise<void>;
}

/**
 * Pairing sign-in (P4-03): the phone exchanges a one-time code (typed or scanned) for an
 * ordinary revocable session on the same instance. No password is typed on the phone.
 */
export function PairingScreen(props: PairingScreenProps) {
  const [instanceUrl, setInstanceUrl] = useState(props.initialInstanceUrl);
  const [code, setCode] = useState(props.initialCode !== undefined && props.initialCode !== null ? formatPairingCode(props.initialCode) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [scanning, setScanning] = useState(false);

  const codeRef = useRef(code);
  codeRef.current = code;

  useEffect(() => {
    if (props.initialCode === undefined || props.initialCode === null) return;
    const normalized = normalizePairingCode(props.initialCode);
    if (normalized !== null) {
      setCode(formatPairingCode(normalized));
      void submit(normalized);
    }
    // Only on the first mount for a deep-link-provided code.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onChangeCode(raw: string): void {
    const cleaned = raw.toUpperCase().replace(/[^A-Z0-9-\s]/g, '');
    if (isPairingCodePrefix(cleaned)) setCode(cleaned);
    else setError('配对码为 6 位字母数字（不含 0/O/1/I/L）');
  }

  async function submit(explicitCode?: string): Promise<void> {
    setError(null);
    const normalizedUrl = normalizeInstanceUrl(instanceUrl);
    if (normalizedUrl === null) {
      setError('请填写实例地址，例如 https://studio.example.com');
      return;
    }
    const raw = explicitCode ?? codeRef.current;
    const normalized = normalizePairingCode(raw);
    if (normalized === null) {
      setError('配对码应为 6 位，例如 ABC-DEF');
      return;
    }
    setBusy(true);
    try {
      const client = createApiClient({ baseUrl: normalizedUrl, token: () => null });
      const result: PairingClaimResult = await client.claimPairing({
        code: normalized,
        deviceName: props.deviceName.slice(0, 80),
        platform: props.platform,
      });
      const stored: StoredSession = {
        token: result.token,
        expiresAt: result.expiresAt,
        sessionId: result.session.id,
        instanceUrl: normalizedUrl,
        user: {
          id: result.user.id,
          username: result.user.username,
          displayName: result.user.displayName,
          instanceRole: result.user.instanceRole,
        },
      };
      await props.onPaired(stored);
    } catch (cause) {
      setError(describeApiError(cause));
      setRetryable(shouldOfferRetry(cause));
    } finally {
      setBusy(false);
    }
  }

  if (scanning) {
    return (
      <QrScanner
        onCancel={() => setScanning(false)}
        onScanned={(payload) => {
          setScanning(false);
          const scanned = pairingCodeFromQrPayload(payload);
          if (scanned === null) {
            setError('二维码里没有找到 6 位配对码');
            setRetryable(false);
            return;
          }
          setCode(formatPairingCode(scanned));
          void submit(scanned);
        }}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>连接你的工作室</Text>
      <Text style={styles.hint}>在电脑上打开「手机配对」，生成二维码或 6 位短码，然后在这里扫码或输入。配对码 2 分钟内有效，只能用一次。</Text>

      <Text style={styles.label}>实例地址</Text>
      <TextInput
        style={styles.input}
        value={instanceUrl}
        onChangeText={setInstanceUrl}
        placeholder="https://studio.example.com"
        placeholderTextColor={theme.color.textMuted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        accessibilityLabel="实例地址"
        editable={!busy}
      />

      <Text style={styles.label}>配对码</Text>
      <TextInput
        style={[styles.input, styles.codeInput]}
        value={code}
        onChangeText={onChangeCode}
        placeholder="ABC-DEF"
        placeholderTextColor={theme.color.textMuted}
        autoCapitalize="characters"
        autoCorrect={false}
        maxLength={9}
        accessibilityLabel="六位配对码"
        editable={!busy}
        onSubmitEditing={() => void submit()}
      />

      {error === null ? null : (
        <View style={styles.errorBox} accessibilityRole="alert">
          <Text style={styles.errorText}>{error}</Text>
          {retryable ? <Text style={styles.errorHint}>请检查实例地址与网络后重试。</Text> : null}
        </View>
      )}

      <Pressable style={[styles.button, busy ? styles.buttonDisabled : null]} onPress={() => void submit()} disabled={busy} accessibilityRole="button" accessibilityLabel="配对并登录">
        {busy ? <ActivityIndicator color={theme.color.bg} /> : <Text style={styles.buttonText}>配对并登录</Text>}
      </Pressable>
      <Pressable style={[styles.button, styles.buttonGhost]} onPress={() => setScanning(true)} disabled={busy} accessibilityRole="button" accessibilityLabel="扫描二维码">
        <Text style={styles.buttonGhostText}>扫描电脑上的二维码</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: theme.space.xl, backgroundColor: theme.color.bg, minHeight: '100%' },
  title: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '700', marginBottom: theme.space.sm },
  hint: { color: theme.color.textMuted, fontSize: theme.font.sm, lineHeight: 19, marginBottom: theme.space.xl },
  label: { color: theme.color.textMuted, fontSize: theme.font.sm, marginBottom: theme.space.xs, marginTop: theme.space.sm },
  input: {
    backgroundColor: theme.color.surface, color: theme.color.text, borderRadius: theme.radius.sm,
    minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, fontSize: theme.font.md,
    borderWidth: 1, borderColor: theme.color.border,
  },
  codeInput: { letterSpacing: 4, fontWeight: '700', fontSize: theme.font.lg },
  errorBox: { backgroundColor: '#3a1f1e', borderRadius: theme.radius.sm, padding: theme.space.md, marginTop: theme.space.md },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm },
  errorHint: { color: '#e0a53c', fontSize: theme.font.sm, marginTop: theme.space.xs },
  button: {
    backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, marginTop: theme.space.lg,
    minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg,
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  buttonGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: theme.color.border },
  buttonGhostText: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '600' },
});
