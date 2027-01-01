import type { WorkspaceFocusInfo } from './types';

/** Builds a clean WorkspaceFocusInfo snapshot for a given studio panel from the store state. */
export function buildFocusForPanel(
  panel: string,
  current: WorkspaceFocusInfo,
  mode: 'normal' | 'pro',
): WorkspaceFocusInfo {
  const next: WorkspaceFocusInfo = { ...current, panel, mode };
  // Context specific to one workspace should not leak into another where it makes no sense,
  // EXCEPT shot/asset/script references which the director often wants to carry across (e.g. edit line -> asset -> pro).
  if (panel !== 'books') {
    delete next.bookId;
    delete next.bookTitle;
    delete next.chapterNos;
  }
  if (panel !== 'cut') {
    delete next.timecodeSeconds;
  }
  if (panel === 'chat' || panel === 'pro' || panel === 'cut' || panel === 'brief') {
    delete next.scriptQuote;
  }
  return next;
}

export function focusSummaryChips(focus: WorkspaceFocusInfo, mode: 'normal' | 'pro'): Array<{ key: string; label: string; removable?: boolean; removeField?: keyof WorkspaceFocusInfo }> {
  const chips: Array<{ key: string; label: string; removable?: boolean; removeField?: keyof WorkspaceFocusInfo }> = [];
  chips.push({ key: 'mode', label: mode === 'pro' ? '专业模式' : '普通模式' });
  if (focus.episodeLabel) chips.push({ key: 'ep', label: focus.episodeLabel, removable: true, removeField: 'episodeLabel' });
  if (focus.shotLabels && focus.shotLabels.length > 0) {
    const head = focus.shotLabels.slice(0, 2).join('、');
    const more = focus.shotLabels.length > 2 ? ' 等 ' + focus.shotLabels.length + ' 镜' : '';
    chips.push({ key: 'shots', label: head + more, removable: true, removeField: 'shotIds' });
  }
  if (focus.assetLabels && focus.assetLabels.length > 0) {
    const head = focus.assetLabels.slice(0, 2).join('、');
    const more = focus.assetLabels.length > 2 ? ' 等 ' + focus.assetLabels.length + ' 项' : '';
    chips.push({ key: 'assets', label: head + more, removable: true, removeField: 'assetIds' });
  }
  if (focus.bookTitle) {
    const ch = focus.chapterNos && focus.chapterNos.length > 0 ? ' 第 ' + focus.chapterNos.slice(0, 3).join('、') + ' 章' : '';
    chips.push({ key: 'book', label: '《' + focus.bookTitle + '》' + ch, removable: true, removeField: 'bookId' });
  }
  if (focus.scriptQuote) {
    chips.push({ key: 'quote', label: '选文：' + (focus.scriptQuote.length > 18 ? focus.scriptQuote.slice(0, 18) + '…' : focus.scriptQuote), removable: true, removeField: 'scriptQuote' });
  }
  if (typeof focus.timecodeSeconds === 'number') {
    chips.push({ key: 'tc', label: '时间码 ' + focus.timecodeSeconds.toFixed(1) + 's', removable: true, removeField: 'timecodeSeconds' });
  }
  return chips;
}

export interface SuggestedAction {
  id: string;
  label: string;
  prompt: string;
  autoSend?: boolean;
  kind?: 'ai' | 'nav';
  targetPanel?: string;
}

export function suggestionsForPanel(panel: string, focus: WorkspaceFocusInfo, mode: 'normal' | 'pro'): SuggestedAction[] {
  const shotRef = focus.shotLabels && focus.shotLabels.length > 0 ? focus.shotLabels[0]!.split('·')[0]!.trim() : '';
  const shotWord = shotRef || '当前选中的镜头';
  if (panel === 'pro' || panel === 'assets' || panel === 'continuity') {
    return [
      { id: 's1', label: '检查 ' + shotWord + ' 前后镜头连贯性', prompt: '请检查' + shotWord + '与它前后镜头的角色服装、发型、场景光线、道具位置和画幅比例是否连贯一致。如有穿帮，列出具体差异并给出只修改问题镜头的方案（未确认前先不要批量付费生成）。', autoSend: true },
      { id: 's2', label: shotRef ? shotRef + ' 缺首帧就先补首帧' : '给缺首帧的镜头补齐参考图', prompt: shotRef ? '请检查' + shotWord + '是否已有首帧或参考素材。如果缺首帧，请先根据该镜头已绑定的角色和场景定稿资产补齐首帧（复用已有资产，不要重画已定稿角色），不要直接改成文生视频。' : '请找出还没有首帧的分镜，按优先级复用已定稿的角色与场景资产补齐首帧，给我先过目确认方案。', autoSend: true },
      { id: 's3', label: '给 ' + shotWord + ' 出 2 个候选方案', prompt: '请针对' + shotWord + '，在不改变已定稿角色外观与服装的前提下，给出 2 个运镜或画面构图改进方案（先列出方案与预计费用，确认后再生成视频）。', autoSend: false },
    ];
  }
  if (panel === 'cut') {
    return [
      { id: 'c1', label: '按剧本顺序检查并自动粗剪', prompt: '请读取当前项目分镜与已采纳/已生成的视频素材，按剧本顺序整理一版粗剪（保留已有剪辑版本，先告诉我准备怎么排、时长多少，再执行）。', autoSend: true },
      { id: 'c2', label: '把所有对白音量统一并补齐字幕', prompt: '请帮我检查粗剪里的对白音量一致性（可用本地 ffmpeg 做响度归一），并按剧本台词生成/对齐字幕。先说明会动哪些片段。', autoSend: true },
      { id: 'c3', label: mode === 'pro' ? '把选中镜头替换为最新定稿版本' : '用最优质的新候选替换旧镜头', prompt: '请检查时间线里引用的镜头是否有更新且已采纳的新版本；如果有，列出哪些片段适合替换为最新版（先预演差异，不直接覆盖原版本）。', autoSend: false },
    ];
  }
  if (panel === 'script') {
    const q = focus.scriptQuote;
    return [
      ...(q ? [
        { id: 'q1', label: 'AI 改写这段台词（更自然）', prompt: '请把下面这段选中的剧本台词改得更自然口语化、更符合人物性格，保持剧情含义不变，并给我修改前后的对照：\n\n「' + q.slice(0, 600) + '」', autoSend: false },
        { id: 'q2', label: '把这段选文拆成镜头', prompt: '请把下面选中的剧本片段拆成具体分镜（景别、画面、台词、时长、运镜），先给我看分镜草稿不要直接覆盖正式分镜：\n\n「' + q.slice(0, 600) + '」', autoSend: false },
      ] : []),
      { id: 'sc1', label: '检查本集人物与台词一致性', prompt: '请通读当前剧集的最新剧本，检查人物称呼、性格口吻、前后剧情逻辑和场景切换是否一致，列出需要修改的具体段落。', autoSend: true },
      { id: 'sc2', label: '把当前这集拆成专业分镜', prompt: '请把当前最新保存的本集剧本拆成专业分镜并写入分镜表（先保存最新草稿再拆镜，如果当前有未保存修改请先提醒我）。', autoSend: true },
    ];
  }
  if (panel === 'books') {
    return [
      { id: 'b1', label: '提炼当前章节的名场面与角色', prompt: focus.chapterNos && focus.chapterNos.length > 0 ? '请读取原著《' + (focus.bookTitle || '') + '》第 ' + focus.chapterNos.join('、') + ' 章，提炼本章的核心冲突、名场面画面、出场角色台词与情绪基调，给出改编成 1 集短剧的建议结构。' : '请挑当前原著里冲突最强、最适合影视化的一章（先读目录和开头几章判断），提炼名场面并给出第 1 集改编建议。', autoSend: true },
      { id: 'b2', label: '挖掘角色并推荐音色方案', prompt: '请调用 analyze_book_characters 挖掘本书的主要角色（结合代表台词与人物性格），给出男女主及关键配角的声线建议；同时看看项目里已有哪些音色素材可以匹配。', autoSend: true },
    ];
  }
  if (panel === 'brief') {
    return [
      { id: 'bf1', label: '只问我关键缺失选项', prompt: '请读取当前项目创作定位（get_project_brief），只针对会真正影响成片方向的 2~4 个关键缺项用 ask_user_question 生成可点选的选项提问卡问我，能合理推断的先直接补齐，不要让我填一大堆表单。', autoSend: true },
      { id: 'bf2', label: '按当前定位直接开拍第 1 集', prompt: '请根据已保存的项目创作定位直接制定第 1 集/第 1 支片子的完整执行方案：故事大纲、所需角色/场景定稿资产清单、分镜规划、推荐模型和预计总费用，确认后整批执行。', autoSend: true },
    ];
  }
  return [
    { id: 'd1', label: '三步内帮我开启这次创作', prompt: '我想创作一部作品。请先看看当前项目定位和已有资料（get_project_brief、list_books、list_shots），用最少的步骤帮我启动：只问最多 2 个关键问题（用选项卡），其余你来定。', autoSend: true },
    { id: 'd2', label: '盘点项目进度与待办任务', prompt: '请全面盘点当前项目的进度：剧本/分镜/角色定稿/首帧/视频/粗剪各完成了多少，有哪些后台任务在跑或失败了，列出下一步最该做的 3 件事。', autoSend: true },
  ];
}
