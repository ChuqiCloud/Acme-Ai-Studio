import { useEffect, useMemo, useState, type ChangeEvent, type JSX } from 'react';
import { api, ApiError, request } from '../../lib/api';
import type { Asset, MediaObjectItem } from '../../lib/types';
import { MediaThumb } from '../MediaThumb';
import {
  DOSSIER_DEFAULT_EXPR_LABELS, DOSSIER_SLOT_DEFS,
  type CharacterDossierComposeResult, type DossierSlotDef,
} from '../../lib/dossierConfig';
import { composeDossierViaApi, dossierSlotsMeta } from '../../lib/dossierApi';

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export interface DossierSlotItem {
  refId: string;
  mediaObjectId: string | null;
  fileId: string | null;
  label: string;
}

interface ProfileForm {
  name: string;
  code: string;
  ageIdentity: string;
  temperament: string;
  bodyType: string;
  skinHair: string;
  keywords: string;
  outfitNotes: string;
  accessoryNotes: string;
  materialNotes: string;
  signature: string;
  styleTag: string;
}

const EMPTY_PROFILE: ProfileForm = {
  name: '', code: 'A-01', ageIdentity: '', temperament: '', bodyType: '', skinHair: '',
  keywords: '', outfitNotes: '', accessoryNotes: '', materialNotes: '', signature: '', styleTag: '',
};

function errText(error: unknown): string {
  if (error instanceof ApiError) return error.message || '请求失败';
  return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试';
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < buffer.length; i += step) binary += String.fromCharCode(...buffer.subarray(i, i + step));
  return btoa(binary);
}

function parseProfileFromDossier(d: Record<string, unknown> | undefined): Partial<ProfileForm> {
  if (!d || typeof d !== 'object') return {};
  const p = (d.profile && typeof d.profile === 'object' ? d.profile : {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof p[k] === 'string' ? p[k] as string : '');
  return {
    ...(s('name') ? { name: s('name') } : {}),
    ...(s('code') ? { code: s('code') } : {}),
    ...(s('ageIdentity') ? { ageIdentity: s('ageIdentity') } : {}),
    ...(s('temperament') ? { temperament: s('temperament') } : {}),
    ...(s('bodyType') ? { bodyType: s('bodyType') } : {}),
    ...(s('skinHair') ? { skinHair: s('skinHair') } : {}),
    ...(s('keywords') ? { keywords: s('keywords') } : {}),
    ...(s('outfitNotes') ? { outfitNotes: s('outfitNotes') } : {}),
    ...(s('accessoryNotes') ? { accessoryNotes: s('accessoryNotes') } : {}),
    ...(s('materialNotes') ? { materialNotes: s('materialNotes') } : {}),
    ...(s('signature') ? { signature: s('signature') } : {}),
    ...(s('styleTag') ? { styleTag: s('styleTag') } : {}),
  };
}

export function CharacterDossierPanel({ projectId, assets, onAssetsChanged, onOpenAssistant }: {
  projectId: string;
  assets: Asset[];
  onAssetsChanged?: () => Promise<void> | void;
  onOpenAssistant?: (prompt: string) => void;
}): JSX.Element {
  const [slotItems, setSlotItems] = useState<Record<string, DossierSlotItem | null>>({});
  const [manualInputs, setManualInputs] = useState<Record<string, string>>({});
  const [profile, setProfile] = useState<ProfileForm>(EMPTY_PROFILE);
  const [exprLabels, setExprLabels] = useState<string[]>([...DOSSIER_DEFAULT_EXPR_LABELS]);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [accentColor, setAccentColor] = useState('');
  const [bindMode, setBindMode] = useState<'none' | 'existing' | 'new'>('none');
  const [bindAssetId, setBindAssetId] = useState('');
  const [pickerSlot, setPickerSlot] = useState<string | null>(null);
  const [mediaObjects, setMediaObjects] = useState<MediaObjectItem[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [result, setResult] = useState<CharacterDossierComposeResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const characters = useMemo(() => assets.filter((a) => a.kind === 'character'), [assets]);

  useEffect(() => {
    let alive = true;
    dossierSlotsMeta(projectId).catch(() => undefined);
    api.mediaObjects(projectId)
      .then((res) => { if (alive) setMediaObjects(res.mediaObjects.filter((m) => m.kind === 'image')); })
      .catch(() => { /* picker shows empty state */ });
    return () => { alive = false; };
  }, [projectId]);

  useEffect(() => {
    let url: string | null = null;
    let alive = true;
    if (result?.fileId) {
      api.fileBlob(projectId, result.fileId)
        .then((blob) => {
          if (!alive) return;
          url = URL.createObjectURL(blob);
          setPreviewUrl(url);
        })
        .catch(() => { if (alive) setPreviewUrl(null); });
    } else {
      setPreviewUrl(null);
    }
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [projectId, result?.fileId]);

  function applyAssetPreset(asset: Asset): void {
    setBindMode('existing');
    setBindAssetId(asset.id);
    const revs = asset.revisions ?? [];
    const latest = revs[revs.length - 1];
    const dossier = (latest?.attributes as Record<string, unknown> | undefined)?.dossier as Record<string, unknown> | undefined;
    setProfile((prev) => ({ ...prev, name: asset.name, ...parseProfileFromDossier(dossier) }));
    if (dossier && typeof dossier.expressionLabels !== 'undefined' && Array.isArray(dossier.expressionLabels)) {
      const arr = dossier.expressionLabels as unknown[];
      setExprLabels(Array.from({ length: 6 }, (_, i) => (typeof arr[i] === 'string' && arr[i] ? arr[i] as string : DOSSIER_DEFAULT_EXPR_LABELS[i] || '')));
    }
    const slotMedia = (dossier?.slotMedia && typeof dossier.slotMedia === 'object' ? dossier.slotMedia : {}) as Record<string, unknown>;
    const nextSlots: Record<string, DossierSlotItem | null> = {};
    for (const def of DOSSIER_SLOT_DEFS) {
      const mid = typeof slotMedia[def.key] === 'string' ? slotMedia[def.key] as string : '';
      if (mid) {
        const found = mediaObjects.find((m) => m.id === mid);
        nextSlots[def.key] = { refId: mid, mediaObjectId: mid, fileId: found?.fileId ?? null, label: def.label };
        setManualInputs((prev) => ({ ...prev, [def.key]: mid }));
      }
    }
    if (Object.keys(nextSlots).length > 0) setSlotItems((prev) => ({ ...prev, ...nextSlots }));
    const media = (latest?.media ?? []).filter((m) => Boolean((m.media as { kind?: string } | null)?.kind === 'image'));
    if (!nextSlots.hero && media[0]) {
      const m0 = media[0];
      const mid = m0.mediaObjectId;
      nextSlots.hero = { refId: mid, mediaObjectId: mid, fileId: (m0.media as { fileId?: string | null } | null)?.fileId ?? null, label: '资产参考图' };
      setSlotItems((prev) => ({ ...prev, ...nextSlots }));
      setManualInputs((prev) => ({ ...prev, hero: mid }));
    }
    setNotice('已载入角色资产「' + asset.name + '」的最新档案与参考图（如有）');
  }

  async function refreshMediaObjects(): Promise<void> {
    setMediaLoading(true);
    try {
      const res = await api.mediaObjects(projectId);
      setMediaObjects(res.mediaObjects.filter((m) => m.kind === 'image'));
    } catch (e) {
      setError(errText(e));
    } finally {
      setMediaLoading(false);
    }
  }

  async function togglePicker(slotKey: string): Promise<void> {
    if (pickerSlot === slotKey) { setPickerSlot(null); return; }
    setPickerSlot(slotKey);
    await refreshMediaObjects();
  }

  function putSlot(slotKey: string, item: DossierSlotItem | null): void {
    setSlotItems((prev) => ({ ...prev, [slotKey]: item }));
    setManualInputs((prev) => ({ ...prev, [slotKey]: item?.refId ?? '' }));
    setError(null);
  }

  function applyManualRef(slotKey: string): void {
    const raw = (manualInputs[slotKey] || '').trim();
    if (!raw) { setSlotItems((prev) => ({ ...prev, [slotKey]: null })); return; }
    const found = mediaObjects.find((m) => m.id === raw || m.fileId === raw);
    putSlot(slotKey, { refId: raw, mediaObjectId: found?.id ?? null, fileId: found?.fileId ?? null, label: found?.name || DOSSIER_SLOT_DEFS.find((d) => d.key === slotKey)?.label || slotKey });
    setNotice('已填入槽位引用（排版时会校验属于当前项目的图片）');
  }

  async function handleSlotUpload(slotKey: string, event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    if (!file.type.startsWith('image/')) { setError('仅支持图片文件：' + file.name); return; }
    if (file.size > MAX_UPLOAD_BYTES) { setError('单张图片不能超过 4MB：' + file.name); return; }
    setUploading(true);
    try {
      const contentBase64 = await fileToBase64(file);
      const saved = await api.uploadFile(projectId, { name: file.name || 'slot.png', contentType: file.type || 'image/png', contentBase64, mediaKind: 'original' });
      const media = await request<{ id: string }>('/v1/projects/' + projectId + '/media-objects', {
        method: 'POST', body: { fileId: saved.id, kind: 'image', mediaKind: 'original' },
      });
      putSlot(slotKey, { refId: media.id, mediaObjectId: media.id, fileId: saved.id, label: file.name });
      setMediaObjects((prev) => [{ id: media.id, projectId, fileId: saved.id, mediaKind: 'original', kind: 'image', contentType: file.type, byteSize: file.size, checksum: '', width: null, height: null, durationMs: null, frameRate: null, createdAt: new Date().toISOString(), name: file.name }, ...prev]);
      setNotice('已上传「' + file.name + '」并放入槽位「' + (DOSSIER_SLOT_DEFS.find((d) => d.key === slotKey)?.label || slotKey) + '」');
    } catch (e) {
      setError(errText(e));
    } finally {
      setUploading(false);
    }
  }

  async function handleCompose(): Promise<void> {
    setError(null);
    setNotice(null);
    const slotsPayload: Record<string, string> = {};
    for (const def of DOSSIER_SLOT_DEFS) {
      const item = slotItems[def.key];
      const ref = item?.refId || (manualInputs[def.key] || '').trim();
      if (ref) slotsPayload[def.key] = ref;
    }
    if (!slotsPayload.hero) { setError('请先为「主肖像（必填）」槽位选择或上传一张图片'); return; }
    setBusy(true);
    setBusyLabel('本地 ffmpeg 排版合成中…');
    try {
      const res = await composeDossierViaApi(projectId, {
        theme,
        ...(accentColor.trim() ? { accentColor: accentColor.trim() } : {}),
        slots: slotsPayload,
        profile: { ...profile, keywords: profile.keywords, outfitNotes: profile.outfitNotes, accessoryNotes: profile.accessoryNotes },
        expressionLabels: exprLabels,
        ...(bindMode === 'existing' && bindAssetId ? { assetId: bindAssetId } : {}),
        ...(bindMode === 'new' ? { createAsset: true } : {}),
      });
      setResult(res);
      setNotice(res.message);
      if (bindMode !== 'none' && onAssetsChanged) {
        try { await onAssetsChanged(); } catch { /* best-effort */ }
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  const filledCount = DOSSIER_SLOT_DEFS.filter((d) => Boolean(slotItems[d.key]?.refId || (manualInputs[d.key] || '').trim())).length;

  const groups: Array<{ group: DossierSlotDef['group']; title: string; sub: string }> = [
    { group: 'hero', title: '主视觉槽位（必填）', sub: '左侧高清立绘主图，也是圆盘细节的兜底来源' },
    { group: 'turnaround', title: '三视图槽位（正 / 侧 / 背）', sub: '正面留空时自动用主肖像展示；建议纯色干净底全身图' },
    { group: 'expression', title: '6 宫格表情槽位（可自定义标签）', sub: '胸像或面部特写；标签本地渲染，清晰无错别字' },
    { group: 'detail', title: '服装 / 配饰 / 材质槽位', sub: '每栏下方 3 个圆盘自动裁取该图不同局部细节' },
  ];

  return (
    <div className="imgw-dossier-wrap" data-testid="dossier-panel">
      <div className="imgw-billinghint" role="note">
        <b>纯本地排版 · 零模型额度 · 不生成假图</b>：本模式不调用任何图像模型，把你选好的子图与档案字段用服务端本地 ffmpeg 即时合成 2560×1440 高清中文 PNG。需要先让 AI 生成分槽子图时，点下方「让助手帮我生成分槽子图」。
      </div>
      {onOpenAssistant ? (
        <div className="imgw-dossier-assist">
          <button
            type="button"
            className="imgw-btn"
            onClick={() => onOpenAssistant('请帮我制作「' + (profile.name || '这个角色') + '」的人物设定档案：请先读 builtin.character-dossier 规范，按项目画风给我精简档/标准档方案，确认后分槽生成干净底无文字的立绘、三视图与6张表情（表情传主肖像 referenceMediaIds 锁脸，付费生图照常出确认卡），拿到 mediaObjectId 后用 compose_character_dossier 本地合成档案海报并绑定到角色资产。')}
          >让助手帮我生成分槽子图并排版</button>
          <span className="imgw-hint">助手会按规范分槽出图（付费生图有确认卡），合成海报本身永远免费。</span>
        </div>
      ) : null}

      {error ? <div className="imgw-inline-error" role="alert" data-testid="dossier-error">{error}</div> : null}
      {notice ? <div className="imgw-billinghint" role="status" style={{ marginTop: 8 }} data-testid="dossier-notice">{notice}</div> : null}

      <div className="imgw-dossier-grid">
        <section className="imgw-subblock" aria-label="角色档案与槽位">
          <div className="imgw-subhead">
            <b>档案字段与绑定资产</b>
            <span className="imgw-chip imgw-chip-neutral">已填槽位 {filledCount} / {DOSSIER_SLOT_DEFS.length}</span>
          </div>
          <div className="imgw-dossier-preset">
            <select value={bindAssetId} aria-label="选择角色资产预设" onChange={(e) => {
              const a = characters.find((c) => c.id === e.target.value);
              if (a) applyAssetPreset(a);
            }}>
              <option value="">从已有角色资产载入设定…</option>
              {characters.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>

          <div className="imgw-dossier-formgrid">
            <label className="imgw-field"><span>角色姓名（必填展示）</span><input data-testid="dossier-profile-name" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} placeholder="例如：林知夏" /></label>
            <label className="imgw-field"><span>档案编号</span><input value={profile.code} onChange={(e) => setProfile({ ...profile, code: e.target.value })} placeholder="A-01" /></label>
            <label className="imgw-field"><span>身份年龄</span><input value={profile.ageIdentity} onChange={(e) => setProfile({ ...profile, ageIdentity: e.target.value })} placeholder="21岁 · 见习星象师" /></label>
            <label className="imgw-field"><span>气质特征</span><input value={profile.temperament} onChange={(e) => setProfile({ ...profile, temperament: e.target.value })} placeholder="清冷克制、外冷内热" /></label>
            <label className="imgw-field"><span>身形比例</span><input value={profile.bodyType} onChange={(e) => setProfile({ ...profile, bodyType: e.target.value })} placeholder="168cm · 修长挺拔" /></label>
            <label className="imgw-field"><span>肤色发色</span><input value={profile.skinHair} onChange={(e) => setProfile({ ...profile, skinHair: e.target.value })} placeholder="冷白皮 · 深蓝黑长发" /></label>
            <label className="imgw-field imgw-dossier-span2"><span>视觉关键词（用逗号或 · 分隔）</span><input value={profile.keywords} onChange={(e) => setProfile({ ...profile, keywords: e.target.value })} placeholder="星轨银饰, 深蓝斗篷, 学院长靴" /></label>
            <label className="imgw-field imgw-dossier-span2"><span>核心服装</span><input value={profile.outfitNotes} onChange={(e) => setProfile({ ...profile, outfitNotes: e.target.value })} placeholder="深靛蓝金纹长斗篷、白色立领衬衫、银色腰封" /></label>
            <label className="imgw-field"><span>配饰说明</span><input value={profile.accessoryNotes} onChange={(e) => setProfile({ ...profile, accessoryNotes: e.target.value })} placeholder="星盘怀表、单边银耳坠" /></label>
            <label className="imgw-field"><span>材质说明</span><input value={profile.materialNotes} onChange={(e) => setProfile({ ...profile, materialNotes: e.target.value })} placeholder="暗纹羊毛呢、拉丝银扣" /></label>
            <label className="imgw-field imgw-dossier-span2"><span>一句话记忆点</span><input value={profile.signature} onChange={(e) => setProfile({ ...profile, signature: e.target.value })} placeholder="左肩星轨刺绣披风与随身携带的黄铜星盘" /></label>
            <label className="imgw-field imgw-dossier-span2"><span>画风标签（右上角展示）</span><input value={profile.styleTag} onChange={(e) => setProfile({ ...profile, styleTag: e.target.value })} placeholder="项目画风：电影感写实厚涂" /></label>
          </div>

          <div className="imgw-subhead" style={{ marginTop: 12 }}><b>版式与主题</b></div>
          <div className="imgw-dossier-formgrid">
            <label className="imgw-field"><span>配色主题</span>
              <select data-testid="dossier-theme" value={theme} onChange={(e) => setTheme(e.target.value === 'dark' ? 'dark' : 'light')}>
                <option value="light">浅色杂志档案风（默认）</option>
                <option value="dark">深色设定集档案风</option>
              </select>
            </label>
            <label className="imgw-field"><span>强调色（可选 #RRGGBB）</span><input value={accentColor} onChange={(e) => setAccentColor(e.target.value)} placeholder={theme === 'dark' ? '#60A5FA' : '#2B5CE6'} /></label>
          </div>

          <div className="imgw-subhead" style={{ marginTop: 12 }}><b>绑定为角色资产参考版本（可选）</b></div>
          <div className="imgw-radios">
            <label><input type="radio" name="dossier-bind" checked={bindMode === 'none'} onChange={() => setBindMode('none')} /> 只保存到媒体库</label>
            <label><input type="radio" name="dossier-bind" data-testid="dossier-bind-existing" checked={bindMode === 'existing'} onChange={() => { setBindMode('existing'); if (!bindAssetId && characters[0]) setBindAssetId(characters[0].id); }} /> 追加到已有角色</label>
            <label><input type="radio" name="dossier-bind" checked={bindMode === 'new'} onChange={() => setBindMode('new')} /> 新建角色资产</label>
          </div>
          {bindMode === 'existing' ? (
            characters.length > 0 ? (
              <select value={bindAssetId} aria-label="选择要绑定的角色资产" onChange={(e) => setBindAssetId(e.target.value)}>
                {characters.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            ) : <p className="imgw-hint">当前项目还没有角色资产，可改选「新建角色资产」。</p>
          ) : null}
          <p className="imgw-hint">勾选绑定后，档案字段会写入 attributes.dossier，并与主肖像/三视图等最多 7 张<strong>独立参考子图</strong>写进同一个角色资产修订（后续批量提示词与穿帮检测自动引用档案要点）。</p>
        </section>

        <section className="imgw-subblock" aria-label="分槽选图">
          {groups.map((grp) => (
            <div key={grp.group} className="imgw-dossier-slotgroup">
              <div className="imgw-subhead"><b>{grp.title}</b><span className="imgw-hint">{grp.sub}</span></div>
              <div className="imgw-dossier-slotgrid">
                {DOSSIER_SLOT_DEFS.filter((d) => d.group === grp.group).map((def) => {
                  const item = slotItems[def.key];
                  const isOpen = pickerSlot === def.key;
                  return (
                    <div className={'imgw-dossier-slot' + (item ? ' is-filled' : '')} key={def.key} data-testid={'dossier-slot-' + def.key}>
                      <div className="imgw-dossier-slot-head">
                        <b>{def.label}{def.required ? ' *' : ''}</b>
                        <span className="imgw-hint">{def.enLabel}</span>
                      </div>
                      <div className="imgw-dossier-slot-thumb">
                        {item?.fileId ? (
                          <MediaThumb projectId={projectId} fileId={item.fileId} alt={def.label} />
                        ) : item ? (
                          <span className="imgw-hint">已设 mediaObjectId<br />{item.refId.slice(0, 8)}…</span>
                        ) : (
                          <span className="imgw-hint">待选择子图</span>
                        )}
                      </div>
                      {grp.group === 'expression' ? (
                        <input
                          className="imgw-dossier-expr-input"
                          aria-label={def.label + ' 名称'}
                          value={exprLabels[Number(def.key.slice(4)) - 1] || ''}
                          maxLength={10}
                          onChange={(e) => {
                            const next = [...exprLabels];
                            next[Number(def.key.slice(4)) - 1] = e.target.value;
                            setExprLabels(next);
                          }}
                        />
                      ) : null}
                      <input
                        className="imgw-dossier-ref-input"
                        aria-label={def.label + ' mediaObjectId 或 fileId'}
                        placeholder="粘贴 mediaObjectId / fileId"
                        value={manualInputs[def.key] ?? ''}
                        onChange={(e) => setManualInputs((prev) => ({ ...prev, [def.key]: e.target.value }))}
                        onBlur={() => { if ((manualInputs[def.key] || '').trim() !== (item?.refId || '')) applyManualRef(def.key); }}
                      />
                      <div className="imgw-dossier-slot-btns">
                        <button type="button" className="imgw-mini" onClick={() => void togglePicker(def.key)}>{isOpen ? '收起' : '媒体库选'}</button>
                        <label className="imgw-mini imgw-dossier-upload-label">
                          上传
                          <input type="file" accept="image/*" className="imgw-dossier-fileinput" disabled={uploading} onChange={(e) => void handleSlotUpload(def.key, e)} />
                        </label>
                        {item ? <button type="button" className="imgw-mini imgw-mini-danger" onClick={() => putSlot(def.key, null)}>清空</button> : null}
                      </div>
                      {isOpen ? (
                        <div className="imgw-dossier-minipicker">
                          {mediaLoading ? <p className="imgw-hint">读取媒体库…</p> : mediaObjects.length === 0 ? <p className="imgw-hint">项目媒体库暂无图片</p> : (
                            <div className="imgw-pickgrid">
                              {mediaObjects.slice(0, 60).map((m) => (
                                <button
                                  type="button"
                                  className="imgw-pickcard"
                                  key={m.id}
                                  style={{ textAlign: 'left', cursor: 'pointer' }}
                                  data-testid={'dossier-pick-' + def.key + '-' + m.id}
                                  onClick={() => { putSlot(def.key, { refId: m.id, mediaObjectId: m.id, fileId: m.fileId, label: m.name || def.label }); setPickerSlot(null); }}
                                >
                                  <div className="imgw-pickthumb"><MediaThumb projectId={projectId} fileId={m.fileId} alt={m.name || def.label} /></div>
                                  <b>{(m.name || m.id.slice(0, 6)).slice(0, 14)}</b>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </section>
      </div>

      <div className="imgw-dossier-submitbar">
        <button type="button" className="imgw-btn imgw-btn-primary imgw-generate" data-testid="dossier-compose-btn" disabled={busy || uploading} onClick={() => void handleCompose()}>
          {busy ? busyLabel : '本地免费排版生成档案图（2560×1440 · 零额度）'}
        </button>
        <p className="imgw-hint">点击后立即在本机/服务器用 ffmpeg 合成；不会提交任何图像模型任务，也不会产生模型费用。</p>
      </div>

      <section className="imgw-subblock" data-testid="dossier-result-section" aria-label="人物设定档案排版结果" style={{ marginTop: 14 }}>
        <div className="imgw-subhead"><b>档案图预览</b>{result ? <span className="imgw-chip imgw-chip-ok">已生成 {result.width}×{result.height}</span> : null}</div>
        {result && previewUrl ? (
          <div className="imgw-dossier-previewbox">
            <img src={previewUrl} alt={result.characterName + ' 人物设定档案'} data-testid="dossier-result-img" />
            <div className="imgw-dossier-previewmeta">
              <span>角色：{result.characterName} · 尺寸 {result.width}×{result.height} · {(result.byteSize / 1024).toFixed(0)} KB</span>
              {result.assetRevisionId ? <span className="imgw-chip imgw-chip-ok">已写入角色资产修订 v{result.revisionNo ?? ''}</span> : null}
              <div className="imgw-dossier-previewmeta-btns">
                <a className="imgw-btn" href={previewUrl} download={'人物设定档案-' + result.characterName + '.png'}>下载高清 PNG</a>
              </div>
            </div>
          </div>
        ) : (
          <p className="imgw-empty">还没有排版结果。选好主肖像（可再从媒体库挑其他槽位）后点击上方蓝色按钮，几秒内即可在这里看到高清档案图。</p>
        )}
      </section>
    </div>
  );
}
