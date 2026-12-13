<div align="center">
  <img src="public/icon-192-v2.png" alt="Finance icon" width="112" />
  <h1>Finance</h1>
  <p>日々のお金から、未来の資産まで。</p>
  <p>
  <img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/GitHub%20Pages-475569?logo=github&logoColor=white" alt="GitHub Pages" />
  <img src="https://img.shields.io/badge/OneDrive-0078d4" alt="OneDrive" />
  <img src="https://img.shields.io/badge/AES--GCM-38785c" alt="AES-GCM" />
  </p>
  <a href="https://oreno-finance.github.io/finance/"><img src="https://img.shields.io/badge/アプリを開く-Finance-2563eb?style=for-the-badge" alt="アプリを開く" /></a>
  <p><a href="#主な機能">主な機能</a> · <a href="#初期設定">初期設定</a> · <a href="#プライバシー">プライバシー</a></p>
</div>

---

## 概要

カード明細、口座残高、固定費、毎月の収支から将来の資産までを一つの画面で管理する、個人向けのWebアプリです。

## 主な機能

| 機能 | 内容 |
| :--- | :--- |
| 明細管理 | 対応するカード明細のPDF・CSVなどを取り込み、分類・検索・編集。PDF原本も保管。 |
| 収支分析 | 月別サマリー、カテゴリー別・利用先別の分析、月次レポート。 |
| 固定費・口座管理 | 定期支出、入出金、振替、口座残高、カード引落予定を管理。 |
| 資産予測 | 現金・NISAの将来推移をシミュレーション。 |
| Payroll連携 | 給与実績を読み取り、収支や残高予測に反映。 |

## 初期設定

Microsoft Entraで個人Microsoftアカウント対応のSPAを登録し、委任権限 `Files.ReadWrite.AppFolder` と設定画面に表示されるリダイレクトURI（公開環境では `https://oreno-finance.github.io/finance/auth-bridge.html`）を登録します。Financeの設定にClient IDを入力してMicrosoftアカウントを接続し、暗号化保管庫を作成または解除してください。既存の保管庫を使う場合は新規作成せず、同じアカウント・Client ID・パスフレーズを使用します。

対応ブラウザでは、ブラウザのメニューからホーム画面に追加して利用できます。

## プライバシー

金融データとPDF原本はブラウザ内で処理・暗号化し、利用者自身のOneDriveに保存します。Microsoft認証と保管庫の解除は別の仕組みです。共有端末ではブラウザに復号鍵を記憶しないでください。銀行口座への直接接続や送金は行いません。

## 技術構成

Node.js と npm が必要です。リポジトリのルートで実行します。

```bash
npm ci
npm run build
python3 -m http.server 5173 --directory dist
```

`dist/` と `public/styles/app.css` はビルドで生成され、Gitでは管理しません。クローン直後やソース更新後はビルドしてから利用してください。

ブラウザで [http://localhost:5173/](http://localhost:5173/) を開きます。認証設定の詳細は [MSAL v5設定](MSAL-v5-SETUP.md)、更新履歴は [CHANGELOG](CHANGELOG.md) を参照してください。

依存関係を導入済みであれば、通常の変更後は `npm run build` のみでプレビューを更新できます。テストを任意で行う場合は、ビルド済みなら `npm run test:unit`、未ビルドなら `npm test` を使用します。コミットではステージ内容と作者情報、pushでは送出履歴とGitleaksを検査します。全履歴監査・全E2Eは通常のローカル操作に含めません。

開発時の指針は [AGENTS.md](AGENTS.md) を参照してください。

---

<div align="center">
  <sub>Finance · Personal Web Project · 2026</sub>
</div>
