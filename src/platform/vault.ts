import { invoke, isTauri } from '@tauri-apps/api/core'

// 0.6.65：保管したログインと、ワンタイムのコードのメールの受け箱（設定の「内蔵ブラウザ」の下）。
// パスワード・アプリ パスワードは、Rust に渡して OS の安全な保存場所に入れるだけ。画面には返ってこない。
// デスクトップのアプリの画面だけで出す（スマホ・ブラウザの画面では、出さない）

export interface VaultLogin {
  id: string
  site: string
  username: string
  label: string
  mailbox?: string
  sender: string
}

export interface VaultMailbox {
  id: string
  label: string
  host: string
  port: number
  user: string
}

export interface VaultView {
  logins: VaultLogin[]
  mailboxes: VaultMailbox[]
}

export interface NewLogin {
  id?: string
  site: string
  username: string
  password: string
  label: string
  mailbox?: string
  sender: string
}

export interface NewMailbox {
  id?: string
  label: string
  host: string
  port: number
  user: string
  password: string
}

/** 受け箱の種類（IMAP のサーバー）。Outlook.com・Microsoft 365 は、アプリ パスワードで読めないので入れない */
export const MAIL_PRESETS: { id: string; host: string; port: number }[] = [
  { id: 'gmail', host: 'imap.gmail.com', port: 993 },
  { id: 'zohoJp', host: 'imap.zoho.jp', port: 993 },
  { id: 'zoho', host: 'imap.zoho.com', port: 993 },
  { id: 'icloud', host: 'imap.mail.me.com', port: 993 },
  { id: 'yahooJp', host: 'imap.mail.yahoo.co.jp', port: 993 },
  { id: 'other', host: '', port: 993 },
]

/** Google のアプリ パスワードを作るページ（開いてよいページの一覧にあるもの） */
export const GOOGLE_APP_PASSWORDS = 'https://myaccount.google.com/apppasswords'

export const vaultAvailable = (): boolean => isTauri() && !/android|iphone|ipad/i.test(navigator.userAgent)
export const getVault = (): Promise<VaultView> => invoke<VaultView>('vault_get')
export const addLogin = (login: NewLogin): Promise<VaultView> => invoke<VaultView>('vault_add_login', { login })
export const removeLogin = (id: string): Promise<VaultView> => invoke<VaultView>('vault_remove_login', { id })
export const addMailbox = (mailbox: NewMailbox): Promise<VaultView> => invoke<VaultView>('vault_add_mailbox', { mailbox })
export const removeMailbox = (id: string): Promise<VaultView> => invoke<VaultView>('vault_remove_mailbox', { id })
export const testMailbox = (id: string): Promise<number> => invoke<number>('vault_test_mailbox', { id })
