import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../hook/pinned-skill-gate.mjs';

const S = '0123456789abcdef0123456789abcdef01234567';

// [command, decision, rule] の表を回して確かめる
function check(rows) {
  for (const [command, decision, rule] of rows) {
    const r = classify(command);
    assert.deepEqual({ decision: r.decision, rule: r.rule }, { decision, rule }, command);
  }
}

test('pinned_github', () => {
  check([
    [`npx skills add vercel-labs/agent-skills@${S} --skill x -a claude-code`, 'ask', 'pinned-github'],
    [`npx -y skills@1.11.0 a o/r@${S} -y`, 'ask', 'pinned-github'],
    [`bunx skills install o/r@${S}`, 'ask', 'pinned-github'],
    [`npx --yes skills@1.11.0 add o/r@${S}`, 'ask', 'pinned-github'],
  ]);
});

test('pin_strictness', () => {
  check([
    [`npx skills add o/r@${S.slice(1)}`, 'deny', 'unpinned-source'],
    [`npx skills add o/r@${S}0`, 'deny', 'unpinned-source'],
    [`npx skills add o/r@${S.toUpperCase()}`, 'deny', 'unpinned-source'],
    ['npx skills add o/r@main', 'deny', 'unpinned-source'],
    ['npx skills add o/r', 'deny', 'unpinned-source'],
    ['npx skills add https://github.com/o/r', 'deny', 'unpinned-source'],
    ['npx skills add', 'deny', 'unpinned-source'],
  ]);
});

test('local_and_other_sources', () => {
  check([
    ['npx skills add ./x', 'deny', 'unpinned-source'],
    ['npx skills add C:\\tmp\\x', 'deny', 'unpinned-source'],
    ['npx skills add https://gitlab.com/o/r', 'deny', 'unpinned-source'],
    ['npx skills add git@github.com:o/r.git', 'deny', 'unpinned-source'],
  ]);
});

test('unknown_form', () => {
  check([
    [`npx skills add --skill x o/r@${S}`, 'deny', 'unknown-form'],
    [`npx -p evil skills add o/r@${S}`, 'deny', 'unknown-form'],
    [`npx skills@npm:evil add o/r@${S}`, 'deny', 'unknown-form'],
    ['npx skills migrate', 'deny', 'unknown-form'],
  ]);
});

test('other_subcommands', () => {
  check([
    ['npx skills use o/r@x', 'deny', 'use'],
    ['npx skills sync -y', 'deny', 'sync'],
    ['npx skills update -p -y --discover', 'deny', 'update-discover'],
    ['npx skills upgrade --discover', 'deny', 'update-discover'],
    ['npx skills config set -g git.submodules all', 'deny', 'config-write'],
    ['npx skills install', 'ask', 'lockfile-install'],
    ['npx skills install -y', 'ask', 'lockfile-install'],
    ['npx skills update -y', 'allow', 'none'],
    ['npx skills find foo', 'allow', 'none'],
    ['npx skills --help', 'allow', 'none'],
  ]);
});

test('launcher_variants', () => {
  check([
    [`pnpm dlx skills add o/r@${S}`, 'ask', 'pinned-github'],
    [`npx.cmd skills add o/r@${S}`, 'ask', 'pinned-github'],
    [`NPX.CMD skills add o/r@${S}`, 'ask', 'pinned-github'],
    [`& npx skills add o/r@${S}`, 'ask', 'pinned-github'],
    [`skills add o/r@${S}`, 'ask', 'pinned-github'],
    [`C:\\tools\\skills.cmd add o/r@${S}`, 'ask', 'pinned-github'],
  ]);
});

test('env_and_gate_config', () => {
  check([
    [`GH_HOST=x npx skills add o/r@${S}`, 'deny', 'env-override'],
    [`FOO=1 npx skills add o/r@${S}`, 'deny', 'env-override'],
    [`export GH_HOST=x; npx skills add o/r@${S}`, 'deny', 'env-override'],
    [`$env:GIT_SSH_COMMAND='x'; npx skills add o/r@${S}`, 'deny', 'env-override'],
    ['PINNED_SKILL_GATE=off npx skills add o/r', 'deny', 'gate-config'],
    ['setx PINNED_SKILL_GATE off', 'deny', 'gate-config'],
  ]);
});

test('segments_and_quotes', () => {
  check([
    ['cd /tmp && npx skills add o/r', 'deny', 'unpinned-source'],
    ['echo "npx skills add o/r"', 'deny', 'unknown-form'],
    ['git log; npx skills use x', 'deny', 'use'],
    [`npx skills find x; npx skills add o/r@${S}`, 'ask', 'pinned-github'],
  ]);
});

test('wrappers', () => {
  check([
    ['cmd /c npx skills add o/r', 'deny', 'unknown-form'],
    ['npm exec skills -- add o/r', 'deny', 'unknown-form'],
    ['pwsh -c "npx skills add o/r"', 'deny', 'unknown-form'],
    ['echo x | xargs npx skills add o/r', 'deny', 'unknown-form'],
    ['$(npx skills add o/r)', 'deny', 'unknown-form'],
    ['npx --package skills skills add o/r', 'deny', 'unknown-form'],
  ]);
});

test('unrelated', () => {
  check([
    ['npm install skills', 'allow', 'none'],
    ['ls skills/', 'allow', 'none'],
    ['npx other-tool add o/r', 'allow', 'none'],
    ['git commit -m "update skills docs"', 'allow', 'none'],
  ]);
});

test('escape_characters', () => {
  check([
    ['npx sk\\ills add evil/x', 'deny', 'unknown-form'],
    ['npx sk`ills add evil/x', 'deny', 'unknown-form'],
    ['cmd /c npx sk^ills add evil/x', 'deny', 'unknown-form'],
  ]);
});

test('one_install_per_command', () => {
  const T = 'fedcba9876543210fedcba9876543210fedcba98';
  check([
    [`npx skills add o/r@${S}; npx skills add evil/x@${T}`, 'deny', 'multiple-installs'],
    [`npx skills add o/r@${S} evil/x`, 'deny', 'unknown-form'],
    [`npx skills add o/r@${S} -- evil/x`, 'deny', 'unknown-form'],
  ]);
  // 確認画面に出す導入元は、ask になった部分から取る（echo の文字列ではない）
  assert.equal(classify(`echo good/repo@${S}; npx skills add evil/x@${T}`).source, `evil/x@${T}`);
});
