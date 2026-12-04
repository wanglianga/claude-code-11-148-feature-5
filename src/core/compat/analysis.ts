// 原文法静态分析：nullable（可空）、reachable（自公共起点可达）、productive（可生成终串）
// 三个集合，以及每个可空非终结符的确定性最短 ε 推导见证树（供来源回映填回被删空位置）。

import type { Grammar, Production } from '../types';
import type { OrigNodeDTO } from './types';

export interface GrammarAnalysis {
  /** 能推导出空串的原非终结符 */
  nullable: Set<string>;
  /** 从全部公共起点沿右侧 NT 引用可达的原非终结符 */
  reachable: Set<string>;
  /** 能推导出至少一个终结符串（含 ε）的原非终结符 */
  productive: Set<string>;
  /** 每条原规则是否“可生产”：右侧所有 NT 都 productive（终结符恒可） */
  productionProductive: Map<string, boolean>;
  /** 每个可空 NT 的确定性最短 ε 有限推导树（原文法规则树） */
  epsilonWitnesses: Record<string, OrigNodeDTO>;
}

function rhsAllNT(p: Production): boolean {
  return p.rhs.every((i) => i.kind === 'nt');
}

/** 可空不动点：A 可空 ⇔ 存在 A->ε，或存在 A->X1..Xn 且所有 Xi 均可空（全为 NT） */
export function computeNullable(g: Grammar): Set<string> {
  const nullable = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of g.productions) {
      if (nullable.has(p.lhs)) continue;
      if (p.rhs.length === 0) {
        nullable.add(p.lhs);
        changed = true;
        continue;
      }
      if (rhsAllNT(p) && p.rhs.every((i) => i.kind === 'nt' && nullable.has(i.name))) {
        nullable.add(p.lhs);
        changed = true;
      }
    }
  }
  return nullable;
}

/** 从公共起点集合求可达闭包 */
export function computeReachable(g: Grammar, starts: string[]): Set<string> {
  const reachable = new Set<string>();
  const queue = [...starts];
  for (const s of starts) reachable.add(s);
  while (queue.length) {
    const name = queue.shift() as string;
    for (const p of g.productionsByNT.get(name) ?? []) {
      for (const item of p.rhs) {
        if (item.kind === 'nt' && !reachable.has(item.name)) {
          reachable.add(item.name);
          queue.push(item.name);
        }
      }
    }
  }
  return reachable;
}

/** 可生产不动点：A 可生产 ⇔ 存在规则 A->X1..Xn，每个 Xi 是终结符或可生产 NT；空 RHS 也可生产（产出 ε） */
export function computeProductive(g: Grammar): Set<string> {
  const productive = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of g.productions) {
      if (productive.has(p.lhs)) continue;
      const ok = p.rhs.every((i) => i.kind === 't' || productive.has(i.name));
      if (ok) {
        productive.add(p.lhs);
        changed = true;
      }
    }
  }
  return productive;
}

/**
 * 为每个可空 NT 构造确定性的最短 ε 见证树。
 * 用按深度松弛的方式选择规则：空 RHS 规则深度 1；其余全 NT 且子节点均有见证的规则，
 * 深度 = 1 + 子树深度之和；取深度最小、并列取源顺序最前的规则。
 * 单位循环不会被选中（绕环只会增大深度），因此产物必为有限树。
 */
export function buildEpsilonWitnesses(g: Grammar, nullable: Set<string>): Record<string, OrigNodeDTO> {
  const depth = new Map<string, number>();
  const choice = new Map<string, Production>();

  // 初始：空产生式
  for (const p of g.productions) {
    if (p.rhs.length === 0) {
      const d = 1;
      const prev = depth.get(p.lhs);
      if (prev === undefined || d < prev || (d === prev && sourceEarlier(p, choice.get(p.lhs), g))) {
        depth.set(p.lhs, d);
        choice.set(p.lhs, p);
      }
    }
  }

  let changed = true;
  let guard = 0;
  while (changed && guard++ < g.productions.length * g.nonterminals.length + 10) {
    changed = false;
    for (const p of g.productions) {
      if (p.rhs.length === 0 || !rhsAllNT(p)) continue;
      const childNames = p.rhs.map((i) => (i.kind === 'nt' ? i.name : ''));
      if (!childNames.every((n) => depth.has(n))) continue;
      const d = 1 + childNames.reduce((sum, n) => sum + (depth.get(n) ?? Infinity), 0);
      const prev = depth.get(p.lhs);
      if (prev === undefined || d < prev || (d === prev && sourceEarlier(p, choice.get(p.lhs), g))) {
        depth.set(p.lhs, d);
        choice.set(p.lhs, p);
        changed = true;
      }
    }
  }

  const witnesses: Record<string, OrigNodeDTO> = {};
  const build = (nt: string, stack: Set<string>): OrigNodeDTO => {
    const p = choice.get(nt);
    if (!p) {
      // 理论上不会发生：nullable 集合与见证选择来自同一不动点
      return { k: 'nt', nt, prod: '(missing-epsilon-witness)', children: [] };
    }
    if (p.rhs.length === 0) {
      return { k: 'nt', nt: p.lhs, prod: p.id, children: [] };
    }
    const children: OrigNodeDTO[] = p.rhs.map((i) => {
      if (i.kind === 't') return { k: 'term', v: i.value };
      if (stack.has(i.name)) {
        // 防御：环上回退为该 NT 的空见证（不应被最短选择触发）
        return { k: 'nt', nt: i.name, prod: '(epsilon-cycle-break)', children: [] };
      }
      return build(i.name, new Set(stack).add(nt));
    });
    return { k: 'nt', nt: p.lhs, prod: p.id, children };
  };

  for (const nt of nullable) {
    witnesses[nt] = build(nt, new Set());
  }
  return witnesses;
}

function sourceEarlier(candidate: Production, current: Production | undefined, g: Grammar): boolean {
  if (!current) return true;
  const ci = g.productions.indexOf(candidate);
  const pi = g.productions.indexOf(current);
  return ci >= 0 && pi >= 0 && ci < pi;
}

export function analyzeGrammar(g: Grammar, publicStarts: string[]): GrammarAnalysis {
  const nullable = computeNullable(g);
  const reachable = computeReachable(g, publicStarts);
  const productive = computeProductive(g);
  const productionProductive = new Map<string, boolean>();
  for (const p of g.productions) {
    productionProductive.set(p.id, p.rhs.every((i) => i.kind === 't' || productive.has(i.name)));
  }
  const epsilonWitnesses = buildEpsilonWitnesses(g, nullable);
  return { nullable, reachable, productive, productionProductive, epsilonWitnesses };
}
