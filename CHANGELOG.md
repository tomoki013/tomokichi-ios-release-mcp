# Changelog

このファイルの更新は **必須** です。`packages/*/src` を変更する commit / PR は、必ず
`## Unreleased` に 1 行以上追加すること（`pnpm run check:changelog` と CI が検証する）。
リリース時は `Unreleased` を `## X.Y.Z - YYYY-MM-DD` に改名し、
`package.json` / `packages/tomokichi-ios-release-mcp/package.json` / `.claude-plugin/plugin.json` /
`src/version.ts` の version を揃えて上げる。

形式は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/)。
見出しは `Added` / `Changed` / `Fixed` / `Removed` / `Docs` を使う。

## Unreleased

## 0.5.0 - 2026-12-25

設計からの作り直し。**origin を正本とし、push が通ってから手元に反映する**。ツール名と `.app-dev-mcp.json` は互換。

### Added
- `finish_release` / `finish_hotfix` に `app_store_live` を追加。`true` を渡さない限り `vX.Y.Z` tag を作らない
  （tag = 「App Store で公開済み」を保証するため）。
- `prepare_release` / `create_release_pr` / `finish_release` / `finish_hotfix` が、出荷するコミットの
  `MARKETING_VERSION`（Xcode / XcodeGen / Tuist / xcconfig）と対象バージョンの一致を検証する。
- `start_hotfix` は、`main` に未公開のリリースが入っている場合に「一緒に出荷される」と警告する。
- `finish_hotfix` は `name` を省略できる（version 指定時、または未完了の hotfix が 1 つのとき）。
- `doctor` に `branch_out_of_sync` / `tag_off_production` / `hotfix_untagged` / `branch_protection_weak` などを追加。
- MCP の tool annotations（read-only / destructive）と server instructions。
- `.app-dev-mcp.json` が無い branch にいるときは production branch の設定を読む。サブディレクトリからも動く。
- `pnpm run check:version`（version 表記の一致を検証）。

### Changed
- **`finish_release` は PR を迂回しない。** GitHub 上のリポジトリでは、PR が merge されるまで停止する。
  自動 merge するのは origin が GitHub でないとき、または `github.requirePullRequestToProduction: false` のときだけ。
- 書き込み系ツールは最初に `git fetch` し、失敗したら何もしない。
- merge は checkout せずに行う。作業中の branch は切り替わらず、`sync_release` / `finish_release` は未コミットの変更があっても動く。
- `finish_release` / `finish_hotfix` は途中で失敗しても、同じ呼び出しを再実行すれば続きから完了する。
- 拒否・失敗は MCP の `isError` で返す。以前は成功と同じ形の text だった。
- `dry_run` は固定の説明文ではなく、実際の状態を検証した結果を返す。
- `create_release_pr` も Candidate の検証（version / What's New / 資格情報）を通す。
- 設定ファイルが壊れているときは、`small` と仮定せずに書き込み系をすべて拒否する。
- `migrate_strategy` は障害があれば何も変更しない。以前は conflict があっても設定を書き換えていた。
- 作業記録を `.git/tomokichi-ios-release.json` に移動（作業ツリーを汚さない）。旧 `.app-dev-mcp.state.json` も読む。
- workflow template v3: `permissions: contents: read`、PR の CI の重複実行を中断、空白を含む project / scheme 名に対応。
- `get_app_status` が `xcodebuild` を起動しなくなり、速くなった。
- MCP / Repository の名称を `tomokichi-ios-release-mcp` に統一し、旧 `released-app-dev-mcp` / `small-app-dev-mcp` の managed marker は互換のため認識し続ける。

### Fixed
- **PR を GitHub で merge した後の `finish_release` が、origin の `main` に存在しないコミットへ公開 tag を push していた。**
  手元の `main` が古いまま再 merge し、push の失敗を無視して tag を打っていた。
- **Small で PR の merge 後に `release` へ積んだ次期バージョンの作業が、`finish_release` で `main` に入っていた。**
- tag を `main` の先頭に打っていた。リリース後に別の変更が入っても、出荷したコミットに打つようにした。
- `finish_hotfix` が、コミットの無い hotfix に公開 tag を打っていた。
- `finish_hotfix` が hotfix branch を push せずに PR を作ろうとし、さらに PR が無いと走らない CI の成功を要求していた。
- squash merge した PR や、merge 時に GitHub が削除した branch を「未 merge」と判定していた。
- 公開済みの `release/X.Y.Z` / `hotfix/*` を残しておくと、進行中と案内され続け、sync の対象にもなっていた。
- `setup_repository` が既存の branch protection を上書きしていた。origin にある development branch を `main` から作り直していた。
- hotfix の sync 後、前回リリースの What's New が「更新済み」と判定されていた。見出しだけの CHANGELOG 節も通っていた。
- CI を branch 名で照会していたため、未 push のコミットを別のコミットの結果で合格にしていた。commit status 型の CI にも対応。
- GitHub への CI 照会の失敗が警告止まりで、合格扱いになっていた。
- `doctor` が、PR で入ったコミットを `main` への直接コミットと誤検知していた。
- サブディレクトリの `AuthKey_*.p8` を見逃し、`.env.example` や資格情報の削除を誤検知していた。
- 名前に `.` を含む GitHub リポジトリを認識できなかった。
- XcodeGen の `project.yml` にある scheme（`schemes:` とターゲットの `scheme:`）を読まず、プロジェクト名を scheme とみなしていた（大文字小文字だけ違う場合も workflow が壊れる）。

### Removed
- 効果の無かった設定 `release.mergeStrategy` / `hotfix.source` / `github.blockForcePushProduction`（残っていても無視する）。
- 依存パッケージ `simple-git`。

## 0.4.0 - 2026-09-22

### Added
- **アプリ側のアップデート情報（App Store "What's New"）を義務化。** `prepare_release` / `finish_release` /
  `finish_hotfix` は、前回リリース（最新 `vX.Y.Z` tag）以降に `.appstore/<locale>/whats_new.txt` が
  変更されていない（または空）と `✗` で停止する。`CHANGELOG.md` に `## X.Y.Z` 節があれば代替可。
  `.app-dev-mcp.json` の `release.requireReleaseNotes: false` で無効化できる。
- `doctor` に `release_notes_missing`（Candidate の What's New 未記載）を追加。
- `create_release_pr` の PR 本文に What's New の全文（locale ごと）を載せる。

### Changed
- hotfix / release の sync で `.appstore/<locale>/whats_new.txt` **だけ**が conflict する場合は、
  同期先 branch（`develop` / `release` / 進行中の `release/X.Y.Z`）側の内容を残して merge を完了する。
  各バージョンは自分の What's New を持つため、hotfix の文面で上書きしてはならない。
  それ以外の conflict は従来通り何も merge せず停止する。

## 0.3.0 - 2026-09-22

### Added
- XcodeGen（`project.yml`）/ Tuist（`Project.swift`）を検出し、生成 workflow の `xcodebuild` 前に
  「Select Xcode → SPM cache → generator install → generate」を差し込む。`.xcodeproj` が無いときは
  spec の `name:` からプロジェクト名と scheme を推定する。
- managed ファイルに `# template-version: N` を付与。`setup_repository` に `overwrite_workflows` を追加し、
  1 行目 `(customized)` で再生成の対象外にできる。
- `doctor` に `ci_pr_trigger_missing`（PR trigger の漏れ）/ `workflow_edited`（手編集）/
  `release_branch_commits`（Candidate 上の prepare 以降のコミット一覧）を追加。
- `prepare_release --dry-run` が未コミットファイルを一覧表示。
- `sync_release` / `finish_hotfix` / `finish_release` が fix を取り込めていない `feature/*` を案内。
- `GITHUB_TOKEN` / `GH_TOKEN` が無いとき `gh auth token` にフォールバック。
- `pnpm run bundle` で単一ファイルのプラグイン用ビルド（`dist/index.mjs`）を生成。
- Claude Code プラグインとして読み込むための `.claude-plugin/plugin.json` / `.mcp.json`。

### Changed
- managed workflow がテンプレートと異なる場合、`setup_repository` は上書きせず報告する
  （`dry_run: true` で diff 表示、`overwrite_workflows: true` で置換）。`migrate_strategy` は従来通り置換する。
- `release/*` のうち semver（`release/X.Y.Z`）だけを Release Candidate として扱う。
- 全ツールの description 冒頭に副作用（READ-ONLY / MERGES, TAGS AND PUSHES 等）を明記。

### Fixed
- 生成 workflow が生成プロジェクトで `<App>.xcodeproj does not exist` と即失敗していた。
- `doctor` の案内どおり `setup_repository` を再実行すると手編集した workflow が消えていた。
- `get_app_status` が `release/build-41` のような無関係な branch を active release branch と報告していた。

## 0.2.0 - 2026-09-05

### Added
- `released-app-dev-mcp` として Small / Large の 2 Strategy を 1 サーバーに統合。
- `migrate_strategy`（small → large）、`doctor`、`.app-dev-mcp.json` による Strategy 固定。

## 0.1.0 - 2026-08-17

### Added
- `small-app-dev-mcp` v0.1 MVP。
