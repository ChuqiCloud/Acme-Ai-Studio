import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { ModelProfilePanel } from './ModelProfilePanel';
import { ModelContextEditor } from './ModelContextEditor';
import { ChannelEditForm } from './ChannelEditForm';
import { BrandLogo, brandFromChannel, brandFromModelId, type BrandKey } from './BrandLogo';
import { shortTime } from '../lib/format';
import {
  CAPABILITY_STATUS_LABEL, caseCounts, comboStatusLabel, contractSummary,
  mergeModelRateItems, protocolLabel, yuanToMinor,
} from '../lib/catalog';
import {
  MODEL_PROVIDER_PRESETS, buildAuxiliaryBlueprints, buildCapabilityBlueprint, channelNameForPreset,
  CHANNEL_TYPE_OPTIONS, classifyPulledModels, getModelPreset, isTextModelName, isVideoModelName, resolveBackendChannelProtocol,
  type ModelProviderPreset, type StudioFamily,
} from '../lib/modelSetup';
import type {
  Capability, CapabilityStatus, Channel, ContractComboStatus, ContractMatrixRow, ContractRun,
} from '../lib/types';

function presetBrandOf(p: ModelProviderPreset): BrandKey {
  if (p.id === 'ark') return 'ark';
  return brandFromChannel(p.label, p.baseUrl, null);
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return error.detailCode === null ? error.message : error.message + '（' + error.detailCode + '）';
  }
  return error instanceof Error ? error.message : '请求失败，请稍后重试';
}

function defaultPriceFor(modelId: string, operation: string): { unit: 'token' | 'image' | 'second' | 'request'; yuan: string } {
  if (operation.startsWith('image.')) return { unit: 'image', yuan: /seedream/i.test(modelId) ? '0.20' : '0.20' };
  if (operation.startsWith('video.')) return { unit: 'second', yuan: /seedance/i.test(modelId) ? '0.50' : '0.50' };
  return { unit: 'token', yuan: '0.01' };
}

export function CapabilityCatalog(): JSX.Element {
  const queryClient = useQueryClient();
  const channels = useQuery({ queryKey: ['admin-channels'], queryFn: api.channels });
  const capabilities = useQuery({ queryKey: ['admin-capabilities'], queryFn: async () => api.capabilities() });
  const [showAdvanced, setShowAdvanced] = useState(false);
  const matrixEnabled = useQuery({
    queryKey: ['contract-matrix'],
    queryFn: async () => api.contractMatrix(),
    enabled: showAdvanced,
  });
  const definitions = useQuery({ queryKey: ['contract-definitions'], queryFn: api.contractDefinitions, enabled: showAdvanced });
  const runs = useQuery({ queryKey: ['contract-runs'], queryFn: async () => api.contractRuns({ limit: 50 }), enabled: showAdvanced });
  const classifications = useQuery({ queryKey: ['route-classifications'], queryFn: async () => api.listRouteClassifications() });

  const [tab, setTab] = useState<'models' | 'providers'>('models');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  // ---- Wizard state (three steps in one clean card) ----
  const [wizardSource, setWizardSource] = useState<'preset' | 'existing'>('preset');
  const [presetId, setPresetId] = useState<string>('ark');
  const [wizExistingChannelId, setWizExistingChannelId] = useState<string>('');
  const [wizBaseUrl, setWizBaseUrl] = useState<string>(getModelPreset('ark').baseUrl);
  const [wizKey, setWizKey] = useState('');
  const [wizShowKey, setWizShowKey] = useState(false);
  const [wizVideoProto, setWizVideoProto] = useState<'auto' | 'ark_video' | 'xai_video'>('auto');
  const [wizChannelType, setWizChannelType] = useState<string>('auto'); // manual channel protocol override: 'auto' or protocol string
  const [selectedModels, setSelectedModels] = useState<string[]>(['doubao-seedream-4-5-251128']);
  const [manualModel, setManualModel] = useState('');
  const [pulled, setPulled] = useState<Array<{ id: string; family: string }> | null>(null);
  const [wizPriceOverride, setWizPriceOverride] = useState('');
  const [modelKindOverrides, setModelKindOverrides] = useState<Record<string, StudioFamily>>({});
  const familyOf = (id: string): StudioFamily => modelKindOverrides[id] ?? (isVideoModelName(id) ? 'video' : isTextModelName(id) ? 'text' : 'image');
  const [autoSetBrainForText, setAutoSetBrainForText] = useState(true);
  const [brainPickerOpen, setBrainPickerOpen] = useState(false);
  const [brainContextOpen, setBrainContextOpen] = useState(false);
  const [contextEditorFor, setContextEditorFor] = useState<string | null>(null); // key = group.modelId + '::' + channelId
  const [channelEditorFor, setChannelEditorFor] = useState<string | null>(null);
  const [brainAutoCompact, setBrainAutoCompact] = useState(true);
  const [brainCompactPct, setBrainCompactPct] = useState('80');
  const [brainContextWindow, setBrainContextWindow] = useState('0');


  const [brainChannelId, setBrainChannelId] = useState('');
  const [brainModelId, setBrainModelId] = useState('');
  const [wizSkipPrice, setWizSkipPrice] = useState(true);

  // ---- Per-channel key editor state ----
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [priceEditor, setPriceEditor] = useState<{ channelId: string; modelId: string; operation: string } | null>(null);
  const [priceDraft, setPriceDraft] = useState('0.20');

  const channelList: Channel[] = channels.data?.channels ?? [];
  const capList: Capability[] = capabilities.data?.capabilities ?? [];
  const rows: ContractMatrixRow[] = matrixEnabled.data?.rows ?? [];
  const runList: ContractRun[] = runs.data?.runs ?? [];
  const preset: ModelProviderPreset = getModelPreset(presetId);
  const planningConfigs = useQuery({ queryKey: ['admin-agent-planning-config'], queryFn: async () => api.planningConversationConfig() });
  useEffect(() => {
    const lim = planningConfigs.data?.config.limits;
    if (!lim) return;
    setBrainAutoCompact(lim.autoCompactEnabled !== false);
    setBrainCompactPct(String(Math.round((lim.autoCompactThreshold ?? 0.8) * 100)));
    setBrainContextWindow(String(lim.contextWindow ?? 0));
  }, [planningConfigs.data?.config.limits]);
  const brainCandidates = useQuery({ queryKey: ['admin-agent-model-options'], queryFn: async () => api.agentModelOptions(), enabled: brainPickerOpen });

  async function applyBrain(channelId: string, modelId: string): Promise<void> {
    if (!channelId || !modelId.trim()) { setError('请选择渠道并填写文本模型 ID'); return; }
    setBusy('brain');
    setError(null);
    try {
      await api.selectAgentModel({ channelId, modelId: modelId.trim() });
      await refreshAll();
      await queryClient.invalidateQueries({ queryKey: ['admin-agent-planning-config'] });
      setBrainPickerOpen(false);
      setNotice('已将「' + modelId.trim() + '」设为对话 Agent 的大脑模型，已自动配好 text.chat 能力、token 费率、路由分类与可用额度。现在去「对话」页即可直接对话！');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  const nextFamilyLabel = (f: StudioFamily): string => f === 'image' ? '图' : f === 'video' ? '视' : '文';
  const cycleFamily = (cur: StudioFamily): StudioFamily => cur === 'image' ? 'video' : cur === 'video' ? 'text' : 'image';
  void nextFamilyLabel; void cycleFamily;

  const activeWizChannel: Channel | undefined = useMemo(() => {
    if (wizardSource === 'existing') {
      const id = wizExistingChannelId || channelList.find((c) => c.protocol !== 'mock_vendor')?.id || channelList[0]?.id;
      return channelList.find((c) => c.id === id);
    }
    const cleanUrl = wizBaseUrl.trim().replace(/\/+$/, '');
    return channelList.find((c) => c.baseUrl.replace(/\/+$/, '') === cleanUrl);
  }, [wizardSource, wizExistingChannelId, channelList, wizBaseUrl]);

  const channelById = useMemo(() => new Map(channelList.map((c) => [c.id, c])), [channelList]);

  const groupedModels = useMemo(() => {
    const map = new Map<string, { modelId: string; channel: Channel | undefined; caps: Capability[]; operation: string }>();
    for (const c of capList) {
      const ch = channelById.get(c.channelId);
      const key = c.channelId + '::' + c.modelId;
      const cur = map.get(key) ?? { modelId: c.modelId, channel: ch, caps: [] as Capability[], operation: c.operation };
      cur.caps.push(c);
      map.set(key, cur);
    }
    const list = [...map.values()];
    const q = search.trim().toLowerCase();
    return q ? list.filter((item) => item.modelId.toLowerCase().includes(q) || (item.channel?.name ?? '').toLowerCase().includes(q)) : list;
  }, [capList, channelById, search]);

  const pulledGroups = useMemo(() => (pulled ? classifyPulledModels(pulled) : null), [pulled]);
  const wizardHasExistingKey = Boolean(activeWizChannel?.keyRef && activeWizChannel.keyStatus !== 'disabled');
  const effectiveWizChannelBase = wizardSource === 'existing' ? (activeWizChannel?.baseUrl ?? '') : wizBaseUrl;

  async function refreshAll(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['admin-channels'] }),
      queryClient.invalidateQueries({ queryKey: ['admin-capabilities'] }),
      queryClient.invalidateQueries({ queryKey: ['route-classifications'] }),
      queryClient.invalidateQueries({ queryKey: ['channels'] }),
      queryClient.invalidateQueries({ queryKey: ['planning'] }),
      ...(showAdvanced ? [
        queryClient.invalidateQueries({ queryKey: ['contract-matrix'] }),
        queryClient.invalidateQueries({ queryKey: ['contract-runs'] }),
      ] : []),
    ]);
  }

  function pickPreset(id: string): void {
    setPresetId(id);
    const p = getModelPreset(id);
    setWizBaseUrl(p.baseUrl);
    setPulled(null);
    setWizardSource('preset');
    const first = p.imageModels[0] ?? p.textModels[0] ?? p.videoModels[0] ?? '';
    setSelectedModels(first ? [first] : []);
  }

  async function changeExistingChannelProtocol(channelId: string, protocol: string): Promise<void> {
    if (!channelId || !protocol) return;
    setBusy('proto:' + channelId);
    setError(null);
    try {
      await api.patchChannel(channelId, { protocol });
      await refreshAll();
      setNotice('已将渠道接口类型修改为「' + protocolLabel(protocol) + '」，后续生成与轮询会立即使用新类型（已有模型能力若因协议不匹配无法调用，请按新类型重新添加模型用途）。');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  function toggleModelPick(id: string): void {
    setSelectedModels((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  }

  async function pullModels(forChannel?: Channel): Promise<void> {
    setBusy('pull');
    setError(null);
    setNotice(null);
    try {
      const body: { channelId?: string; baseUrl?: string; apiKey?: string } = {};
      if (forChannel) body.channelId = forChannel.id;
      else if (activeWizChannel && !wizKey.trim()) body.channelId = activeWizChannel.id;
      else {
        body.baseUrl = (activeWizChannel?.baseUrl ?? effectiveWizChannelBase).trim();
        if (wizKey.trim()) body.apiKey = wizKey.trim();
      }
      const res = await api.discoverChannelModels(body);
      if (forChannel) {
        setWizBaseUrl(forChannel.baseUrl);
        setWizExistingChannelId(forChannel.id);
        setWizardSource('existing');
      }
      setPulled(res.models);
      const groups = classifyPulledModels(res.models);
      const suggested = [...groups.image, ...groups.text, ...groups.video];
      setSelectedModels(suggested.slice(0, 8));
      setNotice('成功连接平台，拉到 ' + res.models.length + ' 个模型（图像 ' + res.imageCount + ' · 视频 ' + res.videoCount + ' · 其他/文本 ' + Math.max(0, res.models.length - res.imageCount - res.videoCount) + '）。默认已帮你勾选前 8 个可用模型，可在第 3 步调整。');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveChannelKey(ch: Channel): Promise<void> {
    const secret = (keyDrafts[ch.id] ?? '').trim();
    if (secret.length < 8) { setError('API Key 至少需要 8 个字符'); return; }
    setBusy('key:' + ch.id);
    setError(null);
    try {
      if (ch.keyRef) await api.rotateChannelKey(ch.id, { secret, note: '在模型配置页更新' });
      else await api.setChannelKey(ch.id, { secret });
      setKeyDrafts((prev) => ({ ...prev, [ch.id]: '' }));
      setNotice('渠道「' + ch.name + '」的 API Key 已加密保存（只显示尾号，明文不会回传）。');
      await refreshAll();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function addSelectedModels(): Promise<void> {
    const picks = selectedModels.map((m) => m.trim()).filter(Boolean);
    if (picks.length === 0) { setError('请至少勾选一个模型，或在下方输入模型 ID 添加'); return; }

    // Resolve target channel parameters
    const targetChannel = wizardSource === 'existing' ? activeWizChannel : undefined;
    const baseUrl = (targetChannel ? targetChannel.baseUrl : wizBaseUrl).trim();
    if (!baseUrl) { setError('请填写平台的接口地址（Base URL）'); return; }
    const keyToUse = wizKey.trim();
    const normUrl = (u: string) => u.trim().replace(/\/+$/, '');
    const donorChannel = (targetChannel?.keyRef ? targetChannel : undefined)
      ?? (wizardSource === 'existing' ? undefined : channelList.find((c) => normUrl(c.baseUrl) === normUrl(baseUrl) && c.keyRef));
    if (!targetChannel && keyToUse.length < 8 && !donorChannel?.keyRef) {
      setError('首次添加该平台模型需要填写有效的 API Key（至少 8 位）'); return;
    }

    // Separate video, image and text models because they use different backend protocols/capabilities
    const imagePicks = picks.filter((m) => familyOf(m) === 'image');
    const videoPicks = picks.filter((m) => familyOf(m) === 'video');
    const textPicks = picks.filter((m) => familyOf(m) === 'text');

    const vProtoOverride = wizVideoProto === 'auto' ? undefined : wizVideoProto;
    const manualProto = wizChannelType !== 'auto' ? wizChannelType : undefined;
    const imageProto = manualProto === 'mock_vendor' ? 'mock_vendor' : (manualProto === 'openai_compatible' || manualProto === 'deepseek' ? manualProto : (presetId === 'mock' ? 'mock_vendor' : 'openai_compatible'));
    const videoProto = manualProto === 'xai_video' || manualProto === 'ark_video' || manualProto === 'mock_vendor'
      ? manualProto
      : (presetId === 'mock' ? 'mock_vendor' : resolveBackendChannelProtocol(presetId, 'video', baseUrl, vProtoOverride));
    const textProto = manualProto === 'mock_vendor' ? 'mock_vendor' : (manualProto && manualProto !== 'xai_video' && manualProto !== 'ark_video' ? manualProto : (presetId === 'mock' ? 'mock_vendor' : 'openai_compatible'));

    setBusy('add');
    setError(null);
    setNotice(null);
    const addedOk: string[] = [];
    const failedItems: string[] = [];
    const textConfiguredChannels: string[] = [];
    let firstTextModel = '';

    try {
      const existProto = targetChannel?.protocol;
      const batches: Array<{ family: StudioFamily; proto: string; models: string[] }> = [];
      if (imagePicks.length) batches.push({ family: 'image', proto: existProto === 'openai_compatible' || existProto === 'deepseek' || existProto === 'mock_vendor' ? existProto : imageProto, models: imagePicks });
      if (videoPicks.length) batches.push({ family: 'video', proto: existProto === 'xai_video' || existProto === 'ark_video' || existProto === 'mock_vendor' ? existProto : videoProto, models: videoPicks });
      if (textPicks.length) batches.push({ family: 'text', proto: existProto && existProto !== 'xai_video' && existProto !== 'ark_video' ? existProto : textProto, models: textPicks });

      const existingClassified = new Set((classifications.data?.classifications ?? []).map((c) => c.channelId + '::' + c.routeId));

      for (const batch of batches) {
        // Find or create channel matching this protocol + baseUrl (reuses user's existing channel when compatible)
        let ch: Channel | undefined = targetChannel && targetChannel.protocol === batch.proto && normUrl(targetChannel.baseUrl) === normUrl(baseUrl)
          ? targetChannel
          : channelList.find((c) => c.protocol === batch.proto && normUrl(c.baseUrl) === normUrl(baseUrl) && c.status === 'active');
        const reusableDonor = (targetChannel?.keyRef ? targetChannel : undefined)
          ?? channelList.find((c) => normUrl(c.baseUrl) === normUrl(baseUrl) && Boolean(c.keyRef) && c.id !== ch?.id);

        if (!ch) {
          const suffix = batch.family === 'image' ? ' · 图像' : batch.family === 'video' ? ' · 视频' : ' · 文本';
          let baseName = presetId === 'custom' ? channelNameForPreset(presetId, baseUrl) : getModelPreset(presetId).label.replace(/（.*?）/g, '');
          if (channelList.some((c) => c.protocol !== batch.proto && c.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, ''))) {
            baseName += suffix;
          }
          let name = baseName;
          let n = 2;
          while (channelList.some((c) => c.name === name)) { name = baseName + ' ' + n; n += 1; }
          ch = await api.createChannel({
            name,
            protocol: batch.proto,
            baseUrl,
            region: 'cn',
            concurrencyLimit: 4,
            rateLimitPerMinute: 60,
            ...(keyToUse ? { apiKey: keyToUse } : {}),
          });
          if (!keyToUse && reusableDonor) {
            await api.copyChannelKey(ch.id, reusableDonor.id);
          }
        } else if (keyToUse) {
          // Updating or supplying a new key on an existing channel
          if (ch.keyRef) await api.rotateChannelKey(ch.id, { secret: keyToUse, note: '添加模型时更新' });
          else await api.setChannelKey(ch.id, { secret: keyToUse });
        } else if (!ch.keyRef && reusableDonor) {
          await api.copyChannelKey(ch.id, reusableDonor.id);
        }

        const batchChannel: Channel = ch;
        for (const modelId of batch.models) {
          try {
            const bp = buildCapabilityBlueprint(modelId, baseUrl, new Date().toISOString(), familyOf(modelId));
            const existingCap = capList.find((c) => c.channelId === batchChannel.id && c.modelId === modelId && c.operation === bp.operation);
            if (!existingCap) {
              await api.createCapability(batchChannel.id, {
                modelId,
                modelVersion: bp.modelVersion,
                operation: bp.operation,
                region: 'cn',
                documentationUrl: bp.documentationUrl,
                status: 'enabled',
                lastVerifiedAt: bp.lastVerifiedAt,
                passedTests: bp.passedTests,
                limits: bp.limits,
              });
            } else if (existingCap.status !== 'enabled') {
              await api.patchCapability(existingCap.id, { status: 'enabled' });
            }
            const clsKey = batchChannel.id + '::' + bp.routeId;
            if (!existingClassified.has(clsKey)) {
              try {
                await api.createRouteClassification({ routeId: bp.routeId, channelId: batchChannel.id, region: 'cn' });
                existingClassified.add(clsKey);
              } catch (clsErr) {
                const code = clsErr instanceof ApiError ? clsErr.detailCode : null;
                if (clsErr instanceof ApiError && (clsErr.status === 409 || code === 'ROUTE_ALREADY_CLASSIFIED')) {
                  existingClassified.add(clsKey);
                } else throw clsErr;
              }
            }
            // Auxiliary capabilities (image.reference for character/scene refs, video.firstFrame for shot motion)
            for (const aux of buildAuxiliaryBlueprints(bp, baseUrl)) {
              const auxExists = capList.some((c) => c.channelId === batchChannel.id && c.modelId === modelId && c.operation === aux.operation)
                || addedOk.includes(modelId + '::' + aux.operation);
              if (!auxExists) {
                try {
                  await api.createCapability(batchChannel.id, {
                    modelId, modelVersion: aux.modelVersion, operation: aux.operation, region: 'cn',
                    documentationUrl: aux.documentationUrl, status: 'enabled', lastVerifiedAt: aux.lastVerifiedAt,
                    passedTests: aux.passedTests, limits: aux.limits,
                  });
                  addedOk.push(modelId + '::' + aux.operation);
                } catch { /* auxiliary capability is optional */ }
              }
              const auxKey = batchChannel.id + '::' + aux.routeId;
              if (!existingClassified.has(auxKey)) {
                try {
                  await api.createRouteClassification({ routeId: aux.routeId, channelId: batchChannel.id, region: 'cn' });
                  existingClassified.add(auxKey);
                } catch { /* already classified */ }
              }
            }

            // Optional reference pricing (non-blocking: statistics only)
            if (!wizSkipPrice || batch.family === 'text') {
              const unit = batch.family === 'image' ? 'image' : batch.family === 'text' ? 'token' : 'second';
              const dp = defaultPriceFor(modelId, bp.operation);
              const defaultYuan = batch.family === 'text' ? '0.01' : dp.yuan;
              const unitAmount = yuanToMinor(wizPriceOverride.trim() || defaultYuan) ?? (batch.family === 'text' ? 1 : 20);
              try {
                const rates = await api.channelRates(batchChannel.id);
                const latest = rates.versions[0];
                const merged = mergeModelRateItems(latest?.items ?? [], {
                  modelId, operation: bp.operation, unit, unitAmount, minimumCharge: 0,
                });
                await api.publishChannelRates(batchChannel.id, {
                  version: 'm-' + Date.now().toString(36).slice(-8),
                  currency: latest?.currency ?? 'CNY',
                  note: '模型配置自动写入参考价',
                  items: merged.map((i) => ({ operation: i.operation, unit: i.unit as 'token' | 'image' | 'second' | 'request' | 'minute', variant: i.variant, unitAmount: i.unitAmount, minimumCharge: i.minimumCharge, ...(i.spec ? { spec: i.spec } : {}) })),
                });
              } catch { /* pricing is optional, never block model usability */ }
            }
            addedOk.push(modelId);
            if (batch.family === 'text' && textConfiguredChannels.includes(batchChannel.id)) {
              // already recorded
            } else if (batch.family === 'text') {
              textConfiguredChannels.push(batchChannel.id);
              if (!firstTextModel) firstTextModel = modelId;
            }
          } catch (mErr) {
            failedItems.push(modelId + '：' + errorText(mErr));
          }
        }
      }

      if (firstTextModel && textConfiguredChannels.length > 0 && autoSetBrainForText) {
        // Set the first text model (or last picked text model) as the Chat Agent brain
        const targetModel = textPicks[textPicks.length - 1] || firstTextModel;
        const batchChId = textConfiguredChannels[0]!;
        try {
          await api.selectAgentModel({ channelId: batchChId, modelId: targetModel });
          addedOk.push('【已设为对话 Agent 大脑】');
        } catch (brainErr) {
          failedItems.push('设置对话大脑未完成：' + errorText(brainErr));
        }
      }

      await refreshAll();
      const cleanOk = addedOk.filter((x) => !x.includes('::'));
      if (failedItems.length > 0) {
        setNotice('已添加 ' + cleanOk.length + ' 个模型' + (addedOk.includes('【已设为对话 Agent 大脑】') ? '，并已设为对话 Agent 大脑' : '') + '；部分未完成：' + failedItems.slice(0, 3).join('；'));
      } else {
        setNotice('已添加并启用 ' + cleanOk.length + ' 个模型（' + cleanOk.slice(0, 6).join('、') + (cleanOk.length > 6 ? ' 等' : '') + '）' + (firstTextModel ? '，已同步设为对话 Agent 大脑，可直接去「对话」页使用！' : '，现在电脑工作台和手机远程都可以直接选用！'));
        setWizardOpen(false);
        setWizKey('');
        setTab('models');
      }
    } catch (caught) {
      setError(errorText(caught));
      await refreshAll();
    } finally {
      setBusy(null);
    }
  }

  async function saveBrainContextSettings(): Promise<void> {
    setBusy('brain-ctx'); setError(null);
    try {
      const cw = Number(brainContextWindow || '0');
      const pct = Number(brainCompactPct);
      if (!Number.isFinite(cw) || cw < 0 || (cw > 0 && cw < 1024)) { setError('上下文窗口请填 0（跟随模型元数据）或 ≥1024 的整数'); setBusy(null); return; }
      if (!Number.isFinite(pct) || pct < 10 || pct > 95) { setError('自动压缩阈值需在 10%~95% 之间'); setBusy(null); return; }
      await api.updatePlanningConfig({ contextWindow: cw, autoCompactEnabled: brainAutoCompact, autoCompactThreshold: pct / 100 });
      await queryClient.invalidateQueries({ queryKey: ['admin-agent-planning-config'] });
      await queryClient.invalidateQueries({ queryKey: ['planning'] });
      setNotice('对话大脑的全局上下文与智能压缩策略已保存。');
      setBrainContextOpen(false);
    } catch (caught) {
      setError(errorText(caught));
    } finally { setBusy(null); }
  }

  async function syncModelsDevMetadata(): Promise<void> {
    setBusy('md-sync'); setError(null);
    try {
      const res = await api.syncModelMetadata(false);
      setNotice(res.message);
    } catch (caught) {
      setError(errorText(caught));
    } finally { setBusy(null); }
  }

  async function toggleChannelStatus(ch: Channel): Promise<void> {
    setBusy('ch:' + ch.id);
    try {
      await api.patchChannel(ch.id, { status: ch.status === 'active' ? 'disabled' : 'active' });
      await refreshAll();
    } catch (caught) { setError(errorText(caught)); } finally { setBusy(null); }
  }

  async function toggleCapEnabled(cap: Capability): Promise<void> {
    setBusy('cap:' + cap.id);
    setError(null);
    try {
      const next: CapabilityStatus = cap.status === 'enabled' ? 'paused' : 'enabled';
      await api.patchCapability(cap.id, { status: next });
      await refreshAll();
    } catch (caught) { setError(errorText(caught)); } finally { setBusy(null); }
  }

  async function saveQuickPrice(): Promise<void> {
    if (!priceEditor) return;
    const minor = yuanToMinor(priceDraft);
    if (minor === null) { setError('请输入正确的金额（元，最多两位小数），如 0.20'); return; }
    setBusy('price');
    try {
      const rates = await api.channelRates(priceEditor.channelId);
      const latest = rates.versions[0];
      const unit = priceEditor.operation.startsWith('image.') ? 'image' : priceEditor.operation.startsWith('video.') ? 'second' : 'request';
      const merged = mergeModelRateItems(latest?.items ?? [], {
        modelId: priceEditor.modelId, operation: priceEditor.operation, unit, unitAmount: minor, minimumCharge: 0,
      });
      await api.publishChannelRates(priceEditor.channelId, {
        version: 'm-' + Date.now().toString(36).slice(-8),
        currency: latest?.currency ?? 'CNY',
        note: '模型配置页更新参考价',
        items: merged.map((i) => ({ operation: i.operation, unit: i.unit as 'token' | 'image' | 'second' | 'request' | 'minute', variant: i.variant, unitAmount: i.unitAmount, minimumCharge: i.minimumCharge, ...(i.spec ? { spec: i.spec } : {}) })),
      });
      setPriceEditor(null);
      setNotice('参考价格已更新（仅用于费用统计，不影响模型使用）');
    } catch (caught) { setError(errorText(caught)); } finally { setBusy(null); }
  }

  async function runContract(row: ContractMatrixRow, combo: ContractComboStatus): Promise<void> {
    const key = 'run:' + row.capabilityId + ':' + combo.combo;
    setBusy(key); setError(null);
    try {
      await api.runContract(row.channelId, { operation: row.operation, inputCombination: combo.combo, capabilityId: row.capabilityId });
      await refreshAll();
    } catch (caught) { setError(errorText(caught)); } finally { setBusy(null); }
  }

  const presetQuickModels = [...preset.imageModels, ...preset.textModels, ...preset.videoModels];

  return (
    <div className="modelhub screenplay" aria-label="模型配置">
      <header className="mh-hero">
        <div className="mh-heromain">
          <span className="mh-eyebrow">模型与密钥</span>
          <h1>模型配置</h1>
          <p>选好平台、粘贴 API Key、勾选模型，三步完成接入。加好后电脑工作台和手机远程都能直接用。</p>
        </div>
        <div className="mh-heroacts">
          <button type="button" className="flat" onClick={() => void refreshAll()}>刷新列表</button>
          <button
            type="button"
            className="solid mh-primary-btn"
            onClick={() => { setWizardOpen((v) => !v); setTab('models'); setError(null); }}
            aria-expanded={wizardOpen}
          >
            {wizardOpen ? '收起添加向导' : '+ 添加模型'}
          </button>
        </div>
      </header>

      <div className="mh-stats" aria-label="配置概览">
        <div className="mh-stat"><b>{groupedModels.length}</b><span>已接入模型</span></div>
        <div className="mh-stat"><b>{groupedModels.filter((g) => g.caps.some((c) => c.status === 'enabled')).length}</b><span>可用中</span></div>
        <div className="mh-stat"><b>{channelList.filter((c) => c.keyRef && c.keyStatus !== 'disabled').length}</b><span>已配密钥的平台</span></div>
        <div className="mh-stat mh-stat-tip">API Key 加密存储在电脑服务端，界面只显示尾号，不会明文回传。</div>
      </div>

      <section className="mh-card mh-brain-card" aria-label="对话 Agent 大脑模型">
        <div className="mh-brain-left">
          <BrandLogo brand={planningConfigs.data?.config.modelId ? brandFromModelId(planningConfigs.data.config.modelId) : 'acme'} size={46} rounded={13} />
          <div className="mh-brain-main">
          <span className="mh-eyebrow">对话 Chat 智能大脑</span>
          <h2>{planningConfigs.data?.config.modelId ? planningConfigs.data.config.modelId : '尚未配置对话文本模型'}</h2>
          <p className="muted">
            {planningConfigs.data?.config.modelId
              ? '驱动工作台「对话」框的智能 Agent（支持剧本/分镜/资产全流程操作与工具调用）。'
              : '还没有设置驱动「对话」框的文本模型（如 DeepSeek、豆包 Pro、Qwen、GLM、GPT-4o 等）。选择平台里已有的模型或添加文本模型即可启用。'}
          </p>
          </div>
        </div>
        <div className="mh-brain-actions">
          {planningConfigs.data?.config.modelId ? (
            <button type="button" className="flat" onClick={() => { setBrainPickerOpen((v) => !v); setTab('models'); }}>{brainPickerOpen ? '收起' : '更换对话大脑'}</button>
          ) : null}
          <button type="button" className="solid" onClick={() => { setBrainPickerOpen((v) => !v); setTab('models'); }}>{planningConfigs.data?.config.modelId ? '切换模型' : '一键配置对话模型'}</button>
          <button type="button" className="flat" onClick={() => setBrainContextOpen((v) => !v)} data-testid="brain-context-settings-btn">{brainContextOpen ? '收起压缩设置' : '上下文与智能压缩'}</button>
        </div>
      </section>

      {brainContextOpen ? (
        <section className="mh-card" aria-label="对话大脑上下文与智能压缩" data-testid="brain-context-panel">
          <div className="mh-cardhead">
            <h2>对话大脑上下文窗口与智能压缩</h2>
            <p className="muted">上下文窗口默认从 models.dev 公开元数据智能匹配；接近阈值时自动将较早跨轮历史压缩为结构化摘要（原始消息保留不删除）。模型还可在对话中主动调用 compact_context 工具做选择性压缩。</p>
          </div>
          <div className="mh-formrow" style={{ marginTop: 12 }}>
            <label className="mh-field">
              <span>全局上下文窗口 tokens（0 = 跟随模型元数据）</span>
              <input value={brainContextWindow} onChange={(e) => setBrainContextWindow(e.target.value.replace(/[^0-9]/g, ''))} data-testid="brain-context-window-input" inputMode="numeric" />
            </label>
            <label className="mh-field">
              <span>自动压缩阈值（%）</span>
              <input value={brainCompactPct} onChange={(e) => setBrainCompactPct(e.target.value.replace(/[^0-9]/g, ''))} data-testid="brain-compact-threshold-input" inputMode="numeric" />
            </label>
            <label className="mh-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40 }}>
              <input type="checkbox" checked={brainAutoCompact} onChange={(e) => setBrainAutoCompact(e.target.checked)} style={{ width: 'auto', minHeight: 0 }} data-testid="brain-auto-compact-toggle" />
              <span>启用跨轮历史自动智能压缩</span>
            </label>
          </div>
          <div className="mh-model-actions" style={{ marginTop: 12 }}>
            <button type="button" className="solid" disabled={busy !== null} onClick={() => void saveBrainContextSettings()} data-testid="brain-context-save">{busy === 'brain-ctx' ? '保存中…' : '保存大脑上下文设置'}</button>
            <button type="button" className="flat" disabled={busy !== null} onClick={() => void syncModelsDevMetadata()} data-testid="sync-models-dev-btn">{busy === 'md-sync' ? '正在同步 models.dev…' : '在线同步 models.dev 模型元数据'}</button>
          </div>
        </section>
      ) : null}

      {brainPickerOpen ? (
        <section className="mh-card" aria-label="选择对话模型">
          <div className="mh-cardhead"><h2>选择哪个模型来驱动对话 Agent</h2><p className="muted">选中后会自动补齐 text.chat 能力、token 参考价（默认仅计费统计用 0 元费率，也可填写真实价格）、路由分类与预算额度，立即生效。</p></div>
          {(brainCandidates.data?.candidates.length ?? 0) > 0 ? (
            <div className="mh-chips" style={{ marginTop: 10 }}>
              {brainCandidates.data!.candidates.slice(0, 40).map((c) => (
                <button
                  key={c.channelId + ':' + c.modelId}
                  type="button"
                  className={'mh-mchip' + (c.alreadyConfigured ? ' selected' : '')}
                  disabled={busy !== null || !c.hasKey}
                  onClick={() => void applyBrain(c.channelId, c.modelId)}
                >
                  <BrandLogo brand={brandFromModelId(c.modelId)} size={20} rounded={6} />
                  {c.channelName} / <b>{c.modelId}</b>{c.alreadyConfigured ? '（当前大脑）' : !c.hasKey ? '（缺 Key）' : ''}
                </button>
              ))}
            </div>
          ) : null}
          <div className="mh-formrow" style={{ marginTop: 14 }}>
            <label className="mh-field">
              <span>选择平台渠道</span>
              <select value={brainChannelId || activeWizChannel?.id || channelList.find((c) => c.keyRef && c.protocol !== 'mock_vendor')?.id || ''} onChange={(e) => setBrainChannelId(e.target.value)}>
                {channelList.map((c) => <option key={c.id} value={c.id} disabled={c.protocol === 'mock_vendor'}>{c.name}{c.keyRef ? '' : '（未配 Key）'}</option>)}
              </select>
            </label>
            <label className="mh-field grow">
              <span>输入文本模型 ID（如 deepseek-chat / doubao-seed-1-6 / qwen-plus / glm-4.5 / gpt-4o）</span>
              <div className="mh-keyinput">
                <input value={brainModelId} onChange={(e) => setBrainModelId(e.target.value)} placeholder="输入文本模型名或接入点 ID" />
                <button type="button" className="solid" disabled={busy !== null} onClick={() => {
                  const chId = brainChannelId || activeWizChannel?.id || channelList.find((c) => c.keyRef && c.protocol !== 'mock_vendor')?.id || '';
                  void applyBrain(chId, brainModelId);
                }}>设为对话大脑</button>
              </div>
            </label>
          </div>
        </section>
      ) : null}

      {notice ? <div className="notice mh-alert" role="status">{notice}<button type="button" className="link" onClick={() => setNotice(null)}>知道了</button></div> : null}
      {error ? <div className="error mh-alert" role="alert">{error}<button type="button" className="link" onClick={() => setError(null)}>关闭</button></div> : null}

      {wizardOpen ? (
        <section className="mh-card mh-wizard" aria-label="添加模型向导">
          <div className="mh-cardhead">
            <div>
              <h2>添加新模型</h2>
              <p className="muted">跟着下面 1 → 2 → 3 走完点一次「确认添加」即可，协议和参数会自动匹配好。</p>
            </div>
          </div>

          <div className="mh-step">
            <div className="mh-stephead"><span className="mh-stepnum">1</span><b>选择模型平台</b>
              <span className="mh-sourcetabs">
                <button type="button" className={wizardSource === 'preset' ? 'chip-btn on' : 'chip-btn'} onClick={() => setWizardSource('preset')}>新平台</button>
                <button type="button" className={wizardSource === 'existing' ? 'chip-btn on' : 'chip-btn'} disabled={channelList.length === 0} onClick={() => setWizardSource('existing')}>用已添加的平台（{channelList.length}）</button>
              </span>
            </div>
            {wizardSource === 'preset' ? (
              <>
                <div className="mh-preset-grid" role="radiogroup" aria-label="选择平台">
                  {MODEL_PROVIDER_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={'mh-preset-card' + (presetId === p.id ? ' selected' : '')}
                      aria-pressed={presetId === p.id}
                      onClick={() => pickPreset(p.id)}
                    >
                      <span className="mh-preset-head">
                        <BrandLogo brand={presetBrandOf(p)} size={34} rounded={9} />
                        <b>{p.label}</b>
                      </span>
                      <small>{p.hint}</small>
                    </button>
                  ))}
                </div>
                <div className="mh-formrow">
                  <label className="mh-field grow">
                    <span>接口地址（Base URL）{preset.consoleUrl ? <a href={preset.consoleUrl} target="_blank" rel="noreferrer" className="mh-inline-link">去官方拿 API Key →</a> : null}</span>
                    <input value={wizBaseUrl} onChange={(e) => setWizBaseUrl(e.target.value)} placeholder="https://..." spellCheck={false} />
                  </label>
                </div>
                <div className="mh-formrow">
                  <label className="mh-field grow" data-testid="manual-channel-type-field">
                    <span>渠道接口类型（可手动指定，防止自动识别错误）</span>
                    <select value={wizChannelType} onChange={(e) => setWizChannelType(e.target.value)} aria-label="渠道接口类型">
                      <option value="auto">自动匹配（推荐先选准类型；中转站建议手动选）</option>
                      {CHANNEL_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                    {wizChannelType !== 'auto' ? (
                      <small className="hint" style={{ marginTop: 4, display: 'block' }}>
                        {CHANNEL_TYPE_OPTIONS.find((o) => o.value === wizChannelType)?.hint}
                      </small>
                    ) : (
                      <small className="hint" style={{ marginTop: 4, display: 'block' }}>
                        提示：TokenFree 等平台的视频模型（h3-* 等）请手动选「视频生成 · Grok / TokenFree（/v1/videos）」，不要选火山方舟原生。
                      </small>
                    )}
                  </label>
                </div>
                {preset.note ? <p className="hint mh-tipbox">{preset.note}</p> : null}
              </>
            ) : (
              <div className="mh-formrow">
                <label className="mh-field grow">
                  <span>选择已配置的平台渠道</span>
                  <select value={activeWizChannel?.id ?? ''} onChange={(e) => { setWizExistingChannelId(e.target.value); setPulled(null); }}>
                    {channelList.map((c) => <option key={c.id} value={c.id}>{c.name}（{protocolLabel(c.protocol)}）{c.keyRef ? '' : ' · 未配 Key'}</option>)}
                  </select>
                  <small className="hint" style={{ marginTop: 4, display: 'block' }}>Base URL：{activeWizChannel?.baseUrl ?? '-'}</small>
                </label>
                {activeWizChannel ? (
                  <label className="mh-field grow">
                    <span>渠道接口类型（选错会导致 403 / 任务失败，可直接在这里纠正）</span>
                    <select
                      value={activeWizChannel.protocol}
                      disabled={busy === 'proto:' + activeWizChannel.id}
                      onChange={(e) => void changeExistingChannelProtocol(activeWizChannel.id, e.target.value)}
                      aria-label="修改现有渠道接口类型"
                      data-testid="existing-channel-protocol-select"
                    >
                      {Array.from(new Set([activeWizChannel.protocol, ...CHANNEL_TYPE_OPTIONS.map((o) => o.value)])).map((val) => (
                        <option key={val} value={val}>{protocolLabel(val)}</option>
                      ))}
                    </select>
                    <small className="hint" style={{ marginTop: 4, display: 'block' }}>修改后立即保存到此渠道；下方添加模型时「使用已添加的平台」会沿用此类型。</small>
                  </label>
                ) : null}
              </div>
            )}
          </div>

          <div className="mh-step">
            <div className="mh-stephead"><span className="mh-stepnum">2</span><BrandLogo brand={wizardSource === 'existing' && activeWizChannel ? brandFromChannel(activeWizChannel.name, activeWizChannel.baseUrl, activeWizChannel.protocol) : presetBrandOf(preset)} size={26} rounded={7} /><b>填入 API Key</b>
              {activeWizChannel && wizardHasExistingKey && !wizKey ? <span className="chip ok">已保存密钥 {activeWizChannel.keyMaskedHint ?? ''}</span> : null}
            </div>
            <div className="mh-formrow">
              <label className="mh-field grow">
                <span>{activeWizChannel && wizardHasExistingKey ? '不更换可留空（将使用已保存的 Key）' : '粘贴你的 API Key'}</span>
                <div className="mh-keyinput">
                  <input
                    type={wizShowKey ? 'text' : 'password'}
                    value={wizKey}
                    onChange={(e) => setWizKey(e.target.value)}
                    placeholder={activeWizChannel?.keyMaskedHint ? '已保存 ' + activeWizChannel.keyMaskedHint + '，输入新 Key 可替换' : '粘贴 API Key，只保存在电脑本地加密库'}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button type="button" className="flat" onClick={() => setWizShowKey((v) => !v)}>{wizShowKey ? '隐藏' : '显示'}</button>
                </div>
              </label>
              <div className="mh-field-btn">
                <button type="button" className="flat" disabled={busy !== null} onClick={() => void pullModels()}>
                  {busy === 'pull' ? '正在连接平台…' : '从平台拉取模型列表'}
                </button>
              </div>
            </div>
          </div>

          <div className="mh-step">
            <div className="mh-stephead"><span className="mh-stepnum">3</span><b>选择要用的模型</b><span className="muted">已选 {selectedModels.length} 个</span></div>

            {pulledGroups ? (
              <div className="mh-pulled-box">
                <p className="hint">已拉取平台真实模型列表，图像和视频模型已排在前面。点模型名勾选：</p>
                {pulledGroups.image.length > 0 ? (
                  <div className="mh-chipgroup">
                    <span className="mh-group-label">图像模型</span>
                    <div className="mh-chips">
                      {pulledGroups.image.slice(0, 60).map((m) => (
                        <button key={m} type="button" className={'mh-mchip img' + (selectedModels.includes(m) ? ' selected' : '')} onClick={() => toggleModelPick(m)} aria-pressed={selectedModels.includes(m)}>
                          <BrandLogo brand={brandFromModelId(m)} size={20} rounded={5} />
                          {selectedModels.includes(m) ? '✓ ' : ''}{m}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {pulledGroups.video.length > 0 ? (
                  <div className="mh-chipgroup">
                    <span className="mh-group-label">视频模型 <small className="muted">（需电脑 Worker 支持协议：方舟原生或 Grok 视频接口）</small></span>
                    <div className="mh-chips">
                      {pulledGroups.video.slice(0, 60).map((m) => (
                        <button key={m} type="button" className={'mh-mchip vid' + (selectedModels.includes(m) ? ' selected' : '')} onClick={() => toggleModelPick(m)} aria-pressed={selectedModels.includes(m)}>
                          <BrandLogo brand={brandFromModelId(m)} size={20} rounded={5} />
                          {selectedModels.includes(m) ? '✓ ' : ''}{m}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {pulledGroups.text.length > 0 ? (
                  <div className="mh-chipgroup">
                    <span className="mh-group-label">文本对话模型 <small className="muted">（可用于驱动 Chat 全流程 Agent）</small></span>
                    <div className="mh-chips">
                      {pulledGroups.text.slice(0, 40).map((m) => (
                        <button key={m} type="button" className={'mh-mchip txt' + (selectedModels.includes(m) ? ' selected' : '')} onClick={() => toggleModelPick(m)} aria-pressed={selectedModels.includes(m)}>
                          <BrandLogo brand={brandFromModelId(m)} size={20} rounded={5} />
                          {selectedModels.includes(m) ? '✓ ' : ''}{m}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {pulledGroups.other.length > 0 ? (
                  <details className="mh-more-models">
                    <summary>查看平台返回的其他模型（嵌入/语音等，{pulledGroups.other.length} 个）</summary>
                    <div className="mh-chips" style={{ marginTop: 8 }}>
                      {pulledGroups.other.slice(0, 80).map((m) => (
                        <button key={m} type="button" className={'mh-mchip' + (selectedModels.includes(m) ? ' selected' : '')} onClick={() => toggleModelPick(m)}>
                          {selectedModels.includes(m) ? '✓ ' : ''}{m}
                        </button>
                      ))}
                    </div>
                  </details>
                ) : null}
              </div>
            ) : (
              <p className="hint">还没拉取列表？可以直接在下方勾选常用预设模型，或手动输入模型 ID。火山方舟若用「接入点 ID」（ep-...）也可直接手填。</p>
            )}

            {!pulled && presetQuickModels.length > 0 ? (
              <div className="mh-chips" style={{ marginTop: 8 }}>
                {presetQuickModels.map((m) => (
                  <button key={m} type="button" className={'mh-mchip' + (isVideoModelName(m) ? ' vid' : isTextModelName(m) ? ' txt' : ' img') + (selectedModels.includes(m) ? ' selected' : '')} onClick={() => toggleModelPick(m)} aria-pressed={selectedModels.includes(m)}>
                    <span className="mh-kindtag">{isVideoModelName(m) ? '视频' : isTextModelName(m) ? '文本' : '图像'}</span>{selectedModels.includes(m) ? '✓ ' : ''}{m}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="mh-formrow" style={{ marginTop: 12 }}>
              <label className="mh-field grow">
                <span>手动添加模型 ID 或火山方舟接入点 ID（如 ep-2025...）</span>
                <div className="mh-keyinput">
                  <input value={manualModel} onChange={(e) => setManualModel(e.target.value)} placeholder="输入模型 ID，回车或点右侧添加" onKeyDown={(e) => { if (e.key === 'Enter' && manualModel.trim()) { e.preventDefault(); const v = manualModel.trim(); setSelectedModels((p) => p.includes(v) ? p : [...p, v]); setManualModel(''); } }} />
                  <button type="button" className="flat" onClick={() => { const v = manualModel.trim(); if (!v) return; setSelectedModels((p) => p.includes(v) ? p : [...p, v]); setManualModel(''); }}>加入清单</button>
                </div>
              </label>
            </div>

            {selectedModels.length > 0 ? (
              <>
                <p className="hint" style={{ marginTop: 10 }}>已选清单（可直接用左侧下拉框为每个模型手动选择「图片生成 / 视频生成 / 文本对话」，火山方舟 ep- 接入点也适用）：</p>
                <div className="mh-selected-tags" aria-label="待添加模型清单">
                  {selectedModels.map((m) => (
                    <span key={m} className="mh-sel-tag">
                      <select
                        className={'mh-kindbtn ' + familyOf(m)}
                        value={familyOf(m)}
                        aria-label={'模型用途类型：' + m}
                        title="手动选择这个模型按图片、视频还是文本对话接入"
                        onChange={(e) => setModelKindOverrides((prev) => ({ ...prev, [m]: e.target.value as StudioFamily }))}
                        onClick={(e) => e.stopPropagation()}
                        style={{ fontSize: 11, border: 'none', borderRadius: 5, padding: '1px 2px', cursor: 'pointer' }}
                      >
                        <option value="image">图片生成</option>
                        <option value="video">视频生成</option>
                        <option value="text">文本对话</option>
                      </select>
                      <BrandLogo brand={brandFromModelId(m)} size={18} rounded={5} />
                      {m}
                      <button type="button" className="mh-tagx" aria-label={'移除 ' + m} onClick={() => setSelectedModels((p) => p.filter((x) => x !== m))}>×</button>
                    </span>
                  ))}
                </div>
              </>
            ) : null}

            <div className="mh-advrow">
              <label className="mh-checklabel"><input type="checkbox" checked={wizSkipPrice} onChange={(e) => setWizSkipPrice(e.target.checked)} />不填价格直接添加（费用仅作统计，不填不影响生成）</label>
              {selectedModels.some((m) => familyOf(m) === 'text') ? (
                <label className="mh-checklabel"><input type="checkbox" checked={autoSetBrainForText} onChange={(e) => setAutoSetBrainForText(e.target.checked)} />文本模型添加后自动设为「对话 Agent 大脑」</label>
              ) : null}
              {!wizSkipPrice ? (
                <label className="mh-mini-field">默认单价（元）<input value={wizPriceOverride} onChange={(e) => setWizPriceOverride(e.target.value)} placeholder="如 0.20（图）/ 0.50（视频每秒）" /></label>
              ) : null}
              <label className="mh-mini-field">视频接口类型
                <select value={wizVideoProto} onChange={(e) => setWizVideoProto(e.target.value as 'auto' | 'ark_video' | 'xai_video')}>
                  <option value="auto">自动匹配（方舟→原生，其他→Grok兼容）</option>
                  <option value="ark_video">火山方舟原生（/api/v3）</option>
                  <option value="xai_video">Grok / xAI 视频（/v1/videos）</option>
                </select>
              </label>
            </div>

            <div className="mh-wizfoot">
              <button type="button" className="solid mh-primary-btn" disabled={busy !== null || selectedModels.length === 0} onClick={() => void addSelectedModels()}>
                {busy === 'add' ? '正在自动配置渠道、密钥和模型…' : '确认添加并启用所选模型（' + selectedModels.length + '）'}
              </button>
              <span className="hint">添加后自动启用并写入电脑与手机可用的路由，无需再跑契约测试。</span>
            </div>
          </div>
        </section>
      ) : null}

      <nav className="mh-tabs" aria-label="模型配置视图切换">
        <button type="button" className={tab === 'models' ? 'on' : ''} onClick={() => setTab('models')}>
          已接入的模型 <span className="mh-badge">{groupedModels.length}</span>
        </button>
        <button type="button" className={tab === 'providers' ? 'on' : ''} onClick={() => setTab('providers')}>
          平台与密钥 <span className="mh-badge">{channelList.length}</span>
        </button>
      </nav>

      {tab === 'models' ? (
        <section className="mh-section" aria-label="已接入的模型列表">
          <div className="mh-toolbar">
            <input className="mh-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索模型名或平台…" aria-label="搜索已接入模型" />
            <span className="hint">提示：带「视频」标记且走方舟原生或 Grok 视频协议的模型可在手机远程下发视频任务。</span>
          </div>
          {channels.isLoading || capabilities.isLoading ? <p className="empty">正在读取模型…</p> : null}
          {!channels.isLoading && groupedModels.length === 0 ? (
            <div className="mh-empty-state">
              <h3>还没有接入任何模型</h3>
              <p>只需一个火山方舟或 OpenAI 兼容平台的 API Key，三步就能把图像和视频模型配好。</p>
              <button type="button" className="solid mh-primary-btn" onClick={() => setWizardOpen(true)}>+ 立即添加第一个模型</button>
            </div>
          ) : null}
          <div className="mh-model-grid">
            {groupedModels.map((group) => {
              const isTextCap = group.caps.some((c) => c.operation === 'text.chat');
              const video = !isTextCap && (isVideoModelName(group.modelId) || group.caps.every((c) => c.operation.startsWith('video.')));
              const enabledCount = group.caps.filter((c) => c.status === 'enabled').length;
              const allEnabled = enabledCount > 0;
              const proto = group.channel?.protocol ?? '';
              const workerVideoOk = proto === 'ark_video' || proto === 'xai_video' || proto === 'mock_vendor';
              const canBeBrain = !video && (isTextCap || group.caps.some((c) => c.operation === 'image.generate') === false) && group.channel !== undefined;
              const isCurrentBrain = planningConfigs.data?.config.modelId === group.modelId && planningConfigs.data?.config.channelId === group.channel?.id;
              return (
                <article key={group.modelId + '::' + group.caps[0]?.channelId} className={'mh-model-card' + (allEnabled ? '' : ' is-off')}>
                  <div className="mh-model-top">
                    <div className="mh-model-brand">
                      <BrandLogo brand={brandFromModelId(group.modelId)} size={38} rounded={10} />
                      <span className={'mh-family-badge ' + (video ? 'vid' : isTextCap ? 'txt' : 'img')}>{video ? '视频生成' : isTextCap ? '对话文本' : '图像生成'}</span>
                    </div>
                    <span className={allEnabled ? 'chip ok' : 'chip neutral'}>{allEnabled ? '已启用' : '已停用'}</span>
                  </div>
                  <h3 className="mh-model-title" title={group.modelId}>{group.modelId}</h3>
                  <div className="mh-model-meta">
                    <span className="mh-platform-line"><BrandLogo brand={brandFromChannel(group.channel?.name, group.channel?.baseUrl, group.channel?.protocol)} size={16} rounded={4} />平台：{group.channel?.name ?? '未知渠道'}</span>
                    <span>密钥：{group.channel?.keyRef && group.channel.keyStatus !== 'disabled' ? (group.channel.keyMaskedHint ?? '已保存') : '未配置'}</span>
                  </div>
                  {video && !workerVideoOk ? <p className="mh-warnline">该协议电脑 Worker 暂不支持视频后台执行</p> : null}
                  <div className="mh-model-actions">
                    <button type="button" className={allEnabled ? 'flat' : 'solid'} disabled={busy !== null} onClick={() => void Promise.all(group.caps.map((c) => toggleCapEnabled(c)))}>
                      {allEnabled ? '停用' : '启用'}
                    </button>
                    <button type="button" className="flat" onClick={() => {
                      const c = group.caps[0];
                      if (!c || !group.channel) return;
                      setPriceEditor({ channelId: group.channel.id, modelId: group.modelId, operation: c.operation });
                      setPriceDraft(defaultPriceFor(group.modelId, c.operation).yuan);
                    }}>设参考价</button>
                    {canBeBrain && group.channel ? (
                      isCurrentBrain ? (
                        <span className="chip ok" style={{ alignSelf: 'center' }}>当前对话大脑</span>
                      ) : (
                        <button
                          type="button"
                          className="solid"
                          disabled={busy !== null}
                          onClick={() => void applyBrain(group.channel!.id, group.modelId)}
                        >设为对话大脑</button>
                      )
                    ) : null}
                    <button type="button" className="flat" onClick={() => setContextEditorFor(contextEditorFor === group.modelId + '::' + (group.channel?.id ?? '') ? null : group.modelId + '::' + (group.channel?.id ?? ''))} data-testid={'open-context-editor-' + group.modelId}>上下文/压缩</button>
                  </div>
                  {(() => {
                    const key = group.modelId + '::' + (group.channel?.id ?? '');
                    if (contextEditorFor !== key) return null;
                    const textCap = group.caps.find((c) => c.operation === 'text.chat') ?? group.caps[0];
                    return (
                      <ModelContextEditor
                        modelId={group.modelId}
                        capability={textCap}
                        onSaved={refreshAll}
                        onClose={() => setContextEditorFor(null)}
                      />
                    );
                  })()}
                  {priceEditor && priceEditor.channelId === group.channel?.id && priceEditor.modelId === group.modelId ? (
                    <div className="mh-inline-editor">
                      <label>参考单价（元）<input value={priceDraft} onChange={(e) => setPriceDraft(e.target.value)} /></label>
                      <div className="mh-model-actions">
                        <button type="button" className="solid" disabled={busy !== null} onClick={() => void saveQuickPrice()}>保存</button>
                        <button type="button" className="flat" onClick={() => setPriceEditor(null)}>取消</button>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>

          <details className="mh-advanced-fold">
            <summary onClick={() => setShowAdvanced(true)}>高级：模型类型微调（通常无需修改，系统已自动识别）</summary>
            <div style={{ marginTop: 12 }}>
              <ModelProfilePanel channels={channelList} />
            </div>
          </details>
        </section>
      ) : (
        <section className="mh-section" aria-label="平台与密钥管理">
          <div className="mh-toolbar"><span className="hint">在这里给每个平台统一配置或更换 API Key、启停渠道、测试拉取模型列表。</span></div>
          <div className="mh-provider-grid">
            {channelList.map((ch) => {
              const hasKey = Boolean(ch.keyRef && ch.keyStatus !== 'disabled');
              return (
                <article key={ch.id} className="mh-card mh-provider-card">
                  <div className="mh-provider-head">
                    <div className="mh-provider-title">
                      <BrandLogo brand={brandFromChannel(ch.name, ch.baseUrl, ch.protocol)} size={42} rounded={11} />
                      <div>
                        <h3>{ch.name}</h3>
                        <p className="muted">{protocolLabel(ch.protocol)} · 区域 {ch.region} · 并发 {ch.concurrencyLimit} / 每分钟 {ch.rateLimitPerMinute} 次</p>
                      </div>
                    </div>
                    <div className="mh-ch-status">
                      <span className={ch.status === 'active' ? 'chip ok' : 'chip warn'}>{ch.status === 'active' ? '运行中' : '已停用'}</span>
                      <span className={hasKey ? 'chip ok' : 'chip warn'}>{hasKey ? 'Key 已配置' : '未配 Key'}</span>
                    </div>
                  </div>
                  <div className="mh-url-line" title={ch.baseUrl}>{ch.baseUrl}</div>
                  <div className="mh-keyinput">
                    <input
                      type="password"
                      value={keyDrafts[ch.id] ?? ''}
                      onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [ch.id]: e.target.value }))}
                      placeholder={hasKey ? '当前密钥 ' + (ch.keyMaskedHint ?? '已保存') + '，输入新 Key 即可更换' : '粘贴 API Key 进行配置'}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="button" className="solid" disabled={busy !== null} onClick={() => void saveChannelKey(ch)}>
                      {busy === 'key:' + ch.id ? '保存中…' : hasKey ? '更换 Key' : '保存 Key'}
                    </button>
                  </div>
                  <div className="mh-model-actions" style={{ marginTop: 10 }}>
                    <button type="button" className="flat" disabled={busy !== null} onClick={() => { setTab('models'); setWizardOpen(true); setWizardSource('existing'); setWizExistingChannelId(ch.id); void pullModels(ch); }}>
                      {busy === 'pull' ? '拉取中…' : '拉取模型并添加'}
                    </button>
                    <button type="button" className="flat" disabled={busy !== null} onClick={() => void toggleChannelStatus(ch)}>
                      {ch.status === 'active' ? '停用渠道' : '启用渠道'}
                    </button>
                    <button type="button" className="flat" onClick={() => setChannelEditorFor(channelEditorFor === ch.id ? null : ch.id)} data-testid={'open-channel-edit-' + ch.name}>{channelEditorFor === ch.id ? '收起编辑' : '编辑配置'}</button>
                  </div>
                  {channelEditorFor === ch.id ? (
                    <ChannelEditForm channel={ch} onSaved={refreshAll} onClose={() => setChannelEditorFor(null)} />
                  ) : null}
                </article>
              );
            })}
          </div>
        </section>
      )}

      <details className="mh-advanced-fold" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) setShowAdvanced(true); }}>
        <summary>高级：供应商契约矩阵、测试与运行日志（供开发者排查协议兼容性，普通用户不需要使用）</summary>
        {showAdvanced ? (
          <div className="mh-adv-body">
            <div className="mh-toolbar" style={{ marginTop: 12 }}>
              <span className="chip neutral">契约套件 {definitions.data?.suiteVersion ?? '…'}</span>
              <span className="hint">注意：契约测试会对上游发送真实测试请求，可能产生少量调用费用。通过上方「添加模型」接入的模型已自动启用，无需运行此测试。</span>
            </div>
            {matrixEnabled.isLoading ? <p className="muted">正在读取契约矩阵…</p> : null}
            {rows.map((row) => {
              const summary = contractSummary(row);
              return (
                <div key={row.capabilityId} className="mh-card" style={{ marginTop: 10 }}>
                  <b>{row.channelName} · {row.modelId} · {row.operation}</b>
                  <p className="hint">状态 {CAPABILITY_STATUS_LABEL[row.capabilityStatus]} · 组合验证 {summary.verified}/{summary.supported} · 最近验证 {shortTime(row.lastVerifiedAt)}</p>
                  <div className="mh-chips" style={{ marginTop: 8 }}>
                    {row.combos.map((combo) => (
                      <button key={combo.combo} type="button" className="flat" disabled={busy !== null || !combo.supported || row.channelStatus !== 'active'} onClick={() => void runContract(row, combo)}>
                        {combo.combo}（{comboStatusLabel(combo.status)}）
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
            {runList.length > 0 ? (
              <div className="mh-card" style={{ marginTop: 10 }}>
                <h4>最近契约运行</h4>
                <ul className="mh-run-list">
                  {runList.slice(0, 10).map((r) => {
                    const c = caseCounts(r);
                    return <li key={r.id}>{shortTime(r.createdAt)} · {r.modelId} · {r.inputCombination} · {r.status === 'passed' ? '通过' : '失败'}（用例通过 {c.passed}/失败 {c.failed}）· {r.durationMs}ms</li>;
                  })}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </details>
    </div>
  );
}
