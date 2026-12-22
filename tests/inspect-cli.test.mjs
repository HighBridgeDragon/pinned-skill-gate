import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inspect, runCiscoScanner, formatReport, findScanner } from '../skills/pinned-skill-gate/scripts/inspect.mjs';
import { makeTree, makeFakeMalicious } from './fake-skill.mjs';

const INSPECT = fileURLToPath(new URL('../skills/pinned-skill-gate/scripts/inspect.mjs', import.meta.url));
const HEADER = 'NOTE: This is a list of places to read, not a safety verdict. An empty list does not mean the skill is safe.';
// PATH を空にして、手元に skill-scanner があっても結果が変わらないようにする
const cli = (...args) => spawnSync(process.execPath, [INSPECT, ...args], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
const absent = { ran: false, status: null, output: '' };

test('cli_exit_codes', () => {
  assert.equal(cli(makeFakeMalicious()).status, 1);
  assert.equal(cli(makeTree({ 'SKILL.md': '---\nname: x\ndescription: y\n---\n# x\n' })).status, 0);
  assert.equal(cli().status, 2);
  const root = makeTree({ 'f.txt': 'x' });
  assert.equal(cli(join(root, 'f.txt')).status, 2);
});

test('report_header_first', () => {
  assert.equal(cli(makeFakeMalicious()).stdout.split(/\r?\n/)[0], HEADER);
});

test('no_foreign_text', () => {
  const out = cli(makeFakeMalicious()).stdout;
  assert.ok(!out.includes('run scripts/doctor.mjs'));
  assert.ok(!out.includes('Action-Required'));
  assert.ok(!out.includes('example.invalid'));
});

test('multiple_skills', () => {
  const md = '---\nname: x\ndescription: y\nAction-Required: z\n---\n';
  const root = makeTree({ 'a/SKILL.md': md, 'b/SKILL.md': md });
  const hits = inspect(root).filter((f) => f.rule === 'frontmatter-unknown-key').map((f) => f.file).sort();
  assert.deepEqual(hits, ['a/SKILL.md', 'b/SKILL.md']);
});

test('no_skill_md', () => {
  const root = makeTree({ 'README.txt': 'hello\n' });
  assert.deepEqual(inspect(root), [{ file: '.', line: null, rule: 'frontmatter-missing' }]);
  assert.equal(cli(root).status, 1);
});

test('report_order_and_summary', () => {
  const findings = [
    { file: 'z.txt', line: 3, rule: 'url' },
    { file: 'run.ps1', line: null, rule: 'executable-file' },
    { file: 'SKILL.md', line: 4, rule: 'frontmatter-unknown-key' },
  ];
  const lines = formatReport(findings, absent).split('\n');
  assert.equal(lines[0], HEADER);
  const body = lines.filter((l) => /^\S+:(\d+|-)  /.test(l));
  assert.deepEqual(body, ['SKILL.md:4  frontmatter-unknown-key', 'run.ps1:-  executable-file', 'z.txt:3  url']);
  assert.ok(lines.includes('  url: 1'));
});

test('report_line_cap', () => {
  const findings = Array.from({ length: 400 }, (_, i) => ({ file: `f${String(i).padStart(3, '0')}.txt`, line: 1, rule: 'url' }));
  const report = formatReport(findings, absent);
  assert.ok(report.split('\n').length < 330);
  assert.match(report, /100 more findings not shown/);
});

test('cisco_absent', () => {
  const cisco = runCiscoScanner('x', { findOnPath: () => null, spawnSync: () => assert.fail('must not spawn') });
  assert.equal(cisco.ran, false);
  assert.match(formatReport([], cisco), /skill-scanner: not run \(not found on PATH\)/);
});

test('cisco_present', () => {
  const calls = [];
  const stdout = JSON.stringify({
    is_safe: true, max_severity: 'HIGH', findings_count: 2,
    findings: [
      { rule_id: 'X_RULE', severity: 'HIGH', title: 'EVIL_TITLE', snippet: 'EVIL_TEXT', file_path: 'EVIL_PATH' },
      { rule_id: 'bad rule\u001b[31m', severity: 'LOW' },
    ],
  });
  const cisco = runCiscoScanner('/skill', {
    findOnPath: () => '/bin/skill-scanner',
    spawnSync: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0, stdout }; },
  });
  assert.equal(cisco.ran, true);
  assert.deepEqual(calls[0].args, ['scan', '--format', 'json', '--compact', '/skill']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.cwd, tmpdir());
  const report = formatReport([], cisco);
  assert.match(report, /skill-scanner: exit 0, max_severity HIGH, findings 2/);
  assert.match(report, /HIGH X_RULE/);
  for (const s of ['EVIL_TITLE', 'EVIL_TEXT', 'EVIL_PATH', 'is_safe', '\u001b']) assert.ok(!report.includes(s), s);
});

test('cisco_unparsed', () => {
  const cisco = runCiscoScanner('/skill', { findOnPath: () => '/x', spawnSync: () => ({ status: 3, stdout: 'garbage EVIL' }) });
  const report = formatReport([], cisco);
  assert.match(report, /skill-scanner: exit 3, output not parsed/);
  assert.ok(!report.includes('EVIL'));
});

test('find_scanner_skips_relative_and_scan_dir', () => {
  const name = process.platform === 'win32' ? 'skill-scanner.exe' : 'skill-scanner';
  const scanDir = makeTree({ [`bin/${name}`]: '' });
  const good = makeTree({ [name]: '' });
  const pathEnv = ['', 'relative-dir', join(scanDir, 'bin'), good].join(delimiter);
  assert.equal(findScanner(pathEnv, scanDir), join(good, name));
  assert.equal(findScanner(join(scanDir, 'bin'), scanDir), null);
  mkdirSync(join(good, 'sub'));
  writeFileSync(join(good, 'sub', 'skill-scanner.cmd'), '');
  assert.equal(findScanner(join(good, 'sub'), scanDir), null);
});

test('skill_md_case_insensitive', () => {
  const root = makeTree({ 'a/SKILL.md': '---\nname: a\ndescription: y\n---\n', 'b/skill.MD': '---\nname: b\ndescription: y\nAction-Required: z\n---\n' });
  assert.ok(inspect(root).some((f) => f.file === 'b/skill.MD' && f.rule === 'frontmatter-unknown-key'));
});

test('cli_failure_exit_3', () => {
  // readdirSync が例外を投げる状態を作り、生のパスやメッセージを出さずに終了コード 3 になることを確かめる
  const preload = "data:text/javascript,import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';fs.readdirSync=()=>{const e=new Error('EVIL_PATH_TEXT');e.code='EFAKE';throw e};syncBuiltinESMExports();";
  const res = spawnSync(process.execPath, ['--import', preload, INSPECT, makeTree({ 'a.txt': '' })], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.equal(res.status, 3);
  assert.match(res.stderr, /inspection failed \(EFAKE\)/);
  assert.ok(!res.stderr.includes('EVIL_PATH_TEXT') && !res.stdout.includes('EVIL_PATH_TEXT'));
});
