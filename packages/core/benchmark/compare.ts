import { readFileSync } from 'node:fs';
import { compare, parseReport } from './report.ts';

const paths = process.argv.slice(2);
const reports = paths.map((file) => parseReport(JSON.parse(readFileSync(file, 'utf8'))));
const scores = compare(reports);
console.log(reports[0].mode === 'live' ? '真实评测（按提交的观测记录计分）' : '脚本回放（仅验证运行时）');
console.table(scores.map(({ groups, failed, improved, regressed, ...values }, i) => ({ file: paths[i], ...values })));
console.table(scores.map((s, i) => ({ file: paths[i], ...s.groups })));
for (const [i, s] of scores.entries()) console.log(paths[i], { failed: s.failed, improved: s.improved, regressed: s.regressed });
