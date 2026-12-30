/**
 * P5-05 P0-05 replay evidence model and deterministic quality gates.
 *
 * Pure functions only: the runner lives in the e2e test / drill harness which drives real
 * JobWorker instances, the mock vendor HTTP server and SQLite/PostgreSQL databases. This module
 * defines the sample contract (expected asset / skill versions, expected edges and exclusions)
 * and turns captured runtime facts into a verifiable, checksummed evidence report.
 *
 * Important honesty boundary: the quality gates here are structural (checksum integrity, frozen
 * prompt, asset revision IDs, Skill release version, absence of character inputs on empty shots,
 * non-booked pending_review isolation and ledger reconciliation). They do NOT claim visual
 * face/costume similarity or real supplier invoice verification.
 */

import { createHash } from 'node:crypto';

export const P5_05_REGRESSION_VERSION = '2026-12-31.p5-05';
export const P005_DATASET_VERSION = 'P0-05.v1';

export type P005ScenarioId =
  | 'same-look-two-shots'
  | 'costume-change'
  | 'empty-shot'
  | 'reverse-angle'
  | 'egress-restricted'
  | 'single-frame-channel';

export interface P005ShotSpec {
  id: string;
  shotNo: number;
  title: string;
  sceneId: string;
  shotSize: string;
  cameraMove: string;
  durationFrames: number;
  description: string;
  /** Character asset_revision ids bound with role='character' (identity). */
  characterRevisionIds: string[];
  /** Costume asset_revision ids bound with role='costume' (outfit version). */
  costumeRevisionIds: string[];
  sceneRevisionId: string | null;
}

export interface P005ScenarioSpec {
  id: P005ScenarioId;
  title: string;
  /** Package ids for the plan / quote. */
  packageIds: string[];
  shotIds: string[];
  /** Optional externalInputs slot -> asset_revision id. */
  externalInputs?: Record<string, string>;
  shotOverrides?: Record<string, { reason: string; skipPackageIds: string[]; durationSeconds?: number }>;
  /** Versions / pins expected on this scenario. */
  expectedLookCount?: number;
  expectedSharedCharacterNodes?: number;
  expectedBoardCount?: number;
  expectedMotionCount?: number;
  /** Expected quote total in minor units when deterministic. */
  expectedQuoteTotal?: number;
  /** Expected reference & exclusion assertions. */
  mustReference: string[];
  mustExclude: string[];
  acceptanceChecks: string[];
}

export interface P005Dataset {
  id: string;
  version: string;
  title: string;
  sourceDoc: string;
  baselinePoints: {
    twoShotFullChain: number;
    oneShotFullChain: number;
    twoShotBoardAndMotionReuseAssets: number;
    twoShotMotionOnly: number;
    sixShotFullChain: number;
  };
  assets: Array<{ id: string; kind: 'character' | 'costume' | 'scene'; name: string; revisions: Array<{ id: string; label: string; description: string; licenseScope: 'external_allowed' | 'internal_only' }> }>;
  shots: P005ShotSpec[];
  scenarios: P005ScenarioSpec[];
}

export const P005_DATASET: P005Dataset = {
  id: 'p0-05-muxin-cape',
  version: P005_DATASET_VERSION,
  title: 'P0-05 《暮色信号》六类 Skill 组合验收样本（阿遥与南岬灯塔）',
  sourceDoc: 'docs/development-plan.md P0-05, docs/skills.md 01-03',
  baselinePoints: {
    twoShotFullChain: 46,
    oneShotFullChain: 29,
    twoShotBoardAndMotionReuseAssets: 34,
    twoShotMotionOnly: 30,
    sixShotFullChain: 114,
  },
  // Costumes are separate 'costume' asset rows so character identity ('character' binding) stays
  // constant while outfit revisions ('costume' binding) change the compiler's lookKey.
  assets: [
    {
      id: 'p005-asset-ayao', kind: 'character', name: '阿遥',
      revisions: [
        { id: 'p005-ayao-id-v1', label: '阿遥身份 v1（黑短发）', description: '黑短发、清瘦身形、眼神锐利', licenseScope: 'external_allowed' },
        { id: 'p005-ayao-secret-ref', label: '禁外发设定稿·内部仅审', description: '仅供内部审片未公开造型草图，禁止上传外部模型', licenseScope: 'internal_only' },
      ],
    },
    {
      id: 'p005-asset-outfit', kind: 'costume', name: '阿遥服装',
      revisions: [
        { id: 'p005-ayao-coat-orange-v1', label: '造型1·橙色连帽风衣', description: '橙色连帽风衣、橙红围巾、黑背包与金色标记', licenseScope: 'external_allowed' },
        { id: 'p005-ayao-raincoat-v2', label: '造型2·深蓝雨衣', description: '深蓝连帽雨衣、束袖口', licenseScope: 'external_allowed' },
      ],
    },
    {
      id: 'p005-asset-nanjia', kind: 'scene', name: '南岬灯塔',
      revisions: [
        { id: 'p005-scene-nanjia-night', label: '南岬灯塔·夜', description: '海崖灯塔，冷色月光，石阶与铁索吊桥', licenseScope: 'external_allowed' },
      ],
    },
  ],
  shots: [
    {
      id: 'p005-s03', shotNo: 3, title: '崖边停步', sceneId: 'p005-sc-cliff', shotSize: 'wide', cameraMove: 'static', durationFrames: 125,
      description: '阿遥在崖边停步，橙色风衣与红围巾向左扬起，灯塔尚未点亮',
      characterRevisionIds: ['p005-ayao-id-v1'], costumeRevisionIds: ['p005-ayao-coat-orange-v1'], sceneRevisionId: 'p005-scene-nanjia-night',
    },
    {
      id: 'p005-s05', shotNo: 5, title: '吊桥奔跑', sceneId: 'p005-sc-bridge', shotSize: 'full', cameraMove: 'dolly', durationFrames: 125,
      description: '阿遥在铁索吊桥上奔跑，背包晃动，远处塔灯亮起',
      characterRevisionIds: ['p005-ayao-id-v1'], costumeRevisionIds: ['p005-ayao-coat-orange-v1'], sceneRevisionId: 'p005-scene-nanjia-night',
    },
    {
      id: 'p005-s04', shotNo: 4, title: '灯塔空镜', sceneId: 'p005-sc-lighthouse', shotSize: 'extreme_wide', cameraMove: 'tilt', durationFrames: 125,
      description: '灯塔近景空镜，塔灯扫过海面，画面无人物',
      characterRevisionIds: [], costumeRevisionIds: [], sceneRevisionId: 'p005-scene-nanjia-night',
    },
    {
      id: 'p005-s06', shotNo: 6, title: '换雨衣过崖', sceneId: 'p005-sc-bridge', shotSize: 'medium', cameraMove: 'truck', durationFrames: 125,
      description: '阿遥换上深蓝雨衣在崖道快走（换装），不是橙色风衣',
      characterRevisionIds: ['p005-ayao-id-v1'], costumeRevisionIds: ['p005-ayao-raincoat-v2'], sceneRevisionId: 'p005-scene-nanjia-night',
    },
    {
      id: 'p005-s07', shotNo: 7, title: '反打·侧后方回望', sceneId: 'p005-sc-cliff', shotSize: 'close', cameraMove: 'pan', durationFrames: 125,
      description: '反打镜：阿遥侧后方回望崖道入口，保持 180 度轴线与橙色风衣一致',
      characterRevisionIds: ['p005-ayao-id-v1'], costumeRevisionIds: ['p005-ayao-coat-orange-v1'], sceneRevisionId: 'p005-scene-nanjia-night',
    },
    {
      id: 'p005-s08', shotNo: 8, title: '限外发参考镜', sceneId: 'p005-sc-cliff', shotSize: 'medium', cameraMove: 'static', durationFrames: 125,
      description: '镜头计划使用一张禁外发设定稿作为造型参考（externalInputs 显式指定该资产版本）',
      characterRevisionIds: ['p005-ayao-id-v1'], costumeRevisionIds: ['p005-ayao-coat-orange-v1'], sceneRevisionId: 'p005-scene-nanjia-night',
    },
  ],
  scenarios: [
    {
      id: 'same-look-two-shots', title: '同造型两镜（03、05 共用一套立绘与场景参考）',
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s03', 'p005-s05'],
      expectedLookCount: 1, expectedSharedCharacterNodes: 1, expectedBoardCount: 2, expectedMotionCount: 2, expectedQuoteTotal: 46,
      mustReference: ['p005-ayao-coat-orange-v1', 'p005-scene-nanjia-night', 'skill:builtin.style@1.0.0'],
      mustExclude: ['p005-ayao-raincoat-v2'],
      acceptanceChecks: ['one-character-sheet', 'one-scene-ref-set', 'each-motion-uses-own-board', 'prompt-cites-look', 'quote-total-46', 'charged-total-46'],
    },
    {
      id: 'costume-change', title: '换装（03 橙色风衣 vs 06 深蓝雨衣）',
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s03', 'p005-s06'],
      expectedLookCount: 2, expectedSharedCharacterNodes: 2, expectedBoardCount: 2, expectedMotionCount: 2,
      mustReference: ['p005-ayao-coat-orange-v1', 'p005-ayao-raincoat-v2'],
      mustExclude: [],
      acceptanceChecks: ['two-character-sheets', 'board-03-no-raincoat', 'board-06-no-orange-coat', 'costume-separately-priced'],
    },
    {
      id: 'empty-shot', title: '空镜（04 灯塔近景不引用人物）',
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s03', 'p005-s04'],
      expectedLookCount: 1, expectedSharedCharacterNodes: 1, expectedBoardCount: 2, expectedMotionCount: 2,
      mustReference: ['p005-scene-nanjia-night'],
      mustExclude: ['characterSheet@p005-s04', 'asset:characterSheet'],
      acceptanceChecks: ['empty-shot-no-character-edge', 'empty-shot-no-character-ref-in-prompt', 'character-sheet-still-serves-s03'],
    },
    {
      id: 'reverse-angle', title: '反打（07 回望镜：身份/服装与 03 一致，构图与机位独立）',
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s03', 'p005-s07'],
      expectedLookCount: 1, expectedSharedCharacterNodes: 1, expectedBoardCount: 2, expectedMotionCount: 2,
      mustReference: ['p005-ayao-coat-orange-v1'],
      mustExclude: ['p005-ayao-raincoat-v2'],
      acceptanceChecks: ['shared-look-prompt', 'distinct-board-prompts', 'reverse-board-carries-shot07-facts'],
    },
    {
      id: 'egress-restricted', title: '限外发（禁外发设定稿只允许内网通道，确认后收窄外发策略立即拦阻）',
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s08'],
      externalInputs: { characterSheet: 'p005-ayao-secret-ref' },
      mustReference: ['p005-ayao-secret-ref'],
      mustExclude: [],
      acceptanceChecks: ['asset-edge-pinned-to-secret-revision', 'live-license-narrowing-blocks-external', 'revoke-license-blocks-all-routes', 'zero-vendor-calls-on-blocked'],
    },
    {
      id: 'single-frame-channel', title: '单帧渠道（只支持 video.generate 的渠道不接首帧，motion 路由须重选）',
      packageIds: ['builtin.style', 'builtin.board', 'builtin.motion'],
      shotIds: ['p005-s03'],
      mustReference: ['boardFrame'],
      mustExclude: ['video.generate-only-channel-on-motion'],
      acceptanceChecks: ['first-frame-only-channel-prices', 'text2video-only-channel-excluded', 'first-frame-sent-to-vendor-matches-board-artifact'],
    },
  ],
};

export interface P005QcItem {
  code: string;
  passed: boolean;
  detail: string;
}

export interface P005EvidenceRecord {
  scenarioId: P005ScenarioId;
  title: string;
  datasetVersion: string;
  status: 'passed' | 'failed' | 'blocked_expected' | 'recovered';
  packageIds: string[];
  /** Pinned skill versions observed on batch nodes (packageId@version). */
  skillVersions: string[];
  shotIds: string[];
  expected: {
    mustReference: string[];
    mustExclude: string[];
    expectedQuoteTotal: number | null;
  };
  quote: {
    quoteId: string;
    totalAmount: number;
    reserveCeiling: number;
    currency: string;
    skillPlanDigest: string;
  } | null;
  references: Array<{
    artifactId: string;
    slot: string;
    nodeKey: string;
    shotId: string | null;
    unitIndex: number;
    checksum: string;
    contentType: string;
    assetRevisionIds: string[];
    skillVersions: string[];
    prompt: string;
    promptHash: string;
    /** prompt/references this node was actually submitted with. */
    submittedPrompt: string;
    submittedRefs: string[];
  }>;
  modelOutputs: {
    vendorSubmissions: number;
    motionSubmissions: Array<{ shotId: string | null; prompt: string; firstFrameUrl: string | null; durationSeconds: number | null }>;
    localArtifactCount: number;
  };
  billing: {
    bookedAmount: number;
    currency: string;
    pendingReviewCount: number;
    pendingReviewEstimatedRisk: number;
    chargesByOperation: Array<{ operation: string; count: number; units: number; amount: number }>;
    reservationStatus: string | null;
    ledgerTotals: Array<{ entryType: string; amount: number }>;
  };
  recovery: {
    failureInjected: string | null;
    recoveredActions: string[];
    restoredFromBackup?: boolean;
  };
  qc: P005QcItem[];
}

export function evaluateScenarioQc(
  scenario: P005ScenarioSpec,
  record: P005EvidenceRecord,
  extraChecks: Record<string, { passed: boolean; detail: string }> = {},
): P005QcItem[] {
  const items: P005QcItem[] = [];
  const push = (code: string, passed: boolean, detail: string): void => { items.push({ code, passed, detail }); };

  // Reference & exclusion checks apply to the scenario's structured expectations.
  for (const code of scenario.acceptanceChecks) {
    const r = record.references;
    switch (code) {
      case 'one-character-sheet': {
        const sheets = r.filter((x) => x.slot === 'characterSheet');
        push(code, sheets.length === 4, 'expected 4 character view artifacts (1 shared look), got ' + String(sheets.length));
        break;
      }
      case 'two-character-sheets': {
        const sheets = r.filter((x) => x.slot === 'characterSheet');
        push(code, sheets.length === 8, 'expected 8 character view artifacts (2 looks), got ' + String(sheets.length));
        break;
      }
      case 'one-scene-ref-set': {
        const scenes = r.filter((x) => x.slot === 'sceneRefs');
        push(code, scenes.length === 2, 'expected 2 scene reference artifacts, got ' + String(scenes.length));
        break;
      }
      case 'each-motion-uses-own-board': {
        const boards = r.filter((x) => x.slot === 'boardFrame');
        const motions = record.modelOutputs.motionSubmissions;
        push(code, boards.length === 2 && motions.length === 2 && new Set(motions.map((m) => m.firstFrameUrl)).size === 2 && motions.every((m) => m.firstFrameUrl !== null), 'each of the 2 motion submissions received its own non-null first frame (' + String(new Set(motions.map((m) => m.firstFrameUrl)).size) + ' distinct)');
        break;
      }
      case 'quote-total-46': {
        const total = record.quote?.totalAmount ?? null;
        push(code, total === 46, 'quote total expected 46 minor units, got ' + String(total));
        break;
      }
      case 'charged-total-46': {
        push(code, record.billing.bookedAmount === 46 && record.billing.pendingReviewCount === 0, 'booked job_charge total expected 46 with 0 pending_review, got ' + String(record.billing.bookedAmount) + ' / pending ' + String(record.billing.pendingReviewCount));
        break;
      }
      default: {
        // Scenario-specific structural checks are pre-evaluated and attached by code in qcExtra.
        const pre = extraChecks[code];
        push(code, pre?.passed ?? false, pre?.detail ?? 'missing pre-evaluated check ' + code);
        break;
      }
    }
  }
  return items;
}

export interface P005Report {
  version: string;
  datasetVersion: string;
  generatedAt: string;
  overallStatus: 'passed' | 'failed';
  scenarios: P005EvidenceRecord[];
  summary: {
    totalScenarios: number;
    passed: number;
    failed: number;
    qcPassed: number;
    qcTotal: number;
    totalBookedAmount: number;
    totalPendingReviewCount: number;
  };
  digest: string;
}

export function buildP005Report(input: { scenarios: P005EvidenceRecord[]; generatedAt: string }): P005Report {
  const scenarios = input.scenarios;
  const qcTotal = scenarios.reduce((s, x) => s + x.qc.length, 0);
  const qcPassed = scenarios.reduce((s, x) => s + x.qc.filter((q) => q.passed).length, 0);
  const passed = scenarios.filter((x) => x.qc.length > 0 && x.qc.every((q) => q.passed)).length;
  const body = {
    version: P5_05_REGRESSION_VERSION,
    datasetVersion: P005_DATASET_VERSION,
    generatedAt: input.generatedAt,
    overallStatus: (passed === scenarios.length && scenarios.length > 0 ? 'passed' : 'failed') as 'passed' | 'failed',
    scenarios,
    summary: {
      totalScenarios: scenarios.length,
      passed,
      failed: scenarios.length - passed,
      qcPassed,
      qcTotal,
      totalBookedAmount: scenarios.reduce((s, x) => s + x.billing.bookedAmount, 0),
      totalPendingReviewCount: scenarios.reduce((s, x) => s + x.billing.pendingReviewCount, 0),
    },
  };
  const digest = createHash('sha256').update(canonicalEvidence(body)).digest('hex');
  return { ...body, digest };
}

export function canonicalEvidence(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalEvidence(v)).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonicalEvidence(obj[k])).join(',') + '}';
}

export function verifyP005Report(value: unknown): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (typeof value !== 'object' || value === null) return { ok: false, problems: ['report must be an object'] };
  const doc = value as Record<string, unknown>;
  if (doc.version !== P5_05_REGRESSION_VERSION) problems.push('unexpected report version ' + String(doc.version));
  if (doc.datasetVersion !== P005_DATASET_VERSION) problems.push('unexpected dataset version ' + String(doc.datasetVersion));
  if (!Array.isArray(doc.scenarios) || doc.scenarios.length === 0) problems.push('scenarios must be a non-empty array');
  for (const item of (Array.isArray(doc.scenarios) ? doc.scenarios : []) as P005EvidenceRecord[]) {
    if (!Array.isArray(item.qc) || item.qc.length === 0) problems.push('scenario ' + String(item.scenarioId) + ' has no qc items');
    if (!item.billing || typeof item.billing.bookedAmount !== 'number') problems.push('scenario ' + String(item.scenarioId) + ' lacks billing evidence');
    if (!Array.isArray(item.references)) problems.push('scenario ' + String(item.scenarioId) + ' lacks reference evidence');
  }
  const { digest: _ignore, ...rest } = doc;
  void _ignore;
  if (typeof doc.digest !== 'string' || createHash('sha256').update(canonicalEvidence(rest)).digest('hex') !== doc.digest) {
    problems.push('report digest mismatch (evidence was modified or corrupted)');
  }
  return { ok: problems.length === 0, problems };
}
