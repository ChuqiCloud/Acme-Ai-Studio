/**
 * The three project templates a new project can start from (task P3-01: 三类模板入口).
 *
 * The ids are the only values the server's `POST /v1/projects` accepts for `template`, so the
 * home entries, the import wizard and the activity feed all read the same table and a template
 * can never be named differently in two places.
 */
export const PROJECT_TEMPLATES = [
  {
    id: 'comic_drama',
    label: '漫剧',
    entry: '用漫剧模板新建',
    blurb: '分镜驱动，角色与场景设定复用，逐镜生成画面。',
    defaultAspect: '9:16',
    steps: ['角色与场景设定', '逐镜分镜', '画面生成与配音'],
  },
  {
    id: 'live_drama',
    label: '短剧',
    entry: '用短剧模板新建',
    blurb: '真人短剧的镜头表与试拍：先定角色造型，再逐镜生成关键帧与视频。',
    defaultAspect: '9:16',
    steps: ['剧本拆镜', '定妆与场景', '关键帧与视频试拍'],
  },
  {
    id: 'brand_film',
    label: '宣传片',
    entry: '用宣传片模板新建',
    blurb: '横屏品牌片：广告事实锁定，画风统一，按镜头推进到成片。',
    defaultAspect: '16:9',
    steps: ['锁定广告事实', '画风与分镜', '成片试拍到定稿'],
  },
] as const;

export type ProjectTemplateId = (typeof PROJECT_TEMPLATES)[number]['id'];

export const ASPECT_OPTIONS = ['16:9', '9:16', '1:1'] as const;

export function isProjectTemplateId(value: unknown): value is ProjectTemplateId {
  return typeof value === 'string' && PROJECT_TEMPLATES.some((template) => template.id === value);
}

export function templateMeta(id: string): (typeof PROJECT_TEMPLATES)[number] | undefined {
  return PROJECT_TEMPLATES.find((template) => template.id === id);
}

/** Known template ids get their Chinese name; an unknown value (older data) is shown verbatim. */
export function templateLabel(id: string): string {
  return templateMeta(id)?.label ?? id;
}

export function templateDefaultAspect(id: ProjectTemplateId): string {
  return templateMeta(id)?.defaultAspect ?? '16:9';
}
