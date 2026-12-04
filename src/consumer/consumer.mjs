// 独立只读消费器（Independent Read-only Consumer）
// ------------------------------------------------------------------
// 本文件零依赖、不导入工程内任何模块，可被 Node 直接运行，也可被任意宿主复制使用。
// 它只消费 grammar-forest-workbench/compat 兼容包中的 result.grammar（ConsumerGrammarDTO）。
//
// 消费端协议（强制）：
//   1. 每条规则右侧非空（禁止 ε 产生式）；
//   2. 无单位规则（右侧恰为一个非终结符，禁止单位链）；
//   3. 左角依赖图（A -> 首符号为 NT 的边 A→首NT）无自环、无有向环，
//      即不存在直接或间接左递归；
//   4. 空串接受性只由入口的 acceptsEmpty 布尔决定，规则里不允许偷留空产生式。
//
// 用法（CLI 见 scripts/consumer-cli.mjs）：
//   import { validateConsumerGrammar, parseConsumer, consumePackage } from './consumer.mjs';

export const CONSUMER_FORMAT = 'grammar-forest-workbench/consumer';
export const CONSUMER_VERSION = 'consumer-1.0.0';

const NT_NAME_RE = /^[\p{L}_][\p{L}0-9_]*$/u;

/**
 * 结构验证先行：返回 { ok, issues, edges, cycles }。
 * 即使调用方只想要解析，也必须先看 ok；parseConsumer 内部会再次强制验证。
 */
export function validateConsumerGrammar(grammar) {
  const issues = [];
  if (!grammar || typeof grammar !== 'object') {
    return { ok: false, issues: [{ code: 'bad-grammar', message: '文法不是 JSON 对象' }], edges: [], cycles: [] };
  }
  const nts = Array.isArray(grammar.nonterminals) ? grammar.nonterminals : [];
  const declared = new Set(nts.filter((n) => typeof n === 'string'));
  const rules = Array.isArray(grammar.rules) ? grammar.rules : [];

  if (typeof grammar.startSymbol !== 'string' || !NT_NAME_RE.test(grammar.startSymbol)) {
    issues.push({ code: 'bad-symbol', message: `起始符名非法：${JSON.stringify(grammar.startSymbol)}` });
  }
  for (const nt of nts) {
    if (typeof nt !== 'string' || !NT_NAME_RE.test(nt)) {
      issues.push({ code: 'bad-symbol', message: `非终结符名非法：${JSON.stringify(nt)}` });
    }
  }

  const edges = [];
  for (const r of rules) {
    if (!r || typeof r !== 'object') {
      issues.push({ code: 'bad-rule', message: '存在不是对象的规则' });
      continue;
    }
    const rid = String(r.id ?? '<no-id>');
    if (typeof r.lhs !== 'string' || !NT_NAME_RE.test(r.lhs)) {
      issues.push({ code: 'bad-symbol', ruleId: rid, message: `规则 ${rid} 左部名非法：${JSON.stringify(r.lhs)}` });
    }
    if (!declared.has(r.lhs)) {
      issues.push({ code: 'undeclared-nt', ruleId: rid, message: `规则 ${rid} 左部 “${r.lhs}” 未在 nonterminals 声明` });
    }
    const rhs = Array.isArray(r.rhs) ? r.rhs : [];
    if (rhs.length === 0) {
      issues.push({
        code: 'empty-rhs',
        ruleId: rid,
        message: `规则 ${rid}（${r.lhs} -> ε）有空右侧：兼容协议禁止空产生式，空串只能由 acceptsEmpty 标志表达`,
      });
      continue; // 空右侧不再参与后续检查
    }
    if (rhs.length === 1 && rhs[0] && rhs[0].k === 'nt') {
      issues.push({
        code: 'unit-rule',
        ruleId: rid,
        message: `规则 ${rid}（${r.lhs} -> ${rhs[0].n}）是单位规则：兼容协议禁止单位链`,
      });
    }
    for (const s of rhs) {
      if (!s || typeof s !== 'object') {
        issues.push({ code: 'bad-symbol', ruleId: rid, message: `规则 ${rid} 含非法右侧记号` });
        continue;
      }
      if (s.k === 'nt') {
        if (typeof s.n !== 'string' || !NT_NAME_RE.test(s.n)) {
          issues.push({ code: 'bad-symbol', ruleId: rid, message: `规则 ${rid} 右侧非终结符名非法：${JSON.stringify(s.n)}` });
        }
        if (!declared.has(s.n)) {
          issues.push({ code: 'undeclared-nt', ruleId: rid, message: `规则 ${rid} 引用未声明非终结符 “${s.n}”` });
        }
        if (rhs[0] === s) edges.push({ from: r.lhs, to: s.n, ruleId: rid });
      } else if (s.k === 't') {
        if (typeof s.v !== 'string' || s.v.length === 0) {
          issues.push({ code: 'bad-symbol', ruleId: rid, message: `规则 ${rid} 含空/非法终结符` });
        }
      } else {
        issues.push({ code: 'bad-symbol', ruleId: rid, message: `规则 ${rid} 右侧记号类型未知：${String(s.k)}` });
      }
    }
  }

  // 左角图环检测（DFS 着色），自环单独报
  const adj = new Map();
  for (const e of edges) {
    const list = adj.get(e.from) ?? [];
    list.push({ to: e.to, ruleId: e.ruleId });
    adj.set(e.from, list);
  }
  const cycles = [];
  const seenCycleKeys = new Set();
  const color = new Map();
  const stack = [];
  const dfs = (u) => {
    color.set(u, 1);
    stack.push(u);
    for (const e of adj.get(u) ?? []) {
      const c = color.get(e.to) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(e.to);
        const cyc = [...stack.slice(idx), e.to];
        const key = cyc.join('>');
        if (!seenCycleKeys.has(key)) {
          seenCycleKeys.add(key);
          cycles.push(cyc);
        }
      } else if (c === 0) {
        dfs(e.to);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  const nodes = new Set([...declared, ...adj.keys()]);
  for (const r of rules) {
    if (r?.lhs) nodes.add(r.lhs);
    for (const s of Array.isArray(r?.rhs) ? r.rhs : []) if (s?.k === 'nt') nodes.add(s.n);
  }
  for (const n of nodes) if ((color.get(n) ?? 0) === 0) dfs(n);

  for (const e of edges) {
    if (e.from === e.to) {
      issues.push({
        code: 'left-corner-self-loop',
        ruleId: e.ruleId,
        cycle: [e.from, e.to],
        message: `规则 ${e.ruleId}（${e.from} -> ${e.to}…）构成直接左递归自环`,
      });
    }
  }
  for (const cyc of cycles) {
    if (cyc.length > 2) {
      issues.push({
        code: 'left-corner-cycle',
        cycle: cyc,
        message: `左角依赖图存在有向环（间接左递归）：${cyc.join(' → ')}`,
      });
    }
  }

  return { ok: issues.length === 0, issues, edges, cycles };
}

/** 按 Unicode 码点切分（Array.from 正确处理增补平面/代理对） */
export function scalars(input) {
  return Array.from(String(input ?? ''));
}

/**
 * 结构验证通过后做区间 chart 解析，返回第一棵成功有限树（确定性：规则按包内顺序）。
 * 文法已无空/单位/左角环，因此每个完成跨度长度 ≥1，可按跨度长度自底向上 DP。
 * opts.acceptsEmpty：空串唯一入口标志；为 true 时空串直接接受（不查任何规则）。
 */
export function parseConsumer(grammar, start, input, opts = {}) {
  const validation = validateConsumerGrammar(grammar);
  if (!validation.ok) {
    return { accepted: false, valid: false, validation, tree: null, error: '结构验证未通过，消费器拒绝解析' };
  }
  if (typeof start !== 'string' || !grammar.nonterminals.includes(start)) {
    return { accepted: false, valid: true, validation, tree: null, error: `入口非终结符 “${start}” 不在文法声明中` };
  }
  const chars = scalars(input);
  const n = chars.length;

  if (n === 0) {
    if (opts.acceptsEmpty === true) {
      return {
        accepted: true,
        valid: true,
        validation,
        empty: true,
        tree: { kind: 'nt', ruleId: '<acceptsEmpty>', lhs: start, children: [] },
      };
    }
    return { accepted: false, valid: true, validation, tree: null };
  }

  const rules = grammar.rules;
  // cells: "s|e" -> Map<ntName, tree>
  const cells = new Map();
  const cellKey = (s, e) => `${s}|${e}`;
  const getCell = (s, e) => {
    const k = cellKey(s, e);
    let m = cells.get(k);
    if (!m) {
      m = new Map();
      cells.set(k, m);
    }
    return m;
  };

  const matchRhs = (rule, s, e) => {
    const items = rule.rhs;
    const rec = (pos, cursor) => {
      if (pos === items.length) return cursor === e ? [] : null;
      const item = items[pos];
      const after = items.length - pos - 1;
      if (item.k === 't') {
        if (cursor >= e || chars[cursor] !== item.v) return null;
        const tail = rec(pos + 1, cursor + 1);
        return tail ? [{ kind: 'term', value: item.v }, ...tail] : null;
      }
      for (let ce = cursor + 1; ce <= e - after; ce++) {
        const childTree = cells.get(cellKey(cursor, ce))?.get(item.n);
        if (childTree) {
          const tail = rec(pos + 1, ce);
          if (tail) return [childTree, ...tail];
        }
      }
      return null;
    };
    return rec(0, s);
  };

  for (let len = 1; len <= n; len++) {
    for (let s = 0; s + len <= n; s++) {
      const e = s + len;
      const cell = getCell(s, e);
      for (const rule of rules) {
        if (cell.has(rule.lhs)) continue; // 每个符号跨度只保留第一棵树
        const children = matchRhs(rule, s, e);
        if (children) {
          cell.set(rule.lhs, { kind: 'nt', ruleId: rule.id, lhs: rule.lhs, children });
        }
      }
    }
  }

  const root = cells.get(cellKey(0, n))?.get(start) ?? null;
  return { accepted: root !== null, valid: true, validation, tree: root, empty: false };
}

/** 直接消费兼容包：自动定位 result.grammar 与入口 acceptsEmpty 标志 */
export function consumePackage(pkg, start, input, opts = {}) {
  const grammar = pkg?.result?.grammar ?? pkg?.grammar;
  if (!grammar) {
    return { accepted: false, valid: false, tree: null, error: '包中找不到兼容文法（result.grammar）' };
  }
  const entry = start ?? pkg?.namingSpec?.publicStarts?.[0] ?? grammar.startSymbol;
  const flag =
    opts.acceptsEmpty ??
    pkg?.result?.acceptsEmpty?.[entry] ??
    pkg?.result?.entries?.find((x) => x?.name === entry)?.acceptsEmpty ??
    false;
  return parseConsumer(grammar, entry, input, { acceptsEmpty: flag });
}

/** 递归统计消费树叶子串（调试/CLI 用） */
export function consumerTreeLeaves(tree) {
  if (!tree) return '';
  if (tree.kind === 'term') return tree.value;
  return (tree.children ?? []).map(consumerTreeLeaves).join('');
}
