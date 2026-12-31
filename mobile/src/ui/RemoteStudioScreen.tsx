import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { Project } from '../lib/types';
import type { RemoteOps, AllowedRouteInfo, JobInfo, VerifiedImageRouteInfo } from '../lib/remoteOps';
import { createRemoteOps } from '../lib/remoteOps';
import type { FetchLike } from '../lib/api';
import { theme } from './theme';
import { BrandIcon, mobileBrandFromModelOrProvider } from './BrandIcon';

export function RemoteCreateScreen(props: {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  initialProjectId?: string | null;
  onBack(): void;
  onOpenShots?(project: Project): void;
}) {
  const ops: RemoteOps = createRemoteOps({ baseUrl: props.baseUrl, token: () => props.token, ...(props.fetchImpl ? { fetchImpl: props.fetchImpl } : {}) });
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string>(props.initialProjectId ?? '');
  const [newProjectName, setNewProjectName] = useState('');
  const [mode, setMode] = useState<'image' | 'video'>('image');
  const [prompt, setPrompt] = useState('');
  const [imgRoutes, setImgRoutes] = useState<VerifiedImageRouteInfo[]>([]);
  const [imgRouteIdx, setImgRouteIdx] = useState(0);
  const [allowedRoutes, setAllowedRoutes] = useState<AllowedRouteInfo[]>([]);
  const [vidRouteIdx, setVidRouteIdx] = useState(0);
  const [vidModel, setVidModel] = useState('');
  const [duration, setDuration] = useState('5');
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadProjects = useCallback(async () => {
    try {
      // Reuse a generic fetch through ops by wrapping projects list via listJobs? Better: use RemoteOps list via injected fetch directly.
      const res = await (props.fetchImpl ?? ((u: string, i: { method: string; headers: Record<string, string> }) => fetch(u, i)))(
        props.baseUrl.replace(/\/+$/, '') + '/v1/projects',
        { method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer ' + props.token } },
      );
      const j = JSON.parse(await res.text()) as { projects?: Project[] };
      const list = j.projects ?? [];
      setProjects(list);
      if (!projectId && list.length > 0) setProjectId(list[0]!.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [props.baseUrl, props.token, props.fetchImpl, projectId]);

  const loadRoutesAndJobs = useCallback(async (pid: string) => {
    if (!pid) return;
    try {
      const [ic, pr, jb] = await Promise.all([
        ops.imageCapabilities(pid).catch(() => ({ routes: [] as VerifiedImageRouteInfo[] })),
        ops.projectRoutes(pid).catch(() => ({ routes: [] as AllowedRouteInfo[] })),
        ops.listJobs(pid).catch(() => ({ jobs: [] as JobInfo[] })),
      ]);
      setImgRoutes(ic.routes.filter((r) => r.operation === 'image.generate'));
      const imgChannelIds = new Set(ic.routes.map((r) => r.channelId));
      setAllowedRoutes(pr.routes.filter((r) => r.channelStatus === 'active' && !imgChannelIds.has(r.channelId) && r.protocol !== 'openai_compatible' && r.protocol !== 'deepseek'));
      setJobs(jb.jobs);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [projectId]);

  useEffect(() => { void loadProjects(); }, [loadProjects]);
  useEffect(() => { if (projectId) void loadRoutesAndJobs(projectId); }, [projectId, loadRoutesAndJobs]);

  useEffect(() => {
    if (!projectId) return;
    const t = setInterval(() => { void loadRoutesAndJobs(projectId); }, 6000);
    return () => clearInterval(t);
  }, [projectId, loadRoutesAndJobs]);

  async function createProject(): Promise<void> {
    if (!newProjectName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await ops.createProject(newProjectName.trim());
      setNewProjectName('');
      await loadProjects();
      setProjectId(created.project.id);
      setNotice('已在电脑端创建项目「' + created.project.name + '」');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitGen(): Promise<void> {
    if (!projectId || !prompt.trim()) { setError('请先选择电脑项目并输入提示词'); return; }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'image') {
        const r = imgRoutes[imgRouteIdx];
        if (!r) {
          setError('电脑端尚未配置已通过验证的图像生成路由。请在电脑端「能力目录」添加并验证图像渠道后重试，或切换到文生视频。');
          setBusy(false);
          return;
        }
        await ops.createImageGeneration({
          projectId,
          prompt: prompt.trim(),
          operation: 'image.generate',
          route: { channelId: r.channelId, modelId: r.modelId, modelVersion: r.modelVersion, region: r.region },
          ...(r.parameters.sizes[0] ? { size: r.parameters.sizes[0] } : {}),
          candidates: 1,
        });
        setNotice('图像生成任务已下发给电脑后台，电脑会自动跑完并把结果存入项目！');
      } else {
        const r = allowedRoutes[vidRouteIdx] ?? allowedRoutes.find((x) => !x.protocol.includes('image')) ?? allowedRoutes[0];
        if (!r) {
          setError('电脑端没有可用的活跃模型渠道。请先在电脑端「能力目录」添加渠道。');
          setBusy(false);
          return;
        }
        const modelName = vidModel.trim() || r.routeId.split(':')[0] || 'video-model';
        await ops.createVideoJob({
          projectId,
          prompt: prompt.trim(),
          model: modelName,
          channelId: r.channelId,
          durationSeconds: Number(duration) || 5,
        }, 'mobile-remote-' + Date.now().toString(36) + '-' + Math.floor(Date.now() % 1e9).toString(36));
        setNotice('视频生成任务已下发给电脑后台执行！');
      }
      await loadRoutesAndJobs(projectId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  return (
    <ScrollView contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={false} onRefresh={() => void loadProjects()} tintColor={theme.color.accent} />}>
      <Pressable onPress={props.onBack} style={styles.backBtn} accessibilityRole="button">
        <Text style={styles.backText}>← 返回远程项目</Text>
      </Pressable>
      <Text style={styles.title}>遥控电脑后台生成</Text>
      <Text style={styles.hint}>任务下发到电脑内嵌服务端后由电脑 Worker 执行、下载并写入项目文件。即使你关掉手机或 P2P 中断，电脑上的任务也会继续跑完。</Text>

      <Text style={styles.label}>目标电脑项目</Text>
      <View style={styles.chipRow}>
        {projects.map((p) => (
          <Pressable key={p.id} style={[styles.chip, projectId === p.id && styles.chipOn]} onPress={() => setProjectId(p.id)}>
            <Text style={[styles.chipText, projectId === p.id && styles.chipTextOn]}>{p.name}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.row}>
        <TextInput style={[styles.input, { flex: 1 }]} value={newProjectName} onChangeText={setNewProjectName} placeholder="在电脑上新建项目…" placeholderTextColor={theme.color.textMuted} />
        <Pressable style={styles.secondaryBtn} onPress={() => void createProject()} disabled={busy} accessibilityRole="button">
          <Text style={styles.secondaryBtnText}>新建</Text>
        </Pressable>
      </View>

      {projectId ? (
        <View style={styles.card}>
          <View style={styles.chipRow}>
            {([['image', '图像生成'], ['video', '视频生成']] as const).map(([k, label]) => (
              <Pressable key={k} style={[styles.chip, mode === k && styles.chipOn]} onPress={() => setMode(k)}>
                <Text style={[styles.chipText, mode === k && styles.chipTextOn]}>{label}</Text>
              </Pressable>
            ))}
          </View>

          {mode === 'image' ? (
            imgRoutes.length > 0 ? (
              <>
                <Text style={styles.label}>已验证图像路由</Text>
                <View style={styles.chipRow}>
                  {imgRoutes.map((r, i) => (
                    <Pressable key={r.routeId + r.channelId + i} style={[styles.chip, imgRouteIdx === i && styles.chipOn]} onPress={() => setImgRouteIdx(i)}>
                      <BrandIcon iconKey={mobileBrandFromModelOrProvider(r.modelId, r.channelName)} size={15} color={theme.color.text} />
                      <Text style={[styles.chipText, imgRouteIdx === i && styles.chipTextOn]}>{r.channelName} · {r.modelId}</Text>
                    </Pressable>
                  ))}
                </View>
              </>
            ) : (
              <Text style={styles.warnText}>电脑端暂无已验证图像路由（可在电脑端配置渠道并验证，或切换视频生成）。</Text>
            )
          ) : (
            <>
              <Text style={styles.label}>模型渠道</Text>
              <View style={styles.chipRow}>
                {allowedRoutes.map((r, i) => (
                  <Pressable key={r.routeId + r.channelId + i} style={[styles.chip, vidRouteIdx === i && styles.chipOn]} onPress={() => setVidRouteIdx(i)}>
                    <BrandIcon iconKey={mobileBrandFromModelOrProvider(r.channelName + ' ' + r.protocol + ' ' + r.routeId)} size={15} color={theme.color.text} />
                    <Text style={[styles.chipText, vidRouteIdx === i && styles.chipTextOn]}>{r.channelName}</Text>
                  </Pressable>
                ))}
              </View>
              <Text style={styles.label}>模型 ID（留空则用渠道默认模型前缀）</Text>
              <TextInput style={styles.input} value={vidModel} onChangeText={setVidModel} autoCapitalize="none" placeholder="如 grok-imagine-video / seedance-2-0" placeholderTextColor={theme.color.textMuted} />
              <Text style={styles.label}>时长（秒）</Text>
              <TextInput style={[styles.input, { width: 100 }]} value={duration} onChangeText={setDuration} keyboardType="number-pad" />
            </>
          )}

          <Text style={styles.label}>提示词</Text>
          <TextInput style={[styles.input, styles.textarea]} value={prompt} onChangeText={setPrompt} multiline placeholder="描述画面与运动…" placeholderTextColor={theme.color.textMuted} />
          <Pressable style={[styles.primaryBtn, busy && { opacity: 0.6 }]} onPress={() => void submitGen()} disabled={busy} accessibilityRole="button">
            {busy ? <ActivityIndicator color={theme.color.bg} /> : <Text style={styles.primaryBtnText}>下发给电脑执行</Text>}
          </Pressable>
        </View>
      ) : null}

      {notice ? <Text style={styles.okText}>{notice}</Text> : null}
      {error ? <Text style={styles.errorText} accessibilityRole="alert">{error}</Text> : null}

      {projectId ? (
        <>
          <Text style={styles.sectionTitle}>电脑最近任务</Text>
          {jobs.length === 0 ? <Text style={styles.muted}>暂无任务</Text> : null}
          {jobs.map((j) => (
            <View key={j.id} style={styles.jobRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.jobKind}>{j.kind}{j.payload && typeof j.payload.prompt === 'string' ? ' · ' + j.payload.prompt.slice(0, 24) : ''}</Text>
                {j.errorMessage ? <Text style={styles.errorText}>{j.errorMessage}</Text> : null}
              </View>
              <Text style={{ color: j.state === 'succeeded' ? theme.color.ok : j.state === 'failed' ? theme.color.bad : theme.color.warn, fontSize: theme.font.sm }}>
                {j.state === 'succeeded' ? '已完成' : j.state === 'failed' ? '失败' : j.state === 'queued' ? '排队中' : (j.state === 'running' || j.state === 'accepted' || j.state === 'submitting') ? '运行中' : j.state}
              </Text>
            </View>
          ))}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { padding: theme.space.lg },
  backBtn: { minHeight: 36, justifyContent: 'center', marginBottom: 4 },
  backText: { color: theme.color.accent, fontSize: theme.font.sm },
  title: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '700' },
  hint: { color: theme.color.textMuted, fontSize: theme.font.sm, lineHeight: 20, marginTop: 6, marginBottom: theme.space.md },
  label: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.sm, marginBottom: theme.space.xs },
  row: { flexDirection: 'row', gap: theme.space.sm, alignItems: 'center' },
  input: { backgroundColor: theme.color.surface, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  textarea: { minHeight: 88, paddingTop: 10, textAlignVertical: 'top' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: theme.space.md, paddingVertical: 7, borderRadius: 16, backgroundColor: theme.color.surface, borderWidth: 1, borderColor: theme.color.border },
  chipOn: { borderColor: theme.color.accent, backgroundColor: '#16304d' },
  chipText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  chipTextOn: { color: theme.color.accent, fontWeight: '700' },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.md },
  primaryBtn: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', marginTop: theme.space.md },
  primaryBtnText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  secondaryBtn: { paddingHorizontal: theme.space.md, minHeight: theme.touch.minHeight, borderRadius: theme.radius.sm, backgroundColor: theme.color.surfaceRaised, justifyContent: 'center', borderWidth: 1, borderColor: theme.color.accent },
  secondaryBtnText: { color: theme.color.accent, fontWeight: '600' },
  warnText: { color: theme.color.warn, fontSize: theme.font.sm, marginTop: theme.space.sm },
  okText: { color: theme.color.ok, fontSize: theme.font.sm, marginTop: theme.space.md },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginTop: theme.space.sm },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm },
  sectionTitle: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.lg, marginTop: theme.space.xl, marginBottom: theme.space.sm },
  jobRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: theme.color.border },
  jobKind: { color: theme.color.text, fontSize: theme.font.sm },
});
