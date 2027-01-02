import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, View,
} from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { BOTTOM_TABS, mediaKindLabel, shotReviewProgress, type BottomTabKey, type MediaKindFilter } from '../lib/bottomTabs';
import type { MediaObjectItem, Project } from '../lib/types';
import { toDataUri } from './ShotReviewScreen';
import { theme } from './theme';

/** Bottom tab bar (preview.17): 首页 / 项目 / 创作 / 素材 / 我的. Equal-width, fits 360px. */
export function BottomTabBar(props: { activeTab: BottomTabKey; onPressTab(tab: BottomTabKey): void }) {
  return (
    <View style={styles.tabBar}>
      {BOTTOM_TABS.map((tab) => {
        const selected = tab.key === props.activeTab;
        return (
          <Pressable
            key={tab.key}
            style={styles.tabItem}
            onPress={() => props.onPressTab(tab.key)}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            accessibilityLabel={'底部导航 ' + tab.label + (selected ? '，已选中' : '')}
          >
            {selected ? <View style={styles.tabIndicator} /> : null}
            <Text style={[styles.tabIcon, selected ? styles.tabTextSelected : null]}>{tab.icon}</Text>
            <Text style={[styles.tabLabel, selected ? styles.tabTextSelected : null]} numberOfLines={1}>{tab.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface ProjectListState {
  projects: Project[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

function useProjects(api: ApiClient): ProjectListState {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setError(null);
    try {
      const res = await api.projects();
      setProjects(res.projects);
    } catch (cause) {
      setError(describeApiError(cause));
    }
  }, [api]);
  useEffect(() => {
    let cancelled = false;
    void reload().finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reload]);
  return { projects, loading, error, reload };
}

function ProjectChips(props: {
  projects: Project[];
  selectedId: string;
  onSelect(id: string): void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
      {props.projects.map((p) => {
        const on = p.id === props.selectedId;
        return (
          <Pressable
            key={p.id}
            style={[styles.chip, on ? styles.chipOn : null]}
            onPress={() => props.onSelect(p.id)}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={'选择项目 ' + p.name}
          >
            <Text style={[styles.chipText, on ? styles.chipTextOn : null]} numberOfLines={1}>{p.name}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const ROLE_LABEL: Record<Project['role'], string> = { owner: '所有者', editor: '编辑', reviewer: '审片' };

function roleLabel(role: Project['role']): string {
  return ROLE_LABEL[role];
}

function canUploadProject(project: Project | null): boolean {
  return project !== null && (project.role === 'owner' || project.role === 'editor');
}

function updatedLabel(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const pad = (n: number): string => (n < 10 ? '0' + n : String(n));
  return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export interface HomeScreenProps {
  api: ApiClient;
  displayName: string;
  transportLabel: string;
  transportDetail: string;
  draftCount: number;
  onOpenProjectsTab(): void;
  onOpenProject(project: Project): void;
  onOpenMultiReview(project: Project): void;
  onOpenUpload(project: Project): void;
  onOpenNotifications(): void;
  onOpenRemoteCreate(): void;
  onSwitchMode(mode: 'local' | 'mode-select'): void;
}

/** 首页: greeting, transport/draft summary, stats, quick actions and recent projects. */
export function HomeScreen(props: HomeScreenProps) {
  const { api } = props;
  const { projects, loading, error: projectError, reload: reloadProjects } = useProjects(api);
  const [unread, setUnread] = useState<number | null>(null);
  const [pendingReview, setPendingReview] = useState<number | null>(null);
  const [statsVersion, setStatsVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const sortedProjects = useMemo(
    () => projects.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0)),
    [projects],
  );
  const preferred = sortedProjects[0] ?? null;

  useEffect(() => {
    let cancelled = false;
    void api.notifications({ unreadOnly: true, limit: 1 })
      .then((inbox) => { if (!cancelled) setUnread(inbox.unread); })
      .catch(() => { if (!cancelled) setUnread(null); });
    const targets = sortedProjects.slice(0, 3);
    if (targets.length === 0) {
      if (!loading) setPendingReview(0);
      return () => { cancelled = true; };
    }
    void Promise.allSettled(targets.map((p) => api.reviewState(p.id))).then((results) => {
      if (cancelled) return;
      let count: number | null = null;
      for (const r of results) {
        if (r.status === 'fulfilled') {
          const progress = shotReviewProgress(r.value.shots);
          count = (count ?? 0) + progress.pending + progress.needsRecheck;
        }
      }
      setPendingReview(count);
    });
    return () => { cancelled = true; };
  }, [api, sortedProjects, loading, statsVersion]);

  async function refresh(): Promise<void> {
    setRefreshing(true);
    setStatsVersion((n) => n + 1);
    await reloadProjects();
    setRefreshing(false);
  }

  if (loading) {
    return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;
  }

  const uploadTarget = canUploadProject(preferred) ? preferred : null;

  const quickActions: Array<{ key: string; title: string; sub: string; onPress: () => void; disabled?: boolean }> = [
    { key: 'gen', title: '遥控生成', sub: '下发给电脑后台执行', onPress: props.onOpenRemoteCreate },
    { key: 'projects', title: '打开项目', sub: '浏览全部项目', onPress: props.onOpenProjectsTab },
    {
      key: 'review',
      title: '多镜审片',
      sub: preferred === null ? '先在项目中选择' : preferred.name,
      onPress: () => { if (preferred !== null) props.onOpenMultiReview(preferred); else props.onOpenProjectsTab(); },
    },
    {
      key: 'upload',
      title: '上传素材',
      sub: uploadTarget === null ? '需要所有者/编辑权限' : uploadTarget.name,
      onPress: () => { if (uploadTarget !== null) props.onOpenUpload(uploadTarget); else props.onOpenProjectsTab(); },
    },
    {
      key: 'inbox',
      title: '通知',
      sub: unread === null ? '查看通知' : unread + ' 条未读',
      onPress: props.onOpenNotifications,
    },
    { key: 'mode', title: '切换本地/远程', sub: '前往模式选择页', onPress: () => props.onSwitchMode('mode-select') },
  ];

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.color.accent} />}
    >
      <Text style={styles.title}>你好，{props.displayName}</Text>
      <Text style={styles.muted}>远程模式 · {props.transportLabel} · {props.transportDetail} · 草稿 {props.draftCount} 条</Text>

      <View style={styles.statRow}>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{projectError === null ? String(projects.length) : '—'}</Text>
          <Text style={styles.statLabel}>项目数</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{pendingReview === null ? '—' : String(pendingReview)}</Text>
          <Text style={styles.statLabel}>待审/复核镜头</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statValue}>{unread === null ? '—' : String(unread)}</Text>
          <Text style={styles.statLabel}>未读通知</Text>
        </View>
      </View>

      <Text style={styles.sectionTitle}>快捷操作</Text>
      <View style={styles.quickGrid}>
        {quickActions.map((action) => (
          <Pressable
            key={action.key}
            style={styles.quickCard}
            onPress={action.onPress}
            accessibilityRole="button"
            accessibilityLabel={action.title + '，' + action.sub}
          >
            <Text style={styles.quickTitle}>{action.title}</Text>
            <Text style={styles.quickSub} numberOfLines={1}>{action.sub}</Text>
          </Pressable>
        ))}
      </View>

      <View style={styles.sectionHeaderRow}>
        <Text style={styles.sectionTitle}>最近项目</Text>
        <Pressable onPress={props.onOpenProjectsTab} accessibilityRole="button" accessibilityLabel="查看全部项目">
          <Text style={styles.linkText}>全部</Text>
        </Pressable>
      </View>
      {projectError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{projectError}</Text>}
      {sortedProjects.length === 0 ? (
        <Text style={styles.muted}>还没有项目。可以在电脑端创建项目，或通过「遥控生成」新建。</Text>
      ) : (
        sortedProjects.slice(0, 3).map((p) => (
          <Pressable
            key={p.id}
            style={styles.card}
            onPress={() => props.onOpenProject(p)}
            accessibilityRole="button"
            accessibilityLabel={'打开项目 ' + p.name}
          >
            <View style={styles.cardRow}>
              <Text style={styles.cardTitle} numberOfLines={1}>{p.name}</Text>
              <Text style={styles.cardMeta}>{roleLabel(p.role)}</Text>
            </View>
            <Text style={styles.muted}>{p.aspect} · {p.status} · 更新于 {updatedLabel(p.updatedAt)}</Text>
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

export interface CreateTabProps {
  api: ApiClient;
  onOpenRemoteCreate(): void;
  onSwitchMode(mode: 'local' | 'mode-select'): void;
  onOpenMultiReview(project: Project): void;
  onOpenUpload(project: Project): void;
  onOpenNotifications(project: Project): void;
}

/** 创作: remote generation, local standalone creation, and per-project review/upload/notification entries. */
export function CreateTab(props: CreateTabProps) {
  const { api } = props;
  const { projects, loading, error, reload } = useProjects(api);
  const [selectedId, setSelectedId] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (projects.length === 0) return;
    if (selectedId === '' || !projects.some((p) => p.id === selectedId)) setSelectedId(projects[0]!.id);
  }, [projects, selectedId]);

  const selected = projects.find((p) => p.id === selectedId) ?? null;
  const uploadAllowed = canUploadProject(selected);

  async function refresh(): Promise<void> {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  }

  if (loading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.color.accent} />}
    >
      <Text style={styles.title}>创作</Text>
      <Text style={styles.muted}>把生成任务交给电脑后台执行，或直接用手机独立创作。</Text>

      <Pressable style={styles.entryCard} onPress={props.onOpenRemoteCreate} accessibilityRole="button" accessibilityLabel="遥控生成，下发给电脑后台">
        <Text style={styles.entryTitle}>遥控生成（电脑后台）</Text>
        <Text style={styles.entryDesc}>把图像 / 视频任务下发给电脑 Worker 执行，关闭手机后任务也会继续跑完。</Text>
      </Pressable>
      <Pressable style={styles.entryCardLocal} onPress={() => props.onSwitchMode('local')} accessibilityRole="button" accessibilityLabel="本地创作，切换手机独立模式">
        <Text style={styles.entryTitleLocal}>本地创作（手机独立）</Text>
        <Text style={styles.entryDesc}>不依赖电脑，使用手机保存的 API Key 直接生成并保存在本机。</Text>
      </Pressable>

      <Text style={styles.sectionTitle}>选择项目</Text>
      {error === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
      {projects.length === 0 ? (
        <Text style={styles.muted}>还没有可选择的项目。</Text>
      ) : (
        <>
          <ProjectChips projects={projects} selectedId={selectedId} onSelect={setSelectedId} />
          {selected === null ? null : (
            <View style={styles.card}>
              <Text style={styles.cardTitle} numberOfLines={1}>{selected.name}</Text>
              <Text style={styles.muted}>{roleLabel(selected.role)} · {selected.aspect} · {selected.status}</Text>
              <View style={styles.actionRow}>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() => props.onOpenMultiReview(selected)}
                  accessibilityRole="button"
                  accessibilityLabel={'多镜审片 ' + selected.name}
                >
                  <Text style={styles.actionBtnText}>多镜审片</Text>
                </Pressable>
                <Pressable
                  style={[styles.actionBtn, uploadAllowed ? null : styles.buttonDisabled]}
                  onPress={() => { if (uploadAllowed) props.onOpenUpload(selected); }}
                  disabled={!uploadAllowed}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !uploadAllowed }}
                  accessibilityLabel={'上传素材 ' + selected.name}
                >
                  <Text style={styles.actionBtnText}>上传素材</Text>
                </Pressable>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() => props.onOpenNotifications(selected)}
                  accessibilityRole="button"
                  accessibilityLabel={'项目通知 ' + selected.name}
                >
                  <Text style={styles.actionBtnText}>通知</Text>
                </Pressable>
              </View>
              {uploadAllowed ? null : <Text style={styles.muted}>审片角色不能上传素材。</Text>}
            </View>
          )}
        </>
      )}
    </ScrollView>
  );
}

export interface AssetsTabProps {
  api: ApiClient;
}

const MEDIA_FILTERS: readonly MediaKindFilter[] = ['all', 'image', 'video', 'audio', 'document'];
const MAX_IMAGE_PREVIEWS = 30;

/** 素材: per-project media objects with image thumbnails (via fileContent) and kind badges. */
export function AssetsTab(props: AssetsTabProps) {
  const { api } = props;
  const { projects, loading: projectsLoading, error: projectsError } = useProjects(api);
  const [selectedId, setSelectedId] = useState('');
  const [media, setMedia] = useState<MediaObjectItem[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<MediaKindFilter>('all');
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [retryImages, setRetryImages] = useState(0);

  useEffect(() => {
    if (projects.length === 0) return;
    if (selectedId === '' || !projects.some((p) => p.id === selectedId)) setSelectedId(projects[0]!.id);
  }, [projects, selectedId]);

  const effectiveProjectId = selectedId !== '' && projects.some((p) => p.id === selectedId)
    ? selectedId
    : (projects[0]?.id ?? '');

  const loadMedia = useCallback(async (projectId: string): Promise<void> => {
    if (projectId === '') {
      setMedia([]);
      return;
    }
    setMediaError(null);
    setMediaLoading(true);
    try {
      const res = await api.mediaObjects(projectId);
      setMedia(res.mediaObjects);
    } catch (cause) {
      setMediaError(describeApiError(cause));
      setMedia([]);
    } finally {
      setMediaLoading(false);
    }
  }, [api]);

  useEffect(() => {
    setFilter('all');
    setMedia([]);
    void loadMedia(effectiveProjectId);
  }, [effectiveProjectId, loadMedia]);

  const imageItems = useMemo(() => media.filter((m) => m.kind === 'image'), [media]);
  const imageKey = imageItems.slice(0, MAX_IMAGE_PREVIEWS).map((m) => m.fileId).join(',');

  useEffect(() => {
    if (effectiveProjectId === '' || imageKey === '') return;
    const wanted = imageKey.split(',').filter((fileId) =>
      fileId.length > 0
      && previews[effectiveProjectId + ':' + fileId] === undefined
      && previewErrors[effectiveProjectId + ':' + fileId] === undefined);
    if (wanted.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const fileId of wanted) {
        if (cancelled) return;
        try {
          const res = await api.fileContent(effectiveProjectId, fileId);
          if (cancelled) return;
          setPreviews((prev) => ({ ...prev, [effectiveProjectId + ':' + fileId]: toDataUri(res.bytes, res.contentType) }));
        } catch (cause) {
          if (cancelled) return;
          setPreviewErrors((prev) => ({ ...prev, [effectiveProjectId + ':' + fileId]: describeApiError(cause) }));
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, effectiveProjectId, imageKey, retryImages]);

  async function refresh(): Promise<void> {
    setRefreshing(true);
    setPreviewErrors({});
    setRetryImages((n) => n + 1);
    await loadMedia(effectiveProjectId);
    setRefreshing(false);
  }

  if (projectsLoading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  const filtered = filter === 'all' ? media : media.filter((m) => m.kind === filter);

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.color.accent} />}
    >
      <Text style={styles.title}>素材</Text>
      {projectsError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{projectsError}</Text>}
      {projects.length === 0 ? (
        <Text style={styles.muted}>还没有项目，暂时没有可浏览的素材。</Text>
      ) : (
        <>
          <ProjectChips projects={projects} selectedId={effectiveProjectId} onSelect={setSelectedId} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRow}>
            {MEDIA_FILTERS.map((k) => {
              const on = filter === k;
              return (
                <Pressable
                  key={k}
                  style={[styles.filterChip, on ? styles.filterChipOn : null]}
                  onPress={() => setFilter(k)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={'筛选 ' + mediaKindLabel(k)}
                >
                  <Text style={[styles.filterChipText, on ? styles.filterChipTextOn : null]}>{mediaKindLabel(k)}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
          {mediaError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{mediaError}</Text>}
          {mediaLoading ? (
            <View style={styles.inlineCenter}><ActivityIndicator color={theme.color.accent} /></View>
          ) : filtered.length === 0 ? (
            <Text style={styles.muted}>{media.length === 0 ? '这个项目还没有上传素材。' : '当前筛选下没有素材。'}</Text>
          ) : (
            filtered.map((m) => {
              const key = effectiveProjectId + ':' + m.fileId;
              const uri = previews[key];
              const err = previewErrors[key];
              const kindLabel = mediaKindLabel(m.kind);
              const dimensions = m.width !== undefined && m.width !== null && m.height !== undefined && m.height !== null
                ? m.width + '×' + m.height : '';
              const duration = m.durationMs !== undefined && m.durationMs !== null
                ? (m.durationMs / 1000).toFixed(1) + 's' : '';
              const meta = [m.contentType, dimensions, duration].filter((s) => s.length > 0).join(' · ');
              return (
                <View key={m.id} style={styles.mediaRow}>
                  <View style={styles.mediaThumb}>
                    {m.kind === 'image' ? (
                      uri !== undefined ? (
                        <Image source={{ uri }} style={styles.mediaImage} resizeMode="cover" accessibilityLabel={(m.name ?? '图片素材') + ' 缩略图'} />
                      ) : err !== undefined ? (
                        <Text style={styles.thumbText} numberOfLines={2}>加载失败</Text>
                      ) : (
                        <ActivityIndicator color={theme.color.accent} />
                      )
                    ) : (
                      <Text style={styles.mediaBadge}>{kindLabel}</Text>
                    )}
                  </View>
                  <View style={styles.mediaInfo}>
                    <Text style={styles.cardTitle} numberOfLines={1}>{m.name ?? m.fileId}</Text>
                    <Text style={styles.muted} numberOfLines={1}>{meta}</Text>
                    <Text style={styles.mediaKind}>{kindLabel}</Text>
                  </View>
                </View>
              );
            })
          )}
        </>
      )}
    </ScrollView>
  );
}

export interface MeTabProps {
  api: ApiClient;
  user: { id: string; username: string; displayName: string; instanceRole: 'admin' | 'member' };
  instanceUrl: string;
  transportLabel: string;
  transportDetail: string;
  draftCount: number;
  privacyMode: boolean;
  onTogglePrivacy(): void;
  onSwitchMode(mode: 'mode-select' | 'local' | 'remote'): void;
  onOpenNotifications(): void;
  onOpenSync(project: Project): void;
  onSignOut(): void;
}

/** 我的: account info, transport, drafts, privacy switch, notifications/sync entries and sign out. */
export function MeTab(props: MeTabProps) {
  const { api } = props;
  const { projects, error: projectsError } = useProjects(api);
  const [selectedId, setSelectedId] = useState('');
  const [unread, setUnread] = useState<number | null>(null);

  useEffect(() => {
    if (projects.length === 0) return;
    if (selectedId === '' || !projects.some((p) => p.id === selectedId)) setSelectedId(projects[0]!.id);
  }, [projects, selectedId]);

  useEffect(() => {
    let cancelled = false;
    void api.notifications({ unreadOnly: true, limit: 1 })
      .then((inbox) => { if (!cancelled) setUnread(inbox.unread); })
      .catch(() => { if (!cancelled) setUnread(null); });
    return () => { cancelled = true; };
  }, [api]);

  const selected = projects.find((p) => p.id === selectedId) ?? null;

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.title}>我的</Text>

      <View style={styles.profileCard}>
        <Text style={styles.profileName}>{props.user.displayName}</Text>
        <Text style={styles.muted}>用户名 {props.user.username} · {props.user.instanceRole === 'admin' ? '管理员' : '成员'}</Text>
        <Text style={styles.muted} numberOfLines={1}>实例 {props.instanceUrl}</Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>连接与草稿</Text>
        <Text style={styles.muted}>传输模式：{props.transportLabel}{props.transportDetail.length > 0 ? ' · ' + props.transportDetail : ''}</Text>
        <Text style={styles.muted}>待同步草稿：{props.draftCount} 条</Text>
      </View>

      <View style={styles.card}>
        <View style={styles.switchRow}>
          <View style={styles.flexOne}>
            <Text style={styles.cardTitle}>隐私通知</Text>
            <Text style={styles.muted}>开启后通知不显示具体内容</Text>
          </View>
          <Switch value={props.privacyMode} onValueChange={() => props.onTogglePrivacy()} accessibilityLabel="切换隐私通知" />
        </View>
      </View>

      <View style={styles.card}>
        <Pressable style={styles.entryRow} onPress={props.onOpenNotifications} accessibilityRole="button" accessibilityLabel="打开通知">
          <Text style={styles.cardTitle}>通知</Text>
          <Text style={styles.linkText}>{unread === null ? '进入 ›' : unread + ' 条未读 ›'}</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>项目同步</Text>
        {projectsError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{projectsError}</Text>}
        {projects.length === 0 ? (
          <Text style={styles.muted}>还没有项目，无法进入项目同步。</Text>
        ) : (
          <>
            <ProjectChips projects={projects} selectedId={selected?.id ?? ''} onSelect={setSelectedId} />
            <Pressable
              style={[styles.primaryBtn, selected === null ? styles.buttonDisabled : null]}
              onPress={() => { if (selected !== null) props.onOpenSync(selected); }}
              disabled={selected === null}
              accessibilityRole="button"
              accessibilityLabel={'打开项目同步 ' + (selected?.name ?? '')}
            >
              <Text style={styles.primaryBtnText}>打开项目同步{selected === null ? '' : '（' + selected.name + '）'}</Text>
            </Pressable>
          </>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>运行模式</Text>
        <Text style={styles.muted}>当前：远程控制电脑</Text>
        <View style={styles.actionRow}>
          <Pressable style={styles.actionBtn} onPress={() => props.onSwitchMode('local')} accessibilityRole="button" accessibilityLabel="切换到本地模式">
            <Text style={styles.actionBtnText}>切换本地模式</Text>
          </Pressable>
          <Pressable style={styles.actionBtn} onPress={() => props.onSwitchMode('mode-select')} accessibilityRole="button" accessibilityLabel="重新选择运行模式">
            <Text style={styles.actionBtnText}>重新选择模式</Text>
          </Pressable>
        </View>
      </View>

      <Pressable style={styles.signOutBtn} onPress={props.onSignOut} accessibilityRole="button" accessibilityLabel="退出登录">
        <Text style={styles.signOutText}>退出登录</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  inlineCenter: { paddingVertical: theme.space.xl, alignItems: 'center', justifyContent: 'center' },
  flexOne: { flex: 1, minWidth: 0 },
  title: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '800', marginBottom: theme.space.xs },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginTop: theme.space.sm },
  sectionTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', marginTop: theme.space.lg, marginBottom: theme.space.sm },
  sectionHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  linkText: { color: theme.color.accent, fontSize: theme.font.sm, fontWeight: '600' },

  tabBar: { flexDirection: 'row', backgroundColor: theme.color.surface, borderTopWidth: 1, borderTopColor: theme.color.border, paddingBottom: 2 },
  tabItem: { flex: 1, minWidth: 0, minHeight: 50, alignItems: 'center', justifyContent: 'center', paddingVertical: 5, paddingHorizontal: 2 },
  tabIndicator: { position: 'absolute', top: 0, left: '28%', right: '28%', height: 2, borderRadius: 1, backgroundColor: theme.color.accent },
  tabIcon: { fontSize: 17, color: theme.color.textMuted, lineHeight: 20 },
  tabLabel: { fontSize: 11, color: theme.color.textMuted, marginTop: 1 },
  tabTextSelected: { color: theme.color.accent, fontWeight: '700' },

  statRow: { flexDirection: 'row', gap: theme.space.sm, marginTop: theme.space.md },
  statCard: { flex: 1, minWidth: 0, backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.sm, borderWidth: 1, borderColor: theme.color.border, alignItems: 'center' },
  statValue: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '800' },
  statLabel: { color: theme.color.textMuted, fontSize: 11, marginTop: 2, textAlign: 'center' },

  quickGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
  quickCard: { flexBasis: '47%', flexGrow: 1, backgroundColor: theme.color.surfaceRaised, borderRadius: theme.radius.sm, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, minHeight: theme.touch.minHeight },
  quickTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700' },
  quickSub: { color: theme.color.textMuted, fontSize: 11, marginTop: 2 },

  entryCard: { backgroundColor: '#16273a', borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.accent, marginTop: theme.space.md },
  entryCardLocal: { backgroundColor: '#152a21', borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: '#2f6b4f', marginTop: theme.space.sm },
  entryTitle: { color: theme.color.accent, fontSize: theme.font.md, fontWeight: '800' },
  entryTitleLocal: { color: theme.color.ok, fontSize: theme.font.md, fontWeight: '800' },
  entryDesc: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },

  chipRow: { paddingVertical: theme.space.xs, gap: theme.space.sm, paddingRight: theme.space.lg },
  chip: { borderWidth: 1, borderColor: theme.color.border, borderRadius: 999, paddingHorizontal: theme.space.md, minHeight: 36, justifyContent: 'center', backgroundColor: theme.color.surface, maxWidth: 180 },
  chipOn: { borderColor: theme.color.accent, backgroundColor: '#17314d' },
  chipText: { color: theme.color.text, fontSize: theme.font.sm },
  chipTextOn: { color: theme.color.accent, fontWeight: '700' },

  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.sm },
  cardRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  cardTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', flexShrink: 1 },
  cardMeta: { color: theme.color.textMuted, fontSize: theme.font.sm },

  actionRow: { flexDirection: 'row', gap: theme.space.sm, marginTop: theme.space.sm, flexWrap: 'wrap' },
  actionBtn: { flexGrow: 1, flexBasis: 90, backgroundColor: theme.color.surfaceRaised, borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.sm },
  actionBtnText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  primaryBtn: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg, marginTop: theme.space.sm },
  primaryBtnText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  buttonDisabled: { opacity: 0.5 },

  filterRow: { paddingVertical: theme.space.sm, gap: theme.space.xs, paddingRight: theme.space.lg },
  filterChip: { borderWidth: 1, borderColor: theme.color.border, borderRadius: 999, paddingHorizontal: theme.space.sm, minHeight: 32, justifyContent: 'center', backgroundColor: theme.color.surface },
  filterChipOn: { borderColor: theme.color.accent, backgroundColor: '#17314d' },
  filterChipText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  filterChipTextOn: { color: theme.color.accent, fontWeight: '700' },

  mediaRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md, backgroundColor: theme.color.surface, borderRadius: theme.radius.sm, padding: theme.space.sm, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.sm },
  mediaThumb: { width: 88, height: 64, borderRadius: theme.radius.sm, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  mediaImage: { width: '100%', height: '100%' },
  mediaBadge: { color: theme.color.accent, fontSize: theme.font.sm, fontWeight: '800' },
  mediaInfo: { flex: 1, minWidth: 0 },
  mediaKind: { color: theme.color.accent, fontSize: 11, marginTop: 2, fontWeight: '600' },
  thumbText: { color: theme.color.textMuted, fontSize: 10, textAlign: 'center', paddingHorizontal: 4 },

  profileCard: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, borderWidth: 1, borderColor: theme.color.border, marginTop: theme.space.sm },
  profileName: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '800' },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  entryRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: theme.touch.minHeight },
  signOutBtn: { borderWidth: 1, borderColor: theme.color.bad, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', marginTop: theme.space.lg, backgroundColor: '#2a1717' },
  signOutText: { color: '#ffb4ad', fontSize: theme.font.md, fontWeight: '700' },
});
