/**
 * Turns project activity records (`GET /v1/projects/:id/events`) into one readable line each.
 *
 * The server stores the event type plus a small JSON payload; the home page and the activity
 * panel should not print raw type strings or unknown keys, so every known type gets a title and
 * a human detail, and an unknown type falls back to its raw name rather than blank output.
 */
import type { ProjectEvent } from './types';
import { templateLabel } from './templates';

export interface EventLine {
  title: string;
  detail: string;
}

const ASSET_KIND: Record<string, string> = { character: '角色', scene: '场景', prop: '道具' };
const ROLE_LABEL: Record<string, string> = { owner: '所有者', editor: '编辑', reviewer: '审阅' };
const EGRESS_LABEL: Record<string, string> = { external_allowed: '允许外发', internal_only: '仅内网' };

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function label(table: Record<string, string>, key: string): string {
  return table[key] ?? key;
}

function join(parts: string[]): string {
  return parts.filter((part) => part.length > 0).join(' · ');
}

function bytes(value: string): string {
  const size = Number(value);
  if (!Number.isFinite(size) || size <= 0) return '';
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  return (size / (1024 * 1024)).toFixed(1) + ' MB';
}

export function describeProjectEvent(event: ProjectEvent): EventLine {
  const p = event.payload;
  switch (event.type) {
    case 'project.created':
      return { title: '创建项目', detail: join([text(p, 'name'), templateLabel(text(p, 'template')), label(EGRESS_LABEL, text(p, 'egressPolicy'))]) };
    case 'policy.egress_changed':
      return { title: '修改外发策略', detail: join([label(EGRESS_LABEL, text(p, 'from')), '→', label(EGRESS_LABEL, text(p, 'to'))]) };
    case 'file.created': {
      const size = bytes(text(p, 'byteSize'));
      return { title: '上传文件', detail: join([text(p, 'name'), size]) };
    }
    case 'script.revision_created': {
      const version = text(p, 'revisionNo');
      const count = text(p, 'paragraphCount');
      return { title: '保存剧本修订', detail: join([version === '' ? '' : '第 ' + version + ' 版', count === '' ? '' : count + ' 段']) };
    }
    case 'media.created':
      return { title: '登记媒体', detail: join([text(p, 'kind'), text(p, 'mediaKind')]) };
    case 'media.derivative_created': {
      const size = bytes(text(p, 'byteSize'));
      return { title: '生成派生媒体', detail: join([text(p, 'kind'), text(p, 'contentType'), size]) };
    }
    case 'asset.created':
      return { title: '新建资产', detail: join([label(ASSET_KIND, text(p, 'kind')), text(p, 'name')]) };
    case 'asset.updated':
      return { title: '修改资产', detail: text(p, 'name') };
    case 'asset.revision_created': {
      const version = text(p, 'revisionNo');
      return { title: '新增资产造型版本', detail: version === '' ? '' : '第 ' + version + ' 版' };
    }
    case 'asset.deleted':
      return { title: '删除资产', detail: text(p, 'name') };
    case 'shot.created': {
      const no = text(p, 'shotNo');
      return { title: '新增镜头', detail: join([no === '' ? '' : '#' + no, text(p, 'title')]) };
    }
    case 'shot.updated': {
      const no = text(p, 'shotNo');
      const version = text(p, 'revisionNo');
      return { title: '修改镜头', detail: join([no === '' ? '' : '#' + no, version === '' ? '' : '修订 ' + version]) };
    }
    case 'member.added':
      return { title: '添加成员', detail: label(ROLE_LABEL, text(p, 'role')) };
    case 'member.role_changed':
      return { title: '调整成员角色', detail: join([label(ROLE_LABEL, text(p, 'from')), '→', label(ROLE_LABEL, text(p, 'to'))]) };
    case 'member.removed':
      return { title: '移除成员', detail: label(ROLE_LABEL, text(p, 'role')) };
    case 'shot_scope_updated': {
      const mode = text(p, 'mode');
      const count = text(p, 'shotCount');
      return { title: '更新镜头范围', detail: join([mode === 'shots' ? '指定镜头 ' + count + ' 个' : mode === 'project' ? '全项目' : mode]) };
    }
    case 'skill.granted':
      return { title: '授权 Skill', detail: join([text(p, 'packageId'), text(p, 'version')]) };
    case 'skill.revoked':
      return { title: '撤回 Skill 授权', detail: join([text(p, 'packageId'), text(p, 'version')]) };
    case 'skill.pinned':
      return { title: '固定 Skill 版本', detail: join([text(p, 'packageId'), text(p, 'version')]) };
    case 'skill.unpinned':
      return { title: '取消固定 Skill 版本', detail: text(p, 'packageId') };
    case 'asset.locked': {
      const seq = text(p, 'sequence');
      const detail = join([seq === '' ? '' : '第 ' + seq + ' 次记录', text(p, 'reason')].filter((part) => part.length > 0));
      return { title: '锁定资产版本', detail };
    }
    case 'asset.unlocked': {
      const seq = text(p, 'sequence');
      const detail = join([seq === '' ? '' : '第 ' + seq + ' 次记录', text(p, 'reason')].filter((part) => part.length > 0));
      return { title: '解锁资产版本', detail };
    }
    case 'repair.plan_created': {
      const redo = Array.isArray(p.redo) ? p.redo.length : 0;
      const reuse = Array.isArray(p.reuse) ? p.reuse.length : 0;
      return { title: '创建局部返修计划', detail: '重做 ' + redo + ' 项 · 沿用 ' + reuse + ' 项' };
    }
    default:
      return { title: event.type, detail: '' };
  }
}
