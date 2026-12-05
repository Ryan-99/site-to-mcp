#!/usr/bin/env node
// 一条命令的质量闸门：静态检查 → 离线核对 → 以客户端方式联调，一层没过就停，最后给结论。交付前跑这个。
// 用法：node tools/verify.mjs            只读（不改站点上的任何数据）
//       node tools/verify.mjs --write    连写工具一起联调。会真的提交：只对着演练站或专门的测试账号做
//       node tools/verify.mjs --skip-offline   没改过底座时可以跳过离线核对（省十几秒）
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const steps = [
  { name: '静态检查', script: 'lint.mjs', args: [] },
  ...(argv.includes('--skip-offline') ? [] : [{ name: '离线核对', script: 'offline.mjs', args: [] }]),
  { name: '联调', script: 'mcp-check.mjs', args: argv.filter(a => a !== '--skip-offline') },
];
const results = [];
for (const s of steps) {
  console.log(`\n━━━━ ${s.name} ━━━━`);
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(here, s.script), ...s.args], { stdio: 'inherit' });
  const ok = r.status === 0;
  results.push(`${ok ? '✓' : '✗'} ${s.name}（${((Date.now() - t) / 1000).toFixed(1)} 秒）`);
  if (!ok) {
    console.log(`\n${results.join('\n')}\n\n没过：「${s.name}」有问题，按上面每条后面的说明改完再跑一次 node tools/verify.mjs。`);
    process.exit(1);
  }
}
console.log(`\n${results.join('\n')}\n\n全部通过${argv.includes('--write') ? '（含写工具）' : '（只读；有写工具的，在演练站或测试账号上再跑一次 --write）'}。`);
