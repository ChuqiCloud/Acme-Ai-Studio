import { useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { ModelProfilePanel } from './ModelProfilePanel';
import { shortTime } from '../lib/format';
import {
  CAPABILITY_STATUS_LABEL, CAPABILITY_STATUS_TONE, caseCounts, comboStatusLabel, contractSummary,
  fullyVerified, mergeModelRateItems, protocolLabel, yuanToMinor,
} from '../lib/catalog';
import type {
  Capability, CapabilityStatus, Channel, ContractComboStatus, ContractMatrixRow, ContractOperationDefinition,
  ContractRun,
} from '../lib/types';

/**
 * Capability catalog administration (task P3-06): channels, route capabilities and the vendor
 * contract matrix. Every operation x input combination shows its latest contract run, the adapter
 * and suite versions that produced it and whether the passing tokens were written back to the
 * capability. Running one combination goes through the real adapter; a pass merges the combo
 * tokens and stamps lastVerifiedAt, a failure pauses an enabled or trial capability.
 */
const CAPABILITY_STATUSES: CapabilityStatus[] = ['pending_verification', 'trial', 'enabled', 'paused', 'retired'];
const PROTOCOL_OPTIONS = ['mock_vendor', 'ark_video', 'xai_video', 'openai_compatible', 'internal_http'];

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return error.detailCode === null ? error.message : error.message + '（' + error.detailCode + '）';
  }
  return '请求失败，请稍后重试';
}

export function CapabilityCatalog(): JSX.Element {
  const queryClient = useQueryClient();
  const channels = useQuery({ queryKey: ['admin-channels'], queryFn: api.channels });
  const capabilities = useQuery({ queryKey: ['admin-capabilities'], queryFn: async () => api.capabilities() });
  const definitions = useQuery({ queryKey: ['contract-definitions'], queryFn: api.contractDefinitions });
  const matrix = useQuery({ queryKey: ['contract-matrix'], queryFn: async () => api.contractMatrix() });
  const runs = useQuery({ queryKey: ['contract-runs'], queryFn: async () => api.contractRuns({ limit: 50 }) });

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [chName, setChName] = useState('');
  const [chProtocol, setChProtocol] = useState('mock_vendor');
  const [chBaseUrl, setChBaseUrl] = useState('');
  const [chRegion, setChRegion] = useState('cn');
  const [chConcurrency, setChConcurrency] = useState('4');
  const [chRate, setChRate] = useState('60');

  const [capChannelId, setCapChannelId] = useState('');
  const [capModelId, setCapModelId] = useState('');
  const [capModelVersion, setCapModelVersion] = useState('');
  const [capOperation, setCapOperation] = useState('video.generate');
  const [capRegion, setCapRegion] = useState('cn');
  const [capDocUrl, setCapDocUrl] = useState('https://docs.example.invalid/model');

  const channelList: Channel[] = channels.data?.channels ?? [];
  const rows: ContractMatrixRow[] = matrix.data?.rows ?? [];
  const operations: ContractOperationDefinition[] = definitions.data?.operations ?? [];
  const runList: ContractRun[] = runs.data?.runs ?? [];

  // Model price entry (cost is statistics-only; rate card entries are frozen per quote/job).
  const [priceChannelId, setPriceChannelId] = useState('');
  const [priceModelId, setPriceModelId] = useState('');
  const [priceOperation, setPriceOperation] = useState('image.generate');
  const [priceUnit, setPriceUnit] = useState<'token' | 'image' | 'second' | 'request'>('image');
  const [priceYuan, setPriceYuan] = useState('0.20');
  const [priceMinYuan, setPriceMinYuan] = useState('0');
  const effectivePriceChannel = priceChannelId !== '' ? priceChannelId : (channelList[0]?.id ?? '');
  const channelRatesQuery = useQuery({
    queryKey: ['channel-rates', effectivePriceChannel],
    queryFn: async () => api.channelRates(effectivePriceChannel),
    enabled: effectivePriceChannel !== '',
  });
  const modelIdsForPriceChannel = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) if (row.channelId === effectivePriceChannel) ids.add(row.modelId);
    for (const cap of capabilities.data?.capabilities ?? []) if (cap.channelId === effectivePriceChannel) ids.add(cap.modelId);
    return [...ids];
  }, [rows, capabilities.data, effectivePriceChannel]);


  const effectiveCapChannel = capChannelId !== '' ? capChannelId : (channelList[0]?.id ?? '');
  const operationCombos = useMemo(
    () => operations.find((item) => item.operation === capOperation)?.combos.map((combo) => combo.combo) ?? [],
    [operations, capOperation],
  );

  async function refresh(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['admin-channels'] }),
      queryClient.invalidateQueries({ queryKey: ['admin-capabilities'] }),
      queryClient.invalidateQueries({ queryKey: ['contract-matrix'] }),
      queryClient.invalidateQueries({ queryKey: ['contract-runs'] }),
    ]);
  }

  async function createChannel(): Promise<void> {
    setBusy('channel');
    setError(null);
    setNotice(null);
    try {
      const created = await api.createChannel({
        name: chName.trim(),
        protocol: chProtocol,
        baseUrl: chBaseUrl.trim(),
        region: chRegion.trim(),
        concurrencyLimit: Number(chConcurrency),
        rateLimitPerMinute: Number(chRate),
      });
      setNotice('渠道「' + created.name + '」已创建');
      setChName('');
      setChBaseUrl('');
      setCapChannelId(created.id);
      await refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function toggleChannel(channel: Channel): Promise<void> {
    setBusy('channel:' + channel.id);
    setError(null);
    try {
      const next = channel.status === 'active' ? 'disabled' : 'active';
      await api.patchChannel(channel.id, { status: next });
      setNotice('渠道「' + channel.name + '」已' + (next === 'active' ? '启用' : '停用'));
      await refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function createCapability(): Promise<void> {
    if (effectiveCapChannel === '') {
      setError('请先创建或选择一个渠道');
      return;
    }
    setBusy('capability');
    setError(null);
    setNotice(null);
    try {
      const created = await api.createCapability(effectiveCapChannel, {
        modelId: capModelId.trim(),
        modelVersion: capModelVersion.trim(),
        operation: capOperation.trim(),
        region: capRegion.trim(),
        documentationUrl: capDocUrl.trim(),
      });
      setNotice('能力 ' + created.modelId + ' ' + created.modelVersion + ' / ' + created.operation + ' 已登记');
      setCapModelId('');
      setCapModelVersion('');
      await refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function setStatus(capability: Capability, status: CapabilityStatus): Promise<void> {
    setBusy('status:' + capability.id);
    setError(null);
    try {
      const updated = await api.patchCapability(capability.id, { status });
      setNotice(capability.modelId + ' / ' + capability.operation + ' 状态已设为' + CAPABILITY_STATUS_LABEL[updated.status]);
      await refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveModelPrice(): Promise<void> {
    if (effectivePriceChannel === '') {
      setError('请先选择价格所属的渠道');
      return;
    }
    if (priceModelId.trim() === '') {
      setError('请填写模型 ID');
      return;
    }
    const unitAmount = yuanToMinor(priceYuan);
    const minimumCharge = yuanToMinor(priceMinYuan);
    if (unitAmount === null || minimumCharge === null) {
      setError('单价和最低收费需为最多两位小数的非负金额（元），例如 0.20');
      return;
    }
    setBusy('price');
    setError(null);
    setNotice(null);
    try {
      const latest = channelRatesQuery.data?.versions[0];
      const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      const version = 'model-' + stamp + '-' + String(Math.floor(Math.random() * 1000)).padStart(3, '0');
      const merged = mergeModelRateItems(
        latest?.items ?? [],
        { modelId: priceModelId, operation: priceOperation.trim(), unit: priceUnit, unitAmount, minimumCharge },
      );
      await api.publishChannelRates(effectivePriceChannel, {
        version: version.length <= 64 ? version : version.slice(0, 64),
        currency: latest?.currency ?? 'CNY',
        note: '模型价格录入：' + priceModelId.trim() + ' / ' + priceOperation.trim(),
        items: merged.map((item) => ({
          operation: item.operation,
          unit: item.unit as 'token' | 'image' | 'second' | 'request' | 'minute',
          variant: item.variant,
          unitAmount: item.unitAmount,
          minimumCharge: item.minimumCharge,
          ...(item.spec !== undefined ? { spec: item.spec } : {}),
        })),
      });
      setNotice('模型 ' + priceModelId.trim() + ' 的价格已发布（仅用于费用预估与统计，不会拦截生成）');
      await queryClient.invalidateQueries({ queryKey: ['channel-rates', effectivePriceChannel] });
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function runContract(row: ContractMatrixRow, combo: ContractComboStatus): Promise<void> {
    const key = 'run:' + row.capabilityId + ':' + combo.combo;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const result = await api.runContract(row.channelId, {
        operation: row.operation,
        inputCombination: combo.combo,
        capabilityId: row.capabilityId,
      });
      if (result.run.status === 'passed') {
        setNotice(
          row.modelId + ' ' + row.modelVersion + ' / ' + row.operation + ' · ' + combo.combo + ' 契约通过，已写入 '
          + result.capability.passedTests.length + ' 个能力令牌并更新验证时间',
        );
      } else {
        setNotice(
          row.modelId + ' ' + row.modelVersion + ' / ' + row.operation + ' · ' + combo.combo + ' 契约失败'
          + (result.capabilityPaused ? '，能力已自动暂停' : '（未暂停能力）'),
        );
      }
      await refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  const loading = channels.isLoading || capabilities.isLoading || definitions.isLoading || matrix.isLoading;

  return (
    <div className="screenplay capcat">
      <header className="schead">
        <div>
          <h2>能力目录 <small>渠道 · 路由能力 · 供应商契约矩阵</small></h2>
          <p className="muted">
            每个操作 × 输入组合独立验证；契约通过会把该组合的能力令牌与验证时间写回能力目录，失败会暂停已启用或试用中的能力。
            能力启用或试用前必须有验证时间。
          </p>
        </div>
        <div className="scheadctl">
          <span className="chip neutral">套件 {definitions.data?.suiteVersion ?? '—'}</span>
          <button type="button" className="flat" onClick={() => void refresh()}>刷新</button>
        </div>
      </header>

      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {error === null ? null : <p className="error" role="alert">{error}</p>}

      <section className="alnew" aria-label="新建渠道">
        <label>
          渠道名称
          <input value={chName} onChange={(e) => setChName(e.target.value)} placeholder="如：Ark 视频主渠道" maxLength={120} />
        </label>
        <label>
          协议
          <select value={chProtocol} onChange={(e) => setChProtocol(e.target.value)}>
            {PROTOCOL_OPTIONS.map((protocol) => <option key={protocol} value={protocol}>{protocolLabel(protocol)}</option>)}
          </select>
        </label>
        <label>
          固定 Base URL
          <input value={chBaseUrl} onChange={(e) => setChBaseUrl(e.target.value)} placeholder="https://… 或 internal://…" maxLength={2048} />
        </label>
        <label>
          区域
          <input value={chRegion} onChange={(e) => setChRegion(e.target.value)} placeholder="cn" maxLength={40} />
        </label>
        <label>
          并发上限
          <input value={chConcurrency} onChange={(e) => setChConcurrency(e.target.value)} inputMode="numeric" />
        </label>
        <label>
          每分钟限额
          <input value={chRate} onChange={(e) => setChRate(e.target.value)} inputMode="numeric" />
        </label>
        <button type="button" className="solid" disabled={busy !== null} onClick={() => void createChannel()}>
          {busy === 'channel' ? '创建中…' : '新建渠道'}
        </button>
      </section>

      <section className="alnew" aria-label="登记路由能力">
        <label>
          所属渠道
          <select value={effectiveCapChannel} onChange={(e) => setCapChannelId(e.target.value)}>
            {channelList.length === 0 ? <option value="">（先新建渠道）</option> : null}
            {channelList.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} · {protocolLabel(channel.protocol)}</option>)}
          </select>
        </label>
        <label>
          模型 ID
          <input value={capModelId} onChange={(e) => setCapModelId(e.target.value)} placeholder="如：seedance-1-0-pro" maxLength={120} />
        </label>
        <label>
          模型版本
          <input value={capModelVersion} onChange={(e) => setCapModelVersion(e.target.value)} placeholder="如：2026-05-01" maxLength={80} />
        </label>
        <label>
          操作
          <select value={capOperation} onChange={(e) => setCapOperation(e.target.value)}>
            {(operations.length === 0 ? ['video.generate', 'image.generate', 'video.firstFrame', 'image.reference'] : operations.map((item) => item.operation)).map((operation) => (
              <option key={operation} value={operation}>{operation}</option>
            ))}
          </select>
        </label>
        <label>
          区域
          <input value={capRegion} onChange={(e) => setCapRegion(e.target.value)} placeholder="cn" maxLength={40} />
        </label>
        <label>
          文档地址
          <input value={capDocUrl} onChange={(e) => setCapDocUrl(e.target.value)} maxLength={2048} />
        </label>
        <button type="button" className="solid" disabled={busy !== null} onClick={() => void createCapability()}>
          {busy === 'capability' ? '登记中…' : '登记能力'}
        </button>
        {operationCombos.length > 0 ? <small className="muted">组合：{operationCombos.join(' / ')}</small> : null}
      </section>

      <section className="alnew alprice" aria-label="模型价格录入" data-testid="model-price-form">
        <div className="alpricehead">
          <b>模型价格（仅统计费用，不限制生成）</b>
          <small className="muted">软件无法读取上游真实余额；在对接模型时填写价格即可。报价与实际记账按配置价格计算，修改价格不影响已确认的任务。</small>
        </div>
        <label>
          所属渠道
          <select value={effectivePriceChannel} onChange={(e) => setPriceChannelId(e.target.value)}>
            {channelList.length === 0 ? <option value="">（先新建渠道）</option> : null}
            {channelList.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
          </select>
        </label>
        <label>
          模型 ID
          <input list="price-model-options" value={priceModelId} onChange={(e) => setPriceModelId(e.target.value)} placeholder="如：gpt-image-2.6" maxLength={120} />
          <datalist id="price-model-options">
            {modelIdsForPriceChannel.map((id) => <option key={id} value={id}>{id}</option>)}
          </datalist>
        </label>
        <label>
          操作
          <select value={priceOperation} onChange={(e) => {
            const op = e.target.value;
            setPriceOperation(op);
            setPriceUnit(op.startsWith('video.') ? 'second' : op.startsWith('image.') ? 'image' : op.startsWith('text.') ? 'token' : 'request');
          }}>
            {['image.generate', 'image.reference', 'video.generate', 'video.firstFrame', 'text.generate', 'derive.local'].map((op) => (
              <option key={op} value={op}>{op}</option>
            ))}
          </select>
        </label>
        <label>
          计费单位
          <select value={priceUnit} onChange={(e) => setPriceUnit(e.target.value as 'token' | 'image' | 'second' | 'request')}>
            <option value="image">每张图片</option>
            <option value="second">每秒视频</option>
            <option value="token">每千 token</option>
            <option value="request">每次请求</option>
          </select>
        </label>
        <label>
          单价（元）
          <input value={priceYuan} onChange={(e) => setPriceYuan(e.target.value)} inputMode="decimal" placeholder="0.20" />
        </label>
        <label>
          最低收费（元）
          <input value={priceMinYuan} onChange={(e) => setPriceMinYuan(e.target.value)} inputMode="decimal" placeholder="0" />
        </label>
        <button type="button" className="solid" disabled={busy !== null || effectivePriceChannel === ''} onClick={() => void saveModelPrice()}>
          {busy === 'price' ? '发布中…' : '保存模型价格'}
        </button>
        {effectivePriceChannel !== '' && channelRatesQuery.data?.versions[0] ? (
          <small className="muted alpricemeta">
            当前版本 {channelRatesQuery.data.versions[0].version} · {channelRatesQuery.data.versions[0].items.length} 条费率项（保存时保留其他模型与操作的价格）
          </small>
        ) : null}
      </section>

      <ModelProfilePanel channels={channelList} />

      {loading ? (
        <p className="empty">正在读取能力目录与契约矩阵…</p>
      ) : (
        <div className="scgrid altwo">
          <section className="sceditor" aria-label="渠道与能力契约矩阵">
            <h3 className="scblockhead">渠道 <small>{channelList.length} 个</small></h3>
            {channelList.length === 0 ? <p className="empty">还没有渠道。用上面的表单新建一个渠道。</p> : (
              <ul className="alist">
                {channelList.map((channel) => (
                  <li key={channel.id} className="acard">
                    <div className="arevhead">
                      <span className={channel.status === 'active' ? 'chip ok' : 'chip warn'}>{channel.status === 'active' ? '启用中' : '已停用'}</span>
                      <b>{channel.name}</b>
                      <small className="muted">{protocolLabel(channel.protocol)} · {channel.region} · 并发 {channel.concurrencyLimit} · {channel.rateLimitPerMinute}/分</small>
                      <button type="button" className="flat" disabled={busy !== null} onClick={() => void toggleChannel(channel)}>
                        {channel.status === 'active' ? '停用' : '启用'}
                      </button>
                    </div>
                    <span className="muted small">{channel.baseUrl}</span>
                  </li>
                ))}
              </ul>
            )}

            <h3 className="scblockhead">路由能力 <small>{rows.length} 项</small></h3>
            {rows.length === 0 ? <p className="empty">还没有路由能力。先登记一项能力，再运行契约验证。</p> : (
              <ul className="alist">
                {rows.map((row) => {
                  const summary = contractSummary(row);
                  const capability: Capability | undefined = capabilities.data?.capabilities.find((item) => item.id === row.capabilityId);
                  return (
                    <li key={row.capabilityId} className="acard">
                      <div className="arevhead">
                        <span className={'chip ' + CAPABILITY_STATUS_TONE[row.capabilityStatus]}>{CAPABILITY_STATUS_LABEL[row.capabilityStatus]}</span>
                        <b>{row.modelId} {row.modelVersion}</b>
                        <span className="chip neutral">{row.operation}</span>
                        <small className="muted">{row.channelName} · {row.region}</small>
                        {fullyVerified(row) ? <span className="chip ok">全部验证</span> : null}
                      </div>
                      <small className="muted">
                        已验证 {summary.verified}/{summary.supported} 个组合 · 通过 {summary.passed} · 失败 {summary.failed} · 未运行 {summary.never}
                        {' · '}最近验证 {shortTime(row.lastVerifiedAt)}
                      </small>
                      <small className="muted">已写入令牌：{row.passedTests.length === 0 ? '（无）' : row.passedTests.join('、')}</small>
                      <ul className="algov">
                        {row.combos.map((combo) => {
                          const key = 'run:' + row.capabilityId + ':' + combo.combo;
                          const tone = combo.status === 'passed' ? 'ok' : combo.status === 'failed' ? 'warn' : 'neutral';
                          return (
                            <li key={combo.combo}>
                              <div className="arevhead">
                                <span className={'chip ' + tone}>{comboStatusLabel(combo.status)}</span>
                                <b>{combo.combo}</b>
                                <small className="muted">{combo.description}</small>
                                {combo.verified ? <span className="chip ok">已写回</span> : null}
                                {!combo.supported ? <span className="chip neutral">协议不支持</span> : null}
                                <button
                                  type="button"
                                  className="flat"
                                  disabled={busy !== null || !combo.supported || row.channelStatus !== 'active'}
                                  onClick={() => void runContract(row, combo)}
                                >
                                  {busy === key ? '运行中…' : '运行契约'}
                                </button>
                              </div>
                              <small className="muted">
                                令牌：{combo.tokens.join('、')}
                                {combo.lastRunAt === null ? '' : ' · 最近运行 ' + shortTime(combo.lastRunAt)}
                                {combo.adapterVersion === null ? '' : ' · 适配器 ' + combo.adapterVersion}
                                {combo.suiteVersion === null ? '' : ' · 套件 ' + combo.suiteVersion}
                              </small>
                              {combo.cases.length === 0 ? null : (
                                <small className="muted">
                                  用例：{combo.cases.map((item) => item.name + '(' + item.status + ')').join(' · ')}
                                </small>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      <div className="arevactions">
                        {CAPABILITY_STATUSES.map((status) => (
                          <button
                            key={status}
                            type="button"
                            className={row.capabilityStatus === status ? 'solid' : 'flat'}
                            disabled={busy !== null || capability === undefined || row.capabilityStatus === status}
                            onClick={() => { if (capability !== undefined) void setStatus(capability, status); }}
                          >
                            {CAPABILITY_STATUS_LABEL[status]}
                          </button>
                        ))}
                      </div>
                      {row.capabilityStatus === 'pending_verification' && row.lastVerifiedAt === null ? (
                        <small className="muted">还没有验证时间：先运行契约，通过后再切换到试用或启用。</small>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="scside" aria-label="契约运行历史">
            <div className="scblock">
              <header className="scblockhead">
                <h3>契约运行历史 <small>{runList.length} 条</small></h3>
                <span className="muted small">只追加，不可修改或删除</span>
              </header>
              {runList.length === 0 ? (
                <p className="muted">还没有运行记录。点击能力组合上的「运行契约」开始第一次验证。</p>
              ) : (
                <ul className="alhistory">
                  {runList.map((run) => {
                    const counts = caseCounts(run);
                    return (
                      <li key={run.id} className={run.status === 'passed' ? 'on' : ''}>
                        <div className="arevhead">
                          <span className={run.status === 'passed' ? 'chip ok' : 'chip warn'}>{run.status === 'passed' ? '通过' : '失败'}</span>
                          <span>{run.modelId} {run.modelVersion} · {run.operation} · {run.inputCombination}</span>
                        </div>
                        <small className="muted">
                          {shortTime(run.createdAt)} · {run.durationMs} ms · 用例 通过 {counts.passed} / 失败 {counts.failed} / 跳过 {counts.skipped}
                          {' · '}适配器 {run.adapterVersion} · 套件 {run.suiteVersion}
                        </small>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
