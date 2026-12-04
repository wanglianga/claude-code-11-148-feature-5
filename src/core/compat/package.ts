// 兼容 JSON 包的装配、序列化与读回校验入口。
// 包内携带：冻结原文法（稿文+DTO+指纹）、命名/公共口规格（独立持版）、
// 转换规格与各阶段报告、新文法、acceptsEmpty 标志、数据化来源映射、指标、（可选）验证报告。

import { compileGrammar } from '../compiler';
import { grammarFingerprint } from '../serialize';
import { runTransform, type TransformRun, type WRule } from './transform';
import {
  COMPAT_FORMAT,
  COMPAT_FORMAT_VERSION,
  DEFAULT_BUDGET,
  NAMING_SPEC_VERSION,
  TRANSFORM_SPEC_ID,
  TRANSFORM_SPEC_VERSION,
} from './versions';
import { grammarToDTO, type CompatPackage, type CompatOptions, type GenerateOutcome, type SourceMapDTO } from './types';
import { verifyCompatPackage } from './verify';

export { COMPAT_FORMAT, COMPAT_FORMAT_VERSION, DEFAULT_BUDGET };

export function defaultCompatOptions(publicStart: string): CompatOptions {
  return {
    publicStarts: [publicStart],
    auxPrefix: 'Aux',
    organization: 'inline',
    budget: { ...DEFAULT_BUDGET },
    maxLength: 6,
    maxEnumeratedStrings: 200000,
  };
}

export interface GenerateArgs {
  draft: string;
  draftVersion?: number;
  options: CompatOptions;
  nowIso?: string;
  /** 生成后立即跑有限对照+回映验证（UI/CLI 默认 true；测试可关） */
  verify?: boolean;
}

/** 从当前编辑稿生成兼容包；纯函数式：不触碰编辑器状态，不执行稿内任何脚本 */
export async function generateCompatPackage(args: GenerateArgs): Promise<GenerateOutcome> {
  const nowIso = args.nowIso ?? new Date().toISOString();
  const compiled = compileGrammar(args.draft, args.draftVersion ?? 1);
  if (!compiled.eligible || !compiled.grammar) {
    return {
      outcome: 'incomplete',
      package: buildRejectedPackage(args, nowIso, compiled.diagnostics.map((d) => d.message).join('；')),
    };
  }
  const g = compiled.grammar;

  // 命名/公共口规格校验
  const badStart = args.options.publicStarts.find((s) => !g.nonterminals.includes(s));
  if (badStart) {
    return {
      outcome: 'incomplete',
      package: buildRejectedPackage(args, nowIso, `公共起点 “${badStart}” 不在原文法 NT 声明中`),
    };
  }
  if (args.options.publicStarts.length === 0) {
    return { outcome: 'incomplete', package: buildRejectedPackage(args, nowIso, '公共起点列表不能为空') };
  }

  const run: TransformRun = runTransform(g, args.options);
  if (run.status === 'cancelled') {
    return { outcome: 'cancelled', reason: '转换被取消：原文法编辑稿未被修改，可调整后重新生成' };
  }

  const pkg = assemblePackage({ args, draftVersion: args.draftVersion ?? 1, draftFingerprint: grammarFingerprint(args.draft), run, nowIso });

  if (run.status === 'incomplete') {
    pkg.result.status = 'incomplete';
    return { outcome: 'incomplete', package: pkg };
  }

  if (args.verify !== false) {
    pkg.verification = await verifyCompatPackage(pkg, { nowIso });
  }
  return { outcome: 'complete', package: pkg };
}

function buildRejectedPackage(args: GenerateArgs, nowIso: string, reason: string): CompatPackage {
  const compiled = compileGrammar(args.draft, args.draftVersion ?? 1);
  const dto = compiled.grammar ? grammarToDTO(compiled.grammar) : { nonterminals: [], startSymbol: '', rules: [] };
  const emptyMap: SourceMapDTO = { version: 1, originalProductions: dto.rules, epsilonWitnesses: {}, rules: {}, shareGroups: [] };
  return {
    format: COMPAT_FORMAT,
    formatVersion: COMPAT_FORMAT_VERSION,
    packageVersion: `compat-rejected-${grammarFingerprint(args.draft).slice(0, 12)}`,
    createdAt: nowIso,
    transformSpec: {
      id: TRANSFORM_SPEC_ID,
      version: TRANSFORM_SPEC_VERSION,
      organization: args.options.organization,
      budget: { ...args.options.budget },
    },
    namingSpec: {
      publicStarts: args.options.publicStarts,
      auxPrefix: args.options.auxPrefix,
      organization: args.options.organization,
      specVersion: NAMING_SPEC_VERSION,
    },
    source: {
      draft: args.draft,
      draftFingerprint: grammarFingerprint(args.draft),
      draftVersion: args.draftVersion ?? 1,
      grammar: dto,
    },
    result: {
      status: 'incomplete',
      grammar: { nonterminals: [], startSymbol: args.options.publicStarts[0] ?? '', rules: [] },
      defaultStart: args.options.publicStarts[0] ?? '',
      entries: [],
      acceptsEmpty: {},
      metrics: {
        ruleCount: 0,
        rhsSymbolTotal: 0,
        auxNameCount: 0,
        auxNames: [],
        sourceStepCount: 0,
        originalRuleCount: dto.rules.length,
        prunedRuleCount: 0,
        stageRuleCounts: [],
      },
      stages: [],
      sourceMap: emptyMap,
      unconvertedParts: [
        { stage: 'parse', form: args.draft.split('\n').slice(0, 3).join(' / '), reason },
      ],
      contentHash: grammarFingerprint(`${reason}:${args.draft}`),
    },
  };
}

interface AssembleArgs {
  args: GenerateArgs;
  draftVersion: number;
  draftFingerprint: string;
  run: TransformRun;
  nowIso: string;
}

function assemblePackage(a: AssembleArgs): CompatPackage {
  const { args, run } = a;
  const gDTO = grammarToDTO(compileGrammar(args.draft, a.draftVersion).grammar as NonNullable<ReturnType<typeof compileGrammar>['grammar']>);

  // 最终 NT 声明顺序：原文法声明序（全部保留，公共起点必在其中）+ 已提交辅助名（生成序）
  const ntNames = [...gDTO.nonterminals];
  for (const aux of run.auxNames) if (!ntNames.includes(aux)) ntNames.push(aux);

  const cg = {
    nonterminals: ntNames,
    startSymbol: args.options.publicStarts[0] as string,
    rules: run.rules.map((w: WRule) => ({ id: w.id, lhs: w.lhs, rhs: w.rhs })),
  };

  const sourceMap: SourceMapDTO = {
    version: 1,
    originalProductions: gDTO.rules,
    epsilonWitnesses: run.analysis.epsilonWitnesses,
    rules: Object.fromEntries(run.rules.map((w) => [w.id, w.map])),
    shareGroups: run.shareGroups,
  };

  const entries = args.options.publicStarts.map((name) => ({
    name,
    acceptsEmpty: run.analysis.nullable.has(name),
    reachable: run.analysis.reachable.has(name),
    productive: run.analysis.productive.has(name),
    ruleIds: run.rules.filter((w) => w.lhs === name).map((w) => w.id),
  }));
  const acceptsEmpty: Record<string, boolean> = {};
  for (const e of entries) acceptsEmpty[e.name] = e.acceptsEmpty;

  const rhsSymbolTotal = run.rules.reduce((s, w) => s + w.rhs.length, 0);
  let sourceStepCount = 0;
  for (const w of run.rules) sourceStepCount += w.map.steps.length;
  for (const grp of run.shareGroups) {
    for (const link of grp.links) sourceStepCount += link.member.memberMap.steps.length;
  }
  const prunedRuleCount = run.stages[0] ? gDTO.rules.length - run.stages[0].after.rules : 0;

  const metrics = {
    ruleCount: run.rules.length,
    rhsSymbolTotal,
    auxNameCount: run.auxNames.length,
    auxNames: [...run.auxNames],
    sourceStepCount,
    originalRuleCount: gDTO.rules.length,
    prunedRuleCount,
    stageRuleCounts: run.stages.map((s) => ({ stage: s.stage, rules: s.after.rules, rhsSymbols: s.after.rhsSymbols })),
  };

  const contentHash = grammarFingerprint(
    JSON.stringify({ cg, sourceMap, naming: args.options.publicStarts, prefix: args.options.auxPrefix, org: args.options.organization }),
  );

  return {
    format: COMPAT_FORMAT,
    formatVersion: COMPAT_FORMAT_VERSION,
    packageVersion: `compat-${contentHash.slice(0, 12)}`,
    createdAt: a.nowIso,
    transformSpec: {
      id: TRANSFORM_SPEC_ID,
      version: TRANSFORM_SPEC_VERSION,
      organization: args.options.organization,
      budget: { ...args.options.budget },
    },
    namingSpec: {
      publicStarts: [...args.options.publicStarts],
      auxPrefix: args.options.auxPrefix,
      organization: args.options.organization,
      specVersion: NAMING_SPEC_VERSION,
    },
    source: {
      draft: args.draft,
      draftFingerprint: a.draftFingerprint,
      draftVersion: a.draftVersion,
      grammar: gDTO,
    },
    result: {
      status: run.status === 'complete' ? 'complete' : 'incomplete',
      grammar: cg,
      defaultStart: args.options.publicStarts[0] as string,
      entries,
      acceptsEmpty,
      metrics,
      stages: run.stages,
      sourceMap,
      unconvertedParts: run.unconverted,
      contentHash,
    },
  };
}

/** 读回兼容包：只做格式与基本结构校验；真正的“从零验证”由 verifyCompatPackage 执行 */
export function parseCompatPackage(data: unknown): { ok: true; pkg: CompatPackage } | { ok: false; error: string } {
  if (!data || typeof data !== 'object') return { ok: false, error: '兼容包不是 JSON 对象' };
  const p = data as Partial<CompatPackage>;
  if (p.format !== COMPAT_FORMAT) {
    return { ok: false, error: `格式标识不匹配：${String(p.format)}（期望 ${COMPAT_FORMAT}）` };
  }
  if (p.formatVersion !== COMPAT_FORMAT_VERSION) {
    return { ok: false, error: `兼容包版本不支持：${String(p.formatVersion)}` };
  }
  if (!p.source || typeof p.source.draft !== 'string' || !p.source.grammar) {
    return { ok: false, error: '兼容包缺少 source.draft / source.grammar（两份文法中的原文法）' };
  }
  if (!p.result || !p.result.grammar || !Array.isArray(p.result.grammar.rules)) {
    return { ok: false, error: '兼容包缺少 result.grammar.rules（转换后文法）' };
  }
  if (!p.result.sourceMap || p.result.sourceMap.version !== 1) {
    return { ok: false, error: '兼容包缺少 version=1 的来源映射 sourceMap' };
  }
  if (!p.namingSpec || !Array.isArray(p.namingSpec.publicStarts) || p.namingSpec.publicStarts.length === 0) {
    return { ok: false, error: '兼容包缺少命名/公共口规格 namingSpec.publicStarts' };
  }
  return { ok: true, pkg: p as CompatPackage };
}
