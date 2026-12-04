// 兼容转换主流水线：
//   阶段0 冻结分析（nullable/reachable/productive）+ 死分支裁剪
//   阶段1 ε 消除（删除可空位置的全部子集变体，被删位置挂 ε 见证，保来源组合）
//   阶段2 单位闭包消除（BFS 最短单位链组合到非单位基规则，单位环不产生终串）
//   阶段3 直接/间接左递归消除（经典有序代入 + 规范右递归尾辅助，来源程序用表达式拼接/上下文旋转）
//   阶段4 可选共享尾部因式分解（inline 组织跳过；shared-tail 组织做等后缀集共享）
// 每个阶段都产出可检查的保持语言说明与计数；预算/取消触发时保留具体未转换部分并判 incomplete。

import type { Grammar, Production } from '../types';
import { analyzeGrammar, type GrammarAnalysis } from './analysis';
import { StableNamer } from './naming';
import { validateCompatStructure } from './structure';
import {
  ntSym,
  tSym,
  type CompatOptions,
  type CSym,
  type MapExpr,
  type RuleMap,
  type ShareGroupDTO,
  type SourceStep,
  type StageReport,
  type UnconvertedPart,
} from './types';

/** 流水线内部规则：id 为最终新规则编号；map 为数据化回映程序/句柄 */
export interface WRule {
  id: string;
  lhs: string;
  rhs: CSym[];
  map: RuleMap;
  /** 主要来源原规则编号（阶段1变体/单位链边都携带） */
  srcProdId?: string;
  stages: string[];
}

export interface TransformRun {
  status: 'complete' | 'incomplete' | 'cancelled';
  rules: WRule[];
  shareGroups: ShareGroupDTO[];
  auxNames: string[];
  stages: StageReport[];
  unconverted: UnconvertedPart[];
  analysis: GrammarAnalysis;
  namer: StableNamer;
}

class AbortRun extends Error {
  constructor(
    public readonly kind: 'budget' | 'cancel',
    public readonly unconverted: UnconvertedPart[],
  ) {
    super(kind);
  }
}

// ---- 符号/表达式小工具 ----

function firstNT(r: WRule): string | null {
  const f = r.rhs[0];
  return f && f.k === 'nt' ? f.n : null;
}

/** 深度改写表达式中的 child 引用 */
function rewriteChildren(e: MapExpr, f: (oldIndex: number) => MapExpr): MapExpr {
  switch (e.t) {
    case 'child':
      return f(e.i);
    case 'orig':
      return { t: 'orig', prod: e.prod, fills: e.fills.map((x) => rewriteChildren(x, f)) };
    case 'apply':
      return { t: 'apply', fn: rewriteChildren(e.fn, f), arg: rewriteChildren(e.arg, f) };
    case 'term':
    case 'hole':
    case 'eps':
      return e;
  }
}

function countNt(rhs: CSym[]): number {
  return rhs.filter((s) => s.k === 'nt').length;
}

function symKey(syms: CSym[]): string {
  return syms.map((s) => (s.k === 'nt' ? `N:${s.n}` : `T:${s.v}`)).join('|');
}

function rhsText(rhs: CSym[]): string {
  return rhs.map((s) => (s.k === 'nt' ? s.n : JSON.stringify(s.v))).join(' ');
}

function makeCopyMap(p: Production): RuleMap {
  let ntOrd = 0;
  const fills: MapExpr[] = p.rhs.map((item) => {
    if (item.kind === 't') return { t: 'term', value: item.value };
    const i = ntOrd++;
    return { t: 'child', i };
  });
  return {
    steps: [
      {
        stage: 'prune',
        kind: 'original-copy',
        detail: `原样保留原规则 #${p.id}（${p.sourceText.trim()}）`,
        originalProdIds: [p.id],
      },
    ],
    program: { mode: 'tree', expr: { t: 'orig', prod: p.id, fills } },
  };
}

export function runTransform(grammar: Grammar, options: CompatOptions): TransformRun {
  const analysis = analyzeGrammar(grammar, options.publicStarts);
  const reserved = new Set<string>([...grammar.nonterminals, ...options.publicStarts]);
  const namer = new StableNamer(reserved, options.auxPrefix);

  const stages: StageReport[] = [];
  const unconverted: UnconvertedPart[] = [];
  const shareGroups: ShareGroupDTO[] = [];
  const committedAux = new Set<string>();
  let opCount = 0;

  const tick = () => {
    opCount += 1;
    if (options.cancel?.cancelled) throw new AbortRun('cancel', []);
    if (opCount > options.budget.maxOps) {
      throw new AbortRun('budget', [
        { stage: 'pipeline', form: '转换操作数超过预算', reason: `maxOps=${options.budget.maxOps} 已用尽` },
      ]);
    }
  };

  let idCounter = 0;
  const nextId = (): string => `C${String(++idCounter).padStart(4, '0')}`;
  const rhsTotalOf = (rs: WRule[]): number => rs.reduce((s, r) => s + r.rhs.length, 0);

  const checkBudget = (rs: WRule[], stage: string, pending?: UnconvertedPart[]) => {
    if (rs.length > options.budget.maxRules) {
      throw new AbortRun('budget', [
        ...(pending ?? []),
        {
          stage,
          form: `规则数将达 ${rs.length}（预算 maxRules=${options.budget.maxRules}）`,
          reason: '声明预算内无法完成全部规则展开，保留已生成部分并拒绝标完整兼容',
        },
      ]);
    }
    const total = rhsTotalOf(rs);
    if (total > options.budget.maxRhsSymbols) {
      throw new AbortRun('budget', [
        ...(pending ?? []),
        {
          stage,
          form: `右侧符号总量将达 ${total}（预算 maxRhsSymbols=${options.budget.maxRhsSymbols}）`,
          reason: '声明预算内无法完成全部规则展开，保留已生成部分并拒绝标完整兼容',
        },
      ]);
    }
  };

  let rules: WRule[] = [];
  try {
    // ---- 阶段 0：可达/可生产裁剪 ----
    const beforeCount = grammar.productions.length;
    const retained = grammar.productions.filter(
      (p) => analysis.reachable.has(p.lhs) && (analysis.productionProductive.get(p.id) ?? false),
    );
    const prunedCount = beforeCount - retained.length;
    rules = retained.map((p) => ({
      id: nextId(),
      lhs: p.lhs,
      rhs: p.rhs.map((i) => (i.kind === 'nt' ? ntSym(i.name) : tSym(i.value))),
      map: makeCopyMap(p),
      srcProdId: p.id,
      stages: ['prune'],
    }));
    checkBudget(rules, 'prune');
    stages.push({
      stage: 'prune',
      title: '可达性与可生产性裁剪',
      invariant:
        '仅保留从公共起点可达、且右侧每个非终结符都能生成终串的规则；被删规则不可能参与任何终串推导，故对公共起点语言无影响。空串归属由 acceptsEmpty 标志独立保留，不在规则中留 ε。',
      before: {
        rules: beforeCount,
        rhsSymbols: grammar.productions.reduce((s, p) => s + p.rhs.length, 0),
      },
      after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
      notes: [
        `nullable={${[...analysis.nullable].join(', ') || '∅'}}`,
        `reachable={${[...analysis.reachable].join(', ')}}`,
        `productive={${[...analysis.productive].join(', ')}}`,
        `剔除 ${prunedCount} 条不生成任何终串或不可达的分支规则`,
      ],
    });

    // ---- 阶段 1：ε 消除（全部删除子集变体）----
    const epsBefore = { rules: rules.length, rhsSymbols: rhsTotalOf(rules) };
    const epsRules: WRule[] = [];
    let epsilonOnlyVariants = 0;
    for (const w of rules) {
      tick();
      const p = grammar.productions.find((x) => x.id === w.srcProdId);
      if (!p) throw new Error(`内部错误：找不到来源原规则 ${w.srcProdId}`);
      const nullablePos: number[] = [];
      p.rhs.forEach((item, pos) => {
        if (item.kind === 'nt' && analysis.nullable.has(item.name)) nullablePos.push(pos);
      });
      const k = nullablePos.length;
      const masks = 1 << k;
      for (let mask = 0; mask < masks; mask++) {
        tick();
        const erasedPos = new Set<number>();
        for (let b = 0; b < k; b++) if ((mask >> b) & 1) erasedPos.add(nullablePos[b] as number);
        const surviving = p.rhs.map((item, pos) => ({ item, pos })).filter(({ pos }) => !erasedPos.has(pos));
        if (surviving.length === 0) {
          epsilonOnlyVariants += 1;
          continue; // 全删空：ε 贡献已由 acceptsEmpty 表达，不生成空右侧规则
        }
        let ntOrd = 0;
        const rhs: CSym[] = surviving.map(({ item }) =>
          item.kind === 'nt' ? ntSym(item.name) : tSym(item.value),
        );
        const fills: MapExpr[] = p.rhs.map((item, pos) => {
          if (erasedPos.has(pos)) return { t: 'eps', nt: item.kind === 'nt' ? item.name : '' };
          if (item.kind === 't') return { t: 'term', value: item.value };
          return { t: 'child', i: ntOrd++ };
        });
        const erasedList = [...erasedPos].sort((a, b) => a - b);
        const erasedNames = erasedList
          .map((pos) => (p.rhs[pos]?.kind === 'nt' ? p.rhs[pos].name : ''))
          .join('/');
        const step: SourceStep = {
          stage: 'epsilon',
          kind: 'erase-nullable',
          detail:
            erasedList.length === 0
              ? `ε 消除：保留原规则 #${p.id} 的完整右侧组合`
              : `ε 消除：删除 #${p.id} 右侧可空位置 [${erasedList.join(', ')}]（回映时填回 ${erasedNames} 的 ε 见证树），保留该来源组合`,
          originalProdIds: [p.id],
          erasedPositions: erasedList,
        };
        epsRules.push({
          id: nextId(),
          lhs: p.lhs,
          rhs,
          map: {
            steps: [...w.map.steps, step],
            program: { mode: 'tree', expr: { t: 'orig', prod: p.id, fills } },
          },
          srcProdId: p.id,
          stages: [...w.stages, 'epsilon'],
        });
        checkBudget(epsRules, 'epsilon', [
          {
            stage: 'epsilon',
            productionId: p.id,
            form: `#${p.id} 的可空删除子集展开`,
            reason: '变体数超预算',
          },
        ]);
      }
    }
    rules = epsRules;
    stages.push({
      stage: 'epsilon',
      title: '空符号消除（保来源组合）',
      invariant:
        '对每条原规则枚举所有“删除若干可空 NT 出现”的非空变体；被删位置在回映时用确定性最短 ε 见证树填回。变换后每个 NT 的非空语言与原文法一致，空串仅由公共起点 acceptsEmpty 标志表达，规则中不再有空右侧。',
      before: epsBefore,
      after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
      notes: [
        `生成 ${rules.length} 个非空变体；${epsilonOnlyVariants} 个全删空变体转为 acceptsEmpty 证据`,
        `可空 NT：{${[...analysis.nullable].join(', ') || '∅'}}`,
      ],
    });

    // ---- 阶段 2：单位闭包消除 ----
    const unitBefore = { rules: rules.length, rhsSymbols: rhsTotalOf(rules) };
    const unitRules = rules.filter((r) => r.rhs.length === 1 && r.rhs[0]!.k === 'nt');
    const nonUnitRules = rules.filter((r) => !(r.rhs.length === 1 && r.rhs[0]!.k === 'nt'));
    const unitAdj = new Map<string, { edge: WRule; to: string }[]>();
    for (const u of unitRules) {
      const target = u.rhs[0] as { k: 'nt'; n: string };
      const list = unitAdj.get(u.lhs) ?? [];
      list.push({ edge: u, to: target.n });
      unitAdj.set(u.lhs, list);
    }
    const ntOrder = grammar.nonterminals.filter(
      (n) =>
        rules.some((r) => r.lhs === n) ||
        rules.some((r) => r.rhs.some((s) => s.k === 'nt' && s.n === n)),
    );
    // 从每个 A 做确定性 BFS，得到到各目标的最短单位链（邻边按规则顺序）
    const pathsFrom = new Map<string, Map<string, WRule[]>>();
    for (const A of ntOrder) {
      tick();
      const parent = new Map<string, { from: string; edge: WRule }>();
      const seen = new Set<string>([A]);
      const queue: string[] = [A];
      while (queue.length) {
        const u = queue.shift() as string;
        for (const e of unitAdj.get(u) ?? []) {
          tick();
          if (seen.has(e.to)) continue;
          seen.add(e.to);
          parent.set(e.to, { from: u, edge: e.edge });
          queue.push(e.to);
        }
      }
      const paths = new Map<string, WRule[]>();
      for (const target of seen) {
        if (target === A) {
          paths.set(A, []);
          continue;
        }
        const chain: WRule[] = [];
        let curName = target;
        let guard = 0;
        while (curName !== A && guard++ < 10000) {
          const pe = parent.get(curName);
          if (!pe) break;
          chain.unshift(pe.edge);
          curName = pe.from;
        }
        if (curName === A) paths.set(target, chain);
      }
      pathsFrom.set(A, paths);
    }

    const composed: WRule[] = [];
    let unitCycleCombos = 0;
    for (const base of nonUnitRules) {
      tick();
      for (const A of ntOrder) {
        tick();
        const path = pathsFrom.get(A)?.get(base.lhs);
        if (!path) continue;
        if (path.length > 0) {
          const names = [A, ...path.map((e) => (e.rhs[0] as { n: string }).n)];
          if (new Set(names).size !== names.length) unitCycleCombos += 1;
        }
        // 从基规则程序出发，由内向外逐层用单位链边程序包裹（边程序唯一 child(0) 即链上下一符号）
        let expr: MapExpr = base.map.program?.expr ?? { t: 'term', value: '' };
        const steps: SourceStep[] = [...(base.map.steps ?? [])];
        for (let i = path.length - 1; i >= 0; i--) {
          const edge = path[i] as WRule;
          const edgeExpr = edge.map.program?.expr;
          if (!edgeExpr) throw new Error('单位链边缺少映射程序');
          expr = rewriteChildren(edgeExpr, (idx) => (idx === 0 ? expr : { t: 'child', i: idx }));
          steps.push({
            stage: 'unit',
            kind: 'unit-compose',
            detail: `单位闭包组合：经单位规则 ${edge.id}（来源 #${edge.srcProdId ?? '?'}）把内层推导包到 ${edge.lhs}`,
            originalProdIds: [edge.srcProdId].filter((x): x is string => Boolean(x)),
            unitChain: path.map((e) => e.srcProdId ?? e.id),
          });
        }
        if (path.length > 0) {
          steps.push({
            stage: 'unit',
            kind: 'unit-closure',
            detail: `消除单位链 ${A} ⇒ ${path.map((e) => `${e.lhs}->${(e.rhs[0] as { n: string }).n}`).join(' ⇒ ')} ⇒ ${base.lhs}：为起点 ${A} 生成等价非单位规则，来源链完整保留`,
            originalProdIds: [base.srcProdId].filter((x): x is string => Boolean(x)),
            unitChain: path.map((e) => e.srcProdId ?? e.id),
          });
        }
        composed.push({
          id: nextId(),
          lhs: A,
          rhs: base.rhs.map((s) => ({ ...s })),
          map: { steps, program: { mode: 'tree', expr } },
          srcProdId: base.srcProdId,
          stages: [...base.stages, 'unit'],
        });
        checkBudget(composed, 'unit');
      }
    }
    rules = composed;
    stages.push({
      stage: 'unit',
      title: '单位规则与单位环消除（保来源链）',
      invariant:
        '单位规则 A->B 本身不产生终串；对每个非单位基规则 B->α，为单位闭包中每个 A 生成 A->α，并用单位链原规则程序逐层包裹回映。互相单位循环被 BFS 最短简单链消解，环不产生额外终串；纯单位环且无基规则的符号自然没有规则（空语言/仅空串由标志处理）。',
      before: unitBefore,
      after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
      notes: [
        `输入单位规则 ${unitRules.length} 条、非单位基规则 ${nonUnitRules.length} 条`,
        `含环单位链组合 ${unitCycleCombos}（BFS 最短路径不含重复，环上等价来源已由闭包覆盖）`,
      ],
    });

    // ---- 阶段 3：直接/间接左递归消除（经典有序代入 + 规范右递归尾）----
    const lrBefore = { rules: rules.length, rhsSymbols: rhsTotalOf(rules) };
    const order = grammar.nonterminals.filter(
      (n) =>
        rules.some((r) => r.lhs === n) ||
        rules.some((r) => r.rhs.some((s) => s.k === 'nt' && s.n === n)),
    );
    let cur: WRule[] = rules;
    let lrAuxCount = 0;

    const lrStep = (kind: string, detail: string, ids: string[]): SourceStep => ({
      stage: 'left-recursion',
      kind,
      detail,
      originalProdIds: ids,
    });

    for (let oi = 0; oi < order.length; oi++) {
      const A = order[oi] as string;
      tick();
      const earlier = new Set(order.slice(0, oi));

      // (a) 把更早的已消递归符号代入 A 的左角规则（打破间接左递归）
      const afterSubst: WRule[] = [];
      for (const r of cur) {
        if (r.lhs !== A) {
          afterSubst.push(r);
          continue;
        }
        const jName = firstNT(r);
        if (!(jName && earlier.has(jName))) {
          afterSubst.push(r);
          continue;
        }
        const J = jName;
        const guests = cur.filter((g) => g.lhs === J && g.map.program?.mode === 'tree');
        if (guests.length === 0) {
          afterSubst.push(r);
          continue;
        }
        for (const g of guests) {
          tick();
          const gNt = countNt(g.rhs);
          const newRhs: CSym[] = [
            ...g.rhs.map((s) => ({ ...s })),
            ...r.rhs.slice(1).map((s) => ({ ...s })),
          ];
          // 宿主 child(0)=左角 J 槽 → 嵌入 guest 程序（其 child 索引恰为新规则前 gNt 个 NT 序）；
          // 宿主其余 child(i≥1)（γ 部分）平移 gNt+(i-1)
          const composedExpr = rewriteChildren(r.map.program?.expr ?? { t: 'term', value: '' }, (i) => {
            if (i === 0) return g.map.program!.expr;
            return { t: 'child', i: gNt + (i - 1) };
          });
          const ids = [r.srcProdId, g.srcProdId].filter((x): x is string => Boolean(x));
          afterSubst.push({
            id: nextId(),
            lhs: A,
            rhs: newRhs,
            map: {
              steps: [
                ...r.map.steps,
                ...g.map.steps,
                lrStep(
                  'indirect-substitute',
                  `间接左递归代入：把 ${A}->${J}… 的左角 ${J} 展开为等价规则 #${g.id}（来源 ${ids.join('、') || '组合'}）`,
                  ids,
                ),
              ],
              program: { mode: 'tree', expr: composedExpr },
            },
            srcProdId: r.srcProdId,
            stages: [...r.stages, 'left-recursion'],
          });
          checkBudget(afterSubst, 'left-recursion', [
            { stage: 'left-recursion', symbol: A, form: `${A} -> ${rhsText(r.rhs)}`, reason: '间接代入展开超预算' },
          ]);
        }
      }
      cur = afterSubst;

      // (b) 消除 A 的直接左递归
      const aRules = cur.filter((r) => r.lhs === A);
      const others = cur.filter((r) => r.lhs !== A);
      const recursive = aRules.filter((r) => firstNT(r) === A);
      const nonRec = aRules.filter((r) => firstNT(r) !== A);

      if (recursive.length === 0) {
        cur = [...others, ...aRules];
        continue;
      }

      const newA: WRule[] = [];
      if (nonRec.length === 0) {
        // 只有直接左递归规则且无基：无有限终串推导；不创建悬空尾辅助，A 最终无规则=空语言
        unconverted.push({
          stage: 'left-recursion',
          symbol: A,
          form: recursive.map((r) => `${A} -> ${rhsText(r.rhs)}`).join('；'),
          reason:
            '该符号只有直接左递归规则且无任何非递归基规则，不存在有限终串推导；转换后其语言为空，不生成规则（这是完整保持，不是未转换残留）',
        });
        cur = others;
        continue;
      }

      const T = namer.aux(A);
      committedAux.add(T);
      lrAuxCount += 1;

      // 非递归基 β：A->β（零次递归）与 A->β T（进入右递归尾）
      for (const s of nonRec) {
        tick();
        newA.push({
          id: nextId(),
          lhs: A,
          rhs: s.rhs.map((x) => ({ ...x })),
          map: {
            steps: [
              ...s.map.steps,
              lrStep('lr-base', `直接左递归消除：保留非递归基 ${A}->${rhsText(s.rhs)}（对应零次递归展开）`, [
                s.srcProdId,
              ].filter((x): x is string => Boolean(x))),
            ],
            program: s.map.program,
          },
          srcProdId: s.srcProdId,
          stages: [...s.stages, 'left-recursion'],
        });
        const c = countNt(s.rhs);
        const entryExpr: MapExpr = {
          t: 'apply',
          fn: { t: 'child', i: c }, // 新规则最后一个 NT 子节点是上下文模式的 T
          arg: s.map.program!.expr,
        };
        newA.push({
          id: nextId(),
          lhs: A,
          rhs: [...s.rhs.map((x) => ({ ...x })), ntSym(T)],
          map: {
            steps: [
              ...s.map.steps,
              lrStep(
                'lr-entry',
                `直接左递归消除：${A}->${rhsText(s.rhs)} ${T}，由 ${T} 链承担原 ${A}->Aα 的递归展开`,
                [s.srcProdId].filter((x): x is string => Boolean(x)),
              ),
            ],
            program: { mode: 'tree', expr: entryExpr },
          },
          srcProdId: s.srcProdId,
          stages: [...s.stages, 'left-recursion'],
        });
        checkBudget(newA, 'left-recursion');
      }

      // 递归规则 A->A α：T->α（停止）与 T->α T（继续），程序做上下文旋转
      for (const rk of recursive) {
        tick();
        const alpha = rk.rhs.slice(1);
        const alphaNt = countNt(alpha);
        const baseExpr = rk.map.program?.expr ?? { t: 'term', value: '' };
        const rotateStop = rewriteChildren(baseExpr, (i) =>
          i === 0 ? { t: 'hole' } : { t: 'child', i: i - 1 },
        );
        const rotateCont = rewriteChildren(baseExpr, (i) =>
          i === 0
            ? { t: 'apply', fn: { t: 'child', i: alphaNt }, arg: { t: 'hole' } }
            : { t: 'child', i: i - 1 },
        );
        const recIds = [rk.srcProdId].filter((x): x is string => Boolean(x));
        newA.push({
          id: nextId(),
          lhs: T,
          rhs: alpha.map((x) => ({ ...x })),
          map: {
            steps: [
              ...rk.map.steps,
              lrStep(
                'lr-tail-stop',
                `直接左递归消除：${T}->${rhsText(alpha)} 对应原递归规则 ${A}->A ${rhsText(alpha)} 的最内层展开，洞由基规则树填充`,
                recIds,
              ),
            ],
            program: { mode: 'context', expr: rotateStop },
          },
          srcProdId: rk.srcProdId,
          stages: [...rk.stages, 'left-recursion'],
        });
        newA.push({
          id: nextId(),
          lhs: T,
          rhs: [...alpha.map((x) => ({ ...x })), ntSym(T)],
          map: {
            steps: [
              ...rk.map.steps,
              lrStep(
                'lr-tail-continue',
                `直接左递归消除：${T}->${rhsText(alpha)} ${T} 对应原递归规则的一层包裹，递归方向由左旋为右，回映时以上下文组合还原`,
                recIds,
              ),
            ],
            program: { mode: 'context', expr: rotateCont },
          },
          srcProdId: rk.srcProdId,
          stages: [...rk.stages, 'left-recursion'],
        });
        checkBudget(newA, 'left-recursion');
      }

      cur = [...others, ...newA];
      checkBudget(cur, 'left-recursion');
    }
    rules = cur;
    stages.push({
      stage: 'left-recursion',
      title: '直接/间接左递归消除（保来源旋转）',
      invariant:
        '按原 NT 声明序做经典有序代入：处理 A 时先把更早符号的已消递归规则代入 A 的左角，打破间接环；再把 A->Aα|β 改写为 A->β、A->βT 与 T->α、T->αT（多 α/β 逐条生成）。新左角图必为 DAG：A 的新左角只来自非递归基 β 的首符号，T 无任何入边。回映程序用上下文（hole/apply）把右递归链旋转回原左递归树。',
      before: lrBefore,
      after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
      notes: [`引入左递归尾辅助 ${lrAuxCount} 个：{${[...committedAux].join(', ')}}`, '所有直接自环与间接有向环均已处理'],
    });

    // ---- 阶段 3.5：残留单位收缩 ----
    // LR 尾停止规则 T->α 在 α 恰为单个 NT 时会成为单位规则（如 S->SS 的 T->S），
    // 必须把该单位规则按目标符号的当前规则逐条内联展开；上下文模式的尾规则保持上下文模式拼接。
    const ucBefore = { rules: rules.length, rhsSymbols: rhsTotalOf(rules) };
    const uc = contractRemainingUnits(rules, nextId, tick, checkBudget);
    rules = uc.rules;
    stages.push({
      stage: 'unit-contract',
      title: '左递归产物的残留单位收缩',
      invariant:
        '对任何仍形如 U->X（右侧恰为一个 NT）的规则，用 X 的全部当前规则 U->δ 替换，并把 U 规则的回映程序 child(0) 拼接到 δ 的映射程序上；无规则目标的单位规则对应空语言推导，直接移除。该阶段是标准单位消除的保来源组合版本，产物不再含单位链。',
      before: ucBefore,
      after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
      notes: [`收缩/移除单位规则 ${uc.contracted} 条，新增展开规则 ${uc.added} 条`],
    });

    // ---- 阶段 4：可选共享尾部因式分解 ----
    if (options.organization === 'shared-tail') {
      const shareBefore = { rules: rules.length, rhsSymbols: rhsTotalOf(rules) };
      const shareResult = applySharedTail(rules, namer, committedAux, shareGroups, nextId, tick, checkBudget);
      rules = shareResult.rules;
      stages.push({
        stage: 'tail-share',
        title: '共享尾部辅助因式分解（shared-tail 组织）',
        invariant:
          '对“同一 (左部, 公共前缀) 下相同的后缀备选集”跨前缀组提取共享辅助 U：把 L->p s_j 替换为 L->p U 与 U->s_j。仅当替换后通过完整结构校验（无空/单位/左角环）且不超预算才提交；回映通过 (根规则,尾规则) 链接到被替换成员的原映射程序。inline 组织不执行本阶段。',
        before: shareBefore,
        after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
        notes: shareResult.notes,
      });
    } else {
      stages.push({
        stage: 'tail-share',
        title: '内联组织（不做尾部共享）',
        invariant:
          '选择 inline 组织：优先用代入/内联替代减少辅助名，非递归共享后缀不额外提取辅助；规则体复制通过前序阶段的展开变体与代入完成。',
        before: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
        after: { rules: rules.length, rhsSymbols: rhsTotalOf(rules) },
        notes: ['organization=inline：辅助名仅来自左递归尾（数学上必需）'],
      });
    }

    return {
      status: 'complete',
      rules,
      shareGroups,
      auxNames: [...committedAux],
      stages,
      unconverted,
      analysis,
      namer,
    };
  } catch (e) {
    if (e instanceof AbortRun) {
      if (e.unconverted.length > 0) unconverted.push(...e.unconverted);
      return {
        status: e.kind === 'cancel' ? 'cancelled' : 'incomplete',
        rules,
        shareGroups,
        auxNames: [...committedAux],
        stages,
        unconverted,
        analysis,
        namer,
      };
    }
    throw e;
  }
}

// ---- 残留单位收缩（LR 尾规则 T->X 等）----

function isUnitWRule(r: WRule): boolean {
  return r.rhs.length === 1 && r.rhs[0]?.k === 'nt';
}

function contractRemainingUnits(
  input: WRule[],
  nextId: () => string,
  tick: () => void,
  checkBudget: (rs: WRule[], stage: string, pending?: UnconvertedPart[]) => void,
): { rules: WRule[]; contracted: number; added: number } {
  let cur = input;
  let contracted = 0;
  let added = 0;
  let round = 0;
  while (round++ < 8) {
    const units = cur.filter(isUnitWRule);
    if (units.length === 0) break;
    const removeIds = new Set<string>();
    const additions: WRule[] = [];
    for (const u of units) {
      tick();
      const target = (u.rhs[0] as { k: 'nt'; n: string }).n;
      const guests = cur.filter((g) => g.lhs === target && g.id !== u.id);
      contracted += 1;
      if (guests.length === 0) {
        // U->X 而 X 无任何规则：该单位分支不产生终串，移除单位规则即可（U 的其他规则保留）
        removeIds.add(u.id);
        continue;
      }
      const uProg = u.map.program;
      if (!uProg) throw new Error(`单位规则 ${u.id} 缺少映射程序，无法收缩`);
      for (const g of guests) {
        tick();
        const gProg = g.map.program;
        if (!gProg || gProg.mode !== 'tree') {
          // 目标符号的规则本身是上下文模式（深层嵌套尾辅助）：本轮先不处理，
          // 理论上当前流水线不会产生这种组合；若出现则留给结构校验/预算报告显式暴露。
          continue;
        }
        // 单位程序唯一 child(0) 即目标 X 槽：嵌入 g 的程序，其余 child 引用保持
        const expr = rewriteChildren(uProg.expr, (i) =>
          i === 0 ? gProg.expr : { t: 'child', i },
        );
        additions.push({
          id: nextId(),
          lhs: u.lhs,
          rhs: g.rhs.map((s) => ({ ...s })),
          map: {
            steps: [
              ...u.map.steps,
              ...g.map.steps,
              {
                stage: 'unit-contract',
                kind: 'contract-unit',
                detail: `残留单位收缩：把单位规则 ${u.lhs}->${target} 内联展开为 ${u.lhs}->${rhsText(g.rhs)}（来源规则 #${g.srcProdId ?? g.id}）`,
                originalProdIds: [u.srcProdId, g.srcProdId].filter((x): x is string => Boolean(x)),
              },
            ],
            program: { mode: uProg.mode, expr },
          },
          srcProdId: u.srcProdId ?? g.srcProdId,
          stages: [...u.stages, 'unit-contract'],
        });
        added += 1;
      }
      removeIds.add(u.id);
    }
    const next = [...cur.filter((r) => !removeIds.has(r.id)), ...additions];
    checkBudget(next, 'unit-contract');
    // 若有单位规则因上下文目标被跳过，下一轮仍可能收敛；防止死循环
    if (next === cur) break;
    cur = next;
  }
  return { rules: cur, contracted, added };
}

// ---- 共享尾部因式分解 ----

interface ShareGroupBucket {
  suffixKeys: string[];
  groups: {
    groupKey: string;
    lhs: string;
    prefix: CSym[];
    members: { rule: WRule; suffix: CSym[]; suffixKey: string }[];
  }[];
}

function applySharedTail(
  curRules: WRule[],
  namer: StableNamer,
  committedAux: Set<string>,
  shareGroups: ShareGroupDTO[],
  nextId: () => string,
  tick: () => void,
  checkBudget: (rs: WRule[], stage: string, pending?: UnconvertedPart[]) => void,
): { rules: WRule[]; notes: string[] } {
  const notes: string[] = [];
  const treeRules = curRules.filter((r) => r.map.program?.mode === 'tree');

  // 收集 (lhs, 前缀序列) 组：对每条规则的每个切分点 k 形成一个前缀组
  const groupMap = new Map<string, ShareGroupBucket['groups'][number]>();
  for (const r of treeRules) {
    for (let k = 1; k < r.rhs.length; k++) {
      tick();
      const prefix = r.rhs.slice(0, k);
      const suffix = r.rhs.slice(k);
      const gk = `${r.lhs}#${symKey(prefix)}`;
      let g = groupMap.get(gk);
      if (!g) {
        g = { groupKey: gk, lhs: r.lhs, prefix, members: [] };
        groupMap.set(gk, g);
      }
      const sk = symKey(suffix);
      if (!g.members.some((m) => m.rule.id === r.id && m.suffixKey === sk)) {
        g.members.push({ rule: r, suffix, suffixKey: sk });
      }
    }
  }

  // 按后缀备选集分桶：同一后缀集合出现在 ≥2 个不同前缀组且至少 2 个后缀 => 可共享
  const buckets = new Map<string, ShareGroupBucket>();
  for (const g of groupMap.values()) {
    const keys = [...new Set(g.members.map((m) => m.suffixKey))].sort();
    const setKey = keys.join('||');
    let b = buckets.get(setKey);
    if (!b) {
      b = { suffixKeys: keys, groups: [] };
      buckets.set(setKey, b);
    }
    b.groups.push(g);
  }

  const matches = [...buckets.values()]
    .filter((b) => b.groups.length >= 2 && b.suffixKeys.length >= 2)
    .sort((a, b) => a.suffixKeys.join('||').localeCompare(b.suffixKeys.join('||')));

  const replacedRuleIds = new Set<string>();
  const addedRules: WRule[] = [];
  let applied = 0;
  let skipped = 0;

  for (const b of matches) {
    tick();
    const suffixObjs = b.suffixKeys.map((sk) => {
      const m = b.groups[0]!.members.find((mm) => mm.suffixKey === sk);
      return m ? m.suffix : [];
    });
    // 后缀不能是单个 NT（否则 U->X 成为单位规则）
    if (suffixObjs.some((s) => s.length === 1 && s[0]!.k === 'nt')) {
      skipped += 1;
      notes.push(`跳过后缀集 ${b.suffixKeys.join('|')}：含单个非终结符后缀，提取会产生单位规则`);
      continue;
    }

    const U = namer.aux('Tail');
    const groupId = `SG${shareGroups.length + 1}`;
    const tailRules: WRule[] = [];
    const tailIdByKey = new Map<string, string>();
    for (let j = 0; j < b.suffixKeys.length; j++) {
      const sk = b.suffixKeys[j] as string;
      const suffix = suffixObjs[j] as CSym[];
      const tid = nextId();
      tailIdByKey.set(sk, tid);
      tailRules.push({
        id: tid,
        lhs: U,
        rhs: suffix.map((s) => ({ ...s })),
        map: {
          steps: [
            {
              stage: 'tail-share',
              kind: 'share-tail-rule',
              detail: `共享尾部辅助 ${U} 的规则 ${U}->${rhsText(suffix)}：承接跨前缀组的共同后缀备选`,
            },
          ],
          handler: { kind: 'shareTail', groupId },
        },
        stages: ['tail-share'],
      });
    }

    const rootRules: WRule[] = [];
    const links: ShareGroupDTO['links'] = [];
    const bucketReplaced = new Set<string>();
    for (const g of b.groups) {
      const rid = nextId();
      rootRules.push({
        id: rid,
        lhs: g.lhs,
        rhs: [...g.prefix.map((s) => ({ ...s })), ntSym(U)],
        map: {
          steps: [
            {
              stage: 'tail-share',
              kind: 'share-root',
              detail: `共享因式：${g.lhs}->${rhsText(g.prefix)} ${U} 替代该前缀组下 ${g.members.length} 条后缀变体；回映按所选尾规则链接到具体来源`,
            },
          ],
          handler: { kind: 'shareRoot', groupId },
        },
        stages: ['tail-share'],
      });
      for (const m of g.members) {
        const tid = tailIdByKey.get(m.suffixKey);
        if (!tid) continue;
        links.push({
          rootRuleId: rid,
          tailRuleId: tid,
          member: {
            memberMap: m.rule.map,
            suffixKey: m.suffixKey,
            suffixNtCount: countNt(m.suffix),
            prefixNtCount: countNt(g.prefix),
          },
        });
        bucketReplaced.add(m.rule.id);
      }
    }

    // 候选整体结构校验 + 预算：不通过则整组回滚（不提交，不标记任何成员为已替换）
    const candidate: WRule[] = [
      ...curRules.filter((r) => !replacedRuleIds.has(r.id) && !bucketReplaced.has(r.id)),
      ...addedRules,
      ...rootRules,
      ...tailRules,
    ];
    const candidateDTO = {
      nonterminals: collectNtNames(candidate),
      startSymbol: candidate[0]?.lhs ?? '',
      rules: candidate.map((r) => ({ id: r.id, lhs: r.lhs, rhs: r.rhs })),
    };
    const struct = validateCompatStructure(candidateDTO);
    if (!struct.ok) {
      skipped += 1;
      notes.push(`跳过共享尾组 ${groupId}：替换后结构校验失败（${struct.issues[0]?.message ?? '未知'}）`);
      continue;
    }
    checkBudget(candidate, 'tail-share');

    bucketReplaced.forEach((id) => replacedRuleIds.add(id));
    shareGroups.push({
      id: groupId,
      auxName: U,
      rootRuleIds: rootRules.map((r) => r.id),
      tailRuleIds: tailRules.map((r) => r.id),
      links,
    });
    committedAux.add(U);
    addedRules.push(...rootRules, ...tailRules);
    applied += 1;
    notes.push(
      `应用共享尾组 ${groupId}：辅助 ${U}，${rootRules.length} 条根规则 + ${tailRules.length} 条尾规则，建立 ${links.length} 条(根×尾→来源)回映链接`,
    );
  }

  if (applied === 0) {
    notes.push('未发现满足“相同后缀备选集且结构合法”的共享机会，shared-tail 组织规则集与 inline 等价');
  }
  const kept = curRules.filter((r) => !replacedRuleIds.has(r.id));
  return { rules: [...kept, ...addedRules], notes };
}

function collectNtNames(rs: WRule[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const r of rs) {
    const syms = [r.lhs, ...r.rhs.filter((s) => s.k === 'nt').map((s) => (s as { n: string }).n)];
    for (const n of syms) {
      if (!seen.has(n)) {
        seen.add(n);
        names.push(n);
      }
    }
  }
  return names;
}
