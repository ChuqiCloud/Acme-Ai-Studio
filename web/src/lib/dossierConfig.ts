export interface DossierSlotDef {
  key: string;
  label: string;
  enLabel: string;
  group: 'hero' | 'turnaround' | 'expression' | 'detail';
  hint: string;
  required: boolean;
}

export const DOSSIER_DEFAULT_EXPR_LABELS = ['平静', '微笑', '惊讶', '愤怒', '悲伤', '坚定'] as const;

export const DOSSIER_SLOT_DEFS: DossierSlotDef[] = [
  { key: 'hero', label: '主肖像', enLabel: 'HERO', group: 'hero', hint: '', required: true },
  { key: 'viewFront', label: '正面视图', enLabel: 'FRONT', group: 'turnaround', hint: '', required: false },
  { key: 'viewSide', label: '侧面视图', enLabel: 'SIDE', group: 'turnaround', hint: '', required: false },
  { key: 'viewBack', label: '背面视图', enLabel: 'BACK', group: 'turnaround', hint: '', required: false },
  { key: 'expr1', label: '表情 1', enLabel: 'EXP 01', group: 'expression', hint: '', required: false },
  { key: 'expr2', label: '表情 2', enLabel: 'EXP 02', group: 'expression', hint: '', required: false },
  { key: 'expr3', label: '表情 3', enLabel: 'EXP 03', group: 'expression', hint: '', required: false },
  { key: 'expr4', label: '表情 4', enLabel: 'EXP 04', group: 'expression', hint: '', required: false },
  { key: 'expr5', label: '表情 5', enLabel: 'EXP 05', group: 'expression', hint: '', required: false },
  { key: 'expr6', label: '表情 6', enLabel: 'EXP 06', group: 'expression', hint: '', required: false },
  { key: 'outfit', label: '服装展示', enLabel: 'WARDROBE', group: 'detail', hint: '', required: false },
  { key: 'accessories', label: '配饰展示', enLabel: 'ACCESSORIES', group: 'detail', hint: '', required: false },
  { key: 'materials', label: '材质细节', enLabel: 'MATERIALS', group: 'detail', hint: '', required: false },
];

export interface CharacterDossierComposeRequest {
  title?: string;
  theme?: 'light' | 'dark';
  accentColor?: string;
  styleTag?: string;
  slots: Record<string, string>;
  profile?: Record<string, unknown>;
  expressionLabels?: string[];
  swatches?: Record<string, unknown>;
  assetId?: string;
  createAsset?: boolean;
  bindToAsset?: boolean;
  label?: string;
}

export interface CharacterDossierComposeResult {
  kind: 'image';
  status: 'succeeded';
  fileId: string;
  mediaObjectId: string;
  fileIds: string[];
  width: number;
  height: number;
  byteSize: number;
  theme: 'light' | 'dark';
  characterName: string;
  referenceMediaObjectIds: string[];
  assetId?: string;
  assetRevisionId?: string;
  revisionNo?: number;
  message: string;
}
