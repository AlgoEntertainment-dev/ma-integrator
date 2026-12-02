import { defineConfig } from 'vite'

// サーバー版のエンジンを、1つのファイル（dist-engine/engine.js）にまとめる。
// このファイルは、サーバー版（crates/server）の実行ファイルの中に埋め込まれて、Rust に組み込んだ JS エンジン（QuickJS）の中で動く。
// 画面（React）は入らない。入るのは、エンジン（src/engine・src/app・src/providers・src/catalog）と、橋渡し（src/server）だけ。
export default defineConfig({
  build: {
    outDir: 'dist-engine',
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    lib: {
      entry: 'src/server/main.ts',
      formats: ['iife'],
      name: 'MaicEngine',
      fileName: () => 'engine.js',
    },
  },
})
