# Released App Development MCP

App Store へ**一度でも正式公開された** iOS アプリの Git / GitHub / GitHub Actions / リリース運用を
統括する MCP サーバー。パッケージ名は `tomokichi-ios-release-mcp`（旧 `released-app-dev-mcp`、さらに旧 `small-app-dev-mcp`）。

**これは「Git 操作を増やすための MCP」ではなく、「公開済みアプリを壊さずにリリースするための MCP」である。**
`git` をそのまま公開するラッパーではなく、`prepare_release` / `finish_release` / `start_hotfix` のように
意味のある操作単位だけを Tool として公開する。

公開済みアプリの Release Git Policy の正本は、アプリごとの独自フローではなく **この MCP** とする。

---

## Released App Policy（最重要）

- App Store へ一度でも正式公開されたアプリでは、**Git のリリース運用に必ずこの MCP を使う。**
- 公開済みアプリでは、通常の `git` コマンドで **production branch / release branch / hotfix branch /
  release tag を直接操作してはならない。**
- 特に以下は MCP 必須:
  release 開始 / release PR / release 完了 / hotfix 開始 / hotfix 完了 / production merge /
  tag 作成 / strategy migration
- 「Released」の定義は **App Store Production への公開が最低 1 回あること**。
  TestFlight 配布のみは `unreleased` とする。

```text
development
   ↓
first App Store release
   ↓
released  →  setup_repository で本 MCP 管理下へ
   ↓
Released App Development MCP mandatory
```

### MCP が使えないとき

公開済みアプリで本 MCP が利用できない場合、**通常の Git 運用へ勝手に fallback してはならない。**
「MCP が使えなかったので git で main に merge しました」は禁止。

その場合は次を報告して production 系操作を停止する。

1. MCP が利用不能であること
2. 本来必要だった Git 操作
3. 実行できていない処理

通常のソースコード編集・テスト実行までは継続してよい。

---

## 2 つの Strategy

Small / Large で別サーバーは作らず、共通 Core の上に Strategy として共存させる。

```text
Released App Development MCP
│
├── Common Core   … Git / GitHub / Repository / Config / Release / Validation
├── Small Strategy
└── Large Strategy
```

| 項目 | Small | Large |
| --- | --- | --- |
| Production | `main` | `main` |
| 公開版の確定 | tag `vX.Y.Z` | tag `vX.Y.Z` |
| 通常開発 | `release` | `develop` |
| Release Candidate | `release` | `release/X.Y.Z` |
| feature | `feature/*` → `release` | `feature/*` → `develop` |
| hotfix source | `main` | `main` |
| hotfix sync | `release` | `develop` + 進行中の `release/*` |
| 常設 branch | `main` / `release` | `main` / `develop` |
| 一時 release branch | 不要 | 必要 |

### Small の用途

小〜中規模 / 1 人開発中心 / feature 間依存が小さい / backend 依存が小さい /
migration リスクが小さい / Release Candidate を長期間維持しなくてよい。

### Large の用途

Backend あり / CloudKit 等の共有データ / DB migration / 課金状態 / ユーザー間共有 /
複数 feature 並行 / backward compatibility 重視 / Release Candidate 検証期間が必要。

---

## Branch 図

### Small

```text
feature/*
    │
    ▼
 release ────────────────┐
    │                    │  ← 次期リリース開発ライン兼 Release Candidate
    ├─ CI                │
    ├─ Release Validation│
    ▼                    │
App Store Release        │
    │                    │
    ▼                    │
   main ◀────────────────┘
    │
    └─ vX.Y.Z
```

Small の hotfix:

```text
main
 │
 └── hotfix/1.2.1 ── fix ── CI ── App Store Release
                                      │
                                      ▼
                                     main ── v1.2.1
                                      │
                                      └────────► release   （sync）
```

### Large

```text
feature/*
     │
     ▼
  develop
     │
     ▼
release/1.4.0
     ├─ CI
     ├─ Release Candidate 検証（TestFlight）
     │
     ▼
App Store Release
     │
     ▼
    main ── v1.4.0
     │
     └────────► develop   （sync、その後 release/1.4.0 は削除可）
```

Large の hotfix:

```text
main
 │
 └── hotfix/1.4.1 ── fix ── CI ── App Store Release
                                      │
                                      ▼
                                     main ── v1.4.1
                                      │
                                      ├────────► develop
                                      └────────► release/*（進行中の Candidate があれば）
```

---

## 共通原則

- `main` は Production Release 系統。通常の feature 開発には使わない。
- **実際に公開されたバージョンは Git Tag `vX.Y.Z` で確定する。** Tag = App Store 公開版の正本。
- Production Tag の上書きは禁止。`finish_release` / `finish_hotfix` は既存 tag を絶対に動かさない。
- direct push 禁止: Small = `main` / `release`、Large = `main` / `develop` / `release/*`。
- Release / Hotfix に関わる branch 作成・merge・tag 生成は MCP から実行する。
- **origin が正本。** 書き込み系ツールは最初に fetch し、できなければ何もしない。push が通ってからローカルに反映する。
- 作業ツリーには触らない。checkout を伴うのは `start_hotfix`（と、checkout 中の branch を削除する場合）だけ。
- 途中で失敗したら、原因を直して同じツールをもう一度呼ぶ。済んだ手順は飛ばして続きから完了する。
- conflict は自動解決しない。**何も merge せずに停止して報告する。**
  唯一の例外は `.appstore/<locale>/whats_new.txt` のみの conflict で、同期先の文面を残す（後述）。
- `force push` / `reset --hard` / `tag overwrite` / `history rewrite` は自動実行しない。
- branch 削除は「production に完全に含まれている」ことを確認したうえで、明示指定がある場合のみ。

---

## Repository Config

Strategy は毎回推測せず、リポジトリに commit される設定ファイルで固定する。

`.app-dev-mcp.json`:

```json
{
  "schemaVersion": 1,
  "lifecycle": "released",
  "strategy": "small",
  "platform": "ios",
  "project": { "path": "MyApp.xcodeproj", "scheme": "MyApp" },
  "branches": {
    "production": "main",
    "development": "release",
    "hotfixPrefix": "hotfix/",
    "releasePrefix": "release/",
    "featurePrefix": "feature/"
  },
  "release": { "requireCleanWorktree": true, "requireCi": true, "requireReleaseNotes": true },
  "github": { "requirePullRequestToProduction": true }
}
```

- Strategy を暗黙的に変更してはならない。変更は `migrate_strategy` のみ。
- 旧 `.appdev.yml`（small-app-dev-mcp v0.1）も読み込める。`setup_repository` 実行時に
  `.app-dev-mcp.json` へ移行する（旧ファイルは削除せず残す）。
- 設定が壊れているときは推測で続行せず、書き込み系ツールはすべて停止する。
- `requirePullRequestToProduction: true` かつ GitHub 上のリポジトリでは、`main` への変更は PR の merge だけで行う。
- 作業中の記録は `.git/tomokichi-ios-release.json`（この端末だけのメモ。消えても困らない）。**公開の正本は annotated tag。**

---

## Tool Reference

| Tool | 役割 |
| --- | --- |
| `get_app_status` | **最初に呼ぶ。** managed/unmanaged・strategy・branch・production tag・active release/hotfix・divergence・CI・blocking issues・next action |
| `setup_repository` | 公開済みアプリを MCP 管理下へ登録。config 生成 / branch 検証 / workflow 生成 / branch protection。冪等。テンプレートと差分のある managed workflow は `overwrite_workflows: true` を付けない限り上書きしない |
| `prepare_release` | Release Candidate の検証と記録。Small = `release`、Large = `develop` → `release/X.Y.Z` を作成して push |
| `create_release_pr` | Release Candidate → `main` の PR 作成（**merge はしない**） |
| `finish_release` | PR の merge と **App Store 公開の後**に Git を確定。出荷したコミットに tag / push / sync / 一時 branch cleanup |
| `start_hotfix` | origin の `main` から hotfix branch を作成（development branch からは作らない） |
| `finish_hotfix` | 1 回目: push と PR 作成。merge・公開後の 2 回目: tag 作成と sync（Small: `release` / Large: `develop` + 進行中の `release/*`） |
| `sync_release` | production を development ライン（+ 進行中 Candidate）へ merge。`feature/*` は対象外なので、fix を取り込めていない feature branch を名指しで案内する |
| `migrate_strategy` | Strategy 移行（`small → large` が主対象）。既定で dry-run |
| `doctor` | Policy 違反の診断のみ。**勝手に修正しない**。workflow の版ずれ / 手編集、PR trigger の漏れ、Candidate 上の prepare 以降のコミットも報告する |

読み取り専用の `get_app_status` / `doctor` 以外は `dry_run` を持つ（`migrate_strategy` は既定 `true`）。`dry_run` は実際の状態を検証した結果を返す。
拒否・失敗は MCP の `isError` で返る。

`finish_release` / `finish_hotfix` は `app_store_live: true` を渡したときだけ tag を作る。
公開済みだと確認できてから渡すこと。

### Candidate の検証項目

`prepare_release` は次をすべて確認する（`create_release_pr` も、作業ツリーと CI を除く同じ検証を通す）。

- 作業ツリーが clean で、対象 branch が origin と食い違っていない
- version が semver で、公開版より新しく、tag が未使用
- 出荷するコミットの `MARKETING_VERSION` が対象 version と一致（`1.4` と `1.4.0` は同じ扱い。検出できなければ警告）
- `main` の内容をすべて含む（hotfix の取りこぼしが無い）
- 資格情報らしきファイルを含まない
- What's New が書かれている
- そのコミットの CI が成功している（GitHub を使えないときは警告、照会に失敗したときは停止）

### アップデート情報（What's New）は必須

App Store に出る「このバージョンの最新情報」を後回しにさせない。`prepare_release` /
`finish_release` / `finish_hotfix` は次のどちらかを満たすまで `✗` で止まる:

1. `.appstore/<locale>/whats_new.txt`（[tomokichi-app-store-connect-mcp](https://github.com/tomoki013/tomokichi-app-store-connect-mcp) の SSOT）が
   **前回リリース（最新 `vX.Y.Z` tag）以降に変更され、空でなく、過去に出荷した文面とも異なる**
2. `CHANGELOG.md` に `## X.Y.Z` 節があり、中身が書かれている（Markdown で管理する repo 向け）

判定はこれから出荷する branch（`release` / `release/X.Y.Z` / `hotfix/*`）の内容で行う。
`doctor` は Candidate の未記載を `release_notes_missing` で事前に警告し、
`create_release_pr` は PR 本文に What's New の全文を載せてレビュー対象にする。
`.app-dev-mcp.json` の `release.requireReleaseNotes: false` で無効化できる（推奨しない）。

hotfix を `develop` / `release/*` へ sync するとき、`whats_new.txt` **だけ**が conflict したら
同期先の文面を残して merge を完了する（hotfix の What's New は hotfix 版のもの。次のリリースの
文面を上書きしない）。他のファイルが conflict していれば従来通り停止する。

### 典型的な Release フロー

```text
get_app_status
    ↓
prepare_release(version: "1.4.0")      # 検証 + Large は release/1.4.0 作成
    ↓
create_release_pr(version: "1.4.0")    # PR 作成（merge は人間が行う）
    ↓
（App Store Connect MCP で submit / review / 公開）
    ↓
finish_release(version: "1.4.0", app_store_live: true)   # 出荷したコミットに v1.4.0 tag → sync
```

### 典型的な Hotfix フロー

```text
get_app_status
    ↓
start_hotfix(name: "startup crash", version: "1.4.1")
    ↓
（修正・version 更新・What's New を commit）
    ↓
finish_hotfix(version: "1.4.1")                          # push + PR 作成
    ↓
（PR merge + App Store 公開）
    ↓
finish_hotfix(version: "1.4.1", app_store_live: true)    # tag + sync
```

version 番号のように両方の branch で変わるファイルは、sync で conflict する。その場合は案内どおり
手動で merge し、もう一度 `finish_hotfix` を呼べば残りが完了する。

### Strategy Migration

```text
migrate_strategy(to: "large")                      # dry-run（既定）
migrate_strategy(to: "large", dry_run: false)      # 適用
```

`small → large` では `release` の内容を `develop` へ引き継ぎ、workflow を Large 用へ入れ替える。
**branch は自動削除しない。** ただし `refs/heads/release` が残っていると Git は
`refs/heads/release/X.Y.Z` を作れないため、`develop` に取り込まれたことを確認してから
`git branch -d release`（および origin 側の削除）を各自で実行すること。
`large → small` は履歴・active release を失う危険があるため `confirm: true` が必須。

---

## GitHub Actions

Workflow テンプレートは common / strategy に分離されている（`src/workflows/`）。

Small:

```text
ci.yml        PR → main / release、push → release
release.yml   main への release / hotfix PR が merge されたとき
```

Large:

```text
ci.yml                     PR → main / develop / release/*、push → develop
internal-testflight.yml    push → develop（内部ビルド）
release-candidate.yml      push → release/*（Candidate ビルド）
production.yml             main への release/* / hotfix/* PR が merge されたとき
```

すべての workflow は checkout の直後に Xcode を選択（`maxim-lobanov/setup-xcode`）する。
`project.yml`（XcodeGen）または `Project.swift`（Tuist）を検出した場合は、さらに
SPM キャッシュ → generator インストール → `xcodegen generate` / `tuist generate` を
`xcodebuild` の前に差し込む。生成プロジェクトでは `.xcodeproj` が commit されていないため、
これが無いと `<App>.xcodeproj does not exist` で即失敗する。`.xcodeproj` が無いときは
spec の `name:` からプロジェクト名と scheme を推定する（`.app-dev-mcp.json` の `project` で上書き可）。

### managed marker と template-version

生成ファイルの先頭 2 行:

```yaml
# managed-by: tomokichi-ios-release-mcp (see .app-dev-mcp.json)
# template-version: 3
```

- マーカーの無い自作ファイルは上書きしない（旧 `small-app-dev-mcp` マーカーも認識する）。
- managed ファイルがテンプレートと異なる場合、`setup_repository` は**上書きせず**に報告する。
  `dry_run: true` で diff を表示し、納得したら `overwrite_workflows: true` で置き換える。
- `doctor` は `template-version` を見て「テンプレートが新しくなった（`workflow_outdated`）」と
  「手で編集された（`workflow_edited`）」を区別して報告する。
- 手編集を恒久的に守りたいファイルは 1 行目を
  `# managed-by: tomokichi-ios-release-mcp (customized)` にする。以後は再生成対象から外れる
  （`migrate_strategy` でも触らない）。
- `doctor` は自作 workflow も含めて `pull_request.branches` を見て、production / development /
  `release/*`（Large）向け PR にテストが走らない場合 `ci_pr_trigger_missing` を報告する。

## Traceability

Release Candidate と公開版は次の情報で追跡できる。

```text
Version / Build / Commit SHA / Strategy / Source Branch / Release Candidate timestamp
```

- 作業中の記録: `.git/tomokichi-ios-release.json`
- 公開の正本: annotated tag `vX.Y.Z` のメッセージに Build / Strategy / Source / Commit を記録
- GitHub Actions 側は各 workflow の job summary に commit / branch / run URL を出力

---

## App Store Connect との境界

この MCP は **Git / GitHub / Branch / CI / Release Candidate / Release State / Tag** のみを担当する。

```text
Released App Development MCP
            │  Release Candidate を準備
            ▼
      App Store Connect MCP
            │
            ▼
   TestFlight / Review / Release
```

App Store 提出・審査・公開操作、および Xcode ビルドの内製化はスコープ外。

---

## Installation

Node / pnpm のバージョンは [mise](https://mise.jdx.dev/)（`.mise.toml`）で固定している。

```bash
mise install
pnpm install
pnpm run build
pnpm run test     # Node 22+ / Git 2.38+ が必要
```

MCP サーバーは **対象アプリのリポジトリを working directory として**、または
`APP_DEV_PROJECT_DIR` でパスを指定して起動する。1 プロセス = 1 アプリリポジトリ。

```bash
export APP_DEV_PROJECT_DIR=/path/to/your/ios-app
export GITHUB_TOKEN=ghp_xxx   # repo スコープ。未設定なら `gh auth token` にフォールバックする
```

GitHub 認証の優先順位は `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token`（`gh auth login` 済みなら
環境変数なしで PR 作成・CI 確認・branch protection が使える）。どれも無くてもローカル Git 操作は動作する。

MCP client 設定例:

```json
{
  "mcpServers": {
    "released-app-dev": {
      "command": "node",
      "args": ["/path/to/tomokichi-ios-release-mcp/packages/tomokichi-ios-release-mcp/dist/index.js"],
      "env": {
        "APP_DEV_PROJECT_DIR": "/path/to/your/ios-app",
        "GITHUB_TOKEN": "ghp_xxx"
      }
    }
  }
}
```

GitHub 認証が一切無い場合、CI 状態確認 / PR 作成 / branch protection のみ利用不可になり、
それ以外のローカル Git 操作はそのまま動作する。

## 構成

```text
packages/
├── git-core/                 # Git / GitHub / PR / Actions / project-detection / validation
└── tomokichi-ios-release-mcp/
    ├── src/server.ts         # Tool の登録（index.ts は起動だけ）
    ├── src/tools/            # MCP Tool 実装（1 Tool = 1 ファイル）
    ├── src/core/readiness.ts # Candidate の検証
    ├── src/core/publish.ts   # merge → push → ローカル反映。merge はすべてここを通る
    ├── src/core/ship.ts      # 出荷したコミットの特定、tag、sync、後始末
    ├── src/core/             # ほか config / context / branches / checks / notes / state / files
    ├── src/strategies/       # small / large の定義と registry
    ├── src/workflows/        # common templates + small / large
    └── tests/                # hosted-* は origin と GitHub の PR を含む通しテスト
```

Strategy 側に `git checkout` / `git merge` / GitHub API などの low-level 実装を重複させない。
Strategy が決めるのは「どの branch か」だけで、実際の Git 操作は Core が行う。
第 3 の Strategy を追加するときは定義を 1 ファイル書き、`src/strategies/index.ts` の registry と
`src/workflows/index.ts` に 1 行ずつ足す。

---

## Codex / AI Agent 向け恒久ルール

公開済みアプリのリポジトリで作業する場合:

1. **最初に必ず `get_app_status` を呼ぶ。**
2. `lifecycle = released` なのに MCP 未設定（`.app-dev-mcp.json` が無い）なら
   `setup_repository` を最優先する。
3. 次の操作は必ず MCP 経由で行う:
   release 開始 / release PR / release 完了 / hotfix 開始 / hotfix 完了 /
   production merge / tag 作成 / strategy migration
4. 次を独自判断で実行してはならない:

```text
released app での main への direct push
手動 production tag
手動 release branch 生成
手動 hotfix branch 生成
MCP を無視した release merge
MCP を無視した branch strategy 変更
```

5. MCP が使えない場合は fallback せず停止して報告する（上記「MCP が使えないとき」参照）。

未公開アプリ（`lifecycle = development`）にはこの厳格な Policy を強制しない。
初回 App Store Release が完了した時点で `setup_repository` により本 MCP 管理へ移行する。

---

## Troubleshooting

| 症状 | 対処 |
| --- | --- |
| `unmanaged released app` と言われる | `setup_repository(strategy: "small" \| "large")` |
| `setup_repository` が strategy を要求する | Strategy は推測しない仕様。提案は出るが決めるのは人間 |
| workflow が生成されない | Xcode project / scheme を検出できていない。`.app-dev-mcp.json` の `project.path` / `project.scheme` を指定 |
| CI が `<App>.xcodeproj does not exist` で落ちる | 生成プロジェクト。`project.yml` / `Project.swift` を repo 直下に置けば generate step が入る。自作 workflow なら `xcodebuild` の前に generate を足す |
| `ci.yml differs from the template — kept` | 手編集かテンプレート更新。`setup_repository(dry_run: true)` で diff を見て、`overwrite_workflows: true` で置換するか 1 行目を `(customized)` にして守る |
| `doctor` が `ci_pr_trigger_missing` を出す | development branch / `release/*` 向け PR にテストが走っていない。その workflow の `pull_request.branches` に追加する |
| `doctor` が `release_branch_commits` を出す | prepare 以降に Candidate へ積まれたコミットの一覧。fix 以外は development branch へ移す |
| `get_app_status` が古い `release/xxx` を Candidate 扱いしない | 仕様。`release/X.Y.Z`（semver）だけが Candidate |
| `production tag "vX.Y.Z" is not taken` で止まる | 公開済み tag は上書きしない。バージョンを上げる |
| `App Store "What's New" written for this version` で止まる | 出荷する branch 上で `.appstore/<locale>/whats_new.txt` を書いて commit する（前回 tag 以降の変更が必要）。または `CHANGELOG.md` に `## X.Y.Z` |
| `Xcode project is at version X.Y.Z` で止まる | 出荷する branch の `MARKETING_VERSION` を対象 version に上げて commit する |
| `Could not fetch origin` で止まる | ネットワークか Git の認証。origin の状態が分からないまま書き込みはしない |
| `has N commit(s) that are not on origin` / `have diverged` で止まる | ローカルの branch が origin と食い違っている。PR で入れるか、手動で揃える |
| `Release X.Y.Z is not on "main" yet` | PR が未 merge。merge 済みなら、その後 `release/X.Y.Z` に積んだコミットが残っている |
| `NOT fully closed out` | 表示された ✗ を直して同じツールを再実行する |
| Large で `release/X.Y.Z` を作れない | `release` branch が残っている。`develop` に取り込んだ後に削除する |
| CONFLICT で停止した | 自動解決しない仕様。出力の手順で merge 用の branch を作り、PR（merge commit）で入れて再実行 |
| CI が `no CI result` | そのコミットで CI が走っていない。push 済みか、workflow の対象 branch かを確認 |
| 何が壊れているか分からない | `doctor` |
