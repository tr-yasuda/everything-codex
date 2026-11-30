# everything-codex

> **開発は任せる。判断は、手放さない。**

何を作るか、なぜこの設計か、レビュー指摘を受け入れるべきか。
Codex・Claude Code に作業を任せながら、自分で理解し、判断するための skill 集です。
skill は、必要な場面でエージェントが読む、作業の進め方をまとめたものです。

## 例えば、こんなとき

各 skill を導入すると、次のように依頼できます。
Claude Code では、`$babysit` を `/babysit` のように読み替えてください。

### 作り始める前に、認識を合わせたい

```text
$align タスク一覧が見づらい。未完了を見つけやすくしたい。
```

エージェントとユーザーが同じ困りごと・ゴールを同じ意味で持てるよう、
実装前に認識を合わせます。
[認識合わせから実装までの例](cookbooks/new-feature.md)

### 価値を届ける順序を決め、チームで進めたい

```text
$plan-delivery この仕様から、最初に何を届け、その後どう価値を広げるかを考え、チームで進められる計画にして。
```

合意した目的と既存の仕様・コードから、価値を届ける順序と、その理由を示します。
不明点はまずその場で調べ、独立した検討が必要なものだけを別タスクにします。
Story とそれを支える仕事の関係を図などで示します。
管理ツールや図・報告の型は固定しません。
[計画を作ってチームへ渡す例](cookbooks/plan-delivery.md)

### 人間が使いたくなる Web UI を作りたい

```text
$design-frontend 個人メモの画面を作って。作業中に短く記録し、後から探せるようにしたい。
```

利用目的から情報・操作・見た目を設計し、実装と実画面での自己確認まで行います。
既存画面の使いやすさを、コードを変更せずに検証したいときは、`$verify-ux` を使います。
どちらも他の skill を必要とせず、単体で使えます。
[設計・実装と UI・UX 検証の例](cookbooks/frontend.md)

### PR を出して、マージされるまで任せたい

```text
$babysit
```

現在の変更を検証・commit・push し、Draft PR を作成または更新します。
そのまま CI・競合・レビュー指摘に対応し、PR がマージされるまで監視します。
PR 作成前にコードレビューをするときは、`$multi-scan` を先に使います。
<!-- shared-text:babysit-approval:start -->
返信は、ユーザーが文面を承認してから送信します。
<!-- shared-text:babysit-approval:end -->
[PR 対応の例](cookbooks/maintain-pr.md#まとめて任せたい)

### 他の人の PR をレビューしたい

```text
$review-pr pr#123
```

PR の目的・差分・議論を読み、セキュリティや破壊的変更を含む8観点で問題を検証します。
コードを修正せず、作者が理由を理解して対応できるコメント案を会話に示します。投稿は行いません。
[PR レビューの例](cookbooks/review-pr.md)

### 長い作業でも、合意や制約を見失わずに進めたい

```text
$manage-context 必要な情報を選び、合意や制約を保ちながらこの調査を進めて。
```

大量の資料やログは必要な範囲を読み、再利用する知見や判断理由は既存の保存先へ残します。
導入後は、大量の情報を扱う場面でも自動で使います。
圧縮前後を実行環境で把握できる場合は、作業メモの更新や読み直しにも使います。
使える機能と保存先の規約に従い、圧縮で失われた情報を回復できるようにします。
[用途と実行範囲](docs/skills.md#manage-context)

### 任せた作業の状況が分からなくなった

```text
今どこまで終わっていて、私が判断することは何？
```

`catch-up` が状況と判断材料を整理し、次の方針を決められるようにします。
[判断材料を読んで返答する例](cookbooks/catch-up.md)

## 使い始める

全プロジェクトで使うための導入・更新・読み込み確認は、[導入ガイド](docs/installation.md) を参照してください。

まずは `align` だけで試せます。Codex または Claude Code を使っているプロジェクトを用意してください。

1. このリポジトリを取得する。

   ```bash
   git clone https://github.com/tr-yasuda/everything-codex.git
   ```

2. 取得した `skills/align/` を、使いたいプロジェクト内の次の場所へ、ディレクトリごとコピーする。

   | エージェント | プロジェクト内の配置先 | 呼び出し |
   | --- | --- | --- |
   | [Codex][codex-skills] | `.agents/skills/align/` | `$align` |
   | [Claude Code][claude-skills] | `.claude/skills/align/` | `/align` |

3. 対象のプロジェクトをエージェントで開き、新しい会話で依頼する。

   ```text
   $align
   このプロジェクトで改善したいことについて、実装前に認識を合わせたい。
   ```

   自分の困りごとを続けて書く。Claude Code では、先頭を `/align` に置き換える。

ほかの skill も、使いたいディレクトリを同じように追加できます。
自動起動する skill は、導入後、該当する場面でエージェントが使います。
`check-twice` は、認識合わせ・仕様作成・テスト方針・完了判断の場面で自動的に前提を確かめます。
他の skill からの呼び出しを前提にせず、単独で使えます。
後続を左右する判断には会話履歴を引き継がない subagent に反証させます。
使えなかった範囲は未実施として報告します。
[用途と実行範囲](docs/skills.md#check-twice)
`align` で認識を合わせた内容を実装まで進める場合は、`what-breaks`・`tdd`・`prove-it` も追加できます。
追加した skill は、それぞれ該当する依頼で独立して使われます。

## 目的に合う文書へ進む

| 知りたいこと | 読む文書 |
| --- | --- |
| 具体的な状況で、何を頼み、何を確認すれば完了するか | [目的別の cookbook](cookbooks/README.md) |
| skill の用途、呼び出し方、何を変更・投稿するか | [skill 一覧](docs/skills.md) |
| エージェントの作業手順と制約 | [skill 一覧](docs/skills.md) の各項目にある `SKILL.md` のリンク |
| 文書を変更するときに、どこを更新するか | [開発者向けガイド](CONTRIBUTING.md#文書の役割と更新方法) |

## ライセンス

[MIT License](LICENSE)

[codex-skills]: https://learn.chatgpt.com/docs/build-skills
[claude-skills]: https://code.claude.com/docs/en/skills
