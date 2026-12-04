// 兼容包的“重读从零验证”：
//  1) 应用侧结构校验 + 独立消费器自身结构校验（先验证后解析）；
//  2) 在明确有限域（小终结符字母表、长度 ≤ 6 的全部串）上，用工程内 ForestParser
//     作为原文法接受性预言机、用独立消费器解析新文法，逐串比对整串接受性；
//  3) 对域内每个被新文法接受的非空串，取消费器给出的一棵新树，按包内来源映射
//     回映为原规则有限树，校验叶串与原规则结构；
//  4) 重算指标与映射键完整性。
// 结论只声明“该有限域内一致”，绝不把有限枚举称为一般等价证明。

import { compileGrammar } from '../compiler';
import { tokenizeScalars } from '../tokens';
import { ForestParser } from '../parser';
// 独立只读消费器：零依赖 .mjs，与本模块不共享任何实现（结构验证与新文法解析都走它）
import {
  validateConsumerGrammar as consumerValidate,
  parseConsumer as consumerParse,
  CONSUMER_VERSION,
} from '../../consumer/consumer.mjs';
import { backmapConsumerTree, validateOrigTree, type ConsTreeNode } from './backmap';
import { validateCompatStructure } from './structure';
import { REPORT_SPEC_VERSION } from './versions';
import type {
  CompatPackage,
  DomainMismatch,
  OrigNodeDTO,
  RemapCheck,
  VerificationReport,
} from './types';
import type { Grammar as WorkbenchGrammar } from '../types';

// 消费器 mjs 在 allowJs 下推断为宽松类型；这里只声明我们用到的最小形状
interface ConsumerValidation {
  ok: boolean;
  issues: { code: string; message: string; ruleId?: string; cycle?: string[] }[];
  cycles: string[][];
}
interface ConsumerParseResult {
  accepted: boolean;
  valid: boolean;
  tree: ConsTreeNode | null;
  error?: string;
}
const validateWithConsumer = consumerValidate as unknown as (g: unknown) => ConsumerValidation;
const parseWithConsumer = consumerParse as unknown as (
  g: unknown,
  start: string,
  input: string,
  opts?: { acceptsEmpty?: boolean },
) => ConsumerParseResult;
const consumerVersion = String(CONSUMER_VERSION ?? 'consumer-1.0.0');

export interface VerifyOptions {
  nowIso?: string;
  alphabet?: string[];
  maxLength?: number;
  maxEnumeratedStrings?: number;
  maxMismatches?: number;
  maxRemapFailures?: number;
}

const ALPHABET_CAP = 6;
const DEFAULT_MAX_LENGTH = 6;
const DEFAULT_MAX_STRINGS = 200_000;

/** 从原文法终结符出现频次确定性推导小字母表（超出上限按频次/码点截断） */
export function deriveAlphabet(pkg: CompatPackage): { alphabet: string[]; truncated: boolean } {
  const freq = new Map<string, number>();
  for (const rule of pkg.source.grammar.rules) {
    for (const s of rule.rhs) {
      if (s.k === 't') freq.set(s.v, (freq.get(s.v) ?? 0) + 1);
    }
  }
  const all = [...freq.keys()].sort((a, b) => {
    const ca = a.codePointAt(0) ?? 0;
    const cb = b.codePointAt(0) ?? 0;
    if ((freq.get(b) ?? 0) !== (freq.get(a) ?? 0)) return (freq.get(b) ?? 0) - (freq.get(a) ?? 0);
    return ca - cb;
  });
  if (all.length <= ALPHABET_CAP) return { alphabet: all, truncated: false };
  return { alphabet: all.slice(0, ALPHABET_CAP), truncated: true };
}

/** 生成字母表上长度 0..maxLength 的全部串（长度升序，同长按字母表序的混合进制） */
export function enumerateStrings(alphabet: string[], maxLength: number): string[] {
  const out: string[] = [''];
  let level = [''];
  for (let len = 1; len <= maxLength; len++) {
    const next: string[] = [];
    for (const prefix of level) {
      for (const sym of alphabet) next.push(prefix + sym);
    }
    out.push(...next);
    level = next;
  }
  return out;
}

/** 原文法预言机：按指定公共起点构造入口变体（稿中 START 只是默认公共口之一） */
function originalAccepts(origGrammar: WorkbenchGrammar, input: string, start: string): boolean {
  const tz = tokenizeScalars(input);
  if (!tz.ok) throw new Error('包内原文法分词失败：' + tz.error.message);
  const entryGrammar: WorkbenchGrammar =
    origGrammar.startSymbol === start ? origGrammar : { ...origGrammar, startSymbol: start };
  const result = new ForestParser(entryGrammar, tz.tokens, { maxEvents: 2000 }).runToEnd();
  return result.accepted;
}

export async function verifyCompatPackage(pkg: CompatPackage, opts: VerifyOptions = {}): Promise<VerificationReport> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const domainMaxLength = opts.maxLength ?? DEFAULT_MAX_LENGTH;
  const maxStrings = opts.maxEnumeratedStrings ?? DEFAULT_MAX_STRINGS;
  const maxMismatches = opts.maxMismatches ?? 50;
  const maxRemapFailures = opts.maxRemapFailures ?? 50;

  // 1) 结构验证（应用侧 TS 实现 + 独立消费器 mjs 实现，交叉一致）
  const structure = validateCompatStructure(pkg.result.grammar);
  const consumerValidation = validateWithConsumer(pkg.result.grammar);
  const consumerStructureOk = consumerValidation.ok && structure.ok;

  // 指标/映射完整性重算
  const g = pkg.result.grammar;
  const recomputedRules = g.rules.length;
  const recomputedSymbols = g.rules.reduce((s, r) => s + r.rhs.length, 0);
  const mapIds = new Set(Object.keys(pkg.result.sourceMap.rules));
  const mapComplete = g.rules.every((r) => mapIds.has(r.id));
  const metricsRechecked =
    pkg.result.metrics.ruleCount === recomputedRules &&
    pkg.result.metrics.rhsSymbolTotal === recomputedSymbols &&
    mapComplete;

  // 2) 有限域
  const derived = opts.alphabet ? { alphabet: opts.alphabet, truncated: false } : deriveAlphabet(pkg);
  let alphabet = derived.alphabet;
  let strings = enumerateStrings(alphabet, domainMaxLength);
  let domainNote = `字母表 ${JSON.stringify(alphabet)} 上长度 0..${domainMaxLength} 的全部串，共 ${strings.length} 个；仅验证此有限域，不是一般等价证明。`;
  if (strings.length > maxStrings) {
    let L = domainMaxLength;
    while (L > 0 && enumerateStrings(alphabet, L).length > maxStrings) L -= 1;
    strings = enumerateStrings(alphabet, L);
    domainNote = `原计划长度 0..${domainMaxLength} 超预算，收缩为长度 0..${L}（字母表 ${JSON.stringify(alphabet)}），共 ${strings.length} 个；仅验证此有限域。`;
  }
  if (derived.truncated) {
    domainNote = `原文法终结符超过 ${ALPHABET_CAP} 个，按出现频次/码点截取小字母表 ${JSON.stringify(alphabet)}（已省略其余终结符）；` + domainNote;
  }
  const domain = {
    alphabet: [...alphabet],
    maxLength: domainMaxLength,
    totalStrings: strings.length,
    alphabetTruncated: derived.truncated,
    note: domainNote,
  };

  const mismatches: DomainMismatch[] = [];
  const remapFailures: RemapCheck[] = [];
  let totalCompared = 0;
  let matched = 0;
  let remapChecked = 0;
  let remapSucceeded = 0;
  const starts = pkg.namingSpec.publicStarts;

  // 冻结原文法只编译一次；每个公共起点用 startSymbol 变体分别作为预言机入口
  const origCompiled = compileGrammar(pkg.source.draft, pkg.source.draftVersion);
  if (!origCompiled.eligible || !origCompiled.grammar) {
    return {
      reportVersion: REPORT_SPEC_VERSION,
      generatedAt: nowIso,
      consumerVersion,
      domain,
      startsCompared: [...starts],
      totalCompared: 0,
      matched: 0,
      mismatches: [
        {
          start: starts[0] ?? '',
          input: '',
          originalAccepted: false,
          compatAccepted: false,
        },
      ],
      allAcceptanceMatch: false,
      remapChecked: 0,
      remapSucceeded: 0,
      remapFailures: [],
      structure,
      consumerStructureOk,
      metricsRechecked,
      conclusion: 'fail',
      disclaimer: '包内冻结原文法无法编译，重读验证失败。',
    };
  }
  const origGrammar = origCompiled.grammar;

  await Promise.resolve(); // 保持 async 边界，调用方可在生成间隙渲染

  for (const start of starts) {
    const flag = pkg.result.acceptsEmpty[start] ?? false;
    for (const input of strings) {
      totalCompared += 1;
      let origAccepted: boolean;
      try {
        origAccepted = originalAccepts(origGrammar, input, start);
      } catch {
        mismatches.push({ start, input, originalAccepted: false, compatAccepted: false });
        if (mismatches.length >= maxMismatches) break;
        continue;
      }
      const cons = parseWithConsumer(g, start, input, { acceptsEmpty: flag });
      const compatAccepted = cons.accepted;
      if (origAccepted === compatAccepted) {
        matched += 1;
      } else if (mismatches.length < maxMismatches) {
        mismatches.push({ start, input, originalAccepted: origAccepted, compatAccepted });
      }

      // 3) 新树→原树回映（仅非空且消费器给出树）
      if (compatAccepted && input.length > 0 && cons.tree) {
        remapChecked += 1;
        const br = backmapConsumerTree(cons.tree, pkg.result.sourceMap, input);
        if (!br.ok) {
          if (remapFailures.length < maxRemapFailures) {
            remapFailures.push({
              start,
              input,
              newRulePath: [],
              leafString: input,
              remappedLeafString: '',
              ok: false,
              error: br.error,
            });
          }
          continue;
        }
        const structErr = validateOrigTree(br.tree, pkg.result.sourceMap.originalProductions);
        if (structErr) {
          if (remapFailures.length < maxRemapFailures) {
            remapFailures.push({
              start,
              input,
              newRulePath: br.rulePath,
              leafString: input,
              remappedLeafString: br.leaf,
              ok: false,
              error: structErr,
            });
          }
          continue;
        }
        remapSucceeded += 1;
      }
    }
    if (mismatches.length >= maxMismatches) break;
  }

  const expectedComparisons = starts.length * strings.length;
  const allAcceptanceMatch = mismatches.length === 0 && totalCompared === expectedComparisons;
  const pass = consumerStructureOk && metricsRechecked && allAcceptanceMatch && remapFailures.length === 0;

  return {
    reportVersion: REPORT_SPEC_VERSION,
    generatedAt: nowIso,
    consumerVersion,
    domain,
    startsCompared: [...starts],
    totalCompared,
    matched,
    mismatches,
    allAcceptanceMatch,
    remapChecked,
    remapSucceeded,
    remapFailures,
    structure,
    consumerStructureOk,
    metricsRechecked,
    conclusion: pass ? 'pass-domain-limited' : 'fail',
    disclaimer:
      '本报告仅对上述明确有限域（小字母表、长度≤6 的全部串）做整串接受性对照与全域树回映；有限枚举不是一般语言等价证明。转换各阶段的保持语言说明见包内 result.stages。',
  };
}

/** 供 UI/CLI 对已导入包做单串回映演示 */
export type RemapDemoResult =
  | { ok: true; leaf: string; origTree: OrigNodeDTO; rulePath: string[]; sourceStepCount: number }
  | { ok: false; error: string };

export function remapOneString(pkg: CompatPackage, start: string, input: string): RemapDemoResult {
  const g = pkg.result.grammar;
  const flag = pkg.result.acceptsEmpty[start] ?? false;
  const cons = parseWithConsumer(g, start, input, { acceptsEmpty: flag });
  if (!cons.valid) return { ok: false, error: '消费器结构验证未通过：' + cons.error };
  if (!cons.accepted || !cons.tree) return { ok: false, error: `新文法不接受串 ${JSON.stringify(input)}` };
  const br = backmapConsumerTree(cons.tree, pkg.result.sourceMap, input);
  if (!br.ok) return { ok: false, error: br.error };
  const structErr = validateOrigTree(br.tree, pkg.result.sourceMap.originalProductions);
  if (structErr) return { ok: false, error: '原树结构校验失败：' + structErr };
  return {
    ok: true,
    leaf: br.leaf,
    origTree: br.tree,
    rulePath: br.rulePath,
    sourceStepCount: br.sourceStepCount,
  };
}
