// 兼容包重读从零校验 CLI（开发/交付验证用）：
//   npx tsx scripts/compat-check.ts <compat-package.json> [--json]
// 流程：读盘 → parseCompatPackage 格式校验 → verifyCompatPackage
//   （双实现结构验证 + 有限域长度≤6 全串对照 + 全域新树回映原树）。
// 退出码：报告 conclusion=pass-domain-limited → 0；否则 1；读盘/格式错误 → 2。

import { readFile } from 'node:fs/promises';
import { parseCompatPackage } from '../src/core/compat/package';
import { verifyCompatPackage } from '../src/core/compat/verify';

async function main() {
  const [file, ...rest] = process.argv.slice(2);
  const asJson = rest.includes('--json');
  if (!file) {
    console.error('用法: tsx scripts/compat-check.ts <compat-package.json> [--json]');
    process.exit(2);
  }
  const text = await readFile(file, 'utf8');
  const data = JSON.parse(text);
  const parsed = parseCompatPackage(data);
  if (!parsed.ok) {
    console.error('兼容包格式校验失败：' + parsed.error);
    process.exit(2);
  }
  const pkg = parsed.pkg;
  const report = await verifyCompatPackage(pkg);
  if (asJson) {
    console.log(JSON.stringify({ packageVersion: pkg.packageVersion, status: pkg.result.status, report }, null, 2));
  } else {
    console.log(`兼容包 ${pkg.packageVersion}（result=${pkg.result.status}）重读验证`);
    console.log(`命名规格：公共起点 [${pkg.namingSpec.publicStarts.join(', ')}]，辅助前缀 “${pkg.namingSpec.auxPrefix}”，组织=${pkg.namingSpec.organization}`);
    console.log(`指标：规则 ${pkg.result.metrics.ruleCount}，右侧符号 ${pkg.result.metrics.rhsSymbolTotal}，辅助名 ${pkg.result.metrics.auxNameCount} [${pkg.result.metrics.auxNames.join(', ')}]，来源步骤 ${pkg.result.metrics.sourceStepCount}`);
    console.log(`结构验证：应用侧=${report.structure.ok}，独立消费器=${report.consumerStructureOk}；指标/映射重算=${report.metricsRechecked}`);
    console.log(`有限域：字母表 ${JSON.stringify(report.domain.alphabet)}，长度≤${report.domain.maxLength}，共 ${report.domain.totalStrings} 串/起点`);
    console.log(`接受性对照：${report.matched}/${report.totalCompared} 一致；不一致 ${report.mismatches.length}`);
    for (const m of report.mismatches.slice(0, 20)) {
      console.log(`  MISMATCH start=${m.start} input=${JSON.stringify(m.input)} orig=${m.originalAccepted} compat=${m.compatAccepted}`);
    }
    console.log(`树回映：${report.remapSucceeded}/${report.remapChecked} 成功；失败 ${report.remapFailures.length}`);
    for (const f of report.remapFailures.slice(0, 20)) {
      console.log(`  REMAP-FAIL start=${f.start} input=${JSON.stringify(f.input)}: ${f.error}`);
    }
    console.log(`结论：${report.conclusion}`);
    console.log('声明：' + report.disclaimer);
  }
  process.exit(report.conclusion === 'pass-domain-limited' ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : String(e));
  process.exit(2);
});
