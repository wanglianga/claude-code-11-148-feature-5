// 把兼容包与验证报告渲染为可下载/可阅读的 Markdown 验证报告（结论只覆盖有限域）。

import type { CompatPackage, VerificationReport } from './types';

export function reportToMarkdown(pkg: CompatPackage, report: VerificationReport): string {
  const m = pkg.result.metrics;
  const lines: string[] = [];
  lines.push(`# 文法兼容导出验证报告`);
  lines.push('');
  lines.push(`- 包版本：${pkg.packageVersion}（生成于 ${pkg.createdAt}）`);
  lines.push(`- 结果状态：${pkg.result.status}`);
  lines.push(`- 转换规格：${pkg.transformSpec.id} v${pkg.transformSpec.version}（组织=${pkg.transformSpec.organization}）`);
  lines.push(`- 命名/公共口规格：${pkg.namingSpec.specVersion}；公共起点 [${pkg.namingSpec.publicStarts.join(', ')}]；辅助前缀 “${pkg.namingSpec.auxPrefix}”`);
  lines.push(`- 原文法指纹：${pkg.source.draftFingerprint}（规则稿 v${pkg.source.draftVersion}）`);
  lines.push(`- 报告版本：${report.reportVersion}（${report.generatedAt}）；消费器 ${report.consumerVersion}`);
  lines.push('');
  lines.push('## 1. 规模指标');
  lines.push('');
  lines.push(`| 指标 | 值 |`);
  lines.push(`| --- | --- |`);
  lines.push(`| 新文法规则数 | ${m.ruleCount} |`);
  lines.push(`| 右侧符号总量 | ${m.rhsSymbolTotal} |`);
  lines.push(`| 辅助名数 | ${m.auxNameCount}（${m.auxNames.join(', ') || '无'}） |`);
  lines.push(`| 来源步骤总数 | ${m.sourceStepCount} |`);
  lines.push(`| 原文法规则数 / 裁剪数 | ${m.originalRuleCount} / ${m.prunedRuleCount} |`);
  lines.push('');
  lines.push('## 2. 结构约束（消费端协议）');
  lines.push('');
  lines.push(`- 应用侧结构校验：${report.structure.ok ? '通过' : '失败'}`);
  lines.push(`- 独立消费器（${report.consumerVersion}）结构校验：${report.consumerStructureOk ? '通过' : '失败'}`);
  lines.push(`- 指标与来源映射重算：${report.metricsRechecked ? '一致' : '不一致'}`);
  if (!report.structure.ok) {
    for (const iss of report.structure.issues) lines.push(`  - [${iss.code}] ${iss.message}`);
  }
  lines.push('');
  lines.push('## 3. 有限域接受性对照（非一般等价证明）');
  lines.push('');
  lines.push(`- 字母表：${JSON.stringify(report.domain.alphabet)}${report.domain.alphabetTruncated ? '（已截断）' : ''}`);
  lines.push(`- 域：长度 0..${report.domain.maxLength} 的全部串，每起点 ${report.domain.totalStrings} 个；起点 [${report.startsCompared.join(', ')}]`);
  lines.push(`- 对照：${report.matched}/${report.totalCompared} 整串接受性一致；不一致 ${report.mismatches.length}`);
  for (const mm of report.mismatches.slice(0, 100)) {
    lines.push(`  - MISMATCH start=${mm.start} input=${JSON.stringify(mm.input)} 原=${mm.originalAccepted} 新=${mm.compatAccepted}`);
  }
  lines.push('');
  lines.push('## 4. 新树→原树来源回映');
  lines.push('');
  lines.push(`- 检查 ${report.remapChecked} 棵域内接受树；成功 ${report.remapSucceeded}；失败 ${report.remapFailures.length}`);
  for (const f of report.remapFailures.slice(0, 100)) {
    lines.push(`  - REMAP-FAIL start=${f.start} input=${JSON.stringify(f.input)}：${f.error ?? '未知错误'}`);
  }
  lines.push('');
  lines.push('## 5. 各转换阶段的保持语言说明');
  lines.push('');
  for (const s of pkg.result.stages) {
    lines.push(`### ${s.title}（${s.stage}）`);
    lines.push(`- 计数：${s.before.rules} 规则 / ${s.before.rhsSymbols} 右侧符号 → ${s.after.rules} 规则 / ${s.after.rhsSymbols}`);
    lines.push(`- 保持说明：${s.invariant}`);
    for (const n of s.notes) lines.push(`- ${n}`);
    lines.push('');
  }
  if (pkg.result.unconvertedParts.length > 0) {
    lines.push('## 6. 未转换/保留部分');
    lines.push('');
    for (const u of pkg.result.unconvertedParts) {
      lines.push(`- [${u.stage}] ${u.symbol ? `符号 ${u.symbol}；` : ''}${u.form} —— ${u.reason}`);
    }
    lines.push('');
  }
  lines.push('## 7. 结论与验证边界');
  lines.push('');
  lines.push(`**结论：${report.conclusion === 'pass-domain-limited' ? '在上述有限域内全部一致（pass-domain-limited）' : '未通过（fail）'}。**`);
  lines.push('');
  lines.push(`> ${report.disclaimer}`);
  lines.push('');
  lines.push('复现方式：`npm run consumer -- validate <包.json>` 做独立结构验证；`npm run compat:check -- <包.json>` 从磁盘重读并执行本报告同款验证。');
  return lines.join('\n');
}
