import { describe, expect, it } from 'vitest';
import {
  validateConsumerGrammar,
  parseConsumer,
  consumePackage,
  consumerTreeLeaves,
  CONSUMER_VERSION,
} from './consumer.mjs';
import type { ConsumerGrammar } from './consumer.d.mts';

const CLEAN: ConsumerGrammar = {
  nonterminals: ['A', 'T'],
  startSymbol: 'A',
  rules: [
    { id: 'r1', lhs: 'A', rhs: [{ k: 't', v: 'b' }] },
    { id: 'r2', lhs: 'A', rhs: [{ k: 't', v: 'b' }, { k: 'nt', n: 'T' }] },
    { id: 'r3', lhs: 'T', rhs: [{ k: 't', v: 'a' }] },
    { id: 'r4', lhs: 'T', rhs: [{ k: 't', v: 'a' }, { k: 'nt', n: 'T' }] },
  ],
};

describe('独立只读消费器协议（consumer.mjs）', () => {
  it('版本标识存在且干净文法通过结构验证', () => {
    expect(CONSUMER_VERSION).toMatch(/^consumer-/);
    const v = validateConsumerGrammar(CLEAN);
    expect(v.ok).toBe(true);
    expect(v.issues).toEqual([]);
  });

  it('先结构验证再解析：残留空右侧被拒绝且不解析', () => {
    const bad: ConsumerGrammar = {
      nonterminals: ['S'],
      startSymbol: 'S',
      rules: [{ id: 'e1', lhs: 'S', rhs: [] }],
    };
    const v = validateConsumerGrammar(bad);
    expect(v.ok).toBe(false);
    expect(v.issues.some((i) => i.code === 'empty-rhs')).toBe(true);
    const r = parseConsumer(bad, 'S', 'a');
    expect(r.valid).toBe(false);
    expect(r.accepted).toBe(false);
    expect(r.error).toContain('结构验证未通过');
  });

  it('单位规则链被拒绝', () => {
    const bad: ConsumerGrammar = {
      nonterminals: ['A', 'B'],
      startSymbol: 'A',
      rules: [
        { id: 'u1', lhs: 'A', rhs: [{ k: 'nt', n: 'B' }] },
        { id: 'u2', lhs: 'B', rhs: [{ k: 't', v: 'x' }] },
      ],
    };
    const v = validateConsumerGrammar(bad);
    expect(v.ok).toBe(false);
    expect(v.issues.some((i) => i.code === 'unit-rule')).toBe(true);
  });

  it('直接左递归自环被拒绝', () => {
    const bad: ConsumerGrammar = {
      nonterminals: ['S'],
      startSymbol: 'S',
      rules: [
        { id: 'lr', lhs: 'S', rhs: [{ k: 'nt', n: 'S' }, { k: 't', v: 'a' }] },
        { id: 'b', lhs: 'S', rhs: [{ k: 't', v: 'b' }] },
      ],
    };
    const v = validateConsumerGrammar(bad);
    expect(v.ok).toBe(false);
    expect(v.issues.some((i) => i.code === 'left-corner-self-loop')).toBe(true);
  });

  it('间接左递归环 A→B… / B→A… 被拒绝并给出环路径', () => {
    const bad: ConsumerGrammar = {
      nonterminals: ['A', 'B'],
      startSymbol: 'A',
      rules: [
        { id: 'a', lhs: 'A', rhs: [{ k: 'nt', n: 'B' }, { k: 't', v: 'a' }] },
        { id: 'b', lhs: 'B', rhs: [{ k: 'nt', n: 'A' }, { k: 't', v: 'b' }] },
      ],
    };
    const v = validateConsumerGrammar(bad);
    expect(v.ok).toBe(false);
    expect(v.cycles.some((c) => c.includes('A') && c.includes('B'))).toBe(true);
    expect(v.issues.some((i) => i.code === 'left-corner-cycle')).toBe(true);
  });

  it('允许 acceptsEmpty：空串只看标志，不在规则里留空产生式', () => {
    const r1 = parseConsumer(CLEAN, 'A', '', { acceptsEmpty: true });
    expect(r1.accepted).toBe(true);
    expect(r1.empty).toBe(true);
    expect(r1.tree?.ruleId).toBe('<acceptsEmpty>');
    const r2 = parseConsumer(CLEAN, 'A', '', { acceptsEmpty: false });
    expect(r2.accepted).toBe(false);
    // 标志缺失（undefined）按 false 处理
    expect(parseConsumer(CLEAN, 'A', '').accepted).toBe(false);
  });

  it('chart 解析接受 b a* 并给出可还原叶串的树；拒绝越界串', () => {
    expect(parseConsumer(CLEAN, 'A', 'b').accepted).toBe(true);
    const r = parseConsumer(CLEAN, 'A', 'baaa');
    expect(r.accepted).toBe(true);
    expect(consumerTreeLeaves(r.tree)).toBe('baaa');
    expect(parseConsumer(CLEAN, 'A', 'a').accepted).toBe(false);
    expect(parseConsumer(CLEAN, 'A', 'bb').accepted).toBe(false);
  });

  it('consumePackage 从兼容包形状读取文法与 per-start acceptsEmpty', () => {
    const pkg = {
      namingSpec: { publicStarts: ['S'] },
      result: {
        grammar: {
          nonterminals: ['S'],
          startSymbol: 'S',
          rules: [{ id: 'z', lhs: 'S', rhs: [{ k: 't', v: 'z' }] }],
        },
        acceptsEmpty: { S: true },
        entries: [{ name: 'S', acceptsEmpty: true }],
      },
    };
    expect(consumePackage(pkg, 'S', '').accepted).toBe(true);
    expect(consumePackage(pkg, 'S', 'z').accepted).toBe(true);
    expect(consumePackage(pkg, 'S', 'q').accepted).toBe(false);
  });

  it('引用未声明非终结符被拒绝', () => {
    const bad: ConsumerGrammar = {
      nonterminals: ['S'],
      startSymbol: 'S',
      rules: [{ id: 'x', lhs: 'S', rhs: [{ k: 'nt', n: 'GHOST' }] }],
    };
    expect(validateConsumerGrammar(bad).ok).toBe(false);
  });
});
