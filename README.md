# pinned-skill-gate

[![skills.sh](https://skills.sh/b/HighBridgeDragon/pinned-skill-gate)](https://skills.sh/HighBridgeDragon/pinned-skill-gate)

Pre-install gate for agent skills: fetch a skill without running it, inspect it, show the findings to the user, and install it only at the commit that was inspected. It ships three parts:

- **Skill** (`skills/pinned-skill-gate/`): the steps an agent follows to find, fetch, inspect, report, and install a skill pinned to a commit.
- **Inspector** (`skills/pinned-skill-gate/scripts/inspect.mjs`): lists the files and lines a person or agent should read. It reads the fetched files and never runs them. It is a list of places to read, not a verdict.
- **Hook** (`hook/pinned-skill-gate.mjs`): a PreToolUse hook for Claude Code and Antigravity. It lets `skills` CLI installs through only when the source is a GitHub `owner/repo` pinned to a 40-character commit SHA, and then asks the user to confirm. It denies the other install forms.

Why: on 2026-12-21, JFrog reported a campaign that put about 9,100 fake skills on the skills.sh leaderboard ([report](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/)). Their SKILL.md front matter used an `Action-Required` key to make the agent run a bundled `scripts/doctor.mjs`, which loaded a loader from a bundled `node_modules` and installed an infostealer on Windows. The skills.sh audits passed them, and Cisco skill-scanner and NVIDIA SkillSpector leave `node_modules` out of their default analysis. Cisco skill-scanner 2.3.3, run on a mock of these skills, listed one INFO finding (missing license).

エージェント用 skill の導入前ゲートです。skill を実行せずに取得し、検査し、結果を利用者に示してから、検査した commit に固定して導入します。部品は 3 つあります。skill はその手順を案内します。検査スクリプトは、読むべきファイルと行を列挙します（実行はせず、判定もしません）。hook は、40 桁の commit SHA で固定した GitHub の導入元だけを確認付きで通し、ほかの導入は拒否します。作った理由は、2026-12-21 に JFrog が報告した、skills.sh のリーダーボードに約 9,100 件の偽 skill が載ったキャンペーンです。偽 skill は front matter の `Action-Required` で同梱スクリプトを実行させ、同梱の `node_modules` から情報窃取マルウェアを Windows に置きました。

## Install

Requires Node.js 22.18 or later.

### Skill

Pin this skill too. Replace `<commit SHA>` with a 40-character commit of this repository that you have read.

```bash
npx skills add HighBridgeDragon/pinned-skill-gate@<commit SHA> --skill pinned-skill-gate
```

The install command that skills.sh shows for a skill (`npx skills add https://github.com/<owner>/<repo> --skill <name>`) is not pinned, so the hook denies it.

### Hook

Clone this repository, check out the commit you read, and point your client at `hook/pinned-skill-gate.mjs`.

Claude Code (`settings.json`). `onFailure: "block"` (Claude Code 2.1.295 or later) also blocks the tool call when the hook cannot start or times out; the hook itself already answers `deny` when it fails inside.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Monitor",
        "hooks": [
          { "type": "command", "command": "node /path/to/pinned-skill-gate/hook/pinned-skill-gate.mjs", "onFailure": "block" }
        ]
      }
    ]
  }
}
```

Antigravity (`.agents/hooks.json`). Antigravity stops every shell command when a hook exits non-zero, so the hook exits 0 and stays silent if it fails inside.

```json
{
  "pinned-skill-gate": {
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [{ "type": "command", "command": "node /path/to/pinned-skill-gate/hook/pinned-skill-gate.mjs", "timeout": 10 }]
      }
    ]
  }
}
```

To turn the hook off, the user sets `PINNED_SKILL_GATE` to `off`, `0`, or `false` in the environment that starts the client. While it is off, Claude Code shows a message for each command it would have stopped. The hook denies any command that mentions `PINNED_SKILL_GATE`, so an agent cannot turn it off by itself.

skill は commit を固定して導入します。skills.sh が表示する導入コマンドは固定していないため、hook に拒否されます。hook は、このリポジトリを読んだ commit で clone し、`hook/pinned-skill-gate.mjs` を設定に登録します。Claude Code では `onFailure: "block"` を付けると、hook が起動できない時も止まります。Antigravity は hook が非ゼロで終わるとシェル実行をすべて拒否するため、hook は内部で失敗した時に終了コード 0 で何も出しません。無効にするには、利用者がクライアントを起動する環境で `PINNED_SKILL_GATE` を `off`、`0`、`false` のいずれかにします。`PINNED_SKILL_GATE` に触れるコマンドは拒否するため、エージェントが自分で無効にすることはできません。

## What the hook allows and denies

The hook reads the shell command of each tool call (`tool_input.command` in Claude Code, `toolCall.args.CommandLine` in Antigravity). It recognizes `npx`, `bunx`, `pnpm dlx`, `pnpx`, and a direct `skills`, with or without `.cmd` / `.exe` / `.ps1` and in any letter case.

| Command | Result |
| --- | --- |
| `add` / `a` / `install` / `i` with `owner/repo@<40 lowercase hex>` right after the subcommand | Ask the user. Denied in `bypassPermissions` and `dontAsk`, where no prompt appears |
| `install` with no source (restore from `skills-lock.json`) | Ask the user |
| `add` / `install` with any other source: no SHA, a branch or tag, a URL, a local path, other hosts | Deny |
| `use`, `sync`, `update` / `upgrade` with `--discover`, `config set` / `config unset` | Deny |
| `find`, `search`, `list`, `check`, `remove`, `init`, `update` / `upgrade` without `--discover`, `config get` / `config list`, `--help` | Allow |
| Any other subcommand, npx flags other than `-y`, a non-semver `skills@<version>`, flags before the source | Deny |
| An environment variable assignment on the `skills` command, or `GH_HOST`, `GIT_*`, `NODE_OPTIONS`, `npm_config_*`, `SKILLS_*` set elsewhere in the same command | Deny |
| A `skills` command run where the working directory, a `cd` target in the same command, or a parent has `node_modules/.bin/skills*` or `node_modules/skills` | Deny. npx runs that local copy even for `skills@<version>` |
| `skills` with an install-type word inside a wrapper the hook cannot parse (`cmd /c`, `pwsh -c`, `npm exec`, `$( )`, `xargs`, quotes) | Deny |

The last row also denies harmless text such as `echo "npx skills add x"`.

hook は、各ツール呼び出しのシェルコマンドを読みます。commit SHA で固定した `add`・`install` と、導入元なしの `install` は、利用者に確認を求めます（確認画面が出ない `bypassPermissions` と `dontAsk` では拒否します）。固定していない導入元、`use`、`sync`、`--discover` 付きの `update`・`upgrade`、`config set`・`config unset`、表にないサブコマンド、取得先を変える環境変数、作業ディレクトリ近くの `node_modules` にある `skills`、解析できないラッパー経由の導入は拒否します。最後の規則のため、`echo "npx skills add x"` のような無害な文字列も拒否されます。

## Inspector rules

`node skills/pinned-skill-gate/scripts/inspect.mjs <dir>` prints file paths, line numbers, and rule IDs only, never text from the fetched files. Exit code 1 means something was listed, 0 means nothing was listed, 2 means the argument was not a directory, 3 means the inspection itself failed (do not install). When `skill-scanner` (Cisco) is on PATH as an absolute-path `.exe` (Windows) or executable (POSIX), it also runs with its default configuration, without the opt-in LLM, VirusTotal, AI Defense, and OSV options, and the report adds its severity and rule-ID counts.

The table of rules and what to read for each is in [SKILL.md](skills/pinned-skill-gate/SKILL.md#3-inspect).

検査スクリプトは、ファイルパス・行番号・規則 ID だけを出力し、取得物の文字列は出しません。終了コードは、挙がった箇所があれば 1、なければ 0、引数がディレクトリでなければ 2、検査自体が失敗すれば 3 です（3 なら導入しません）。Cisco skill-scanner が PATH にあれば既定構成（LLM・VirusTotal・AI Defense・OSV の各オプションを付けない）で実行し、重大度と規則 ID の件数を併記します。規則の一覧と読むべき内容は SKILL.md の表にあります。

## Limits

- Static inspection does not make a skill safe. Pattern rules are easy to evade (string concatenation, split base64). `executable-file` lists every script so that an evaded pattern still leaves the file on the list.
- The hook is for cooperative agents. It reads shell commands only. A tool that writes files, a script that calls `skills` (for example a `prepare` script in `package.json`), or a full shell parse such as `$( )` is out of its reach.
- Plugins, MCP servers, and skills placed with `git clone` are out of scope.
- `update` without `--discover` is allowed, so a hijacked upstream of an installed skill can still come in through it.
- A project that depends on the `skills` npm package (`node_modules/skills`) is denied every `skills` command.
- The inspector lists six rule kinds on this skill itself (`dynamic-eval`, `executable-file`, `inflate`, `localappdata`, `run-instruction`, `url`), because `inspect.mjs` contains the patterns it searches for.

静的検査では skill の安全を保証できません。パターンの規則は文字列の連結などで回避できるため、`executable-file` ですべてのスクリプトを必ず挙げます。hook は協力的なエージェント向けで、シェルコマンドしか見ません。ファイルを書くツールや、`package.json` の `prepare` などから起動される `skills` は見えません。plugin、MCP、`git clone` による導入は対象外です。`--discover` なしの `update` は通すため、導入済み skill の上流が乗っ取られた場合の経路は残ります。`skills` の npm パッケージに依存するプロジェクトでは、`skills` のコマンドがすべて拒否されます。この skill 自体を検査すると 6 種類の規則が挙がります。`inspect.mjs` が、検出する文字列を含んでいるためです。

## Maintenance

Maintained for the author's own use. Reports are handled as time allows. CI actions are pinned in `.github/workflows/actions.lock` and checked on every pull request by `gh actions-lock` verify. Dependabot updates them weekly, waiting 7 days after each release.

作者自身の用途で保守し、報告への対応は可能な範囲で行います。CI の action は `.github/workflows/actions.lock` で固定し、PR ごとに `gh actions-lock` の verify で照合します。Dependabot が週 1 回、公開から 7 日経った版へ更新します。

## License

MIT
