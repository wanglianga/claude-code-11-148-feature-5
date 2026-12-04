// 稳定辅助名生成：公共起点与所有原文法名预先保留；辅助名必须以用户前缀开头，
// 碰撞时生成确定性的稳定新名（_2/_3…），绝不把两个原符号合并成一个辅助名。

export class NamingError extends Error {}

/** 校验用户给出的辅助名前缀：本身必须是合法标识符的起始形态 */
export function validateAuxPrefix(prefix: string): string | null {
  const p = prefix.trim();
  if (p === '') return '辅助名前缀不能为空';
  // 前缀允许以下划线/字母开头且只含标识符字符（如 Aux、Aux_、CMP）
  if (!/^[\p{L}_][\p{L}0-9_]*$/u.test(p)) {
    return `辅助名前缀 “${prefix}” 不是合法标识符前缀（需以 Unicode 字母或下划线开头，只含字母/数字/下划线）`;
  }
  return null;
}

/** 把语义词干清洗为标识符字符序列（保留 Unicode 字母数字，其余转下划线） */
export function sanitizeStem(stem: string): string {
  let s = stem.replace(/[^\p{L}0-9_]/gu, '_');
  if (s === '') s = 'Aux';
  if (/^[0-9]/u.test(s)) s = '_' + s;
  return s;
}

export class StableNamer {
  private readonly used = new Set<string>();
  private readonly generated: string[] = [];
  readonly prefix: string;

  constructor(reservedNames: Iterable<string>, prefix: string) {
    const err = validateAuxPrefix(prefix);
    if (err) throw new NamingError(err);
    this.prefix = prefix.trim();
    for (const name of reservedNames) this.used.add(name);
  }

  /**
   * 申请一个辅助名。候选 = prefix + 清洗后的词干；
   * 若与任何已用名（原文法名/公共起点/已生成辅助名）碰撞，则追加稳定序号。
   * 同一词干的多次申请必然得到不同名字，因此两个不同来源不会被合并。
   */
  aux(stem: string): string {
    const base = this.prefix + sanitizeStem(stem);
    let cand = base;
    let n = 2;
    while (this.used.has(cand)) {
      cand = `${base}_${n}`;
      n += 1;
    }
    this.used.add(cand);
    this.generated.push(cand);
    return cand;
  }

  /** 登记一个外部已占用名（一般不需要：构造时已传入全部保留名） */
  reserve(name: string): void {
    this.used.add(name);
  }

  get auxNames(): readonly string[] {
    return this.generated;
  }

  isAuxName(name: string): boolean {
    return this.generated.includes(name);
  }
}

/** 渲染为文法稿文本（只读展示/复制用；导出流程绝不会用它回写编辑区） */
export function renderGrammarText(
  nonterminals: string[],
  startSymbol: string,
  rules: { id: string; lhs: string; rhs: { k: 'nt' | 't'; n?: string; v?: string }[] }[],
): string {
  const lines: string[] = [];
  lines.push(`NT: ${nonterminals.join(', ')}`);
  lines.push(`START: ${startSymbol}`);
  for (const r of rules) {
    const rhs =
      r.rhs.length === 0
        ? ''
        : r.rhs
            .map((i) => (i.k === 'nt' ? i.n ?? '' : JSON.stringify(i.v ?? '')))
            .join(' ');
    lines.push(`#${r.id} ${r.lhs} -> ${rhs}`);
  }
  return lines.join('\n') + '\n';
}
