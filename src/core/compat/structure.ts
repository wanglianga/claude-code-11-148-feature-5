// 兼容文法结构约束的应用侧检查（与独立消费器 src/consumer/consumer.mjs 同一协议，
// 但这里是 TS 实现，供变换阶段回滚候选、包验证与测试使用；消费器自身另有零依赖实现）。

import type { ConsumerGrammarDTO, StructureIssue, StructureResult } from './types';

/** 左角依赖图：每条规则 A -> X ... 若首个右侧符号是非终结符 X，加边 A→X */
export function leftCornerEdges(g: ConsumerGrammarDTO): { from: string; to: string; ruleId: string }[] {
  const edges: { from: string; to: string; ruleId: string }[] = [];
  for (const r of g.rules) {
    const first = r.rhs[0];
    if (first && first.k === 'nt') edges.push({ from: r.lhs, to: first.n, ruleId: r.id });
  }
  return edges;
}

/** DFS 找左角图中的有向环（含自环），返回每条环的符号序列（首尾闭合） */
export function findLeftCornerCycles(g: ConsumerGrammarDTO): string[][] {
  const adj = new Map<string, { to: string; ruleId: string }[]>();
  for (const e of leftCornerEdges(g)) {
    const list = adj.get(e.from) ?? [];
    list.push({ to: e.to, ruleId: e.ruleId });
    adj.set(e.from, list);
  }
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();
  const color = new Map<string, 0 | 1 | 2>(); // 0 未访 1 栈上 2 完成
  const stack: string[] = [];

  const dfs = (u: string) => {
    color.set(u, 1);
    stack.push(u);
    for (const e of adj.get(u) ?? []) {
      const c = color.get(e.to) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(e.to);
        const cyc = [...stack.slice(idx), e.to];
        const key = cyc.join('>');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push(cyc);
        }
      } else if (c === 0) {
        dfs(e.to);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  const nodes = new Set<string>([...g.nonterminals, ...adj.keys()]);
  for (const r of g.rules) {
    nodes.add(r.lhs);
    for (const s of r.rhs) if (s.k === 'nt') nodes.add(s.n);
  }
  for (const n of nodes) if ((color.get(n) ?? 0) === 0) dfs(n);
  return cycles;
}

/**
 * 完整结构验证（消费协议强制）：
 * 1) 符号合法；2) 无空右侧；3) 无单位规则（右侧恰为一个非终结符）；
 * 4) 左角依赖图无自环/有向环（即无直接/间接左递归）；5) 右侧 NT 均在声明集合内。
 */
export function validateCompatStructure(g: ConsumerGrammarDTO): StructureResult {
  const issues: StructureIssue[] = [];
  const declared = new Set(g.nonterminals);
  const NT_NAME_RE = /^[\p{L}_][\p{L}0-9_]*$/u;

  if (!NT_NAME_RE.test(g.startSymbol)) {
    issues.push({ code: 'bad-symbol', message: `起始符名非法：“${g.startSymbol}”` });
  }
  for (const nt of g.nonterminals) {
    if (!NT_NAME_RE.test(nt)) issues.push({ code: 'bad-symbol', message: `非终结符名非法：“${nt}”` });
  }

  for (const r of g.rules) {
    if (!NT_NAME_RE.test(r.lhs)) {
      issues.push({ code: 'bad-symbol', ruleId: r.id, message: `规则 ${r.id} 左部名非法：“${r.lhs}”` });
    }
    if (r.rhs.length === 0) {
      issues.push({
        code: 'empty-rhs',
        ruleId: r.id,
        message: `规则 ${r.id}（${r.lhs} -> ε）有空右侧：兼容协议禁止空产生式，空串只能由 acceptsEmpty 标志表达`,
      });
      continue;
    }
    if (r.rhs.length === 1 && r.rhs[0]!.k === 'nt') {
      issues.push({
        code: 'unit-rule',
        ruleId: r.id,
        message: `规则 ${r.id}（${r.lhs} -> ${r.rhs[0]!.n}）是单位规则：兼容协议禁止单位链`,
      });
    }
    for (const s of r.rhs) {
      if (s.k === 'nt') {
        if (!NT_NAME_RE.test(s.n)) {
          issues.push({ code: 'bad-symbol', ruleId: r.id, message: `规则 ${r.id} 右侧非终结符名非法：“${s.n}”` });
        }
        if (!declared.has(s.n)) {
          issues.push({
            code: 'undeclared-nt',
            ruleId: r.id,
            message: `规则 ${r.id} 引用了未声明非终结符 “${s.n}”`,
          });
        }
      } else if (s.v === '') {
        issues.push({ code: 'bad-symbol', ruleId: r.id, message: `规则 ${r.id} 含空终结符` });
      }
    }
    if (!declared.has(r.lhs)) {
      issues.push({
        code: 'undeclared-nt',
        ruleId: r.id,
        message: `规则 ${r.id} 左部 “${r.lhs}” 未在 nonterminals 中声明`,
      });
    }
  }

  const edges = leftCornerEdges(g);
  for (const e of edges) {
    if (e.from === e.to) {
      issues.push({
        code: 'left-corner-self-loop',
        ruleId: e.ruleId,
        message: `规则 ${e.ruleId}（${e.from} -> ${e.to}…）构成直接左递归自环`,
        cycle: [e.from, e.to],
      });
    }
  }
  const cycles = findLeftCornerCycles(g);
  for (const cyc of cycles) {
    if (cyc.length > 2) {
      issues.push({
        code: 'left-corner-cycle',
        cycle: cyc,
        message: `左角依赖图存在有向环（间接左递归）：${cyc.join(' → ')}`,
      });
    }
  }

  return { ok: issues.length === 0, issues, leftCornerEdges: edges, cycles };
}

/** 快速判断：仅结构是否干净（变换阶段候选回滚用） */
export function structureIsClean(g: ConsumerGrammarDTO): boolean {
  return validateCompatStructure(g).ok;
}
