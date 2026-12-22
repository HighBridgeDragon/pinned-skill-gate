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
