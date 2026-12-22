import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    // 只在 PDF 的延迟加载模块内使用，打包后不再依赖源码目录或操作系统字体。
    define: { __KAZE_PDF_FONT__: JSON.stringify(readFileSync(resolve(import.meta.dirname, '../../packages/core/assets/noto-sans-sc.ttf')).toString('base64')) },
    // @kaze/core 是 TypeScript 源码，必须打进包里；其余依赖保持外部引用
    build: {
      externalizeDeps: { exclude: ['@kaze/core'] },
      rolldownOptions: {
        input: {
          index: resolve(import.meta.dirname, 'src/main/index.ts'),
          core: resolve(import.meta.dirname, 'src/main/core-entry.ts'),
        },
      },
    },
  },
  // 预加载脚本必须是 CommonJS，窗口才能开启 sandbox
  preload: {
    build: { rolldownOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  renderer: {
    plugins: [react()],
  },
});
