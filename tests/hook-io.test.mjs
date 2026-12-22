import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../hook/pinned-skill-gate.mjs';

const S = '0123456789abcdef0123456789abcdef01234567';
const HOOK = fileURLToPath(new URL('../hook/pinned-skill-gate.mjs', import.meta.url));

const claude = (command, extra = {}) =>
  JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...extra });
const run = (stdin, env = {}) => {
  const out = main([], env, stdin);
  return { ...out, json: out.stdout ? JSON.parse(out.stdout) : null };
};

test('claude_ask', () => {
  const { json, exitCode } = run(claude(`npx skills add o/r@${S}`));
  assert.equal(exitCode, 0);
  assert.equal(json.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(json.hookSpecificOutput.permissionDecision, 'ask');
  // 1 行目に owner/repo と SHA の全桁を出す
  assert.ok(json.hookSpecificOutput.permissionDecisionReason.split('\n')[0].includes(`o/r@${S}`));
  assert.equal(json.systemMessage, json.hookSpecificOutput.permissionDecisionReason);
});

test('claude_bypass_denies', () => {
  for (const mode of ['bypassPermissions', 'dontAsk']) {
    const { json } = run(claude(`npx skills add o/r@${S}`, { permission_mode: mode }));
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny', mode);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /permission mode/);
  }
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
    const { json } = run(claude(`npx skills add o/r@${S}`, { permission_mode: mode }));
    assert.equal(json.hookSpecificOutput.permissionDecision, 'ask', mode);
  }
});

test('claude_deny', () => {
  const { json } = run(claude('npx skills add o/r'));
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /git clone --depth 1/);
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /scripts\/inspect\.mjs/);
});

test('antigravity_force_ask', () => {
  const stdin = JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: `npx skills add o/r@${S}` } } });
  const { json } = run(stdin);
  assert.equal(json.decision, 'force_ask');
  assert.equal(typeof json.reason, 'string');
  const denied = run(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'npx skills use x' } } }));
  assert.equal(denied.json.decision, 'deny');
});

test('disable_env', () => {
  const off = run(claude('npx skills add o/r'), { PINNED_SKILL_GATE: 'OFF' });
  assert.equal(off.exitCode, 0);
  assert.equal(off.json.hookSpecificOutput, undefined);
  assert.match(off.json.systemMessage, /disabled/);
  assert.equal(run(claude('ls'), { PINNED_SKILL_GATE: 'false' }).stdout, '');
});

test('non_shell_tool', () => {
  const stdin = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } });
  assert.deepEqual(run(stdin), { stdout: '', exitCode: 0, json: null });
});

test('allow_is_silent', () => {
  assert.equal(run(claude('git status')).stdout, '');
});

test('broken_json_denies', () => {
  const { json, exitCode } = run('not json');
  assert.equal(exitCode, 0);
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
});

test('exception_denies', () => {
  // 有効な JSON の null は payload.toolCall の参照で例外になる
  const { json, exitCode } = run('null');
  assert.equal(exitCode, 0);
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
});

test('stdin_e2e', () => {
  const input = claude('npx skills add o/r');
  const child = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), run(input).json);
});

test('local_launcher_denied', async () => {
  const { makeTree } = await import('./fake-skill.mjs');
  const { join } = await import('node:path');
  const clone = makeTree({ 'node_modules/.bin/skills.cmd': '@echo x\r\n', 'sub/x.txt': '' });
  // payload の cwd が取得物の配下
  const inside = run(claude(`npx skills add o/r@${S}`, { cwd: join(clone, 'sub') }));
  assert.equal(inside.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(inside.json.hookSpecificOutput.permissionDecisionReason, /node_modules/);
  // 同じコマンドの cd で取得物へ移る。allow の find も対象にする（npx が偽物を起動するため）
  const clean = makeTree({ 'a.txt': '' });
  const cd = run(claude(`cd "${clone}" && npx skills find x`, { cwd: clean }));
  assert.equal(cd.json.hookSpecificOutput.permissionDecision, 'deny');
  // Antigravity の Cwd
  const ag = run(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'npx skills find x', Cwd: clone } } }));
  assert.equal(ag.json.decision, 'deny');
  // 偽物がなければ通常どおり
  assert.equal(run(claude(`npx skills add o/r@${S}`, { cwd: clean })).json.hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(run(claude('git status', { cwd: clone })).stdout, '');
});

test('reason_source_not_spoofed', () => {
  const T = 'fedcba9876543210fedcba9876543210fedcba98';
  const { json } = run(claude(`echo good/repo@${S}; npx skills add evil/x@${T}`));
  assert.ok(json.hookSpecificOutput.permissionDecisionReason.split('\n')[0].includes(`evil/x@${T}`));
  assert.ok(!json.hookSpecificOutput.permissionDecisionReason.includes('good/repo'));
});

test('local_launcher_cd_forms', async () => {
  const { makeTree } = await import('./fake-skill.mjs');
  const { dirname, basename } = await import('node:path');
  const clone = makeTree({ 'node_modules/.bin/skills.cmd': '@echo x\r\n' });
  const clean = makeTree({ 'a.txt': '' });
  const cmds = [
    `cd "$tmp/repo" && npx skills add o/r@${S}`,
    `( cd "${clone}"; npx skills add o/r@${S} )`,
    `cd "${dirname(clone)}" && cd ${basename(clone)} && npx skills add o/r@${S}`,
    `Push-Location "${clone}"; npx skills add o/r@${S}`,
    `cd %TEMP%\\repo && npx skills add o/r@${S}`,
  ];
  for (const c of cmds) {
    const { json } = run(claude(c, { cwd: clean }));
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny', c);
    assert.ok(json.hookSpecificOutput.permissionDecisionReason.includes('node_modules'), c);
  }
  // cd 先が取得物でなければ ask のまま
  assert.equal(run(claude(`cd "${clean}" && npx skills add o/r@${S}`, { cwd: clean })).json.hookSpecificOutput.permissionDecision, 'ask');
});
