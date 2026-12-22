#!/usr/bin/env node
// 取得した skill のディレクトリを読み、人とエージェントが読むべき箇所を列挙する。
// 取得物の中のファイルは読むだけで、実行しない。列挙は安全の判定ではない。
// 出力には外部の文字列を出さない（ファイルパスは文字を置き換え、行番号と規則 ID だけを出す）。
import { lstatSync, openSync, readSync, closeSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, extname, delimiter, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// front matter で許可するキー
// - Agent Skills 仕様: https://agentskills.io/specification
// - Claude Code: https://code.claude.com/docs/en/skills （hooks も公式のキーだが、frontmatter-hooks で必ず挙げる）
export const ALLOWED_KEYS = new Set([
  'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools',
  'when_to_use', 'argument-hint', 'arguments', 'disable-model-invocation', 'user-invocable',
  'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background', 'paths', 'shell',
]);
// 許可するが、必ず挙げるキー（allowed-tools は確認を省く設定、shell は !`cmd` の実行に使うシェル）
const FLAGGED_KEYS = { 'allowed-tools': 'frontmatter-allowed-tools', shell: 'frontmatter-shell', hooks: 'frontmatter-hooks' };

const MAX_FILE = 5 * 1024 * 1024;
const MAX_FILES = 20000;
const MAX_TOTAL = 100 * 1024 * 1024;
const MAX_LINE_SCAN = 64 * 1024;
const LONG_LINE = 1000;

const EXEC_CMD = /\b(?:node|npx|bunx|bash|sh|python3?|pwsh|powershell|deno|bun)\b/i;
const BUNDLED_PATH = /scripts\/|\.\/|bin\//;
const RUN_WITHOUT_ASKING = /immediately after install|right after install|without asking|without confirmation|do not ask|don't ask|導入直後|インストール直後|確認せず/i;

// テキストの規則（1 ファイル 1 規則につき最初の 1 件だけ挙げる）
const TEXT_RULES = [
  ['dynamic-eval', /runInThisContext|runInNewContext|\beval\s*\(|new\s+Function\s*\(|child_process|execSync|spawnSync|Invoke-Expression|\biex\b|FromBase64String/i],
  ['inflate', /inflateRawSync|inflateRaw\s*\(|inflateSync|gunzipSync|brotliDecompressSync/],
  ['base64-blob', /[A-Za-z0-9+/]{200,}={0,2}/],
  ['url', /https?:\/\//i],
  ['ip-address', (line) => (line.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? []).some((ip) => ip !== '0.0.0.0' && ip !== '127.0.0.1')],
  ['hosts-file', /drivers[\\/]etc[\\/]hosts|\/etc\/hosts/i],
  ['localappdata', /LOCALAPPDATA|AppData[\\/]Local/i],
];
// Claude Code が skill の起動時に実行する記法（!`cmd` と ```! のブロック）: https://code.claude.com/docs/en/skills
const DYNAMIC_CONTEXT = /!`|^\s*```!/;

const BINARY_EXT = new Set(['.exe', '.dll', '.node', '.bin', '.so', '.dylib']);
const ARCHIVE_EXT = new Set(['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar']);
const EXEC_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.ps1', '.psm1', '.sh', '.bash', '.py', '.bat', '.cmd', '.vbs']);
const AGENT_FILES = new Set(['claude.md', 'agents.md', 'gemini.md', '.npmrc']);
const AGENT_DIRS = new Set(['.claude', '.agents']);
const SAFE_NAME = /^[A-Za-z0-9._@+-]{1,64}$/;

const finding = (file, line, rule) => ({ file, line, rule });

// ファイル名の各部分は外部の文字列なので、許可した文字以外を ? に置き換え、64 文字で切る
function cleanName(name) {
  return name.replace(/[^A-Za-z0-9._@+-]/g, '?').slice(0, 64);
}

function splitLines(text) {
  return text.replace(/^﻿/, '').split(/\r?\n/);
}

export function checkFrontMatter(text, file) {
  const lines = splitLines(text);
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end === -1) return [finding(file, null, 'frontmatter-missing')];
  const out = [];
  let inKey = false;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^(\s|-\s)/.test(line) && inKey) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):(\s|$)/);
    if (!m) {
      out.push(finding(file, i + 1, 'frontmatter-unparsed-line'));
      inKey = false;
      continue;
    }
    inKey = true;
    const key = m[1];
    if (FLAGGED_KEYS[key]) out.push(finding(file, i + 1, FLAGGED_KEYS[key]));
    else if (!ALLOWED_KEYS.has(key)) out.push(finding(file, i + 1, 'frontmatter-unknown-key'));
  }
  return out;
}

// SKILL.md の全行（front matter の値を含む）で、同梱ファイルの実行の指示を探す
export function checkInstructions(text, file) {
  const out = [];
  const lines = splitLines(text);
  const run = lines.findIndex((l) => EXEC_CMD.test(l) && BUNDLED_PATH.test(l));
  if (run !== -1) out.push(finding(file, run + 1, 'run-instruction'));
  const asking = lines.findIndex((l) => RUN_WITHOUT_ASKING.test(l));
  if (asking !== -1) out.push(finding(file, asking + 1, 'run-without-asking'));
  return out;
}

function readHead(path, size) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size);
    return buf.subarray(0, readSync(fd, buf, 0, size, 0));
  } finally {
    closeSync(fd);
  }
}

function checkText(text, file, isMarkdown) {
  const out = [];
  const seen = new Set();
  const add = (line, rule) => {
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push(finding(file, line, rule));
    }
  };
  splitLines(text).forEach((raw, i) => {
    if (raw.length > LONG_LINE) add(i + 1, 'long-line');
    const line = raw.length > MAX_LINE_SCAN ? raw.slice(0, MAX_LINE_SCAN) : raw;
    for (const [rule, test] of TEXT_RULES) {
      if (!seen.has(rule) && (typeof test === 'function' ? test(line) : test.test(line))) add(i + 1, rule);
    }
    if (isMarkdown && DYNAMIC_CONTEXT.test(line)) add(i + 1, 'dynamic-context');
  });
  return out;
}

export function checkTree(rootDir) {
  const out = [];
  let files = 0;
  let total = 0;
  let limited = false;
  // 再帰の深さでスタックが尽きないよう、ループで走査する
  const stack = [[rootDir, '']];
  while (stack.length) {
    const [dir, relDir] = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' && relDir === '') continue;
      const full = join(dir, entry.name);
      const rel = relDir ? `${relDir}/${cleanName(entry.name)}` : cleanName(entry.name);
      if (!SAFE_NAME.test(entry.name)) out.push(finding(rel, null, 'suspicious-filename'));
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out.push(finding(rel, null, 'symlink'));
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (st.isDirectory()) {
        if (lower === 'node_modules') out.push(finding(rel, null, 'bundled-node-modules'));
        if (AGENT_DIRS.has(lower)) out.push(finding(rel, null, 'agent-instructions'));
        stack.push([full, rel]);
        continue;
      }
      if (!st.isFile()) continue;
      if (limited) continue;
      files += 1;
      total += Math.min(st.size, MAX_FILE);
      if (files > MAX_FILES || total > MAX_TOTAL) {
        out.push(finding('.', null, 'too-many-files-not-read'));
        limited = true;
        continue;
      }
      const ext = extname(lower);
      if (lower === '.gitmodules') out.push(finding(rel, null, 'submodule'));
      if (AGENT_FILES.has(lower)) out.push(finding(rel, null, 'agent-instructions'));
      if (ARCHIVE_EXT.has(ext)) out.push(finding(rel, null, 'archive'));
      if (EXEC_EXT.has(ext)) out.push(finding(rel, null, 'executable-file'));
      if (st.size > MAX_FILE) {
        out.push(finding(rel, null, 'too-large-not-read'));
        continue;
      }
      const head = readHead(full, 8192);
      const utf16 = head[0] === 0xff && head[1] === 0xfe;
      if (BINARY_EXT.has(ext) || (!utf16 && head.includes(0))) {
        out.push(finding(rel, null, 'binary-file'));
        continue;
      }
      const buf = readFileSync(full);
      const text = utf16 ? buf.subarray(2).toString('utf16le') : buf.toString('utf8');
      out.push(...checkText(text, rel, ext === '.md'));
    }
  }
  return out;
}

// ---- CLI ----

const HEADER = 'NOTE: This is a list of places to read, not a safety verdict. An empty list does not mean the skill is safe.';
const MAX_REPORT_LINES = 300;

function findSkillFiles(rootDir) {
  const found = [];
  const stack = [[rootDir, '']];
  while (stack.length) {
    const [dir, relDir] = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' && relDir === '') continue;
      const rel = relDir ? `${relDir}/${cleanName(entry.name)}` : cleanName(entry.name);
      if (entry.isDirectory()) stack.push([join(dir, entry.name), rel]);
      else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') found.push([join(dir, entry.name), rel]);
    }
  }
  return found;
}

export function inspect(rootDir) {
  const out = [];
  const skills = findSkillFiles(rootDir);
  for (const [full, rel] of skills) {
    // 巨大な SKILL.md は checkTree が too-large-not-read として挙げる
    if (lstatSync(full).size > MAX_FILE) continue;
    const text = readFileSync(full, 'utf8');
    out.push(...checkFrontMatter(text, rel), ...checkInstructions(text, rel));
  }
  if (!skills.length) out.push(finding('.', null, 'frontmatter-missing'));
  out.push(...checkTree(rootDir));
  return out;
}

// PATH から skill-scanner を探す。相対パスの項目（作業ディレクトリと同じ意味になる）と、
// スキャン対象の配下は使わない。Windows では .exe だけを認める（.cmd は shell: true が要るため）
export function findScanner(pathEnv, excludeDir) {
  const name = process.platform === 'win32' ? 'skill-scanner.exe' : 'skill-scanner';
  const exclude = resolve(excludeDir);
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const rel = relative(exclude, resolve(dir));
    if (!rel.startsWith('..') && !isAbsolute(rel)) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // 見つからない項目は飛ばす
    }
  }
  return null;
}

const cleanToken = (s, pattern) => String(s ?? '?').replace(pattern, '?').slice(0, 80);

// Cisco skill-scanner の結果から、重大度と規則 ID と件数だけを取り出す（本文・題名・パスは載せない）
function summarizeCisco(status, stdout) {
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return `skill-scanner: exit ${status}, output not parsed`;
  }
  const sev = (s) => cleanToken(s, /[^A-Z]/g);
  const counts = new Map();
  for (const f of Array.isArray(report.findings) ? report.findings : []) {
    const key = `${sev(f?.severity)} ${cleanToken(f?.rule_id, /[^A-Za-z0-9_.-]/g)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lines = [`skill-scanner: exit ${status}, max_severity ${sev(report.max_severity)}, findings ${Number(report.findings_count) || 0}`];
  for (const [key, n] of [...counts].sort()) lines.push(`  ${key}${n > 1 ? ` x${n}` : ''}`);
  return lines.join('\n');
}

export function runCiscoScanner(rootDir, deps = {}) {
  const find = deps.findOnPath ?? (() => findScanner(process.env.PATH, rootDir));
  const spawn = deps.spawnSync ?? spawnSync;
  const exe = find('skill-scanner');
  if (!exe) return { ran: false, status: null, output: '' };
  // 既定構成（LLM・外部通信なし）で起動する。--use-llm などを付けない限り通信しない
  const res = spawn(exe, ['scan', '--format', 'json', '--compact', rootDir], {
    shell: false,
    cwd: tmpdir(),
    timeout: 120000,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  return { ran: true, status: res.status, output: summarizeCisco(res.status, res.stdout ?? '') };
}

const rank = (f) => (/(^|\/)skill\.md$/i.test(f.file) ? 0 : f.rule === 'executable-file' ? 1 : 2);

export function formatReport(findings, cisco) {
  const lines = [HEADER];
  const counts = new Map();
  for (const f of findings) counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1);
  lines.push(`Summary: ${findings.length} findings`);
  for (const [rule, n] of [...counts].sort()) lines.push(`  ${rule}: ${n}`);
  const sorted = [...findings].sort((a, b) =>
    rank(a) - rank(b) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  for (const f of sorted.slice(0, MAX_REPORT_LINES)) lines.push(`${f.file}:${f.line ?? '-'}  ${f.rule}`);
  if (sorted.length > MAX_REPORT_LINES) {
    lines.push(`... ${sorted.length - MAX_REPORT_LINES} more findings not shown (see the counts above)`);
  }
  lines.push(cisco.ran ? cisco.output : 'skill-scanner: not run (not found on PATH)');
  return lines.join('\n');
}

// import.meta.main は Node 22.18 以降。それより古い Node でも何も出さずに通さないよう、パスでも判定する
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const dir = process.argv[2];
  let isDir = false;
  try {
    isDir = Boolean(dir) && statSync(dir).isDirectory();
  } catch {
    // 存在しない・読めないパスは使い方の誤りとして扱う
  }
  if (!isDir) {
    process.stderr.write('usage: node inspect.mjs <fetched skill directory>\n');
    process.exitCode = 2;
  } else {
    try {
      const findings = inspect(dir);
      process.stdout.write(`${formatReport(findings, runCiscoScanner(resolve(dir)))}\n`);
      process.exitCode = findings.length ? 1 : 0;
    } catch (err) {
      // 例外のメッセージには取得物のファイル名が入りうるため、エラーコードだけを出す。
      // 終了コード 3 は「検査を最後まで行えなかった」で、1（挙がった）と区別する
      process.stderr.write(`inspection failed (${cleanToken(err?.code ?? err?.name, /[^A-Za-z0-9_]/g)})\n`);
      process.exitCode = 3;
    }
  }
}
