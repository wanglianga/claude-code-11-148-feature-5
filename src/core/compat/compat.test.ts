import { describe, expect, it } from 'vitest';
import { compileGrammar } from '../compiler';
import { grammarFingerprint } from '../serialize';
import { generateCompatPackage, parseCompatPackage, defaultCompatOptions } from './package';
import { verifyCompatPackage, remapOneString } from './verify';
import { runTransform } from './transform';
import { DEFAULT_BUDGET } from './versions';
import { validateConsumerGrammar, parseConsumer } from '../../consumer/consumer.mjs';
import type { CompatOptions, CompatPackage } from './types';

const FIXED_NOW = '2026-12-04T00:00:00.000Z';

async function gen(
  draft: string,
  patch: Partial<CompatOptions> = {},
  verify = false,
): Promise<{ outcome: string; pkg?: CompatPackage; error?: string }> {
  const compiled = compileGrammar(draft, 1);
  if (!compiled.eligible || !compiled.grammar) {
    throw new Error('测试草稿不可编译: ' + compiled.diagnostics.map((d) => d.message).join('；'));
  }
  const options: CompatOptions = {
    ...defaultCompatOptions(compiled.grammar.startSymbol),
    ...patch,
    budget: { ...DEFAULT_BUDGET, ...(patch.budget ?? {}) },
  };
  const out = await generateCompatPackage({ draft, draftVersion: 1, options, nowIso: FIXED_NOW, verify });
  if (out.outcome === 'cancelled') return { outcome: 'cancelled' };
  return { outcome: out.outcome, pkg: out.package };
}

function expectCleanConsumer(pkg: CompatPackage) {
  const v = validateConsumerGrammar(pkg.result.grammar);
  expect(v.ok, JSON.stringify(v.issues, null, 2)).toBe(true);
  return v;
}

describe('题目示例 A→Aa|b：直接左递归规范右递归稿', () => {
  const DRAFT = `NT: A
START: A
#rec A -> A "a"
#base A -> "b"
`;

  it('生成 4 规则/6 右侧符号/1 辅助，结构约束全部满足，空串标志为 false', async () => {
    const r = await gen(DRAFT, { auxPrefix: 'T', organization: 'inline' }, true);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.metrics.ruleCount).toBe(4);
    expect(pkg.result.metrics.rhsSymbolTotal).toBe(6);
    expect(pkg.result.metrics.auxNameCount).toBe(1);
    expect(pkg.result.entries[0]!.acceptsEmpty).toBe(false);
    // 候选辅助名 = 前缀 + 词干 A => TA（命名规则由规格决定，不硬写示例 T）
    const aux = pkg.result.metrics.auxNames[0]!;
    expect(aux.startsWith('T')).toBe(true);
    const byLhs = new Map<string, typeof pkg.result.grammar.rules>();
    for (const rule of pkg.result.grammar.rules) {
      const list = byLhs.get(rule.lhs) ?? [];
      list.push(rule);
      byLhs.set(rule.lhs, list);
    }
    const aRules = byLhs.get('A')!;
    expect(aRules).toHaveLength(2); // A->b 与 A->bTA
    expect(aRules.some((x) => x.rhs.length === 1 && x.rhs[0]!.k === 't' && (x.rhs[0] as { v: string }).v === 'b')).toBe(true);
    expect(aRules.some((x) => x.rhs.length === 2 && x.rhs[1]!.k === 'nt' && x.rhs[1]!.n === aux)).toBe(true);
    const tRules = byLhs.get(aux)!;
    expect(tRules).toHaveLength(2); // TA->a 与 TA->a TA
    expect(tRules.some((x) => x.rhs.length === 1 && x.rhs[0]!.k === 't' && (x.rhs[0] as { v: string }).v === 'a')).toBe(true);
    expect(tRules.some((x) => x.rhs.length === 2 && x.rhs[1]!.k === 'nt' && x.rhs[1]!.n === aux)).toBe(true);

    // 默认有限域（字母表 {a,b}，长度≤6 共 127 串）全量对照通过
    const report = pkg.verification!;
    expect(report.conclusion).toBe('pass-domain-limited');
    expect(report.domain.totalStrings).toBe(127);
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.mismatches).toHaveLength(0);
    expect(report.remapFailures).toHaveLength(0);
    expect(report.remapSucceeded).toBeGreaterThan(0);
    // 消费器直接判定关键串
    const p = (s: string) => parseConsumer(pkg.result.grammar, 'A', s, { acceptsEmpty: false });
    expect(p('b').accepted).toBe(true);
    expect(p('ba').accepted).toBe(true);
    expect(p('baaa').accepted).toBe(true);
    expect(p('a').accepted).toBe(false);
    expect(p('ab').accepted).toBe(false);
    expect(p('').accepted).toBe(false);
    // 来源回映 baa -> 原 A->Aa 链 -> A->b，叶串一致
    const rm = remapOneString(pkg, 'A', 'baa');
    expect(rm.ok).toBe(true);
    if (rm.ok) expect(rm.leaf).toBe('baa');
  });

  it('包可 JSON 序列化并从零重读验证（不依赖生成时内存）', async () => {
    const r = await gen(DRAFT, { auxPrefix: 'Aux' }, false);
    const text = JSON.stringify(r.pkg);
    const reparsed = parseCompatPackage(JSON.parse(text));
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    const report = await verifyCompatPackage(reparsed.pkg, { nowIso: FIXED_NOW, maxLength: 4 });
    expect(report.conclusion).toBe('pass-domain-limited');
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.remapFailures).toHaveLength(0);
  });
});

describe('C/D 公共起点：inline 与 shared-tail 两种组织的大小/回映差异', () => {
  const DRAFT = `NT: C, D
START: C
C -> "b" "x"
C -> "b" "y"
D -> "c" "x"
D -> "c" "y"
`;
  const starts = ['C', 'D'];

  it('inline：4 规则、右侧共 8 符号、0 辅助，每个起点独立可调用', async () => {
    const r = await gen(DRAFT, { publicStarts: starts, organization: 'inline', auxPrefix: 'Aux' }, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.metrics.ruleCount).toBe(4);
    expect(pkg.result.metrics.rhsSymbolTotal).toBe(8);
    expect(pkg.result.metrics.auxNameCount).toBe(0);
    expect(pkg.result.entries.map((e) => e.name)).toEqual(['C', 'D']);
    for (const s of ['bx', 'by']) expect(parseConsumer(pkg.result.grammar, 'C', s).accepted).toBe(true);
    for (const s of ['cx', 'cy']) expect(parseConsumer(pkg.result.grammar, 'D', s).accepted).toBe(true);
    for (const s of ['bx', 'cx']) {
      const rm = remapOneString(pkg, s[0] === 'b' ? 'C' : 'D', s);
      expect(rm.ok, rm.ok ? '' : rm.error).toBe(true);
    }
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW, maxLength: 4 });
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.mismatches).toHaveLength(0);
    expect(report.remapFailures).toHaveLength(0);
  });

  it('shared-tail：同为 4 规则但右侧 6 符号、多 1 辅助，回映多一次尾展开', async () => {
    const r = await gen(DRAFT, { publicStarts: starts, organization: 'shared-tail', auxPrefix: 'Aux' }, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.metrics.ruleCount).toBe(4);
    expect(pkg.result.metrics.rhsSymbolTotal).toBe(6);
    expect(pkg.result.metrics.auxNameCount).toBe(1);
    const U = pkg.result.metrics.auxNames[0]!;
    expect(U).toMatch(/^Aux/);
    const lhs = new Map(pkg.result.grammar.rules.map((x) => [x.id, x.lhs]));
    expect(pkg.result.grammar.rules.filter((x) => x.lhs === U)).toHaveLength(2); // U->x|y
    expect(pkg.result.grammar.rules.filter((x) => x.lhs === 'C')).toHaveLength(1); // C->bU
    expect(pkg.result.grammar.rules.filter((x) => x.lhs === 'D')).toHaveLength(1); // D->cU
    expect(pkg.result.sourceMap.shareGroups).toHaveLength(1);
    const group = pkg.result.sourceMap.shareGroups[0]!;
    expect(group.links).toHaveLength(4); // 2 根 × 2 尾 -> 4 条原来源
    // 回映每一个具体串
    for (const [start, s] of [['C', 'bx'], ['C', 'by'], ['D', 'cx'], ['D', 'cy']] as const) {
      const rm = remapOneString(pkg, start, s);
      expect(rm.ok, rm.ok ? '' : rm.error).toBe(true);
      if (rm.ok) expect(rm.leaf).toBe(s);
    }
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW, maxLength: 4 });
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.remapSucceeded).toBeGreaterThanOrEqual(4);
    expect(report.remapFailures).toHaveLength(0);
    void lhs;
  });

  it('两个不同后缀集的共享桶产生稳定且互不合并的辅助名 AuxTail / AuxTail_2', async () => {
    const draft = `NT: P, Q, R, S
START: P
P -> "p" "x"
P -> "p" "y"
Q -> "q" "x"
Q -> "q" "y"
R -> "r" "u"
R -> "r" "v"
S -> "s" "u"
S -> "s" "v"
`;
    const r1 = await gen(draft, { publicStarts: ['P', 'Q', 'R', 'S'], organization: 'shared-tail', auxPrefix: 'Aux' }, false);
    const r2 = await gen(draft, { publicStarts: ['P', 'Q', 'R', 'S'], organization: 'shared-tail', auxPrefix: 'Aux' }, false);
    expect(r1.outcome).toBe('complete');
    const names = r1.pkg!.result.metrics.auxNames;
    expect(names).toEqual(['AuxTail', 'AuxTail_2']);
    expectCleanConsumer(r1.pkg!);
    // 稳定性：同稿同规格两次生成内容哈希一致
    expect(r1.pkg!.packageVersion).toBe(r2.pkg!.packageVersion);
    expect(JSON.stringify(r1.pkg!.result.grammar)).toBe(JSON.stringify(r2.pkg!.result.grammar));
    const report = await verifyCompatPackage(r1.pkg!, { nowIso: FIXED_NOW, maxLength: 3 });
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.remapFailures).toHaveLength(0);
  });
});

describe('必覆盖场景：仅空串 / 空语言 / 互相单位循环 / 间接左递归 / 重名辅助 / 取消恢复', () => {
  it('仅空串 S->ε：acceptsEmpty=true，新文法无规则，消费器只经标志接受空串', async () => {
    const draft = `NT: S
START: S
S ->
`;
    const r = await gen(draft, {}, true);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.entries[0]!.acceptsEmpty).toBe(true);
    expect(pkg.result.grammar.rules).toHaveLength(0);
    const v = validateConsumerGrammar(pkg.result.grammar);
    expect(v.ok).toBe(true);
    expect(parseConsumer(pkg.result.grammar, 'S', '', { acceptsEmpty: true }).accepted).toBe(true);
    expect(parseConsumer(pkg.result.grammar, 'S', 'a', { acceptsEmpty: true }).accepted).toBe(false);
    expect(parseConsumer(pkg.result.grammar, 'S', '', { acceptsEmpty: false }).accepted).toBe(false);
    const report = pkg.verification!;
    expect(report.domain.totalStrings).toBe(1); // 无终结符 => 域只有空串
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.conclusion).toBe('pass-domain-limited');
  });

  it('仅空串的传递形态 S->A, A->ε 同样正确（ε 见证树回映）', async () => {
    const draft = `NT: S, A
START: S
S -> A
A ->
`;
    const r = await gen(draft, {}, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.entries[0]!.acceptsEmpty).toBe(true);
    // ε 见证树存在且为 A->ε
    expect(pkg.result.sourceMap.epsilonWitnesses['A']).toMatchObject({ k: 'nt', nt: 'A', prod: 'L4' });
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW });
    expect(report.allAcceptanceMatch).toBe(true);
  });

  it('空语言 S->A, A->S（无任何终串）：裁剪后无规则且 acceptsEmpty=false，全域拒绝一致', async () => {
    const draft = `NT: S, A
START: S
S -> A
A -> S
`;
    const r = await gen(draft, {}, true);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.entries[0]!.acceptsEmpty).toBe(false);
    expect(pkg.result.grammar.rules).toHaveLength(0);
    expect(pkg.verification!.allAcceptanceMatch).toBe(true);
    expect(pkg.verification!.matched).toBe(1); // 仅空串
    expect(parseConsumer(pkg.result.grammar, 'S', '', { acceptsEmpty: false }).accepted).toBe(false);
  });

  it('互相单位循环 A<->B 且各有终端基：闭包展开为 A/B 各两条终端规则，回映经过单位链', async () => {
    const draft = `NT: A, B
START: A
#ua A -> B
#ub B -> A
#ax A -> "x"
#by B -> "y"
`;
    const r = await gen(draft, { publicStarts: ['A', 'B'], auxPrefix: 'Aux' }, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.metrics.auxNameCount).toBe(0);
    const aRules = pkg.result.grammar.rules.filter((x) => x.lhs === 'A');
    const bRules = pkg.result.grammar.rules.filter((x) => x.lhs === 'B');
    expect(aRules).toHaveLength(2); // A->x 与 A->y（经 A->B 链）
    expect(bRules).toHaveLength(2); // B->y 与 B->x（经 B->A 链）
    for (const [start, s] of [['A', 'x'], ['A', 'y'], ['B', 'x'], ['B', 'y']] as const) {
      expect(parseConsumer(pkg.result.grammar, start, s).accepted).toBe(true);
      const rm = remapOneString(pkg, start, s);
      expect(rm.ok, rm.ok ? '' : rm.error).toBe(true);
    }
    // B->x 的回映根应是单位规则 #ub(B->A) 包裹基规则 #ax(A->x)
    const rmBx = remapOneString(pkg, 'B', 'x');
    expect(rmBx.ok).toBe(true);
    if (rmBx.ok) {
      const root = rmBx.origTree;
      expect(root.k).toBe('nt');
      if (root.k === 'nt') {
        expect(root.prod).toBe('ub');
        expect(root.nt).toBe('B');
        const inner = root.children[0];
        expect(inner?.k).toBe('nt');
        if (inner?.k === 'nt') expect(inner.prod).toBe('ax');
      }
    }
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW, maxLength: 4 });
    expect(report.allAcceptanceMatch).toBe(true);
    // 域 {x,y} 长度≤4 中每个起点仅 'x'/'y' 被接受 => 2 起点 × 2 串 = 4 棵回映
    expect(report.remapSucceeded).toBe(4);
    expect(report.remapFailures).toHaveLength(0);
  });

  it('间接左递归 A->Ba|x, B->Ab|y：有序代入消环，有限域对照与 xba 回映正确', async () => {
    const draft = `NT: A, B
START: A
#ab A -> B "a"
#ax A -> "x"
#ba B -> A "b"
#by B -> "y"
`;
    const r = await gen(draft, { auxPrefix: 'Aux' }, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    const v = expectCleanConsumer(pkg);
    // 左角图无环（消费器与应用侧一致）
    expect(v.cycles).toHaveLength(0);
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW, maxLength: 5 });
    expect(report.conclusion).toBe('pass-domain-limited');
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.mismatches).toHaveLength(0);
    expect(report.remapFailures).toHaveLength(0);
    // 手工追踪串 xba = A->Ba -> B->Ab -> A->x
    const rm = remapOneString(pkg, 'A', 'xba');
    expect(rm.ok, rm.ok ? '' : rm.error).toBe(true);
    if (rm.ok) expect(rm.leaf).toBe('xba');
    // 原文法预言机确认该串确实接受（防止对照两边一起错）
    const compiled = compileGrammar(draft, 1);
    const { ForestParser } = await import('../parser');
    const { tokenizeScalars } = await import('../tokens');
    const tz = tokenizeScalars('xba');
    expect(tz.ok).toBe(true);
    if (!tz.ok) return;
    const orig = new ForestParser(compiled.grammar!, tz.tokens).runToEnd();
    expect(orig.accepted).toBe(true);
  });

  it('重名辅助：候选名与原 NT TA 碰撞时生成稳定 TA_2，两个符号不合并', async () => {
    const draft = `NT: A, TA
START: A
#rec A -> A "a"
#base A -> "b"
#ta TA -> "z"
`;
    const r = await gen(draft, { auxPrefix: 'T', publicStarts: ['A', 'TA'] }, false);
    expect(r.outcome).toBe('complete');
    const pkg = r.pkg!;
    expectCleanConsumer(pkg);
    expect(pkg.result.metrics.auxNames).toEqual(['TA_2']);
    const ntSet = new Set(pkg.result.grammar.nonterminals);
    expect(ntSet.has('TA')).toBe(true); // 原符号（同时是公共起点）保留
    expect(ntSet.has('TA_2')).toBe(true); // 稳定新名
    // 原 TA 的规则仍在且来源直接是 #ta
    const taRule = pkg.result.grammar.rules.find((x) => x.lhs === 'TA');
    expect(taRule).toBeTruthy();
    expect(taRule!.rhs).toEqual([{ k: 't', v: 'z' }]);
    const taMap = pkg.result.sourceMap.rules[taRule!.id]!;
    expect(taMap.program?.expr).toMatchObject({ t: 'orig', prod: 'ta' });
    // 新辅助 TA_2 承担 A 的递归尾
    const auxRules = pkg.result.grammar.rules.filter((x) => x.lhs === 'TA_2');
    expect(auxRules.length).toBeGreaterThanOrEqual(2);
    const report = await verifyCompatPackage(pkg, { nowIso: FIXED_NOW, maxLength: 4 });
    expect(report.allAcceptanceMatch).toBe(true);
    expect(report.remapFailures).toHaveLength(0);
    expect(parseConsumer(pkg.result.grammar, 'TA', 'z').accepted).toBe(true);
  });

  it('取消恢复：预取消令牌返回 cancelled 且原稿不变；重新生成完整成功', () => {
    const draft = `NT: S
START: S
S -> S "a"
S -> "b"
`;
    const compiled = compileGrammar(draft, 1);
    const options: CompatOptions = { ...defaultCompatOptions('S'), cancel: { cancelled: true } };
    const run1 = runTransform(compiled.grammar!, options);
    expect(run1.status).toBe('cancelled');
    // 原文法稿与编译结果不受影响
    expect(compileGrammar(draft, 1).eligible).toBe(true);
    expect(draft.includes('S -> S "a"')).toBe(true);

    // 中途翻转的令牌（操作计数超过阈值后取消）也能被识别
    let calls = 0;
    const flipping = {
      get cancelled() {
        calls += 1;
        return calls > 3;
      },
    } as { cancelled: boolean };
    const run2 = runTransform(compiled.grammar!, { ...defaultCompatOptions('S'), cancel: flipping });
    expect(['cancelled', 'incomplete']).toContain(run2.status);

    // 恢复：无取消令牌重新跑流水线 => complete
    const run3 = runTransform(compiled.grammar!, defaultCompatOptions('S'));
    expect(run3.status).toBe('complete');
    expect(run3.rules.length).toBe(4);
  });

  it('预算不足时保留具体未转换部分并判 incomplete，绝不标完整兼容', async () => {
    const draft = `NT: S
START: S
S -> S "a"
S -> "b"
`;
    const r = await gen(draft, { budget: { maxRules: 2, maxRhsSymbols: 99999, maxOps: 999999 } }, false);
    expect(r.outcome).toBe('incomplete');
    const pkg = r.pkg!;
    expect(pkg.result.status).toBe('incomplete');
    expect(pkg.result.unconvertedParts.length).toBeGreaterThan(0);
    expect(pkg.result.unconvertedParts.some((p) => p.reason.includes('预算'))).toBe(true);
    expect(pkg.verification).toBeUndefined();
  });
});

describe('资格撤销与包协议', () => {
  it('原文法稿一改，指纹即变，旧包绑定的完整资格应被撤销（UI 据此横幅）', async () => {
    const draft = `NT: S
START: S
S -> "a"
`;
    const r = await gen(draft, {}, false);
    const pkg = r.pkg!;
    expect(grammarFingerprint(draft)).toBe(pkg.source.draftFingerprint);
    const changed = draft + 'S -> "b"\n';
    expect(grammarFingerprint(changed)).not.toBe(pkg.source.draftFingerprint);
  });

  it('来源映射缺失时回映显式失败，不能只给新树', () => {
    const draft = `NT: A
START: A
A -> "a"
`;
    return gen(draft, {}, false).then((r) => {
      const pkg = r.pkg!;
      const cons = parseConsumer(pkg.result.grammar, 'A', 'a');
      expect(cons.accepted).toBe(true);
      // 删掉映射条目
      delete pkg.result.sourceMap.rules[cons.tree!.ruleId];
      const rm = remapOneString(pkg, 'A', 'a');
      expect(rm.ok).toBe(false);
      if (!rm.ok) expect(rm.error).toContain('来源映射缺少');
    });
  });
});
