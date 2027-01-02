# yangbingyibot

Google Sheetsのナレッジベースと設定可能なLLM（未設定時はGoogle Gemini、本番デプロイ設定はOpenAI GPT-6 Luna）を使用してDiscordで質問に回答するボットです。Cloudflare Workers上で動作します。

## 機能

- `/ask` スラッシュコマンドで質問を受け付け
- Google Sheetsからナレッジベースを取得
- Gemini / OpenAIでストリーミング回答（リアルタイムでDiscordメッセージを段階的更新）
- providerが公開する推論要約の表示（対応時のみ、💭 AI要約で表示）
- サーバーでは、質問されたチャンネルの直近の会話（3時間以内、最大100件）を読んで話の流れを踏まえて回答
- 回答の下のボタンで「続けて聞く」「写真を見る」「もっと詳しく」（誰でも押せる。写真と詳細は1つの回答につき1回）
- `/ask` の `reset` オプションで、ここまでの会話を使わずに新しい話題を開始
- 質問と回答の履歴（サーバーはチャンネル単位、DMは利用者単位）と、接続先別のシートデータをKVに保持
- Analytics Engineでメトリクス収集
- Cronヘルスチェック（5分間隔でKV・選択したLLM・サービスアカウントを監視）
- スラッシュコマンドの定義が変わったら、Cronで自動登録
- エラー・障害の自動GitHub Issues報告（重複排除付き）

## アーキテクチャ

```
Discord → Cloudflare Workers → Cloudflare Workflow → Gemini / OpenAI (streaming)
                                      ↓                    ↓
                               Google Sheets        Discord PATCH (段階的更新)
                                      ↓
                               Cloudflare KV (キャッシュ・履歴)
                                      ↓
                               Analytics Engine (メトリクス)

Cron (5分間隔) → Health Check → GitHub Issues (障害通知)
```

**リクエストフロー:**

1. Discordから `/` エンドポイントへPOSTリクエスト
2. ミドルウェアでDiscord署名を検証（Ed25519）
3. 即座に遅延レスポンス（DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE）を返却（「続けて聞く」ボタンでは入力欄を開き、送信後に同じ流れで処理）
4. Cloudflare Workflow (`AnswerQuestionWorkflow`) を非同期実行:
   - Step 1: Google SheetsからシートデータをKVキャッシュ経由で取得
   - Step 2: KVから質問と回答の履歴を取得（DMと、チャンネルを読めないときに使用）
   - Step 3: サーバーではチャンネルの直近の会話をDiscord APIで読み、設定したLLM APIでストリーミング応答 + Discordメッセージを1〜1.5秒間隔でPATCH更新
   - Step 4: 質問と回答をKVに保存

Discordはインタラクションに3秒以内の応答を要求するため、実処理はWorkflowに逃がして即座に遅延レスポンスを返す構成になっています。

## セットアップ

### 必要なもの

- Node.js 26
- Cloudflareアカウント
- Discordアプリケーション
- Google Cloud Platform サービスアカウント
- Google Gemini APIキー（既定構成）またはOpenAI APIキー

### チャンネルの会話を読むための設定

常時接続（Gateway）は使わず、`/ask` のたびにDiscord APIで読みます。次の設定がない場合は、KVの履歴だけを使って回答します。

- Discord Developer Portalの「Bot」ページで **Message Content Intent** を有効にする（無効だと、ほかの人の発言が空で届く）
- botをサーバーに参加させ、対象チャンネルの「チャンネルを見る」「メッセージ履歴を読む」を許可する（ボイスチャンネル内のチャットでは「接続」も必要）

読んだ会話は、発言者名をA、Bなどに置き換えて設定中のLLM（本番はOpenAI）に送ります。bot側では保存もログ出力もしません。

### 環境変数

`.dev.vars` ファイルを作成し、以下の環境変数を設定:

```
DISCORD_TOKEN=<Discord Bot Token>
DISCORD_PUBLIC_KEY=<Discord Public Key>
DISCORD_APPLICATION_ID=<Discord Application ID>
GEMINI_API_KEY=<Google Gemini API Key>
GOOGLE_SERVICE_ACCOUNT=<Google Service Account credentials (JSON文字列)>
GITHUB_TOKEN=<GitHub Personal Access Token（オプション：エラー自動報告用）>
```

以下は任意設定です。未設定時はアプリケーションのGemini互換既定値へフォールバックします。

- `LLM_PROVIDER`, `LLM_MODEL`, `LLM_SUMMARY_ENABLED`, `LLM_SUMMARY_PROVIDER`, `LLM_SUMMARY_MODEL`
- `GEMINI_MODEL`, `GEMINI_SUMMARY_MODEL`
- `GOOGLE_SPREADSHEET_ID`, `GOOGLE_DATA_SHEET_NAME`, `GOOGLE_DESCRIPTION_SHEET_NAME`
- `GITHUB_REPOSITORY`（`owner/repository`形式）
- `HISTORY_TTL_SECONDS`（60〜86400秒、既定値10800秒＝3時間）: KVの履歴の保持時間と、チャンネルの会話をさかのぼる時間

本番環境では `wrangler secret` でシークレットを設定してください。
OpenAIを選ぶ場合は `OPENAI_API_KEY` と明示的な `LLM_MODEL` が必要です。設定例、保持方針、モデル単位のヘルスプローブについては [`docs/llm-gateway.md`](docs/llm-gateway.md) を参照してください。
このリポジトリの本番デプロイ設定は `LLM_PROVIDER=openai`、`LLM_MODEL=gpt-6-luna`、`LLM_SUMMARY_ENABLED=false` です。GPT-6 Luna の推論設定は Medium を明示し、Geminiを使った進捗要約は行いません。

### 起動

```bash
npm install
npm run register   # Discordにスラッシュコマンドを登録（任意。下記参照）
npm run dev
```

スラッシュコマンドの定義は `src/discord/commands.json` にあります。本番では、定義が変わると5分間隔のCronが自動で登録し直します。

## 開発

```bash
npm test           # テスト実行
npm run check      # Biomeでフォーマット + Lint（コミット前に実行すること）
```

その他のスクリプトは `package.json` を参照してください。

### LLM評価

```bash
npm run eval:llm     # 検証済みの計画だけを表示（APIは呼ばない）
```

12件の合成fixture、費用上限、人手採点、実API実行手順は [`docs/llm-evaluation.md`](docs/llm-evaluation.md) に記載しています。通常のテストとCIはfake Gatewayだけを使い、実APIを呼びません。2026-09-13の比較結果と事前ルールに基づくGemini維持の判断は [`docs/llm-evaluation-result-2026-09-13.md`](docs/llm-evaluation-result-2026-09-13.md) に記録しています。その後の本番Luna切替は、品質リスクを把握したうえで費用・速度を優先した別の製品判断として [#449](https://github.com/henzai/yangbingyibot/issues/449) で追跡します。

## デプロイ

```bash
npm run deploy
```

## コードの読み進め方

- `src/index.ts` — Honoアプリのエントリーポイント。Cloudflareに Workflow クラスを発見させるため、`AnswerQuestionWorkflow` をここから再エクスポートしている
- `src/workflows/answerQuestionWorkflow.ts` — 回答生成の本体（上記リクエストフローの Step 1〜4）
- `src/repositories/` — 会話履歴、シートキャッシュ、Issue重複排除の用途別KVアクセス
- `src/health.ts` — Cronトリガーから呼ばれるヘルスチェック

## ライセンス

Private
