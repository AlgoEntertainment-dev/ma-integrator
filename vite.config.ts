import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// base: './' — どのパスに置いても静的ファイルとして配信できるようにする
export default defineConfig({
  base: './',
  plugins: [react()],
  // デスクトップアプリ（Tauri）の開発時は、この決まったポートを見にくる
  // 0.6.13：.claude の中（Claude Code の作業用のコピー・worktree など）の変化では、開発中の画面を読み直さない（動かしている試しが切れるため）
  server: { port: 5173, strictPort: true, watch: { ignored: ['**/.claude/**'] } },
  clearScreen: false,
  test: {
    environment: 'node',
    // テストを2つの組に分ける（ISSUES 204・0.5.4）。
    // scripts と automation のテストは、node のプロセスを何回も起動する。ほかの組と同時に動かすと、PC が混んで、
    // 時間の上限を超えることがあった。先に、プロセスを起動しない組を動かし、終わってから、起動する組を、少ない数ずつ動かす
    projects: [
      { extends: true, test: { name: 'app', include: ['src/**/*.test.ts', 'cloud/src/**/*.test.ts'], sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: 'scripts', include: ['scripts/**/*.test.mjs', 'automation/**/*.test.mjs'], sequence: { groupOrder: 1 }, maxWorkers: 2 } },
    ],
  },
})
