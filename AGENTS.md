# Finance 開発指針

## 責務・構成

- カード明細、固定費、口座残高・入出金、収支分析、資産予測を扱う個人用Webアプリ。給与の原本管理はPayrollの責務。銀行照会・送金は行わない。
- `public/` は画面資産、`src/main.ts` は起動・画面遷移、`src/ui/` はUI、`src/importers/` は明細解析、`src/cloud/` は認証・暗号化・保存、`src/summary/`・`src/analysis/`・`src/reports/` は集計・レポート、`src/fixed-costs/`・`src/subscriptions/` は固定費関連。`dist/` は生成物。

## 維持すべき仕様

- OneDrive AppFolderを唯一の金融データ正本とする。年度別明細、原本、索引、ルール、資産設定、月次レポートを暗号化。`cloud-crypto.ts` のAES-256-GCM・PBKDF2-SHA256（310,000回）・用途別AAD、`layout.ts`・`live-vault.ts` の形式、世代、ETag、競合・復旧・互換性を維持する。未知の形式や結果不明を空データ・成功扱いしない。
- MSALは固定依存からビルドし、`auth-bridge.html` を認証専用にする（[設定](MSAL-v5-SETUP.md)）。トークンはMSALが管理。鍵記憶は明示選択の非抽出CryptoKeyのみ。手動ロック・アカウント切替時に他タブを含めた状態を保護する。
- Payroll連携は `payroll-bridge.ts`・`payroll-income.ts` を参照。Payrollの索引・現行世代の年度正本から収入だけを読み取り、原本・従業員データへアクセスせず、書き込まない。勤務先ID・revision・実績と見込みの重複を正しく扱う。退役したincomeファイルへフォールバックしない。
- 未取得と0円、実績と見込みを区別し、集計基準を画面間で統一。還元率は利用日、引落日は請求月の設定履歴を適用し、過去実績を最新設定で改変しない。固定費の推計・重複除外は `card-fixed-estimates.ts` 等を確認する。
- PC・スマートフォンの共通UI、既存のナイトモード・通知を尊重。処理中だけ状態を表示し、不要な説明・確認・重複通信・新規永続状態を増やさない。

## 開発・公開

- 最新main、ローカル差分、既存PRを確認。依存が未導入または変更された場合のみ `npm ci`。通常の適用は `npm run build` 一回（文書や開発工程だけの変更は不要）。ビルド済みの成果物に対する任意の回帰検証は `npm run test:unit`、未ビルドなら `npm test`。ビルド後の `npm run check` は重複させない。通常PRのE2Eは `python tests/e2e/run.py --parallel --critical`、全E2Eは `python tests/e2e/run.py --parallel`（手動・未検証公開時）。公開監査は `scripts/audit-publication.mjs` と `.github/workflows/pages.yml` を参照。
- ソース変更では影響範囲に応じた検証を行い、公開時の既存CI・Gitフック・必須監査を維持する。README/AGENTS等のみの変更ではローカルのアプリビルド・回帰・E2Eは不要。リンク、記載の正確性、公開差分を確認する。CIの必須チェックは迂回しない。
- 利用者向け公開単位でSemVerを更新し、`package.json` とlockfileを同期。`public/release-notes.json` の先頭に利用者向けの履歴を追加。過去履歴は事実訂正以外変更しない。公開日は実績（JST）、統計・PR番号は確認済みの場合のみ記載。`CHANGELOG.md` と `dist/` はビルドで生成し、手編集しない。文書のみの変更ではバージョンを上げない。
- 実金融データ、PDF、認証情報、鍵、非公開情報はGitに含めない。変更対象を明示してステージし、`git diff --cached --check` と差分を確認。ステージ検査はpre-commit、送出履歴とGitleaksはpre-push、正式ビルド・全回帰・主要E2E・公開成果物監査は必須CIで行い、同じ検査を手動で繰り返さない。許可なくコミット・公開・利用者のブラウザ操作を行わない。PR・必須チェック・マージ・公開後はmain同期と今回のブランチ整理まで行う。
