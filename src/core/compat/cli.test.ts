import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCompatPackage } from './package';

const consumerCli = fileURLToPath(new URL('../../../scripts/consumer-cli.mjs', import.meta.url));
const compatCheckCli = fileURLToPath(new URL('../../../scripts/compat-check.ts', import.meta.url));
const tsxCli = fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url));

const DRAFT = `NT: A
START: A
#rec A -> A "a"
#base A -> "b"
`;

async function writePackage(): Promise<string> {
  const out = await generateCompatPackage({
    draft: DRAFT,
    draftVersion: 1,
    nowIso: '2026-12-04T00:00:00.000Z',
    verify: false,
    options: {
      publicStarts: ['A'],
      auxPrefix: 'T',
      organization: 'inline',
      budget: { maxRules: 600, maxRhsSymbols: 6000, maxOps: 200000 },
    },
  });
  if (out.outcome !== 'complete') throw new Error('测试包生成失败');
  const dir = mkdtempSync(join(tmpdir(), 'compat-cli-'));
  const path = join(dir, 'pkg.json');
  writeFileSync(path, JSON.stringify(out.package));
  return path;
}

describe('交付的命令行消费器与重读校验脚本', () => {
  it('consumer-cli validate/parse 端到端：结构通过、接受 baa、拒绝 a', async () => {
    const pkgPath = await writePackage();
    const validateOut = execFileSync(process.execPath, [consumerCli, 'validate', pkgPath], { encoding: 'utf8' });
    expect(validateOut).toContain('结构验证：通过');

    const okOut = execFileSync(
      process.execPath,
      [consumerCli, 'parse', pkgPath, '--start', 'A', '--string', 'baa'],
      { encoding: 'utf8' },
    );
    expect(okOut).toContain('接受');
    expect(okOut).toContain('"baa"');

    try {
      execFileSync(process.execPath, [consumerCli, 'parse', pkgPath, '--start', 'A', '--string', 'a'], {
        encoding: 'utf8',
      });
      throw new Error('拒绝串应使 CLI 以非零退出');
    } catch (e) {
      const err = e as { status?: number; stdout?: string };
      expect(err.status).toBe(2);
    }
  });

  it('compat-check（tsx）从磁盘重读并跑有限对照，结论 pass-domain-limited', async () => {
    const pkgPath = await writePackage();
    const out = execFileSync(process.execPath, [tsxCli, compatCheckCli, pkgPath], {
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(out).toContain('pass-domain-limited');
    expect(out).toContain('127'); // 字母表 {a,b} 长度≤6 的域大小
    expect(out).toContain('不一致 0');
  });
});
