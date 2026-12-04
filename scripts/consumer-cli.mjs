#!/usr/bin/env node
// 独立只读消费器 CLI：先结构验证，再解析。零依赖，直接用 Node 运行：
//   node scripts/consumer-cli.mjs validate <compat-package.json | grammar.json>
//   node scripts/consumer-cli.mjs parse    <compat-package.json> [--start A] [--string "baa"] [--json]
// 也可通过 npm run consumer -- ... 调用（见 package.json）。
// 该 CLI 只读取文件、只做结构验证与解析，不执行包内任何脚本/代码。

import { readFile } from 'node:fs/promises';
import {
  CONSUMER_VERSION,
  validateConsumerGrammar,
  consumePackage,
  consumerTreeLeaves,
} from '../src/consumer/consumer.mjs';

function parseArgs(argv) {
  const [cmd, file, ...rest] = argv;
  const opts = { json: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--start') opts.start = rest[++i];
    else if (a === '--string') opts.string = rest[++i] ?? '';
    else if (a === '--json') opts.json = true;
    else if (a === '--accepts-empty') opts.acceptsEmpty = true;
  }
  return { cmd, file, opts };
}

async function loadJson(file) {
  const text = await readFile(file, 'utf8');
  return JSON.parse(text);
}

function grammarOf(data) {
  return data?.result?.grammar ?? data?.grammar ?? data;
}

function printValidation(v) {
  console.log(`消费器 ${CONSUMER_VERSION} 结构验证：${v.ok ? '通过' : '拒绝'}`);
  if (v.edges?.length) {
    console.log('左角依赖边：');
    for (const e of v.edges) console.log(`  ${e.from} -> ${e.to}  (规则 ${e.ruleId})`);
  }
  if (v.cycles?.length) {
    console.log('检出左角环：');
    for (const c of v.cycles) console.log('  ' + c.join(' → '));
  }
  for (const iss of v.issues ?? []) {
    console.log(`  [${iss.code}] ${iss.message}`);
  }
}

async function main() {
  const { cmd, file, opts } = parseArgs(process.argv.slice(2));
  if (!cmd || !file) {
    console.error('用法: consumer-cli.mjs <validate|parse> <file.json> [--start S] [--string s] [--json]');
    process.exit(1);
  }
  let data;
  try {
    data = await loadJson(file);
  } catch (e) {
    console.error('读取/解析 JSON 失败：' + (e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }

  if (cmd === 'validate') {
    const g = grammarOf(data);
    const v = validateConsumerGrammar(g);
    if (opts.json) console.log(JSON.stringify(v, null, 2));
    else printValidation(v);
    process.exit(v.ok ? 0 : 1);
  }

  if (cmd === 'parse') {
    const start = opts.start ?? data?.namingSpec?.publicStarts?.[0] ?? data?.result?.defaultStart ?? data?.startSymbol;
    const input = opts.string ?? '';
    const flagOverride = opts.acceptsEmpty ? true : undefined;
    const r = consumePackage(data, start, input, flagOverride === undefined ? {} : { acceptsEmpty: true });
    if (!r.valid) {
      if (opts.json) console.log(JSON.stringify(r, null, 2));
      else {
        printValidation(r.validation);
        console.error('解析被拒绝：' + (r.error ?? '结构验证未通过'));
      }
      process.exit(1);
    }
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            consumer: CONSUMER_VERSION,
            start,
            input,
            acceptsEmptyFlag: data?.result?.acceptsEmpty?.[start] ?? data?.result?.entries?.find((e) => e.name === start)?.acceptsEmpty ?? false,
            accepted: r.accepted,
            empty: r.empty ?? false,
            leaves: r.tree ? consumerTreeLeaves(r.tree) : null,
            tree: r.tree,
          },
          null,
          2,
        ),
      );
      process.exit(r.accepted ? 0 : 2);
    }
    const shown = input === '' ? 'ε（空串）' : JSON.stringify(input);
    console.log(`入口 ${start} 输入 ${shown}：${r.accepted ? '接受 ✅' : '拒绝 ❌'}`);
    if (r.accepted && r.tree) {
      console.log('叶串还原：' + JSON.stringify(consumerTreeLeaves(r.tree)));
      if (r.tree.ruleId === '<acceptsEmpty>') console.log('（经 acceptsEmpty 标志接受空串，无规则树）');
    }
    process.exit(r.accepted ? 0 : 2);
  }

  console.error(`未知命令：${cmd}（支持 validate | parse）`);
  process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
