# 引き継ぎ資料（Claude → Google Antigravity）

作成日: 2026-12-17。オーナー: かずき（GitHub `pikoponpoko`）。
これまで claude.ai のプロジェクト「Butcher」で進めてきた全項目を、Antigravity のエージェントが続きから作業できるようにまとめたものです。
作業ルール（UI・文言・マージ・ビルド方針）は [AGENTS.md](AGENTS.md) にあります。先に読んでください。

> 状態の確認日は 2026-12-17。Butcher は main・PR・Releases を実際に確認済み。Tehon と Manga FX は別リポジトリで、今回は中身を確認できていない（過去の作業記録ベース）ので、作業前にリポジトリの現状を確認してください。

---

## 0. 全体の一覧

| 項目 | 内容 | リポジトリ | 状態 |
|---|---|---|---|
| Butcher（ブラウザ版） | PSD / .clip / 画像のレイヤー・フォルダ・スライス書き出し、GIF・動画変換、線画仕上げ、一括変換、四面図 | [pikoponpoko/butcher](https://github.com/pikoponpoko/butcher)（公開） | 本番公開中 |
| Butcher（デスクトップ版） | 上記を Electron で包んだ Windows / macOS 版 | 同上 `desktop/` | v0.3.1（Windows のみ）。main より機能が古い |
| Tehon | Dropbox を保存先にした Eagle 風リファレンス管理 | pikoponpoko/tehon（公開） | MVP 開発中（2026-10-31 以降は作業なし） |
| まる線（Round Line） | 線画のうねりを丸める After Effects エフェクト（Manga FX シリーズ） | pikoponpoko/manga-fx-ae（**非公開・公開禁止**） | main にマージ済み。AE 実機での確認待ち |
| PSD Phase 0 | Butcher の前身となった技術調査 | プロジェクトファイル `psd-phase0/` | 完了（Butcher に移行済み） |

---

## 1. Butcher（ブラウザ版）

### URL

- 本番: https://butcher.pikopon.net/ （Cloudflare Worker `butcher`。workers.dev 側 `https://butcher.pikoponpoko.workers.dev/` も記録あり）
- PR ブランチのプレビュー: `https://<ブランチ名のスラッグ>-butcher.pikoponpoko.workers.dev`
  - 例: ブランチ `claude/project-thread-xuoxjm` → `https://claude-project-thread-xuoxjm-butcher.pikoponpoko.workers.dev`
- claude.ai 上のお試し版（Claude 側の仕組み。Antigravity からは更新不可）: https://claude.ai/artifact/3tf2ot9ojVEpunDqjgoxZe
  - 今後は PR プレビュー URL をお試し版として出す。

### デプロイ（Cloudflare Workers Builds）

- Cloudflare の Workers Builds がリポジトリに接続済み。`wrangler.jsonc` で `dist/` を静的アセットとして配信。
  - build command: `npm run build`、`"previews": {}` により PR ブランチは `wrangler preview` でプレビュー URL が出る。
- **main にマージ = 本番デプロイ**。マージ前にユーザーの確認を取る。
- GitHub Actions は使わない（`ci.yml` / `desktop.yml` は `workflow_dispatch` のみ）。

### 開発・テスト

```sh
npm install
npm run dev        # 開発サーバー
npm run typecheck  # 型チェック
npm test           # vitest（samples/ の PSD と tests/fixtures を使用）
npm run build      # dist/ に書き出し
npm run preview    # ビルド結果の確認（Playwright での UI 確認にも使う）
```

- テストは書き出し結果のスナップショット、PSD 内の統合画像との比較、各処理の単体テスト（`tests/*.test.ts`）。
- UI 確認は Playwright で `vite preview` を開き、1440 / 900 / 390px、dpr 1 / 2 / 4 でスクリーンショットを撮って拡大確認する。日本語字形のフォントで撮ること。
- テスト用動画は VP9 の webm。

### 構成

- `src/core/` — UI 非依存の処理
  - `psdcore.ts` レイヤー合成（描画モード・マスク・クリッピング）と書き出し対象の列挙
  - `clipreader.ts` .clip 読み込み（非公式解析。sql.js + DecompressionStream。通常レイヤー・表示・不透明度・フォルダのみ検証済み）
  - `clipsheet.ts` / `.worker.ts` Meshy 四面図の .clip から 4 コマを合成
  - `lineart.ts` / `.worker.ts` 線画解析（線のα化、ゴミ取り、細線化、隙間の自動クローズ、領域計算）
  - `linepaint.ts` 線画ツールのブラシ・消しゴム（ストロークのカバレッジ描画と塗りレイヤーへの反映）
  - `lineshape.ts` 線の太さ・ブレ補正・ならすブラシ
  - `png.ts` 半透明の色を丸めない PNG 読み書き
- `src/app/` — 画面（React 19）
  - `App.tsx` ツールバーと各ツールの切り替え、ドロップ
  - `image/` 画像ツール（レイヤー、スライス、プレビュー、書き出し。`model.ts`・`exporter.ts` は React 非依存）
  - `gif/` GIF・動画ツールとエンコーダー
  - `line/` 線画ツール、`conv/` 一括変換、`sheet/` 四面図
  - `i18n.ts`（`tr()`。日本語キー→英語）、`ui.tsx`（共通部品）、`lazy.ts`（遅延読み込み）、`preview.ts`（書き出し前の別窓プレビュー）、`memory.ts`（メモリ見積もり）、`pdf.ts`、`save.ts`、`sign.ts`、`theme.ts`、`presets.ts`
- `public/` — `manifest.webmanifest`（PWA, standalone）、`sw.js`（navigate は network-first、他は cache-first。`CACHE` 名は現在 `butcher-v5`）、`icons/`
- `samples/` — テスト専用 PSD（アプリはファイルなしで起動）
- 主な依存: ag-psd 31.0.2、jszip、sql.js、gifenc、mp4-muxer、pdfjs-dist、utif（TIFF）、libheif-js（HEIC, LGPL）、@jsquash/jxl

### 機能一覧と関連 PR（すべて main に統合済み）

**画像ツール（PSD / .clip / 画像）**
- レイヤー単位・フォルダ単位・両方の書き出し、PNG / JPEG / WebP、倍率、接頭辞・接尾辞、ZIP / フォルダに保存（File System Access API）/ スマホは共有シート
- 調整レイヤー・効果（カラーオーバーレイ以外）は再現できないため、警告して既定で除外
- レイヤー名の変更は書き出し名だけに反映（元ファイルには書き込まない）
- 元に戻す / やり直し（Ctrl+Z、2 本指タップ / 3 本指タップ）、閉じたタブも Ctrl+Z で復元（#58）
- 書き出し設定は localStorage `img:settings` に記憶（#56）
- 書き出し前の別窓プレビュー（#67）。出力表示は等倍が初期値
- 連番リネーム（#62）
- 大きい画像のメモリ警告の見積もり（#61。1 枚絵 20B/px、予算 PC 40%・上限 3GB / スマホ 25%・上限 1.5GB）

**スライス**
- ドラッグで作成・移動・リサイズ、Shift で比率固定、Alt / 2 本目の指で中心基準、丸プレビュー、数値入力（中心座標）、JSON 保存・読込、全削除（#8）
- 枠の自動スライス（#9）、絵ごとの自動スライス・隣の絵を消す（#43）、✕ を付けた絵を除外（#50）
- 余白カット（#34、初期値オン #49）。「周囲の色で補完」は初期値オフ（#54）

**GIF・動画**
- タイムライン、FPS（初期値は元動画の fps）、速度、ループ、GIF / アニメ WebP / MP4、目標ファイルサイズ、Web / X / Instagram テンプレート（Instagram は MP4）
- 切り抜き枠（#13）と比率ボタン（#24）、ドット絵風（#11）、MP4 のループ回数（#27）、カメラ撮影（#23）
- 複数動画のタブ表示と一括書き出し（#60）

**線画ツール**
- スキャンした線画を「線画・ポイントカラー・ベース」の 3 レイヤーに仕上げる（#47）。隙間の自動クローズ、つなぐ、ブラシ、スポイト、ベタ / グラデ / トーン
- 道具はプレビュー下の道具列で選ぶ: 塗りつぶし（タップ = 1 領域、ドラッグ = 通った領域）・ブラシ・消しゴム・スポイト・つなぐ・ならす。ブラシと消しゴムはアンチエイリアス付きのピクセル描画（`src/core/linepaint.ts`）で、ブラシサイズの輪郭表示、ペンの筆圧、「はみ出さない」、「色なし」、ショートカット（G / B / E / I / J / S、[ ]、X、Alt = スポイト、Space / 中ボタン = 移動）に対応。ペンを使い始めると指 1 本は移動になる。消しゴムの「対象: 線」は線画そのものを消す（バインダー穴の跡やゴミ用。解析をやり直す）。
- なぞった領域をまとめて塗る（#51）、線の太さ・ブレ補正・ならすブラシ（#53）、大きく表示（#55）
- 画像タブに切り替えると自動で送り、絵ごとにスライス（#49, #54）
- 方針: 本格的なペイントソフトにはしない

**一括変換（変換タブ）**
- XnConvert 風。形式・画質・リサイズ・回転・反転・名前ルール（#62）。TIFF / HEIC / JPEG XL / ICO / SVG / TGA / PNM / QOI / PSD / CLIP / PDF / RAW（埋め込みプレビューのみ）を読める（#62, #63）。設定は `conv:settings`

**四面図**
- `Meshy四面図_<名前>.clip` から `<名前>_Main / _Right / _Back / _Left.png` を正方形・背景透過で一括書き出し（#64, #65）

**共通**
- PWA（#20）、Android の共有から開く・PC で前回フォルダを記憶（#31）、ScanSnap などの PDF を開く（#48）
- 日本語 / 英語切替（#25, #26）、カラーテーマ切替（#39）
- アイコンはユーザーの手描きイラスト（緑縞の樽キャラ）（#35, #44）
- UI の調整: #41（密度・角丸）、#42（スマホ配置）、#45（外部レビュー対応）、#56（全体レビュー 11 項目）、#57・#58（デザインレビュー、スマホは上部バー 1 行）

### 未完了・保留

- **PR #40「MIT License の採用を提案します」**（2026-11-01 から open）。ユーザー判断待ち。
- **デスクトップ版が main より古い**: v0.3.1（2026-11-12）以降の #60〜#67（一括 GIF、メモリ警告、変換タブ、四面図、別窓プレビュー等）は未リリース。次回は 0.3.2 以上に上げてビルドする。
- 線画のうねり補正: 自動の強いならし（第 3 版）は不採用（角・線の合流部が丸まりすぎる）。手作業の「うねりブラシ」（なぞって進行方向に垂直に押し戻す）の試作まで。採否はユーザー待ち。資料: プロジェクトファイル `butcher-line/smooth/`。
- 当初の指示書にあった「SNS 素材変換」はサイズプリセット（#10）まで、「プレスキット自動生成」は未着手。
- README の「samples/ — 画面のサンプル選択と…」は古い記述（現在サンプル選択はない）。

---

## 2. Butcher デスクトップ版（Windows / macOS）

- `desktop/` = Electron 45。`../dist` を `desktop/app` にコピーし `app://butcher/` で配信。preload が `window.butcherDesktop {version, checkUpdate}` を公開し、ヘッダーに「アップデートを確認」を出す（GitHub API の latest release と比較し、新しければリリースページを開く）。
- インストーラー: electron-builder の NSIS（appId `com.pikoponpoko.butcher`、oneClick false）。同じ appId なので旧版は自動アンインストールされる。未署名なので SmartScreen の警告が出る。
- Mac 版: universal dmg、ad-hoc 署名（hardenedRuntime false）。頼まれたときだけ作る。
- リリース: https://github.com/pikoponpoko/butcher/releases
  - v0.3.1（2026-11-12、exe のみ、Latest）/ v0.3.0（exe + dmg）/ v0.2.0 / v0.1.1 / v0.1.0

### Windows 版のビルドと公開（Actions は使わない）

ユーザーの Windows PC（`KAZUKI_G-GEAR`、作業フォルダ `D:\dev\butcher`、gh CLI ログイン済み）で実行する。

1. main から新しいブランチで `desktop/package.json` の `version` を上げる PR を作り、マージしてもらう（例: 0.3.2）。
2. PC で最新の main を取得してビルドする。

```powershell
cd D:\dev\butcher
git checkout main
git pull
npm ci
npm run build
cd desktop
npm ci
npm run dist
```

3. `desktop/dist/Butcher-Setup-<version>.exe` をリリースとして公開する。

```powershell
gh release create v0.3.2 desktop\dist\Butcher-Setup-0.3.2.exe --repo pikoponpoko/butcher --title v0.3.2 --notes "変更点"
```

- ローカル起動: `npm run build` の後 `cd desktop && npm install && npm start`。
- Mac 版をビルドする場合は `npm run dist:mac`（Mac が必要）。

---

## 3. Tehon（Dropbox リファレンス管理）

- リポジトリ: https://github.com/pikoponpoko/tehon （公開）
- 本番: https://tehon.pikoponpoko.workers.dev/ （Cloudflare Worker `tehon`。Pages ではない。`wrangler.toml`）
  - Workers Builds のプレビューコマンドは `npx wrangler versions upload`
- 構成: Vite + vanilla JS（`main.js`）+ `src/dropbox.ts`。React 版（PR #2）は不採用でクローズ済み。
- Dropbox: App フォルダ型（`Apps/Tehon`、日本語表示では `/アプリ/Tehon`）、App key `x7ap0g0pau1irkc`（公開クライアント ID、PKCE、シークレットなし）。スコープ: files.metadata.read / files.content.read / files.content.write。Redirect URI は本番 URL。
- タグ・お気に入り・URL などのメタデータは `/.tehon/devices/<id>.json` に端末ごとに保存。既存の Dropbox ファイルを独自形式に変換しない。
- UI 試作（デモデータ）: https://claude.ai/artifact/BJM8TGu3tjNQL4fPpQbKSB 、ソースはプロジェクトファイル `tehon/demo.html`（グリッド / ウォーターフォール、ランダム並べ替え、txt/md プレビュー・編集（Shift_JIS 対応）、テーマ、スクロールバーは必要なときだけ表示 など）
- PR #3: txt/md 編集（rev による競合チェック）。マージ状況は要確認。
- Eagle からの移行は 2026-10-31 に完了（856 件を `/アプリ/Tehon/{idea,reference}/` へ、メタデータは `/.tehon/devices/eagle-import.json`）。
- **Eagle 読み込み機能は本番に絶対に入れない**（Eagle への配慮。試作のテスト用のみ）。
- 実装は 1 スレッド（1 エージェント）でだけ行う。過去に並行実装で PR が重複した。
- 今後の構想: Chrome / Edge / Firefox 用の拡張機能で Dropbox に画像を一括保存、Instagram リールの録画保存、ビューアにスロー・コマ送り・A-B ループ。
- 名称重複の確認: J-PlatPat と App Store は未確認（公開前に確認する）。

---

## 4. まる線（Round Line）— After Effects エフェクト（Manga FX シリーズ）

- リポジトリ: pikoponpoko/manga-fx-ae（**非公開。Adobe SDK を同梱しているため公開禁止**）
- C++。`plugins/<name>/` に Core.h（AE 非依存）+ .cpp + PiPL.r + CMake。`tools/*_cli.cpp` で Linux 上の検証。命名 "KZ <Name>"、カテゴリ "Manga FX"。
- まる線: `plugins/round-line`（KZ RoundLine）。パラメータ Roundness 0〜100%、Thickness -50〜150%、Weight Contrast 0〜300%、Source Channel、Threshold。目・鼻（小さい形）は 30%、穴・すき間は保持。
- PR #11（まる線）と #12（CI 修正）を 2026-11-06 に main へマージ済み。まとめ版 zip: https://github.com/pikoponpoko/manga-fx-ae/raw/builds/MangaFX-plugins.zip
- このリポジトリの CI（build.yml）は Win / Mac ビルドに Actions を使っている（Butcher の「Actions を使わない」方針との整合はユーザーに確認）。
- 未完了: AE 実機での動作確認（ユーザー待ち）。
- プレビュー画像: プロジェクトファイル `ae-line-melt/`

---

## 5. PSD Phase 0（完了）

- ブラウザで PSD のフォルダ単位書き出しが可能かを検証（ag-psd + 自前合成。Photoshop 保存の PSD 250 個で照合）。結果は Butcher の `src/core/` に移行済み。
- 資料: プロジェクトファイル `psd-phase0/`（`psd-export.html`、`test-psd/`、`verify/`）。旧手順（`template.html` から試作版を作る）は廃止。

---

## 6. claude.ai プロジェクトファイルの中身（参考資料）

Antigravity からは直接読めないため、必要ならユーザーにダウンロードしてもらう。

- `butcher-line/` 線画ツールのサンプル画像、`smooth/`（線の太さ・ブレ補正・うねりの試作 `proc.py` と比較シート）
- `butcher-redesign/` ChatGPT 監修リデザインの資料とスクリーンショット（このリデザインは「チープ」と判断され見た目は不採用）
- `butcher-icon/`、`butcher-ui/` アイコン・UI の比較画像
- `ae-line-melt/` まる線のプレビュー
- `psd-phase0/` 技術調査一式、`tehon/demo.html` Tehon の UI 試作
- `butcher/HANDOFF.md`・`butcher/AGENTS.md` この資料の写し

---

## 7. これまでの教訓

- デザイン変更は小さく出して確認を取る。大きな部品と枠線なしの塗り面は不評（#42 で見た目を戻した経緯）。
- ボタン内の文字の垂直中央は 1px 単位で見られている。奇数の高さ（27px など）で揃えている。
- ユーザーのスマホでは透過が分かりにくいので、透過の確認は市松模様の背景のシートを作って見せる。
- スマホ（Android Chrome）での操作感を重視。タッチ操作（ピンチ、2 本指タップで元に戻す等）を壊さない。
- 線画・塗りの自動処理は「スピードと精度の両立」が要望。角や線の合流部を勝手に丸めない。
