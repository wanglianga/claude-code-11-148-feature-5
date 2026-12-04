// 文法兼容导出（compat export）的共享类型。
// 该模块只依赖工程内编译器产出的 Grammar 类型；消费器本身（src/consumer/consumer.mjs）
// 是零依赖、不导入本文件的独立实现，双方只通过本文件定义的 JSON DTO 协议对接。

import type { Grammar } from '../types';

/** 兼容文法符号 DTO：nt=非终结符（n 为名字），t=单个 Unicode 标量终结符（v 为值） */
export type CSym = { k: 'nt'; n: string } | { k: 't'; v: string };

export function ntSym(name: string): CSym {
  return { k: 'nt', n: name };
}
export function tSym(value: string): CSym {
  return { k: 't', v: value };
}

/** 原始文法（冻结基础文法）的 JSON DTO */
export interface GrammarDTO {
  nonterminals: string[];
  startSymbol: string;
  rules: SourceRuleDTO[];
}

export interface SourceRuleDTO {
  id: string;
  lhs: string;
  rhs: CSym[];
  sourceLine: number;
  sourceText: string;
}

export function grammarToDTO(g: Grammar): GrammarDTO {
  return {
    nonterminals: [...g.nonterminals],
    startSymbol: g.startSymbol,
    rules: g.productions.map((p) => ({
      id: p.id,
      lhs: p.lhs,
      rhs: p.rhs.map((i) => (i.kind === 'nt' ? ntSym(i.name) : tSym(i.value))),
      sourceLine: p.sourceLine,
      sourceText: p.sourceText,
    })),
  };
}

// ---- 来源回映的小型表达式语言（数据化，随包携带，重读时由 backmap 解释执行）----

/**
 * MapExpr 描述“一条新规则的树”如何翻译成“原文法有限推导树”。
 * - orig：套用一条原文法规则，fills 与该原规则 RHS 逐位对齐；
 * - term：终结符叶子；child：第 i 个新规则右侧非终结符子树（按 NT 出现次序编号）；
 * - hole：上下文模式下的续接洞（左递归旋转用）；
 * - apply：把一个上下文（求值为函数）作用到一棵树；
 * - eps：被 ε 消除删去的可空位置，填入预置的原规则 ε 见证树。
 */
export type MapExpr =
  | { t: 'orig'; prod: string; fills: MapExpr[] }
  | { t: 'term'; value: string }
  | { t: 'child'; i: number }
  | { t: 'hole' }
  | { t: 'apply'; fn: MapExpr; arg: MapExpr }
  | { t: 'eps'; nt: string };

/** 原文法推导树（回映产物），终结符为叶子 */
export type OrigNodeDTO =
  | { k: 'nt'; nt: string; prod: string; children: OrigNodeDTO[] }
  | { k: 'term'; v: string };

export interface SourceStep {
  stage:
    | 'prune'
    | 'epsilon'
    | 'unit'
    | 'unit-contract'
    | 'left-recursion'
    | 'tail-share'
    | 'naming';
  kind: string;
  detail: string;
  originalProdIds?: string[];
  erasedPositions?: number[];
  unitChain?: string[];
}

/** 共享尾部因式分解的跨规则回映句柄（见 transform.ts tail-share 阶段） */
export interface ShareRootHandler {
  kind: 'shareRoot';
  groupId: string;
}
export interface ShareTailHandler {
  kind: 'shareTail';
  groupId: string;
}

export type MapHandler = ShareRootHandler | ShareTailHandler;

export interface MapProgram {
  mode: 'tree' | 'context';
  expr: MapExpr;
}

/** 每条新规则携带的来源映射：要么是自包含程序，要么是共享因式分解句柄 */
export interface RuleMap {
  steps: SourceStep[];
  program?: MapProgram;
  handler?: MapHandler;
}

export interface ShareMemberDTO {
  /** 被替换的阶段规则所携带的完整回映程序（树模式） */
  memberMap: RuleMap;
  /** 该成员后缀符号序列的稳定键 */
  suffixKey: string;
  /** 后缀中 NT 项数量（用于子树对齐） */
  suffixNtCount: number;
  /** 前缀中 NT 项数量 */
  prefixNtCount: number;
}

export interface ShareSourceLink {
  /** 新共享根规则 id（L→pU） */
  rootRuleId: string;
  /** 新共享尾规则 id（U→s） */
  tailRuleId: string;
  /** 被替换的具体阶段规则的完整映射与子树计数 */
  member: ShareMemberDTO;
}

export interface ShareGroupDTO {
  id: string;
  auxName: string;
  /** 新根规则 id 列表（每个 (lhs,前缀) 组一条 L→pU） */
  rootRuleIds: string[];
  /** 共享尾部辅助 U 的规则 id 列表（U→s_j） */
  tailRuleIds: string[];
  /** 每个“根规则选择 × 尾规则选择”对应一条被替换来源规则 */
  links: ShareSourceLink[];
}

/** 兼容文法（消费器协议）DTO */
export interface ConsumerRuleDTO {
  id: string;
  lhs: string;
  rhs: CSym[];
}

export interface ConsumerGrammarDTO {
  nonterminals: string[];
  startSymbol: string;
  rules: ConsumerRuleDTO[];
}

export interface SourceMapDTO {
  version: 1;
  originalProductions: SourceRuleDTO[];
  epsilonWitnesses: Record<string, OrigNodeDTO>;
  rules: Record<string, RuleMap>;
  shareGroups: ShareGroupDTO[];
}

export interface CompatEntry {
  name: string;
  acceptsEmpty: boolean;
  reachable: boolean;
  productive: boolean;
  ruleIds: string[];
}

export interface CompatMetrics {
  ruleCount: number;
  rhsSymbolTotal: number;
  auxNameCount: number;
  auxNames: string[];
  sourceStepCount: number;
  originalRuleCount: number;
  prunedRuleCount: number;
  stageRuleCounts: { stage: string; rules: number; rhsSymbols: number }[];
}

export interface UnconvertedPart {
  stage: string;
  symbol?: string;
  productionId?: string;
  form: string;
  reason: string;
}

export interface NamingSpec {
  /** 不得改名的公共起点列表（每个都可分别调用） */
  publicStarts: string[];
  /** 辅助名合法前缀：生成的辅助名必须以此开头 */
  auxPrefix: string;
  organization: 'inline' | 'shared-tail';
  specVersion: string;
}

export interface BudgetSpec {
  maxRules: number;
  maxRhsSymbols: number;
  maxOps: number;
}

export interface CompatOptions {
  publicStarts: string[];
  auxPrefix: string;
  organization: 'inline' | 'shared-tail';
  budget: BudgetSpec;
  /** 有限对照域：终结符字母表（默认取文法终结符，确定性截断）与最大长度 */
  alphabet?: string[];
  maxLength?: number;
  maxEnumeratedStrings?: number;
  cancel?: { cancelled: boolean };
}

export interface StageReport {
  stage: string;
  title: string;
  /** 该阶段可机器检查的保持语言说明 */
  invariant: string;
  before: { rules: number; rhsSymbols: number };
  after: { rules: number; rhsSymbols: number };
  notes: string[];
}

export interface StructureIssue {
  code: 'empty-rhs' | 'unit-rule' | 'left-corner-self-loop' | 'left-corner-cycle' | 'undeclared-nt' | 'bad-symbol';
  message: string;
  ruleId?: string;
  cycle?: string[];
}

export interface StructureResult {
  ok: boolean;
  issues: StructureIssue[];
  leftCornerEdges: { from: string; to: string; ruleId: string }[];
  cycles: string[][];
}

export interface DomainMismatch {
  start: string;
  input: string;
  originalAccepted: boolean;
  compatAccepted: boolean;
}

export interface RemapCheck {
  start: string;
  input: string;
  newRulePath: string[];
  leafString: string;
  remappedLeafString: string;
  ok: boolean;
  error?: string;
}

export interface VerificationReport {
  reportVersion: string;
  generatedAt: string;
  consumerVersion: string;
  domain: {
    alphabet: string[];
    maxLength: number;
    totalStrings: number;
    alphabetTruncated: boolean;
    note: string;
  };
  startsCompared: string[];
  totalCompared: number;
  matched: number;
  mismatches: DomainMismatch[];
  allAcceptanceMatch: boolean;
  remapChecked: number;
  remapSucceeded: number;
  remapFailures: RemapCheck[];
  structure: StructureResult;
  /** 独立消费器（consumer.mjs）自身结构验证是否通过（与应用侧检查交叉一致） */
  consumerStructureOk: boolean;
  metricsRechecked: boolean;
  conclusion: 'pass-domain-limited' | 'fail';
  disclaimer: string;
}

/** 兼容 JSON 包：两份文法 + 四套持版规格/结果/报告 + 阶段 + 标志 + 映射 */
export interface CompatPackage {
  format: 'grammar-forest-workbench/compat';
  formatVersion: 1;
  packageVersion: string;
  createdAt: string;
  transformSpec: {
    id: 'cfgt-compat-transform';
    version: 1;
    organization: CompatOptions['organization'];
    budget: BudgetSpec;
  };
  namingSpec: NamingSpec;
  source: {
    draft: string;
    draftFingerprint: string;
    draftVersion: number;
    grammar: GrammarDTO;
  };
  result: {
    status: 'complete' | 'incomplete';
    grammar: ConsumerGrammarDTO;
    defaultStart: string;
    entries: CompatEntry[];
    acceptsEmpty: Record<string, boolean>;
    metrics: CompatMetrics;
    stages: StageReport[];
    sourceMap: SourceMapDTO;
    unconvertedParts: UnconvertedPart[];
    contentHash: string;
  };
  verification?: VerificationReport;
}

export type GenerateOutcome =
  | { outcome: 'complete'; package: CompatPackage }
  | { outcome: 'incomplete'; package: CompatPackage }
  | { outcome: 'cancelled'; reason: string };
