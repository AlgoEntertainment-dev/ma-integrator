import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// スマホ版（遠隔操作の画面だけ）の画面を作る。出力先は dist-mobile。
// スマホ版には、エンジンも、API キーも、入らない。入るのは、画面と、つなぐための橋渡しだけ。
// 「デモ」（つなぐ相手が無くても試せる、通信をしない見本）のために、モックの接続先を入れる。
export default defineConfig({
  base: './',
  plugins: [react()],
  define: { 'import.meta.env.VITE_DEMO': JSON.stringify('1') },
  server: { port: 5174, strictPort: true },
  clearScreen: false,
  build: {
    outDir: 'dist-mobile',
    emptyOutDir: true,
    rollupOptions: { input: 'mobile.html' },
  },
})
