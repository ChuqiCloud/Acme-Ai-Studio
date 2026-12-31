import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, Image, Linking, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { VideoView, useVideoPlayer } from 'expo-video';
import {
  BYOK_PROVIDERS, getProviderPreset,
  type ByokModelProfile, type LocalGeneration, type LocalProject, type LocalStudioEngine,
  type ImageProtocolPreference, type ProviderKind, type ProtocolPreference,
} from '../lib/localStudio';
import { theme } from './theme';
import { BrandIcon, mobileBrandFromModelOrProvider } from './BrandIcon';
import { AppLogo } from './AppLogo';

function VideoPlayerCard({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => { p.loop = false; });
  return <VideoView player={player} style={styles.videoPlayer} nativeControls contentFit="contain" />;
}

/** Entry screen: choose between Remote PC Control and Standalone On-Phone Creation. */
export function ModeSelectScreen(props: {
  pairedUserName?: string | null;
  onRemoteControl(): void;
  onLocalStandalone(): void;
}) {
  return (
    <ScrollView contentContainerStyle={styles.modeWrap}>
      <View style={styles.modeBrandRow}>
        <AppLogo size={52} radius={14} />
        <Text style={styles.modeBrand}>Acme AI Studio</Text>
      </View>
      <Text style={styles.modeSub}>选择本次使用方式（随时可在顶栏切换）</Text>

      <Pressable style={styles.modeCardPrimary} onPress={props.onRemoteControl} accessibilityRole="button" accessibilityLabel="远程控制电脑">
        <View style={styles.modeBadgeRow}>
          <Text style={styles.modeBadge}>远程控制电脑</Text>
          <Text style={styles.modeTagBlue}>P2P 优先</Text>
        </View>
        <Text style={styles.modeDesc}>
          手机连接电脑工作台：审片批注、查看项目分镜、在手机上直接下发图像/视频生成任务给电脑后台执行。优先 WebRTC 点对点打洞直连，打不通或断线自动回退端到端加密中继。
        </Text>
        {props.pairedUserName ? (
          <Text style={styles.modeMeta}>已配对账号：{props.pairedUserName} · 点击直接连接</Text>
        ) : (
          <Text style={styles.modeMeta}>扫码或粘贴电脑配对链接即可一键配对</Text>
        )}
      </Pressable>

      <Pressable style={styles.modeCardLocal} onPress={props.onLocalStandalone} accessibilityRole="button" accessibilityLabel="手机本地独立运行">
        <View style={styles.modeBadgeRow}>
          <Text style={[styles.modeBadge, { color: theme.color.ok }]}>手机本地独立运行</Text>
          <Text style={styles.modeTagGreen}>无需电脑开机</Text>
        </View>
        <Text style={styles.modeDesc}>
          选好国内常用平台、粘贴 API Key、点一下拉取模型即可创作：支持火山方舟（豆包）、阿里云百炼（万相）、智谱、MiniMax（海螺）、硅基流动、OpenAI 等。图片和视频直接保存在这台手机里，电脑关机也能用。
        </Text>
        <Text style={[styles.modeMeta, { color: '#b8d8c6' }]}>API Key 加密存放在手机系统安全存储（Keystore / Keychain）</Text>
      </Pressable>
    </ScrollView>
  );
}

function genStatusLabel(s: LocalGeneration['status']): string {
  switch (s) {
    case 'succeeded': return '已完成';
    case 'failed': return '失败';
    case 'submit_unknown': return '提交状态未知';
    case 'polling': return '生成中';
    case 'submitting': return '提交中';
    default: return '排队中';
  }
}

export function LocalGenCard({ item, expanded, onToggle, onMakeVideoFromImage }: { item: LocalGeneration; expanded: boolean; onToggle(): void; onMakeVideoFromImage?(uri: string, prompt: string): void }) {
  return (
    <View style={styles.genCard}>
      <View style={styles.genHead}>
        <BrandIcon iconKey={mobileBrandFromModelOrProvider(item.model)} size={16} color={theme.color.text} />
        <Text style={[styles.genTitle, { flex: 1, flexShrink: 1 }]}>
          {item.kind === 'video' ? '视频' : item.kind === 'image_to_image' ? '图生图' : '文生图'} · {item.model}
        </Text>
        <Text style={{ color: item.status === 'succeeded' ? theme.color.ok : item.status === 'failed' || item.status === 'submit_unknown' ? theme.color.bad : theme.color.warn, fontSize: theme.font.sm }}>
          {genStatusLabel(item.status)}
        </Text>
      </View>
      <Text style={styles.genPrompt} numberOfLines={expanded ? undefined : 2}>{item.prompt}</Text>
      {item.error ? <Text style={styles.errorText}>{item.error}</Text> : null}
      {item.previewDataUri ? (
        <Image source={{ uri: item.previewDataUri }} style={styles.artworkImage} resizeMode="contain" />
      ) : null}
      {item.videoLocalUri ? (
        <VideoPlayerCard uri={item.videoLocalUri} />
      ) : null}
      {item.previewDataUri && item.status === 'succeeded' && onMakeVideoFromImage ? (
        <Pressable style={styles.secondaryBtn} onPress={() => onMakeVideoFromImage(item.previewDataUri!, item.prompt)} accessibilityRole="button" accessibilityLabel="用这张图片做首帧生成视频">
          <Text style={styles.secondaryBtnText}>用这张图做首帧生成视频</Text>
        </Pressable>
      ) : null}
      {(item.previewDataUri || item.videoLocalUri) ? (
        <Pressable onPress={onToggle} style={styles.smallLink} accessibilityRole="button">
          <Text style={styles.smallLinkText}>{expanded ? '收起提示词' : '展开完整提示词'}</Text>
        </Pressable>
      ) : null}
      <Text style={styles.mutedSmall}>{item.createdAt.slice(0, 19).replace('T', ' ')} · 已保存在手机本地</Text>
    </View>
  );
}

interface ScopeSettingsState {
  provider: ProviderKind;
  baseUrl: string;
  model: string;
  protocol: ProtocolPreference;
  imageProtocol: ImageProtocolPreference;
  keyInput: string;
  keySaved: boolean;
  showAdvanced: boolean;
  remoteModels: string[];
  recommendedModels: string[];
  pulling: boolean;
  pullingMsg: string | null;
}

function initialScopeState(profile: ByokModelProfile, keySaved: boolean): ScopeSettingsState {
  const preset = getProviderPreset(profile.provider ?? 'ark');
  return {
    provider: preset.kind,
    baseUrl: profile.baseUrl || preset.defaultBaseUrl,
    model: profile.model,
    protocol: profile.protocolPreference ?? 'auto',
    imageProtocol: profile.imageProtocolPreference ?? 'auto',
    keyInput: '',
    keySaved,
    showAdvanced: false,
    remoteModels: [],
    recommendedModels: [],
    pulling: false,
    pullingMsg: null,
  };
}

function ProviderScopeCard(props: {
  scope: 'image' | 'video';
  title: string;
  engine: LocalStudioEngine;
  state: ScopeSettingsState;
  onChange(next: ScopeSettingsState): void;
  onSaved(msg: string): void;
}) {
  const { state, engine, scope } = props;
  const preset = getProviderPreset(state.provider);
  const modelPresets = scope === 'image' ? preset.imageModels : preset.videoModels;

  function selectProvider(kind: ProviderKind) {
    const p = getProviderPreset(kind);
    const defaultModels = scope === 'image' ? p.imageModels : p.videoModels;
    props.onChange({
      ...state,
      provider: kind,
      baseUrl: p.defaultBaseUrl,
      model: defaultModels[0] ?? '',
      protocol: 'auto',
      imageProtocol: 'auto',
      keyInput: '',
      keySaved: false,
      remoteModels: [],
      recommendedModels: [],
      pullingMsg: null,
    });
  }

  async function pullModels() {
    const scopeState = state;
    props.onChange({ ...scopeState, pulling: true, pullingMsg: null });
    try {
      const res = await engine.fetchRemoteModels({
        scope,
        baseUrl: scopeState.baseUrl,
        provider: scopeState.provider,
        ...(scopeState.keyInput.trim() ? { apiKey: scopeState.keyInput.trim() } : {}),
      });
      const nextModel = scopeState.model && res.models.includes(scopeState.model)
        ? scopeState.model
        : (res.recommended[0] ?? res.models[0] ?? scopeState.model);
      const nextMsg = res.rawCount === 0
        ? '平台返回了 0 个模型。如果你用的是火山方舟接入点 ID（ep-...），可直接点「高级设置」手动填模型/接入点 ID。'
        : '已从平台拉到 ' + res.rawCount + ' 个模型，已把' + (scope === 'image' ? '生图' : '生视频') + '模型排在最前，点下面的模型名即可选用。';
      let finalMsg = nextMsg;
      let nextKeySaved = scopeState.keySaved;
      let nextKeyInput = scopeState.keyInput;
      // Persist key immediately when pulled with a fresh key so pull-then-generate works without re-pasting
      if (scopeState.keyInput.trim()) {
        await engine.saveProfile(scope, {
          baseUrl: scopeState.baseUrl,
          model: nextModel,
          protocolPreference: scopeState.protocol,
          ...(scope === 'image' ? { imageProtocolPreference: scopeState.imageProtocol } : {}),
          provider: scopeState.provider,
        }, scopeState.keyInput.trim());
        nextKeySaved = true;
        nextKeyInput = '';
        finalMsg = nextMsg + '（API Key 已自动安全保存）';
      }
      props.onChange({
        ...scopeState,
        model: nextModel,
        keyInput: nextKeyInput,
        keySaved: nextKeySaved,
        remoteModels: res.models,
        recommendedModels: res.recommended,
        pulling: false,
        pullingMsg: finalMsg,
      });
    } catch (e) {
      props.onChange({ ...scopeState, pulling: false, pullingMsg: e instanceof Error ? e.message : String(e) });
    }
  }

  async function save() {
    await engine.saveProfile(scope, {
      baseUrl: state.baseUrl,
      model: state.model,
      protocolPreference: state.protocol,
      ...(scope === 'image' ? { imageProtocolPreference: state.imageProtocol } : {}),
      provider: state.provider,
    }, state.keyInput.trim() || undefined);
    const saved = await engine.hasApiKey(scope);
    props.onChange({ ...state, keyInput: '', keySaved: saved });
    props.onSaved(scope === 'image' ? '图像模型配置已保存（Key 已加密存入系统安全存储）' : '视频模型配置已保存（Key 已加密存入系统安全存储）');
  }

  const suggestedModels = state.remoteModels.length > 0
    ? state.remoteModels.slice(0, 30)
    : modelPresets;

  return (
    <View style={styles.settingsCard}>
      <Text style={styles.sectionTitle}>{props.title}</Text>
      <Text style={styles.stepLabel}>第 1 步 · 选择模型平台</Text>
      <View style={styles.chipRow}>
        {BYOK_PROVIDERS.map((p) => (
          <Pressable
            key={p.kind}
            style={[styles.chip, state.provider === p.kind && styles.chipOn]}
            onPress={() => selectProvider(p.kind)}
            accessibilityRole="button"
            accessibilityLabel={'平台-' + p.label}
          >
            <BrandIcon iconKey={mobileBrandFromModelOrProvider(p.kind, p.defaultBaseUrl)} size={16} color={state.provider === p.kind ? '#0b6bcb' : theme.color.text} />
            <Text style={[styles.chipText, state.provider === p.kind && styles.chipTextOn]}>{p.label}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.tipText}>{preset.tip}</Text>
      {preset.consoleUrl ? (
        <Pressable onPress={() => void Linking.openURL(preset.consoleUrl)} style={styles.smallLink}>
          <Text style={styles.linkAccent}>去「{preset.label}」官方控制台获取 API Key ↗</Text>
        </Pressable>
      ) : null}

      <Text style={styles.stepLabel}>第 2 步 · 粘贴你的 API Key</Text>
      <Text style={styles.label}>API Key {state.keySaved ? '（已安全保存在手机，输入新 Key 可替换）' : ''}</Text>
      <TextInput
        style={styles.input}
        value={state.keyInput}
        onChangeText={(v) => props.onChange({ ...state, keyInput: v })}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={state.keySaved ? '••••••••（已保存，如需更换再粘贴）' : '粘贴你的 API Key（只存手机安全存储）'}
        placeholderTextColor={theme.color.textMuted}
      />
      <View style={styles.rowButtons}>
        <Pressable style={[styles.secondaryBtn, state.pulling && { opacity: 0.6 }]} onPress={() => void pullModels()} disabled={state.pulling} accessibilityRole="button" accessibilityLabel={scope === 'image' ? '拉取图像模型列表' : '拉取视频模型列表'}>
          {state.pulling ? <ActivityIndicator color={theme.color.accent} /> : <Text style={styles.secondaryBtnText}>拉取可用模型列表</Text>}
        </Pressable>
        {state.keySaved ? (
          <Pressable style={styles.dangerBtn} onPress={() => void engine.clearApiKey(scope).then(() => { props.onChange({ ...state, keySaved: false, keyInput: '' }); props.onSaved((scope === 'image' ? '图像' : '视频') + ' API Key 已清除'); })} accessibilityRole="button">
            <Text style={styles.dangerBtnText}>清除 Key</Text>
          </Pressable>
        ) : null}
      </View>
      {state.pullingMsg ? <Text style={state.pullingMsg.startsWith('拉取模型失败') ? styles.errorText : styles.okText}>{state.pullingMsg}</Text> : null}

      <Text style={styles.stepLabel}>第 3 步 · 选用模型{scope === 'image' ? '（文生图 / 图生图）' : '（文生视频）'}</Text>
      {suggestedModels.length > 0 ? (
        <View style={styles.chipRow}>
          {suggestedModels.map((m) => (
            <Pressable key={m} style={[styles.chip, state.model === m && styles.chipOn]} onPress={() => props.onChange({ ...state, model: m })}>
              <BrandIcon iconKey={mobileBrandFromModelOrProvider(m, state.baseUrl)} size={15} color={state.model === m ? '#0b6bcb' : theme.color.textMuted} />
              <Text style={[styles.chipText, state.model === m && styles.chipTextOn]}>{m}</Text>
            </Pressable>
          ))}
        </View>
      ) : (
        <Text style={styles.tipText}>该平台官方暂不提供此类型模型，可在下方「高级设置」手动填写其他兼容网关的模型名。</Text>
      )}

      <Pressable style={styles.smallLink} onPress={() => props.onChange({ ...state, showAdvanced: !state.showAdvanced })}>
        <Text style={styles.linkAccent}>{state.showAdvanced ? '收起高级设置 ▲' : '高级设置：Base URL / 手填模型 / 接口协议 ▼'}</Text>
      </Pressable>
      {state.showAdvanced ? (
        <View style={styles.advBox}>
          <Text style={styles.label}>Base URL</Text>
          <TextInput style={styles.input} value={state.baseUrl} onChangeText={(v) => props.onChange({ ...state, baseUrl: v })} autoCapitalize="none" autoCorrect={false} placeholder={preset.defaultBaseUrl || 'https://...'} placeholderTextColor={theme.color.textMuted} />
          <Text style={styles.label}>模型 ID / 火山方舟接入点 ep-...</Text>
          <TextInput style={styles.input} value={state.model} onChangeText={(v) => props.onChange({ ...state, model: v })} autoCapitalize="none" autoCorrect={false} placeholder="模型名" placeholderTextColor={theme.color.textMuted} />
          {scope === 'video' ? (
            <>
              <Text style={styles.label}>视频协议（一般保持「自动」即可）</Text>
              <View style={styles.chipRow}>
                {([['auto', '自动'], ['ark', '火山方舟'], ['dashscope', '阿里万相'], ['zhipu', '智谱'], ['minimax_v2', 'MiniMax V2'], ['minimax_v1', 'MiniMax 经典'], ['openai', 'OpenAI'], ['xai', 'xAI']] as Array<[ProtocolPreference, string]>).map(([k, label]) => (
                  <Pressable key={k} style={[styles.chip, state.protocol === k && styles.chipOn]} onPress={() => props.onChange({ ...state, protocol: k })}>
                    <Text style={[styles.chipText, state.protocol === k && styles.chipTextOn]}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            </>
          ) : (
            <>
              <Text style={styles.label}>图像协议（一般保持「自动」即可）</Text>
              <View style={styles.chipRow}>
                {([['auto', '自动'], ['ark', '火山方舟'], ['dashscope', '阿里万相'], ['zhipu', '智谱'], ['minimax', 'MiniMax'], ['openai', 'OpenAI 兼容']] as Array<[ImageProtocolPreference, string]>).map(([k, label]) => (
                  <Pressable key={k} style={[styles.chip, state.imageProtocol === k && styles.chipOn]} onPress={() => props.onChange({ ...state, imageProtocol: k })}>
                    <Text style={[styles.chipText, state.imageProtocol === k && styles.chipTextOn]}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
        </View>
      ) : null}

      <Pressable style={styles.primaryBtn} onPress={() => void save()} accessibilityRole="button" accessibilityLabel={scope === 'image' ? '保存图像配置' : '保存视频配置'}>
        <Text style={styles.primaryBtnText}>保存{scope === 'image' ? '图像' : '视频'}模型配置</Text>
      </Pressable>
    </View>
  );
}

export function LocalStudioHomeScreen(props: { engine: LocalStudioEngine; initialTab?: 'projects' | 'gallery' | 'settings' }) {
  const { engine } = props;
  const [tab, setTab] = useState<'projects' | 'gallery' | 'settings'>(props.initialTab ?? 'projects');
  const [projects, setProjects] = useState<LocalProject[]>([]);
  const [generations, setGenerations] = useState<LocalGeneration[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Create project
  const [newProjName, setNewProjName] = useState('');
  const [newAspect, setNewAspect] = useState<'9:16' | '16:9' | '1:1'>('9:16');

  // Prompt composer
  const [genMode, setGenMode] = useState<'image' | 'image_to_image' | 'video'>('image');
  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('');
  const [refDataUri, setRefDataUri] = useState<string | null>(null);
  const [videoFirstFrame, setVideoFirstFrame] = useState<string | null>(null);
  const [durationSec, setDurationSec] = useState('5');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [noticeLocal, setNoticeLocal] = useState<string | null>(null);

  // BYOK settings state for image & video scopes
  const [imgState, setImgState] = useState<ScopeSettingsState | null>(null);
  const [vidState, setVidState] = useState<ScopeSettingsState | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [ps, gs] = await Promise.all([engine.listProjects(), engine.listGenerations()]);
    setProjects(ps);
    setGenerations(gs);
    if (selectedProjectId === null && ps.length > 0) setSelectedProjectId(ps[0]!.id);
  }, [engine, selectedProjectId]);

  const loadProfiles = useCallback(async () => {
    const p = await engine.loadProfiles();
    setImgState(initialScopeState(p.image, await engine.hasApiKey('image')));
    setVidState(initialScopeState(p.video, await engine.hasApiKey('video')));
  }, [engine]);

  useEffect(() => {
    void Promise.all([reload(), loadProfiles()]).finally(() => setLoading(false));
  }, [reload, loadProfiles]);

  const effectiveProjectId = selectedProjectId ?? projects[0]?.id ?? null;
  const visibleGens = useMemo(
    () => (tab === 'gallery' ? generations.filter((g) => g.status === 'succeeded') : selectedProjectId ? generations.filter((g) => g.projectId === selectedProjectId) : generations),
    [tab, generations, selectedProjectId],
  );

  async function createProject(): Promise<void> {
    if (!newProjName.trim()) { setError('请输入项目名称'); return; }
    setError(null);
    const p = await engine.createProject({ name: newProjName.trim(), aspect: newAspect });
    setNewProjName('');
    setSelectedProjectId(p.id);
    await reload();
  }

  async function pickReference(): Promise<void> {
    try {
      const ImagePicker = await import('expo-image-picker');
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) { setError('需要相册权限才能选择参考图'); return; }
      const result = await ImagePicker.launchImageLibraryAsync({ base64: true, quality: 0.85, mediaTypes: ['images'] });
      if (!result.canceled && result.assets[0]) {
        const a = result.assets[0];
        setRefDataUri(a.base64 ? 'data:image/png;base64,' + a.base64 : a.uri);
      }
    } catch (e) {
      setError('选择图片失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  async function pickVideoFirstFrame(): Promise<void> {
    try {
      const ImagePicker = await import('expo-image-picker');
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) { setError('需要相册权限才能选择首帧图'); return; }
      const result = await ImagePicker.launchImageLibraryAsync({ base64: true, quality: 0.9, mediaTypes: ['images'] });
      if (!result.canceled && result.assets[0]) {
        const a = result.assets[0];
        setVideoFirstFrame(a.base64 ? 'data:image/png;base64,' + a.base64 : a.uri);
      }
    } catch (e) {
      setError('选择首帧图失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  function makeVideoFromImage(dataUri: string, sourcePrompt: string): void {
    setTab('projects');
    setGenMode('video');
    setVideoFirstFrame(dataUri);
    if (!prompt.trim() && sourcePrompt) setPrompt(sourcePrompt);
    setNoticeLocal('已把选中的图片设为首帧，点下方「生成视频」即可让它动起来');
  }

  async function runGenerate(): Promise<void> {
    if (!effectiveProjectId) { setError('请先创建一个本地项目'); return; }
    if (!prompt.trim()) { setError('请输入画面提示词'); return; }
    setBusy(true);
    setError(null);
    try {
      if (genMode === 'video') {
        const aspect = projects.find((p) => p.id === effectiveProjectId)?.aspect ?? newAspect;
        const res = await engine.generateVideo({
          projectId: effectiveProjectId,
          prompt: prompt.trim(),
          durationSeconds: Number(durationSec) || 5,
          aspect,
          ...(videoFirstFrame ? { firstFrameDataUri: videoFirstFrame } : {}),
          onProgress: (g) => { setGenerations((prev) => prev.map((x) => (x.id === g.id ? g : x))); },
        });
        setGenerations((prev) => [res, ...prev.filter((x) => x.id !== res.id)]);
        if (res.status !== 'succeeded') setError(res.error ?? '视频生成未完成');
      } else {
        const sizeVal = newAspect === '9:16' ? '1024x1536' : newAspect === '16:9' ? '1536x1024' : '1024x1024';
        const negVal = negativePrompt.trim();
        const refVal = genMode === 'image_to_image' ? refDataUri ?? undefined : undefined;
        const res = await engine.generateImage({
          projectId: effectiveProjectId,
          prompt: prompt.trim(),
          ...(negVal ? { negativePrompt: negVal } : {}),
          size: sizeVal,
          aspect: newAspect,
          ...(refVal ? { referenceDataUri: refVal } : {}),
          onProgress: (g) => { setGenerations((prev) => prev.map((x) => (x.id === g.id ? g : x))); },
        });
        setGenerations((prev) => [res, ...prev.filter((x) => x.id !== res.id)]);
        if (res.status !== 'succeeded') setError(res.error ?? '图像生成未完成');
      }
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (loading || !imgState || !vidState) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  return (
    <View style={styles.root}>
      <View style={styles.tabBar}>
        {([['projects', '本地创作'], ['gallery', '作品库'], ['settings', '模型设置']] as const).map(([k, label]) => (
          <Pressable key={k} style={[styles.tabBtn, tab === k && styles.tabBtnOn]} onPress={() => setTab(k)} accessibilityRole="tab" accessibilityState={{ selected: tab === k }}>
            <Text style={[styles.tabText, tab === k && styles.tabTextOn]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {tab === 'settings' ? (
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.bannerInfo}>
            <Text style={styles.bannerInfoTitle}>三步配好你自己的模型接口 · 电脑关机也能用</Text>
            <Text style={styles.bannerInfoText}>① 选平台 ② 粘贴 API Key（或一键拉取可用模型） ③ 点选模型保存。Key 只写入手机 Keychain/Keystore（expo-secure-store），不会上传任何服务器。</Text>
          </View>
          {settingsMsg ? <Text style={styles.okText}>{settingsMsg}</Text> : null}
          <ProviderScopeCard scope="image" title="图像模型（文生图 / 图生图）" engine={engine} state={imgState} onChange={setImgState} onSaved={setSettingsMsg} />
          <ProviderScopeCard scope="video" title="视频模型（文生视频 / 图生视频）" engine={engine} state={vidState} onChange={setVidState} onSaved={setSettingsMsg} />
        </ScrollView>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={false} onRefresh={() => void reload()} tintColor={theme.color.accent} />}
        >
          {tab === 'projects' ? (
            <>
              <Text style={styles.sectionTitle}>新建本地项目</Text>
              <View style={styles.rowInputs}>
                <TextInput style={[styles.input, { flex: 1, minWidth: 160 }]} value={newProjName} onChangeText={setNewProjName} placeholder="例如：雨夜追逐短片" placeholderTextColor={theme.color.textMuted} />
                {(['9:16', '16:9', '1:1'] as const).map((a) => (
                  <Pressable key={a} style={[styles.chip, newAspect === a && styles.chipOn]} onPress={() => setNewAspect(a)}>
                    <Text style={[styles.chipText, newAspect === a && styles.chipTextOn]}>{a}</Text>
                  </Pressable>
                ))}
              </View>
              <Pressable style={styles.secondaryBtn} onPress={() => void createProject()} accessibilityRole="button">
                <Text style={styles.secondaryBtnText}>创建本地项目</Text>
              </Pressable>

              {projects.length > 0 ? (
                <>
                  <Text style={[styles.sectionTitle, { marginTop: theme.space.lg }]}>选择当前项目</Text>
                  <View style={styles.chipRow}>
                    {projects.map((p) => (
                      <Pressable key={p.id} style={[styles.chip, effectiveProjectId === p.id && styles.chipOn]} onPress={() => setSelectedProjectId(p.id)}>
                        <Text style={[styles.chipText, effectiveProjectId === p.id && styles.chipTextOn]}>{p.name}</Text>
                      </Pressable>
                    ))}
                  </View>

                  <View style={styles.composerBox}>
                    <View style={styles.chipRow}>
                      {([['image', '文生图'], ['image_to_image', '图生图'], ['video', '文生视频']] as const).map(([k, label]) => (
                        <Pressable key={k} style={[styles.chip, genMode === k && styles.chipOn]} onPress={() => setGenMode(k)}>
                          <Text style={[styles.chipText, genMode === k && styles.chipTextOn]}>{label}</Text>
                        </Pressable>
                      ))}
                    </View>
                    <TextInput style={[styles.input, styles.textarea]} value={prompt} onChangeText={setPrompt} multiline placeholder="描述你想要的画面、镜头运动和氛围…" placeholderTextColor={theme.color.textMuted} />
                    {genMode === 'image' ? (
                      <TextInput style={styles.input} value={negativePrompt} onChangeText={setNegativePrompt} placeholder="反向提示词（可选）：模糊、低质量、变形" placeholderTextColor={theme.color.textMuted} />
                    ) : null}
                    {genMode === 'image_to_image' ? (
                      <View>
                        <Pressable style={styles.secondaryBtn} onPress={() => void pickReference()} accessibilityRole="button">
                          <Text style={styles.secondaryBtnText}>{refDataUri ? '已选参考图（点击更换）' : '从相册选择参考图'}</Text>
                        </Pressable>
                        {refDataUri ? <Image source={{ uri: refDataUri }} style={styles.refThumb} /> : null}
                      </View>
                    ) : null}
                    {genMode === 'video' ? (
                      <View>
                        <View style={styles.rowInputs}>
                          <Text style={styles.label}>时长（秒）</Text>
                          <TextInput style={[styles.input, { width: 90 }]} value={durationSec} onChangeText={setDurationSec} keyboardType="number-pad" />
                        </View>
                        <View style={styles.rowInputs}>
                          <Pressable style={styles.secondaryBtn} onPress={() => void pickVideoFirstFrame()} accessibilityRole="button">
                            <Text style={styles.secondaryBtnText}>{videoFirstFrame ? '已设首帧图（点击更换）' : '加首帧图（可选，图生视频）'}</Text>
                          </Pressable>
                          {videoFirstFrame ? (
                            <Pressable style={styles.smallLink} onPress={() => setVideoFirstFrame(null)}>
                              <Text style={styles.smallLinkText}>清除首帧（纯文生视频）</Text>
                            </Pressable>
                          ) : null}
                        </View>
                        {videoFirstFrame ? <Image source={{ uri: videoFirstFrame }} style={styles.refThumb} /> : null}
                      </View>
                    ) : null}

                    <Pressable style={[styles.primaryBtn, busy && { opacity: 0.6 }]} onPress={() => void runGenerate()} disabled={busy} accessibilityRole="button" accessibilityLabel="开始生成">
                      {busy ? <ActivityIndicator color={theme.color.bg} /> : <Text style={styles.primaryBtnText}>{genMode === 'video' ? '生成视频（保存在手机本地）' : '立即生成图片（保存在手机本地）'}</Text>}
                    </Pressable>
                    <Text style={styles.tipText}>还没有配置模型 Key？点上方「模型设置」选平台粘贴 Key 即可，1 分钟搞定。</Text>
                  </View>
                </>
              ) : (
                <Text style={styles.mutedSmall}>还没有本地项目。创建一个项目并到「模型设置」填好模型 Key，就能直接开始创作。</Text>
              )}
            </>
          ) : null}

          {error ? <Text style={styles.errorText} accessibilityRole="alert">{error}</Text> : null}
          {noticeLocal ? <Text style={styles.okText} accessibilityRole="status">{noticeLocal}</Text> : null}

          <Text style={[styles.sectionTitle, { marginTop: theme.space.lg }]}>
            {tab === 'gallery' ? '全部本地作品（' + visibleGens.length + '）' : '本项目生成记录（' + visibleGens.length + '）'}
          </Text>
          {visibleGens.length === 0 ? <Text style={styles.mutedSmall}>还没有生成记录。</Text> : null}
          {visibleGens.map((g) => (
            <LocalGenCard key={g.id} item={g} expanded={expandedId === g.id} onToggle={() => setExpandedId(expandedId === g.id ? null : g.id)} onMakeVideoFromImage={makeVideoFromImage} />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  root: { flex: 1, backgroundColor: theme.color.bg },
  modeWrap: { padding: theme.space.xl, backgroundColor: theme.color.bg, minHeight: '100%', justifyContent: 'center' },
  modeBrandRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md, marginBottom: theme.space.xs },
  modeBrand: { color: theme.color.text, fontSize: 28, fontWeight: '800', letterSpacing: 0.5 },
  modeSub: { color: theme.color.textMuted, fontSize: theme.font.md, marginTop: theme.space.xs, marginBottom: theme.space.xl },
  modeCardPrimary: { backgroundColor: '#142338', borderRadius: theme.radius.lg, padding: theme.space.xl, borderWidth: 1.5, borderColor: theme.color.accent, marginBottom: theme.space.lg },
  modeCardLocal: { backgroundColor: '#12241b', borderRadius: theme.radius.lg, padding: theme.space.xl, borderWidth: 1.5, borderColor: '#3fbf7f', marginBottom: theme.space.lg },
  modeBadgeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: theme.space.sm },
  modeBadge: { color: theme.color.accent, fontSize: theme.font.lg, fontWeight: '700' },
  modeTagBlue: { color: '#9bd0ff', fontSize: theme.font.sm, backgroundColor: '#1d3a5f', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10, overflow: 'hidden' },
  modeTagGreen: { color: '#b8f0d0', fontSize: theme.font.sm, backgroundColor: '#1c4632', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10, overflow: 'hidden' },
  modeDesc: { color: theme.color.text, fontSize: theme.font.md, lineHeight: 22, marginBottom: theme.space.md },
  modeMeta: { color: '#8ec2ff', fontSize: theme.font.sm },
  tabBar: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: theme.color.border, backgroundColor: theme.color.surface },
  tabBtn: { flex: 1, minHeight: 46, alignItems: 'center', justifyContent: 'center' },
  tabBtnOn: { borderBottomWidth: 2, borderBottomColor: theme.color.accent },
  tabText: { color: theme.color.textMuted, fontSize: theme.font.md },
  tabTextOn: { color: theme.color.accent, fontWeight: '700' },
  content: { padding: theme.space.lg },
  bannerInfo: { backgroundColor: theme.color.surfaceRaised, borderRadius: theme.radius.md, padding: theme.space.lg, marginBottom: theme.space.lg },
  bannerInfoTitle: { color: theme.color.ok, fontWeight: '700', fontSize: theme.font.md, marginBottom: theme.space.xs },
  bannerInfoText: { color: theme.color.textMuted, fontSize: theme.font.sm, lineHeight: 19 },
  settingsCard: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.lg, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.md },
  stepLabel: { color: theme.color.accent, fontWeight: '700', fontSize: theme.font.md, marginTop: theme.space.md, marginBottom: theme.space.xs },
  tipText: { color: theme.color.textMuted, fontSize: theme.font.sm, lineHeight: 19, marginVertical: theme.space.xs },
  linkAccent: { color: theme.color.accent, fontSize: theme.font.sm, textDecorationLine: 'underline' },
  sectionTitle: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.lg, marginBottom: theme.space.sm },
  label: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.sm, marginBottom: theme.space.xs },
  input: { backgroundColor: theme.color.bg, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  textarea: { minHeight: 96, paddingTop: 10, textAlignVertical: 'top', marginVertical: theme.space.sm },
  rowInputs: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, flexWrap: 'wrap' },
  rowButtons: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md, marginTop: theme.space.sm, flexWrap: 'wrap' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, marginVertical: theme.space.xs },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: theme.space.md, paddingVertical: 8, borderRadius: 18, backgroundColor: theme.color.bg, borderWidth: 1, borderColor: theme.color.border, minHeight: 36, justifyContent: 'center', maxWidth: '100%' },
  chipOn: { borderColor: theme.color.accent, backgroundColor: '#16304d' },
  chipText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  chipTextOn: { color: theme.color.accent, fontWeight: '700' },
  primaryBtn: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg, marginTop: theme.space.md },
  primaryBtnText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  secondaryBtn: { backgroundColor: theme.color.surfaceRaised, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: theme.color.accent, marginTop: theme.space.sm, paddingHorizontal: theme.space.md },
  secondaryBtnText: { color: theme.color.accent, fontWeight: '600', fontSize: theme.font.md },
  dangerBtn: { paddingHorizontal: theme.space.md, minHeight: theme.touch.minHeight, borderRadius: theme.radius.sm, borderWidth: 1, borderColor: theme.color.bad, justifyContent: 'center' },
  dangerBtnText: { color: theme.color.bad, fontSize: theme.font.sm },
  composerBox: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.sm },
  advBox: { backgroundColor: theme.color.bg, borderRadius: theme.radius.sm, padding: theme.space.md, marginTop: theme.space.xs },
  refThumb: { width: 100, height: 100, borderRadius: 8, marginTop: theme.space.sm },
  okText: { color: theme.color.ok, fontSize: theme.font.sm, marginTop: theme.space.md, lineHeight: 19 },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginVertical: theme.space.sm, lineHeight: 19 },
  mutedSmall: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
  genCard: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, marginBottom: theme.space.md },
  genHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  genTitle: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.md, flex: 1 },
  genPrompt: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs, lineHeight: 19 },
  artworkImage: { width: '100%', height: 280, marginTop: theme.space.sm, borderRadius: 8, backgroundColor: '#0b0e12' },
  videoPlayer: { width: '100%', height: 240, marginTop: theme.space.sm, borderRadius: 8, backgroundColor: '#000' },
  smallLink: { minHeight: 32, justifyContent: 'center', marginTop: 4 },
  smallLinkText: { color: theme.color.accent, fontSize: theme.font.sm },
});
