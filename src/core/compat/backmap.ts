// 来源映射执行器：把独立消费器解析出的“新文法有限推导树”按包内 SourceMapDTO
// 还原为“原文法规则有限树”，并核对叶串与原规则结构。来源缺失一律显式失败，
// 绝不只返回新树。该解释器是数据驱动的：重读兼容包后仅凭包内映射即可执行。

import type {
  MapExpr,
  RuleMap,
  OrigNodeDTO,
  SourceMapDTO,
  SourceRuleDTO,
} from './types';

/** 独立消费器（src/consumer/consumer.mjs）产出的具体树形状 */
export interface ConsTreeLeaf {
  kind: 'term';
  value: string;
}
export interface ConsTreeNode {
  kind: 'nt';
  ruleId: string;
  lhs: string;
  children: (ConsTreeNode | ConsTreeLeaf)[];
}
export type ConsTree = ConsTreeNode;

type Ctx = (hole: OrigNodeDTO) => OrigNodeDTO;
type EvalValue = OrigNodeDTO | Ctx;

function isCtx(v: EvalValue): v is Ctx {
  return typeof v === 'function';
}

function cloneOrig(n: OrigNodeDTO): OrigNodeDTO {
  return JSON.parse(JSON.stringify(n)) as OrigNodeDTO;
}

export function origLeafString(n: OrigNodeDTO): string {
  if (n.k === 'term') return n.v;
  return n.children.map(origLeafString).join('');
}

export function countOrigNodes(n: OrigNodeDTO): number {
  if (n.k === 'term') return 1;
  return 1 + n.children.reduce((s, c) => s + countOrigNodes(c), 0);
}

/** 前序收集新树经过的规则 id（报告里展示回映路径） */
export function collectNewRulePath(node: ConsTreeNode): string[] {
  const path = [node.ruleId];
  for (const ch of node.children) {
    if (ch.kind === 'nt') path.push(...collectNewRulePath(ch));
  }
  return path;
}

function evalExpr(e: MapExpr, env: { children: EvalValue[]; hole?: OrigNodeDTO }, sm: SourceMapDTO): EvalValue {
  switch (e.t) {
    case 'term':
      return { k: 'term', v: e.value };
    case 'hole':
      if (!env.hole) throw new Error('映射程序在没有续接洞的位置求值了 hole');
      return env.hole;
    case 'eps': {
      const w = sm.epsilonWitnesses[e.nt];
      if (!w) throw new Error(`映射需要可空符号 “${e.nt}” 的 ε 见证树，但包内缺失`);
      return cloneOrig(w);
    }
    case 'child': {
      const v = env.children[e.i];
      if (v === undefined) throw new Error(`映射程序引用了第 ${e.i} 个右侧非终结符子树，但新规则没有那么多 NT 子节点`);
      return v;
    }
    case 'orig': {
      const prod = sm.originalProductions.find((p) => p.id === e.prod);
      if (!prod) throw new Error(`映射引用了原文法中不存在的规则编号 “${e.prod}”`);
      if (e.fills.length !== prod.rhs.length) {
        throw new Error(`原规则 ${prod.id} 有 ${prod.rhs.length} 个右侧位置，映射填充却有 ${e.fills.length} 个`);
      }
      const children: OrigNodeDTO[] = [];
      for (let i = 0; i < e.fills.length; i++) {
        const fv = evalExpr(e.fills[i] as MapExpr, env, sm);
        if (isCtx(fv)) throw new Error(`原规则 ${prod.id} 第 ${i + 1} 位填充是未应用的左递归上下文`);
        children.push(fv);
      }
      for (let i = 0; i < prod.rhs.length; i++) {
        const sym = prod.rhs[i]!;
        const ch = children[i]!;
        if (sym.k === 't' && ch.k !== 'term') {
          throw new Error(`原规则 ${prod.id} 第 ${i + 1} 位应为终结符 ${JSON.stringify(sym.v)}，实际是非终结符树`);
        }
        if (sym.k === 'nt' && ch.k !== 'nt') {
          throw new Error(`原规则 ${prod.id} 第 ${i + 1} 位应为非终结符 ${sym.n}，实际是终结符叶子`);
        }
      }
      return { k: 'nt', nt: prod.lhs, prod: prod.id, children };
    }
    case 'apply': {
      const fnv = evalExpr(e.fn, env, sm);
      const argv = evalExpr(e.arg, env, sm);
      if (!isCtx(fnv)) throw new Error('apply 的函数位置不是左递归上下文');
      if (isCtx(argv)) throw new Error('apply 的参数位置不应是上下文');
      return fnv(argv);
    }
  }
}

function ntKids(node: ConsTreeNode): ConsTreeNode[] {
  return node.children.filter((c): c is ConsTreeNode => c.kind === 'nt');
}

/** 共享尾部因式分解根规则 L→pU 的专用回映：按 U 子树所选尾规则找回被替换的阶段规则程序 */
function mapShareRoot(node: ConsTreeNode, groupId: string, sm: SourceMapDTO): OrigNodeDTO {
  const group = sm.shareGroups.find((g) => g.id === groupId);
  if (!group) throw new Error(`来源映射引用了不存在的共享尾组 ${groupId}`);
  if (!group.rootRuleIds.includes(node.ruleId)) {
    throw new Error(`共享尾组 ${groupId} 的根规则不包含 ${node.ruleId}`);
  }
  const kids = ntKids(node);
  if (kids.length === 0) throw new Error(`共享根规则 ${node.ruleId} 缺少共享辅助 U 子树`);
  const uNode = kids[kids.length - 1]!;
  const link = group.links.find((l) => l.rootRuleId === node.ruleId && l.tailRuleId === uNode.ruleId);
  if (!link) {
    throw new Error(
      `共享根规则 ${node.ruleId} 选择尾规则 ${uNode.ruleId} 的来源链接缺失：来源缺失，无法还原原规则树`,
    );
  }
  const member = link.member;
  const prefixKids = kids.slice(0, kids.length - 1);
  if (prefixKids.length !== member.prefixNtCount) {
    throw new Error(
      `共享根规则 ${node.ruleId} 的前缀 NT 子树数 ${prefixKids.length} 与来源记录 ${member.prefixNtCount} 不一致`,
    );
  }
  const suffixKids = ntKids(uNode);
  if (suffixKids.length !== member.suffixNtCount) {
    throw new Error(
      `共享尾规则 ${uNode.ruleId} 的后缀 NT 子树数 ${suffixKids.length} 与来源记录 ${member.suffixNtCount} 不一致`,
    );
  }

  const prefixValues = prefixKids.map((k) => mapValue(k, sm));
  const suffixValues = suffixKids.map((k) => mapValue(k, sm));
  for (const v of [...prefixValues, ...suffixValues]) {
    if (isCtx(v)) throw new Error('共享因式前缀/后缀中出现了未应用的左递归上下文，暂不支持该组合');
  }
  const virtualChildren: EvalValue[] = [];
  for (let i = 0; i < member.prefixNtCount; i++) virtualChildren.push(prefixValues[i] as OrigNodeDTO);
  for (let i = 0; i < member.suffixNtCount; i++) virtualChildren.push(suffixValues[i] as OrigNodeDTO);

  const prog = member.memberMap.program;
  if (!prog) throw new Error(`共享尾组 ${groupId} 的成员来源缺少映射程序`);
  const value = evalExpr(prog.expr, { children: virtualChildren }, sm);
  if (isCtx(value)) throw new Error('共享成员程序求值为上下文，不能直接作为完整原树');
  return value;
}

/** 映射一个新树节点为值：树模式→OrigNode；上下文模式（LR 尾规则）→Ctx 函数 */
function mapValue(node: ConsTreeNode, sm: SourceMapDTO): EvalValue {
  const rm: RuleMap | undefined = sm.rules[node.ruleId];
  if (!rm) {
    throw new Error(`来源映射缺少新规则 “${node.ruleId}” 的映射条目：来源缺失，不能只给新树`);
  }
  if (rm.handler?.kind === 'shareRoot') return mapShareRoot(node, rm.handler.groupId, sm);
  if (rm.handler?.kind === 'shareTail') {
    throw new Error(`共享尾部规则 ${node.ruleId}（${rm.handler.groupId}）是后缀容器，必须经其根规则回映`);
  }
  const prog = rm.program;
  if (!prog) throw new Error(`新规则 ${node.ruleId} 的映射条目既无程序也无句柄`);

  const childValues: EvalValue[] = ntKids(node).map((k) => mapValue(k, sm));
  if (prog.mode === 'context') {
    return (hole: OrigNodeDTO) =>
      evalExpr(prog.expr, { children: childValues, hole }, sm) as OrigNodeDTO;
  }
  return evalExpr(prog.expr, { children: childValues }, sm) as OrigNodeDTO;
}

export interface BackmapResult {
  ok: true;
  tree: OrigNodeDTO;
  leaf: string;
  rulePath: string[];
  sourceStepCount: number;
}
export interface BackmapFailure {
  ok: false;
  error: string;
}

/** 回映一棵完整新树并核对叶串等于输入串 */
export function backmapConsumerTree(
  root: ConsTreeNode,
  sm: SourceMapDTO,
  expectedLeaf?: string,
): BackmapResult | BackmapFailure {
  try {
    const value = mapValue(root, sm);
    if (isCtx(value)) {
      return { ok: false, error: `根规则 ${root.ruleId} 是左递归续接上下文，不能单独构成完整推导树` };
    }
    const tree = value;
    const leaf = origLeafString(tree);
    if (expectedLeaf !== undefined && leaf !== expectedLeaf) {
      return {
        ok: false,
        error: `回映原树叶串 “${leaf}” 与新树输入串 “${expectedLeaf}” 不一致`,
      };
    }
    const rulePath = collectNewRulePath(root);
    let sourceStepCount = 0;
    for (const id of rulePath) sourceStepCount += sm.rules[id]?.steps.length ?? 0;
    return { ok: true, tree, leaf, rulePath, sourceStepCount };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 用原文法规则表校验回映树的结构（编号存在、左部一致、子位与 RHS 符号种类一致） */
export function validateOrigTree(
  tree: OrigNodeDTO,
  originalProductions: SourceRuleDTO[],
): string | null {
  const byId = new Map(originalProductions.map((p) => [p.id, p]));
  const walk = (n: OrigNodeDTO, depth: number): string | null => {
    if (depth > 10000) return '原树深度超过安全上限';
    if (n.k === 'term') return null;
    const p = byId.get(n.prod);
    if (!p) return `回映树引用了不存在的原规则 ${n.prod}`;
    if (p.lhs !== n.nt) return `回映树节点符号 ${n.nt} 与原规则 ${n.prod} 左部 ${p.lhs} 不一致`;
    if (n.children.length !== p.rhs.length) {
      return `原规则 ${p.id} 右侧长度 ${p.rhs.length}，回映树子节点数 ${n.children.length}`;
    }
    for (let i = 0; i < p.rhs.length; i++) {
      const sym = p.rhs[i]!;
      const ch = n.children[i]!;
      if (sym.k === 't' && ch.k !== 'term') return `原规则 ${p.id} 第 ${i + 1} 位应为终结符`;
      if (sym.k === 'nt' && ch.k !== 'nt') return `原规则 ${p.id} 第 ${i + 1} 位应为非终结符 ${sym.n}`;
      const err = walk(ch, depth + 1);
      if (err) return err;
    }
    return null;
  };
  return walk(tree, 0);
}

/** 把原树渲染成缩进文本（UI/报告展示） */
export function renderOrigTree(n: OrigNodeDTO, indent = 0): string {
  const pad = '  '.repeat(indent);
  if (n.k === 'term') return `${pad}terminal ${JSON.stringify(n.v)}`;
  const head = `${pad}${n.nt}  via #${n.prod}`;
  if (n.children.length === 0) return head;
  return [head, ...n.children.map((c) => renderOrigTree(c, indent + 1))].join('\n');
}
