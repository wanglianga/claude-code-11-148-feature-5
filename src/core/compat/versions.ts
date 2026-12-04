// 兼容导出各部分的独立持版常量。
// 转换稿、命名/公共口规格、生成结果（contentHash/packageVersion）、验证报告分别持版；
// 原文法稿指纹变化即与包内 source.draftFingerprint 不符，完整资格立即撤销。

export const COMPAT_FORMAT = 'grammar-forest-workbench/compat';
export const COMPAT_FORMAT_VERSION = 1;
export const TRANSFORM_SPEC_ID = 'cfgt-compat-transform';
export const TRANSFORM_SPEC_VERSION = 1;
export const NAMING_SPEC_VERSION = 'naming-spec-v1';
export const REPORT_SPEC_VERSION = 'verification-report-v1';
export const SOURCE_MAP_VERSION = 1;

export const DEFAULT_BUDGET = { maxRules: 600, maxRhsSymbols: 6000, maxOps: 200_000 };
