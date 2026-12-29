# Agent Instructions

## This repository

`tomokichi-ios-release-mcp`（旧 `released-app-dev-mcp`、さらに旧 `small-app-dev-mcp`）の実装リポジトリ。
Small / Large の 2 Strategy を 1 つの MCP サーバー内に持つ。

- Strategy 固有の分岐は `src/strategies/` にのみ置く。
  `if (strategy === 'small')` をツールや Core に散らさないこと。
- Git / GitHub の low-level 実装は `packages/git-core` と `src/core/` に集約する。
- Strategy は branch 名から決まる純粋なデータ。Git に触らせない。検証は `src/core/readiness.ts`、
  merge / push は `src/core/publish.ts` の `publishMerge`、tag と後始末は `src/core/ship.ts` の `closeOut` に 1 実装だけ置く。
- 守るべき不変条件: **origin が正本**（書き込み系は最初に fetch し、失敗したら何もしない）/
  **push が通るまでローカルを動かさない** / **merge のために checkout しない** /
  **途中で失敗しても再実行で続きから完了できる** / 拒否は `blocked()`（MCP の `isError`）で返す。
- GitHub は `GitHubPort` 越しに使う。PR 経由のフローを変えたら `tests/hosted-*.test.ts` に足す。
- 変更後は `pnpm run build && pnpm run test`（Node 22+ / Git 2.38+）。

### アップデート情報の更新は必須

`packages/*/src` を変更したら、**同じ commit / PR で** [CHANGELOG.md](CHANGELOG.md) の
`## Unreleased` に何を変えたかを書く。書き忘れは `pnpm run test`（`check:changelog`）と CI が落とす。

- 見出しは `Added` / `Changed` / `Fixed` / `Removed` / `Docs`。利用者視点で 1 行ずつ。
- ツールの挙動・引数・description・生成 workflow の内容が変わったら必ず対象。
- リリース（プラグイン再アップロード・tag）時は `Unreleased` を `## X.Y.Z - YYYY-MM-DD` に改名し、
  次の 4 箇所の version を同じ値に上げる:
  `package.json` / `packages/tomokichi-ios-release-mcp/package.json` /
  `.claude-plugin/plugin.json` / `packages/tomokichi-ios-release-mcp/src/version.ts`（一致は `check:version` が検証する）
- プラグイン配布用バンドルは `pnpm --filter tomokichi-ios-release-mcp run bundle`（`dist/index.mjs`）。

## When working in a RELEASED iOS app repository

このセクションは、この MCP を **利用する側**（App Store 公開済み iOS アプリ）の作業に適用される。

1. 最初に必ず `get_app_status` を呼ぶ。
2. `lifecycle = released` なのに `.app-dev-mcp.json` が無ければ `setup_repository` を最優先。
3. 次の操作は必ず MCP 経由で行う:
   release 開始 / release PR / release 完了 / hotfix 開始 / hotfix 完了 /
   production merge / tag 作成 / strategy migration
4. 次を通常の `git` コマンドで直接行ってはならない:
   `main` への direct push / production tag 作成 / release branch 作成 /
   hotfix branch 作成 / release merge / branch strategy 変更
5. MCP が使えない場合、通常の Git 運用へ fallback しない。
   MCP が利用不能であること・必要だった操作・未実行の処理を報告し、production 系操作を停止する。
   コード編集やテスト実行は続行してよい。
6. **リリース / hotfix の前に、そのバージョンのアップデート情報（App Store "What's New"）を書く。**
   `.appstore/<locale>/whats_new.txt` を利用者向けの言葉で更新し、出荷する branch に commit する。
   `prepare_release` / `finish_release` / `finish_hotfix` は未記載だと停止する。
   「Bug fixes and improvements」だけで済ませない。`release.requireReleaseNotes: false` を
   勝手に設定して回避しない。
7. `finish_release` / `finish_hotfix` の `app_store_live: true` は、その版が App Store で公開済みだと
   ユーザーまたは App Store Connect で確認できたときだけ渡す。

未公開アプリ（`lifecycle = development`）にはこの Policy を強制しない。
初回 App Store Release 完了時点で `setup_repository` により管理下へ移行する。

詳細は [README.md](README.md) を参照。

開発時は tomoki013/tomokichi-development-rules の審査済み固定版の governance/v1/ADOPTION.md を読み、正本ルートから node governance/v1/dev.mjs doctor OWNER/REPO を実行する。PJの共通判断をそのファイルとCLIに集約する。開始・終了は同手順のstartとfinishで確認する。登録不明、未実行、権限不明は保留。対象SHAの公開はOwnerの別判断。
