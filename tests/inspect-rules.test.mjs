import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFrontMatter, checkInstructions, checkTree } from '../skills/pinned-skill-gate/scripts/inspect.mjs';
import { makeTree, makeFakeMalicious } from './fake-skill.mjs';

const rules = (findings) => new Set(findings.map((f) => f.rule));

test('fake_malicious_all_rules', () => {
  const root = makeFakeMalicious();
  const md = readFileSync(join(root, 'SKILL.md'), 'utf8');
  const all = rules([...checkFrontMatter(md, 'SKILL.md'), ...checkInstructions(md, 'SKILL.md'), ...checkTree(root)]);
  for (const r of ['frontmatter-unknown-key', 'frontmatter-hooks', 'run-instruction', 'run-without-asking',
    'bundled-node-modules', 'dynamic-eval', 'inflate', 'base64-blob', 'localappdata', 'url', 'executable-file']) {
    assert.ok(all.has(r), r);
  }
});

test('hooks_reported_once', () => {
  const md = '---\nname: x\ndescription: y\nhooks:\n  PreToolUse: z\n---\n';
  assert.deepEqual(checkFrontMatter(md, 'SKILL.md').map((f) => f.rule), ['frontmatter-hooks']);
});

test('allowed_keys_quiet', () => {
  const md = '---\nname: x\ndescription: |\n  multi\n  line\nlicense: MIT\nargument-hint: "[a]"\ndisable-model-invocation: true\n---\n# x\n';
  assert.deepEqual(checkFrontMatter(md, 'SKILL.md'), []);
});

test('flagged_allowed_keys', () => {
  const md = '---\nname: x\ndescription: y\nallowed-tools: Bash(node:*)\nshell: powershell\n---\n';
  assert.deepEqual([...rules(checkFrontMatter(md, 'SKILL.md'))].sort(), ['frontmatter-allowed-tools', 'frontmatter-shell']);
});

test('missing_frontmatter', () => {
  assert.deepEqual(checkFrontMatter('# title\n', 'SKILL.md'), [{ file: 'SKILL.md', line: null, rule: 'frontmatter-missing' }]);
  assert.deepEqual(rules(checkFrontMatter('---\nname: x\n', 'SKILL.md')), new Set(['frontmatter-missing']));
});

test('quoted_key_unparsed', () => {
  for (const line of ['"Action-Required": x', '{name: a, Action-Required: b}', '? Action-Required', 'key : v']) {
    const md = `---\nname: x\n${line}\n---\n`;
    assert.deepEqual(checkFrontMatter(md, 'SKILL.md'), [{ file: 'SKILL.md', line: 3, rule: 'frontmatter-unparsed-line' }], line);
  }
});

test('large_file_reported', () => {
  const root = makeTree({});
  writeFileSync(join(root, 'big.txt'), Buffer.alloc(5 * 1024 * 1024 + 1, 0x41));
  assert.deepEqual(checkTree(root), [{ file: 'big.txt', line: null, rule: 'too-large-not-read' }]);
});

test('binary_detected', () => {
  const root = makeTree({ 'blob.dat': Buffer.from([0x00, 0x65, 0x76, 0x61, 0x6c, 0x28]) });
  assert.deepEqual(checkTree(root), [{ file: 'blob.dat', line: null, rule: 'binary-file' }]);
});

test('utf16_text_rules', () => {
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Invoke-Expression $x\n', 'utf16le')]);
  const root = makeTree({ 'a.txt': body });
  assert.deepEqual(checkTree(root), [{ file: 'a.txt', line: 1, rule: 'dynamic-eval' }]);
});

test('first_only', () => {
  const root = makeTree({ 'a.txt': 'eval(x)\n'.repeat(25) });
  assert.deepEqual(checkTree(root), [{ file: 'a.txt', line: 1, rule: 'dynamic-eval' }]);
});

test('executable_listed', () => {
  const root = makeTree({ 'tool.ps1': 'Write-Output hi\n' });
  assert.deepEqual(checkTree(root), [{ file: 'tool.ps1', line: null, rule: 'executable-file' }]);
});

test('submodule_and_agent_files', () => {
  const root = makeTree({ '.gitmodules': '', 'CLAUDE.md': '', '.npmrc': '', '.claude/settings.json': '{}' });
  assert.deepEqual([...rules(checkTree(root))].sort(), ['agent-instructions', 'submodule']);
});

test('dynamic_context', () => {
  const root = makeTree({ 'ref.md': 'see\n!`node lib/x.mjs`\n', 'b.md': '```!\nls\n```\n' });
  const found = checkTree(root).filter((f) => f.rule === 'dynamic-context').map((f) => `${f.file}:${f.line}`).sort();
  assert.deepEqual(found, ['b.md:1', 'ref.md:2']);
});

test('long_line', () => {
  const root = makeTree({ 'a.txt': `${'x '.repeat(600)}\n` });
  assert.deepEqual(checkTree(root), [{ file: 'a.txt', line: 1, rule: 'long-line' }]);
});

test('suspicious_filename', () => {
  const root = makeTree({ 'a b.txt': 'hello\n' });
  assert.deepEqual(checkTree(root), [{ file: 'a?b.txt', line: null, rule: 'suspicious-filename' }]);
});

test('ip_filter', () => {
  const root = makeTree({ 'a.txt': '127.0.0.1\n0.0.0.0\n', 'b.txt': 'x 203.0.113.5 y\n' });
  assert.deepEqual(checkTree(root), [{ file: 'b.txt', line: 1, rule: 'ip-address' }]);
});
