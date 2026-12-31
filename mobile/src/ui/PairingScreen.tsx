import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { createApiClient, type FetchLike } from '../lib/api';
import { describeApiError, shouldOfferRetry } from '../lib/errors';
import {
  formatPairingCode, isPairingCodePrefix, normalizePairingCode, parsePairingPayload, type ParsedPairingPayload,
} from '../lib/pairing';
import { normalizeInstanceUrl, type StoredSession } from '../lib/sessionStore';
import { createP2PClient, createTunnelFetch } from '../lib/mobileRuntime';
import type { P2PTunnelClient } from '../lib/p2p/P2PTunnelClient';
import type { PairingClaimResult } from '../lib/types';
import { theme } from './theme';
import { QrScanner } from './QrScanner';

export const P2P_TUNNEL_BASE_URL = 'https://p2p.acme.local';

export interface PairingScreenProps {
  initialInstanceUrl: string;
  initialCode?: string | null;
  initialLinkSecret?: string | null;
  initialUrl?: string | null;
  platform: 'ios' | 'android' | 'other';
  deviceName: string;
  onPaired(session: StoredSession, tunnel: P2PTunnelClient | null): Promise<void>;
  onChooseLocalStandalone(): void;
  onCancelToModeSelect?(): void;
}

/** Pairs the phone to a PC — either over the encrypted P2P tunnel (no IP needed) or direct HTTP. */
export function PairingScreen(props: PairingScreenProps) {
  const [instanceUrl, setInstanceUrl] = useState(props.initialInstanceUrl);
  const [linkSecret, setLinkSecret] = useState<string | null>(props.initialLinkSecret ?? null);
  const [code, setCode] = useState(props.initialCode !== undefined && props.initialCode !== null ? formatPairingCode(props.initialCode) : '');
  const [pasteText, setPasteText] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [scanning, setScanning] = useState(false);

  const codeRef = useRef(code);
  codeRef.current = code;
  const startedRef = useRef(false);

  async function claimVia(opts: {
    codeRaw: string;
    secret: string | null;
    url: string | null;
  }): Promise<void> {
    setError(null);
    const normalized = normalizePairingCode(opts.codeRaw);
    if (normalized === null) {
      setError('配对码应为 6 位，例如 ABC-DEF');
      return;
    }
    if (!opts.secret && !normalizeInstanceUrl(opts.url ?? '')) {
      setError('请扫码获取完整配对信息，或在下方高级设置里填写电脑实例地址');
      return;
    }
    setBusy(true);
    let tunnel: P2PTunnelClient | null = null;
    try {
      let baseUrl = '';
      let fetchImpl: FetchLike | undefined;
      if (opts.secret) {
        setStatusLine('正在连接电脑 P2P 通道（优先打洞直连，自动回退加密中继）…');
        tunnel = createP2PClient({ linkSecret: opts.secret });
        fetchImpl = createTunnelFetch(tunnel);
        baseUrl = P2P_TUNNEL_BASE_URL;
      } else {
        baseUrl = normalizeInstanceUrl(opts.url ?? '')!;
      }
      const client = createApiClient({
        baseUrl,
        token: () => null,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      const result: PairingClaimResult = await client.claimPairing({
        code: normalized,
        deviceName: props.deviceName.slice(0, 80),
        platform: props.platform,
      });
      setStatusLine('配对成功，正在进入工作台…');
      const stored: StoredSession = {
        token: result.token,
        expiresAt: result.expiresAt,
        sessionId: result.session.id,
        instanceUrl: baseUrl,
        ...(opts.secret ? { p2pLinkSecret: opts.secret } : {}),
        user: {
          id: result.user.id,
          username: result.user.username,
          displayName: result.user.displayName,
          instanceRole: result.user.instanceRole,
        },
      };
      await props.onPaired(stored, tunnel);
    } catch (cause) {
      if (tunnel) { tunnel.close(); }
      setError(describeApiError(cause));
      setRetryable(shouldOfferRetry(cause));
      setStatusLine(null);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (startedRef.current) return;
    const hasLinkSecret = Boolean(props.initialLinkSecret);
    const hasCode = Boolean(props.initialCode && normalizePairingCode(props.initialCode));
    if (hasLinkSecret && hasCode) {
      startedRef.current = true;
      void claimVia({ codeRaw: props.initialCode!, secret: props.initialLinkSecret!, url: props.initialUrl ?? null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function applyPayload(payload: string): Promise<void> {
    const parsed: ParsedPairingPayload = parsePairingPayload(payload);
    if (!parsed.code) {
      setError('没有识别到 6 位配对码，请确认粘贴的是电脑「手机配对」弹窗里的完整链接');
      return;
    }
    if (parsed.linkSecret) setLinkSecret(parsed.linkSecret);
    if (parsed.url) setInstanceUrl(parsed.url);
    setCode(formatPairingCode(parsed.code));
    await claimVia({ codeRaw: parsed.code, secret: parsed.linkSecret ?? linkSecret, url: parsed.url ?? instanceUrl });
  }

  async function pasteFromClipboard(): Promise<void> {
    try {
      const text = await Clipboard.getStringAsync();
      if (!text.trim()) { setError('剪贴板是空的，请先在电脑「手机配对」里点「复制一键配对链接」'); return; }
      setPasteText(text);
      await applyPayload(text);
    } catch {
      setError('读取剪贴板失败，请长按输入框手动粘贴');
    }
  }

  function onChangeCode(raw: string): void {
    const cleaned = raw.toUpperCase().replace(/[^A-Z0-9-\s]/g, '');
    if (isPairingCodePrefix(cleaned)) { setCode(cleaned); setLinkSecret(null); }
    else setError('配对码为 6 位字母数字（不含 0/O/1/I/L）');
  }

  if (scanning) {
    return (
      <QrScanner
        onCancel={() => setScanning(false)}
        onScanned={(payload) => {
          setScanning(false);
          void applyPayload(payload);
        }}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
      <Pressable onPress={props.onChooseLocalStandalone} style={styles.backLink} accessibilityRole="button">
        <Text style={styles.backLinkText}>← 返回模式选择</Text>
      </Pressable>

      <Text style={styles.title}>远程控制电脑</Text>
      <Text style={styles.hint}>
        扫电脑端「手机配对」二维码，或从电脑复制配对链接粘贴过来，一次完成登录。优先 P2P 打洞直连，打不通自动切端到端加密中继，跨网络也能用，无需填 IP。
      </Text>

      <View style={styles.primaryBox}>
        <Pressable style={[styles.button, busy && styles.buttonDisabled]} onPress={() => setScanning(true)} disabled={busy} accessibilityRole="button" accessibilityLabel="扫描二维码连接电脑">
          <Text style={styles.buttonText}>扫描电脑上的二维码</Text>
        </Pressable>

        <Text style={styles.orLabel}>或粘贴电脑上的「一键配对链接」</Text>
        <Pressable style={styles.clipboardBtn} onPress={() => void pasteFromClipboard()} disabled={busy} accessibilityRole="button">
          <Text style={styles.clipboardBtnText}>从剪贴板粘贴并自动配对</Text>
        </Pressable>
        <TextInput
          style={styles.pasteInput}
          value={pasteText}
          onChangeText={setPasteText}
          placeholder="长按粘贴 acme-studio://pair?code=... 或配对码"
          placeholderTextColor={theme.color.textMuted}
          multiline
          editable={!busy}
        />
        {pasteText.trim().length > 0 ? (
          <Pressable style={styles.secondaryBtn} onPress={() => void applyPayload(pasteText)} disabled={busy} accessibilityRole="button">
            <Text style={styles.secondaryBtnText}>使用上面粘贴的内容配对</Text>
          </Pressable>
        ) : null}
      </View>

      {statusLine ? <Text style={styles.statusLine} accessibilityLabel="连接进度">{statusLine}</Text> : null}
      {error === null ? null : (
        <View style={styles.errorBox} accessibilityRole="alert">
          <Text style={styles.errorText}>{error}</Text>
          {retryable ? <Text style={styles.errorHint}>请确认电脑端 Acme AI Studio 正在运行并联网后重试。</Text> : null}
        </View>
      )}

      <Pressable onPress={() => setShowAdvanced((v) => !v)} style={styles.advToggle} accessibilityRole="button">
        <Text style={styles.advToggleText}>{showAdvanced ? '收起手动输入（高级）▲' : '手动输入实例地址和配对码（高级）▼'}</Text>
      </Pressable>

      {showAdvanced ? (
        <View style={styles.advBox}>
          {linkSecret ? <Text style={styles.hint}>已包含 P2P 密钥，将通过加密隧道连接电脑。</Text> : null}
          <Text style={styles.label}>实例地址{linkSecret ? '（可选，P2P 隧道不需要）' : ''}</Text>
          <TextInput
            style={styles.input}
            value={instanceUrl}
            onChangeText={setInstanceUrl}
            placeholder="https://studio.example.com"
            placeholderTextColor={theme.color.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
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
            editable={!busy}
            onSubmitEditing={() => void claimVia({ codeRaw: codeRef.current, secret: linkSecret, url: instanceUrl })}
          />
          <Pressable style={[styles.button, busy && styles.buttonDisabled]} onPress={() => void claimVia({ codeRaw: codeRef.current, secret: linkSecret, url: instanceUrl })} disabled={busy} accessibilityRole="button" accessibilityLabel="配对并登录">
            {busy ? <ActivityIndicator color={theme.color.bg} /> : <Text style={styles.buttonText}>配对并登录</Text>}
          </Pressable>
        </View>
      ) : null}

      <View style={styles.divider} />
      <Pressable style={styles.localBtn} onPress={props.onChooseLocalStandalone} accessibilityRole="button">
        <Text style={styles.localBtnTitle}>没有电脑在身边？</Text>
        <Text style={styles.localBtnSub}>点这里进入「手机本地独立运行」模式，自带模型 Key 直接生成，电脑关机也能用</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: theme.space.xl, backgroundColor: theme.color.bg, minHeight: '100%' },
  backLink: { minHeight: 36, justifyContent: 'center', marginBottom: theme.space.sm },
  backLinkText: { color: theme.color.accent, fontSize: theme.font.sm },
  title: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '700', marginBottom: theme.space.sm },
  hint: { color: theme.color.textMuted, fontSize: theme.font.sm, lineHeight: 20, marginBottom: theme.space.md },
  primaryBox: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.lg, borderWidth: 1, borderColor: theme.color.border },
  orLabel: { color: theme.color.textMuted, fontSize: theme.font.sm, textAlign: 'center', marginTop: theme.space.lg, marginBottom: theme.space.sm },
  pasteInput: { backgroundColor: theme.color.bg, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: 68, padding: theme.space.md, fontSize: theme.font.sm, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.sm, textAlignVertical: 'top' },
  clipboardBtn: { backgroundColor: theme.color.surfaceRaised, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: theme.color.accent },
  clipboardBtnText: { color: theme.color.accent, fontSize: theme.font.md, fontWeight: '600' },
  secondaryBtn: { marginTop: theme.space.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.color.accent, borderRadius: theme.radius.sm },
  secondaryBtnText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  statusLine: { color: theme.color.ok, fontSize: theme.font.sm, marginTop: theme.space.md },
  errorBox: { backgroundColor: '#3a1f1e', borderRadius: theme.radius.sm, padding: theme.space.md, marginTop: theme.space.md },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm },
  errorHint: { color: '#e0a53c', fontSize: theme.font.sm, marginTop: theme.space.xs },
  button: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  advToggle: { minHeight: theme.touch.minHeight, justifyContent: 'center', marginTop: theme.space.md },
  advToggleText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  advBox: { marginTop: theme.space.xs, backgroundColor: theme.color.surface, padding: theme.space.md, borderRadius: theme.radius.sm, borderWidth: 1, borderColor: theme.color.border },
  label: { color: theme.color.textMuted, fontSize: theme.font.sm, marginBottom: theme.space.xs, marginTop: theme.space.sm },
  input: { backgroundColor: theme.color.bg, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  codeInput: { letterSpacing: 4, fontWeight: '700', fontSize: theme.font.lg },
  divider: { height: 1, backgroundColor: theme.color.border, marginVertical: theme.space.xl },
  localBtn: { backgroundColor: '#15261e', borderRadius: theme.radius.md, padding: theme.space.lg, borderWidth: 1, borderColor: '#2e5c43' },
  localBtnTitle: { color: theme.color.ok, fontWeight: '700', fontSize: theme.font.md, marginBottom: theme.space.xs },
  localBtnSub: { color: '#b8d8c6', fontSize: theme.font.sm, lineHeight: 19 },
});
