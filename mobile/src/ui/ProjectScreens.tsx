import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { reviewShotStatusLabel, reviewShotStatusTone } from '../lib/review';
import type { Project, ShotReviewSummary } from '../lib/types';
import { theme, toneColor } from './theme';

export interface ProjectListScreenProps {
  api: ApiClient;
  onOpenProject(project: Project): void;
}

/** Project picker for the phone (P4-03): the projects the signed-in member belongs to. */
export function ProjectListScreen(props: ProjectListScreenProps) {
  const { api } = props;
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setProjects((await api.projects()).projects);
    } catch (cause) {
      setError(describeApiError(cause));
    }
  }, [api]);

  useEffect(() => { void load().finally(() => setLoading(false)); }, [load]);

  if (loading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)); }} tintColor={theme.color.accent} />}
    >
      <Text style={styles.title}>项目</Text>
      {error === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
      {projects.length === 0 ? <Text style={styles.muted}>你还没有加入任何项目。请先在电脑端把账号加入项目。</Text> : null}
      {projects.map((p) => (
        <Pressable key={p.id} style={styles.card} onPress={() => props.onOpenProject(p)} accessibilityRole="button" accessibilityLabel={'打开项目 ' + p.name}>
          <Text style={styles.cardTitle}>{p.name}</Text>
          <Text style={styles.muted}>{p.role === 'owner' ? '所有者' : p.role === 'editor' ? '编辑' : '审片'} · {p.aspect}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

export interface ShotListScreenProps {
  api: ApiClient;
  project: Project;
  onOpenShot(shotId: string): void;
  onOpenUpload(): void;
  onOpenNotifications(): void;
  onOpenSync(): void;
  /** preview.17: opens the native multi-shot review screen for this project. */
  onOpenMultiReview?: () => void;
  onBack(): void;
}

/** Shot list of one project: each shot shows its review status and opens single-shot review. */
export function ShotListScreen(props: ShotListScreenProps) {
  const { api, project } = props;
  const [shots, setShots] = useState<ShotReviewSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState<number>(0);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [state, inbox] = await Promise.all([api.reviewState(project.id), api.notifications({ unreadOnly: true, limit: 1 })]);
      setShots(state.shots.slice().sort((a, b) => a.shotNo - b.shotNo));
      setUnread(inbox.unread);
    } catch (cause) {
      setError(describeApiError(cause));
    }
  }, [api, project.id]);

  useEffect(() => { void load().finally(() => setLoading(false)); }, [load]);

  if (loading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  const canUpload = project.role === 'owner' || project.role === 'editor';

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)); }} tintColor={theme.color.accent} />}
    >
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回项目列表">
          <Text style={styles.backText}>‹ 项目</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>{project.name}</Text>
      </View>
      <View style={styles.actionRow}>
        <Pressable style={styles.action} onPress={props.onOpenNotifications} accessibilityRole="button" accessibilityLabel={'通知，' + unread + ' 条未读'}>
          <Text style={styles.actionText}>通知{unread > 0 ? '（' + unread + '）' : ''}</Text>
        </Pressable>
        {canUpload ? (
          <Pressable style={styles.action} onPress={props.onOpenUpload} accessibilityRole="button" accessibilityLabel="上传素材">
            <Text style={styles.actionText}>上传素材</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.action} onPress={props.onOpenSync} accessibilityRole="button" accessibilityLabel="组合与设定，与电脑端同步">
          <Text style={styles.actionText}>组合与设定</Text>
        </Pressable>
        {props.onOpenMultiReview === undefined ? null : (
          <Pressable style={[styles.action, styles.actionAccent]} onPress={props.onOpenMultiReview} accessibilityRole="button" accessibilityLabel="多镜审片">
            <Text style={styles.actionAccentText}>多镜审片</Text>
          </Pressable>
        )}
      </View>
      {error === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
      {shots.length === 0 ? <Text style={styles.muted}>这个项目还没有镜头。</Text> : null}
      {shots.map((s) => (
        <Pressable key={s.shotId} style={styles.card} onPress={() => props.onOpenShot(s.shotId)} accessibilityRole="button" accessibilityLabel={'第 ' + s.shotNo + ' 镜 ' + s.title + '，' + reviewShotStatusLabel(s)}>
          <View style={styles.row}>
            <Text style={styles.cardTitle}>第 {s.shotNo} 镜 · {s.title}</Text>
            <Text style={{ color: toneColor(reviewShotStatusTone(s)), fontSize: theme.font.sm }}>{reviewShotStatusLabel(s)}</Text>
          </View>
          <Text style={styles.muted}>批注 {s.annotationCount}（阻断 {s.blockingAnnotationCount}）{s.assignment === null ? '' : ' · 审核人 ' + (s.assignment.assigneeDisplayName || s.assignment.assigneeUsername)}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, marginBottom: theme.space.md },
  backBtn: { minHeight: theme.touch.minHeight, minWidth: theme.touch.minWidth, justifyContent: 'center' },
  backText: { color: theme.color.accent, fontSize: theme.font.md },
  title: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, marginBottom: theme.space.md },
  action: { flexGrow: 1, flexBasis: 72, backgroundColor: theme.color.surface, borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.xs },
  actionAccent: { borderColor: theme.color.accent, backgroundColor: '#17314d' },
  actionText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  actionAccentText: { color: theme.color.accent, fontSize: theme.font.sm, fontWeight: '700' },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.sm, padding: theme.space.md, marginBottom: theme.space.sm, borderWidth: 1, borderColor: theme.color.border, minHeight: theme.touch.minHeight },
  cardTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginBottom: theme.space.md },
});
