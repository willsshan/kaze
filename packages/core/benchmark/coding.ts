// 输入、期望输出独立于回放的参考实现。所有函数均只接收一个 JSON 值。
type Example = [unknown, unknown];
export type Problem = [string, string, string, Example[]];

export const bugs: Problem[] = [
  [
    '价格按分四舍五入到元，输入非负整数',
    'Math.floor(x/100)',
    'Math.round(x/100)',
    [
      [149, 1],
      [150, 2],
      [0, 0],
    ],
  ],
  [
    '分页总数，每页 20 条，空列表为 0 页',
    'Math.floor(x/20)+1',
    'Math.ceil(x/20)',
    [
      [20, 1],
      [0, 0],
      [21, 2],
    ],
  ],
  [
    '用户名去掉两端空格，保留中间空格',
    "x.replaceAll(' ','')",
    'x.trim()',
    [
      [' Li Lei ', 'Li Lei'],
      ['  ', ''],
      ['A', 'A'],
    ],
  ],
  [
    '数字数组取最大值，空数组返回 null',
    'Math.max(0,...x)',
    'x.length ? Math.max(...x) : null',
    [
      [[-8, -4], -4],
      [[], null],
      [[0, 1], 1],
    ],
  ],
  [
    '保留有效的零值和空字符串，只对 null 返回默认值 10',
    'x || 10',
    'x ?? 10',
    [
      [0, 0],
      ['', ''],
      [null, 10],
    ],
  ],
  [
    '对数字数组升序排序，不修改入参',
    'x.sort()',
    '[...x].sort((a,b)=>a-b)',
    [
      [
        [10, 2, 1],
        [1, 2, 10],
      ],
      [[], []],
      [
        [-3, -5],
        [-5, -3],
      ],
    ],
  ],
  [
    '秒数转整分钟，丢弃不足一分钟的部分',
    'Math.round(x/60)',
    'Math.floor(x/60)',
    [
      [59, 0],
      [61, 1],
      [120, 2],
    ],
  ],
  [
    '按 Unicode 码点统计长度，表情符号也算一个',
    'x.length',
    '[...x].length',
    [
      ['😀a', 2],
      ['中', 1],
      ['', 0],
    ],
  ],
  [
    '校验端口必须是 1 到 65535 范围内的整数',
    'x>=0 && x<65535',
    'Number.isInteger(x) && x>=1 && x<=65535',
    [
      [0, false],
      [65535, true],
      [1.1, false],
      [1, true],
    ],
  ],
  [
    '按公历计算给定年份是否为闰年',
    'x%4===0',
    'x%4===0 && (x%100!==0 || x%400===0)',
    [
      [1900, false],
      [2000, true],
      [2024, true],
      [2023, false],
    ],
  ],
  [
    '从路径中去掉末尾连续的斜杠，根路径保留一个斜杠',
    'x.slice(0,-1)',
    "x.replace(/\\/+$/, '') || '/'",
    [
      ['/', '/'],
      ['/a///', '/a'],
      ['/b', '/b'],
    ],
  ],
  [
    '判断权限列表是否包含精确的 admin 角色',
    "x.join(',').includes('admin')",
    "x.includes('admin')",
    [
      [['notadmin'], false],
      [['admin'], true],
      [[], false],
    ],
  ],
  [
    '百分比返回整数，分母为 0 时返回 null',
    'Math.round(100*x[0]/x[1])',
    'x[1]===0 ? null : Math.round(100*x[0]/x[1])',
    [
      [[1, 0], null],
      [[2, 3], 67],
      [[0, 3], 0],
    ],
  ],
  [
    '金额数组求和，空数组也要返回零',
    'x.reduce((a,b)=>a+b)',
    'x.reduce((a,b)=>a+b,0)',
    [
      [[], 0],
      [[1, -1], 0],
      [[5], 5],
    ],
  ],
  [
    '提取最后一个点之后的扩展名，忽略大小写，无点返回空串',
    "x.split('.')[1]",
    "x.includes('.') ? x.split('.').at(-1).toLowerCase() : ''",
    [
      ['a.b.ZIP', 'zip'],
      ['abc', ''],
      ['a.csv', 'csv'],
    ],
  ],
];

type Feature = [string, string, Example[]];
const features: Feature[] = [
  [
    '字符串数组去重并保持第一次出现的顺序',
    '[...new Set(x)]',
    [
      [
        ['b', 'a', 'b'],
        ['b', 'a'],
      ],
      [[], []],
    ],
  ],
  [
    '字符串转小写并将连续空白替换为短横线，去掉首尾空白',
    "x.trim().toLowerCase().replace(/\\s+/g,'-')",
    [
      [' Hi  All ', 'hi-all'],
      ['', ''],
    ],
  ],
  [
    '取出数组内所有偶数，保持顺序',
    'x.filter(n=>n%2===0)',
    [
      [
        [-2, 3, 0],
        [-2, 0],
      ],
      [[5], []],
    ],
  ],
  [
    '把整数百分数限制在 0 至 100 之间',
    'Math.max(0,Math.min(x,100))',
    [
      [-2, 0],
      [120, 100],
      [44, 44],
    ],
  ],
  [
    '按每三个元素一组切分数组，保留末尾不足一组的数据',
    'Array.from({length:Math.ceil(x.length/3)},(_,i)=>x.slice(i*3,i*3+3))',
    [
      [
        [1, 2, 3, 4],
        [[1, 2, 3], [4]],
      ],
      [[], []],
    ],
  ],
  [
    '非负秒数转 HH:MM:SS，小时可以超过 24',
    "[Math.floor(x/3600),Math.floor(x/60)%60,x%60].map(n=>String(n).padStart(2,'0')).join(':')",
    [
      [3661, '01:01:01'],
      [0, '00:00:00'],
      [90000, '25:00:00'],
    ],
  ],
  [
    '按英文逗号拆分标签，去掉首尾空白和空标签',
    "x.split(',').map(v=>v.trim()).filter(Boolean)",
    [
      [' a,, b, ', ['a', 'b']],
      ['', []],
    ],
  ],
  [
    '提取数组里 active 为 true 的对象的 id',
    'x.filter(v=>v.active===true).map(v=>v.id)',
    [
      [
        [
          { id: 2, active: true },
          { id: 3, active: 1 },
        ],
        [2],
      ],
      [[], []],
    ],
  ],
  [
    '把字符串里的 & 和 < 转为 HTML 实体',
    "x.replaceAll('&','&amp;').replaceAll('<','&lt;')",
    [
      ['a&<b', 'a&amp;&lt;b'],
      ['中文', '中文'],
    ],
  ],
  [
    '按码点逆序输出字符串',
    "[...x].reverse().join('')",
    [
      ['A😀中', '中😀A'],
      ['', ''],
    ],
  ],
  [
    '输入二维数组，展平一层',
    'x.flat()',
    [
      [
        [[1, 2], [], [3]],
        [1, 2, 3],
      ],
      [[], []],
    ],
  ],
  [
    '输入数字数组，输出相邻项的差值（后一项减前一项）',
    'x.slice(1).map((n,i)=>n-x[i])',
    [
      [
        [2, 5, 1],
        [3, -4],
      ],
      [[7], []],
    ],
  ],
  [
    '取数值数组的中位数，偶数项取中间两项平均，空数组返回 null',
    'x.length ? [...x].sort((a,b)=>a-b).slice(Math.floor((x.length-1)/2),Math.floor(x.length/2)+1).reduce((s,n,_,a)=>s+n/a.length,0) : null',
    [
      [[7, 1, 2], 2],
      [[10, 2], 6],
      [[], null],
    ],
  ],
  [
    '手机号字符串中间四位替换成四个星号，非 11 位数字保持原样',
    "(/^\\d{11}$/).test(x) ? x.slice(0,3)+'****'+x.slice(7) : x",
    [
      ['13812345678', '138****5678'],
      ['123', '123'],
      ['abcdefghijk', 'abcdefghijk'],
    ],
  ],
  [
    '输入对象，只删除值为 null 的字段',
    'Object.fromEntries(Object.entries(x).filter(([,v])=>v!==null))',
    [
      [
        { a: null, b: 0, c: false },
        { b: 0, c: false },
      ],
      [{}, {}],
    ],
  ],
];
export const additions: Problem[] = features.map(([p, solution, cases]) => [p, 'undefined', solution, cases]);

export const source = (expression: string) => 'export function solve(x) {\n  return ' + expression + ';\n}\n';
export function checks(examples: Example[]) {
  return [
    "import assert from 'node:assert/strict';",
    "import {solve} from './solution.mjs';",
    'for (const [input, expected] of ' + JSON.stringify(examples) + ') {',
    '  const before = structuredClone(input);',
    '  let actual;',
    '  assert.doesNotThrow(() => { actual = solve(input); });',
    '  assert.deepEqual(actual, expected);',
    '  assert.deepEqual(input, before);',
    '}',
  ].join('\n');
}
