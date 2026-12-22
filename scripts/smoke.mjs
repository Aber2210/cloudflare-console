// smoke.mjs — 冒烟测试入口（实现按域拆在 scripts/smoke/：stubs / harness / sections / runner）
//
// 用法:
//   node scripts/smoke.mjs                  # 全量（顺序 60 段，833 条断言）
//   node scripts/smoke.mjs --grep <pattern> # 只统计名字匹配 pattern（正则，忽略大小写）的断言
//
// 说明：各段共享同一组桩/实例与线性状态（账号、规则、备份基线等），因此 --grep 保留前置夹具顺序执行：
// 按断言名过滤统计与退出码（未匹配断言不计入、不输出），并跳过最后一个可能含匹配断言的分域模块之后的尾部模块；
// 无匹配时立即提示并退出 1（不启动夹具）。
import { run } from './smoke/runner.mjs';

const args = process.argv.slice(2);
let grep = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--grep' || a === '-g') {
    grep = args[++i];
    if (grep === undefined || grep === '') {
      console.error('用法: node scripts/smoke.mjs [--grep <pattern>]');
      process.exit(2);
    }
  } else if (a.startsWith('--grep=')) {
    grep = a.slice(7);
    if (!grep) { console.error('用法: node scripts/smoke.mjs [--grep <pattern>]'); process.exit(2); }
  } else if (a === '--help' || a === '-h') {
    console.log('用法: node scripts/smoke.mjs [--grep <pattern>]');
    process.exit(0);
  } else {
    console.error(`未知参数: ${a}\n用法: node scripts/smoke.mjs [--grep <pattern>]`);
    process.exit(2);
  }
}
await run({ grep });
