// 兼容导出内部使用的文法名字法（与 src/core/compiler.ts 的 NT_NAME 保持同一规则）。

export const NT_NAME = /^[\p{L}_][\p{L}0-9_]*$/u;

export function isLegalNTName(name: string): boolean {
  return NT_NAME.test(name);
}
