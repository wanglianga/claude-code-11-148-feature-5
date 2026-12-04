// 独立只读消费器 consumer.mjs 的自包含类型声明（消费器实现本身零依赖、不导入工程模块）。
// 供 TypeScript 测试与工具链获得类型；运行时行为以 consumer.mjs 为准。

export interface ConsumerSymNT {
  k: 'nt';
  n: string;
}
export interface ConsumerSymT {
  k: 't';
  v: string;
}
export type ConsumerSym = ConsumerSymNT | ConsumerSymT;

export interface ConsumerRule {
  id: string;
  lhs: string;
  rhs: ConsumerSym[];
}
export interface ConsumerGrammar {
  nonterminals: string[];
  startSymbol: string;
  rules: ConsumerRule[];
}

export interface ConsumerIssue {
  code:
    | 'bad-grammar'
    | 'bad-symbol'
    | 'bad-rule'
    | 'empty-rhs'
    | 'unit-rule'
    | 'undeclared-nt'
    | 'left-corner-self-loop'
    | 'left-corner-cycle';
  message: string;
  ruleId?: string;
  cycle?: string[];
}
export interface ConsumerLeftCornerEdge {
  from: string;
  to: string;
  ruleId: string;
}
export interface ConsumerValidation {
  ok: boolean;
  issues: ConsumerIssue[];
  edges: ConsumerLeftCornerEdge[];
  cycles: string[][];
}

export interface ConsTermLeaf {
  kind: 'term';
  value: string;
}
export interface ConsTreeNode {
  kind: 'nt';
  ruleId: string;
  lhs: string;
  children: (ConsTreeNode | ConsTermLeaf)[];
}

export interface ConsumerParseResult {
  accepted: boolean;
  valid: boolean;
  validation?: ConsumerValidation;
  tree: ConsTreeNode | null;
  empty?: boolean;
  error?: string;
}

export declare const CONSUMER_FORMAT: string;
export declare const CONSUMER_VERSION: string;

export declare function validateConsumerGrammar(grammar: unknown): ConsumerValidation;
export declare function scalars(input: string): string[];
export declare function parseConsumer(
  grammar: ConsumerGrammar,
  start: string,
  input: string,
  opts?: { acceptsEmpty?: boolean },
): ConsumerParseResult;
export declare function consumePackage(
  pkg: unknown,
  start?: string,
  input?: string,
  opts?: { acceptsEmpty?: boolean },
): ConsumerParseResult;
export declare function consumerTreeLeaves(tree: ConsTreeNode | null | undefined): string;
