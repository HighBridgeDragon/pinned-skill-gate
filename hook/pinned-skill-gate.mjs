#!/usr/bin/env node
// pinned-skill-gate: skills CLI（vercel-labs/skills）の導入コマンドを判定する PreToolUse hook。
// commit SHA を固定した GitHub の導入元だけを確認付きで通し、ほかの導入は拒否する。
// CLI の書式の出典: https://github.com/vercel-labs/skills/blob/d466dd73a430742e69b57acca1e97a91f72bf5a3/docs/commands.md
//
// ponytail: シェルの完全な構文解析はしない。精密な判定で読めない形（$( )、cmd /c、npm exec など）は、
// 粗い判定で拒否する。そのため echo "npx skills add ..." のような無害な文字列も拒否される。
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PINNED_SOURCE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// 取得先や git・node の動作を変える環境変数を、同じコマンドの別の部分で設定する書き方
const ENV_OVERRIDE = /(?:\bexport\s+|\bsetx?\s+|\$env:)(?:GH_HOST|GIT_\w+|NODE_OPTIONS|npm_config_\w+|SKILLS_\w+)\b/i;

const ADD = new Set(['add', 'a']);
const INSTALL = new Set(['install', 'i', 'experimental_install']);
const SYNC = new Set(['sync', 'experimental_sync']);
const UPDATE = new Set(['update', 'upgrade']);
const ALLOWED = new Set(['find', 'search', 'f', 's', 'list', 'ls', 'check', 'remove', 'rm', 'r', 'init']);
const HELP = new Set(['--help', '-h', '--version', '-v', 'help']);
// 粗い判定で、skills の後ろにあれば拒否する語（update/upgrade は --discover がある時だけ）
const RISKY = new Set([...ADD, ...INSTALL, ...SYNC, 'use', 'config', 'migrate']);
const PREFIXES = new Set(['&', 'sudo', 'env', 'command']);
const SEVERITY = { allow: 0, ask: 1, deny: 2 };

const result = (decision, rule) => ({ decision, rule });

// 引用符の外にある ; & | 改行で、コマンドを部分に分ける
function splitSegments(command) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (';&|\n\r'.includes(ch)) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// 空白で語に分け、引用符を取り除く
function tokenize(segment) {
  const words = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) words.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
    }
  }
  if (started || cur) words.push(cur);
  return words;
}

// パスと拡張子を除いた、小文字の起動名
function baseName(word) {
  const last = word.replace(/\\/g, '/').split('/').pop().toLowerCase();
  return last.replace(/\.(cmd|exe|ps1)$/, '');
}

function isSkillsWord(word) {
  const lower = word.replace(/\\/g, '/').toLowerCase();
  const base = baseName(word);
  return base === 'skills' || base.startsWith('skills@') ||
    /\/skills\/bin\//.test(lower) || /\/skills\/dist\/cli\.mjs$/.test(lower);
}

// 精密な判定。skills CLI の呼び出しと読めない部分には null を返す
function classifySegment(segment) {
  const words = tokenize(segment);
  let envAssigned = false;
  while (words.length && (ENV_ASSIGN.test(words[0]) || PREFIXES.has(words[0].toLowerCase()))) {
    if (ENV_ASSIGN.test(words[0])) envAssigned = true;
    words.shift();
  }
  if (!words.length) return null;

  let launcher = baseName(words.shift());
  let badLauncher = false;
  if (launcher === 'pnpm') {
    if (words[0]?.toLowerCase() !== 'dlx') return null;
    words.shift();
    launcher = 'pnpx';
  }
  if (['npx', 'bunx', 'pnpx'].includes(launcher)) {
    while (words[0]?.startsWith('-')) {
      if (!['-y', '--yes'].includes(words[0])) badLauncher = true;
      words.shift();
    }
    const pkg = words.shift();
    if (pkg === undefined) return null;
    const lower = pkg.toLowerCase();
    if (lower.startsWith('skills@')) {
      if (!SEMVER.test(pkg.slice('skills@'.length))) badLauncher = true;
    } else if (lower !== 'skills') {
      return null;
    }
  } else if (launcher !== 'skills') {
    return null;
  }

  if (envAssigned) return result('deny', 'env-override');
  if (badLauncher) return result('deny', 'unknown-form');

  const [sub, ...rest] = words;
  if (sub === undefined || HELP.has(sub.toLowerCase())) return result('allow', 'none');
  const name = sub.toLowerCase();
  const source = rest[0];

  if (INSTALL.has(name) && rest.every((w) => w.startsWith('-'))) {
    return result('ask', 'lockfile-install');
  }
  if (ADD.has(name) || INSTALL.has(name)) {
    // 導入元の後ろに位置引数や -- があると、確認画面に出ない導入元が紛れ込むため拒否する
    if (source?.startsWith('-') || rest.includes('--') || (rest[1] !== undefined && !rest[1].startsWith('-'))) {
      return result('deny', 'unknown-form');
    }
    if (source !== undefined && PINNED_SOURCE.test(source)) return { ...result('ask', 'pinned-github'), source };
    return result('deny', 'unpinned-source');
  }
  if (name === 'use') return result('deny', 'use');
  if (SYNC.has(name)) return result('deny', 'sync');
  if (UPDATE.has(name)) {
    return rest.includes('--discover') ? result('deny', 'update-discover') : result('allow', 'none');
  }
  if (name === 'config') {
    const action = source?.toLowerCase();
    if (action === 'set' || action === 'unset') return result('deny', 'config-write');
    if (action === undefined || action === 'get' || action === 'list') return result('allow', 'none');
    return result('deny', 'unknown-form');
  }
  if (ALLOWED.has(name)) return result('allow', 'none');
  return result('deny', 'unknown-form');
}

// 粗い判定。skills の後ろ 3 語以内に導入系の語があるかを見る。
// 記号を空白にした語と、エスケープ文字（` ^ \ と引用符）を取り除いた語の両方で見る（sk`ills、sk\ills、sk^ills）
function coarseHit(segment) {
  const spaced = segment.replace(/[`^"',(){}]/g, ' ').split(/\s+/).filter(Boolean);
  const joined = segment.replace(/[`^\\"']/g, '').replace(/[,(){}]/g, ' ').split(/\s+/).filter(Boolean);
  return [spaced, joined].some((words) => words.some((w, i) => {
    if (!isSkillsWord(w)) return false;
    const next = words.slice(i + 1, i + 4).map((x) => x.toLowerCase());
    return next.some((x) => RISKY.has(x) || (UPDATE.has(x) && words.includes('--discover')));
  }));
}

export function classify(command) {
  if (/PINNED_SKILL_GATE/i.test(command)) return result('deny', 'gate-config');

  let worst = result('allow', 'none');
  let recognized = false;
  let asks = 0;
  for (const raw of splitSegments(command)) {
    // サブシェル ( ) とブロック { } の記号を前後から除く
    const segment = raw.replace(/^[\s({]+/, '').replace(/[\s)}]+$/, '');
    let r = classifySegment(segment);
    if (r) recognized = true;
    else if (coarseHit(segment)) r = result('deny', 'unknown-form');
    else continue;
    if (r.decision === 'ask') asks += 1;
    if (SEVERITY[r.decision] > SEVERITY[worst.decision]) worst = r;
  }
  if (recognized && ENV_OVERRIDE.test(command)) return result('deny', 'env-override');
  // 確認画面に出せる導入元は 1 つなので、導入を 2 つ以上含むコマンドは拒否する
  if (asks > 1 && worst.decision === 'ask') return result('deny', 'multiple-installs');
  return worst;
}

// ---- 入出力 ----

const NEXT_STEPS = [
  'Next steps (pinned-skill-gate):',
  '1. git clone --depth 1 the repository into a new empty directory outside the project. Do not cd into it.',
  '2. Run node on the scripts/inspect.mjs in the installed pinned-skill-gate skill directory, with the clone directory as the argument, and read what it lists.',
  '3. Run `npx skills add owner/repo@<40-char commit SHA>` directly (no cmd /c, npm exec or $( ) wrapper), with the source right after the subcommand.',
].join('\n');

const REASONS = {
  'unpinned-source': `pinned-skill-gate blocked this install: the source is not a GitHub owner/repo pinned to a 40-char commit SHA.\n${NEXT_STEPS}`,
  'unknown-form': `pinned-skill-gate blocked this skills CLI command: its form could not be read (wrapper, extra npx flags, non-semver version, or flags before the source).\n${NEXT_STEPS}`,
  'use': 'pinned-skill-gate blocked `skills use`: it runs a skill before anyone inspects it. Use the pinned-skill-gate steps instead.',
  'sync': 'pinned-skill-gate blocked `skills sync`: it brings in skills from node_modules that were not inspected.',
  'update-discover': 'pinned-skill-gate blocked `--discover`: it installs new skills from tracked sources without inspection.',
  'config-write': 'pinned-skill-gate blocked `skills config set/unset`: settings such as git.submodules change what gets fetched. Ask the user to change it.',
  'env-override': 'pinned-skill-gate blocked this command: environment variables such as GH_HOST, GIT_* or NODE_OPTIONS can change what gets fetched or run. Run the install without them.',
  'gate-config': 'pinned-skill-gate blocked this command: agents may not change PINNED_SKILL_GATE. Ask the user.',
  'lockfile-install': 'pinned-skill-gate: this restores skills from skills-lock.json. Confirm that the lock file was not written by the agent or copied from fetched content.',
  'local-launcher': 'pinned-skill-gate blocked this command: node_modules/.bin/skills or node_modules/skills exists in the working directory or a parent (or a cd target could not be resolved), and npx runs a local copy instead of the published CLI (even with skills@<version>). Run the command from a directory outside the fetched content, without cd.',
  'multiple-installs': 'pinned-skill-gate blocked this command: it contains more than one install, and the confirmation prompt can show only one source. Run one install per command.',
};

const LOCAL_LAUNCHERS = ['.bin/skills', '.bin/skills.cmd', '.bin/skills.ps1', '.bin/skills.exe', 'skills'];
const CD_COMMANDS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
// 変数・展開・UNC パスを含む cd 先は、hook からは解決できない（UNC は存在確認で外部へ接続してしまう）
const UNRESOLVABLE_TARGET = /[$%`(]|^~|^\\\\|^\/\//;

// npx は、作業ディレクトリから上位にある node_modules の skills を、版を指定しても優先して起動する
// （2026-12-22 に skills@1.11.0 と npm 同梱の npx で確認）。取得物の中での実行を止めるために見る
function hasLocalLauncher(command, baseDir) {
  const words = command.replace(/[`^\\"']/g, '').replace(/[,(){}]/g, ' ').split(/\s+/);
  if (!words.some(isSkillsWord) && !command.replace(/[`^"',(){}]/g, ' ').split(/\s+/).some(isSkillsWord)) return false;
  const dirs = [baseDir];
  let cur = baseDir;
  for (const segment of splitSegments(command)) {
    // サブシェル ( ) やブロック { } の開始記号を除いてから先頭の語を見る
    const [head, ...rest] = tokenize(segment.replace(/^[\s({]+/, ''));
    if (!head || !CD_COMMANDS.has(head.toLowerCase())) continue;
    const target = rest.find((w) => !w.startsWith('-'));
    if (!target) continue;
    if (UNRESOLVABLE_TARGET.test(target)) return true;
    // 連続した cd は、直前の cd 先を基準に解決する
    cur = resolve(cur, target);
    dirs.push(cur);
  }
  for (let dir of dirs) {
    for (;;) {
      if (LOCAL_LAUNCHERS.some((p) => existsSync(resolve(dir, 'node_modules', p)))) return true;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

// 確認画面が出るモード。ほかのモード（bypassPermissions、dontAsk など）では ask を deny にする。
// auto mode の ask は自動判定に回らず確認画面へ送られる: https://code.claude.com/docs/en/hooks
const ASKING_MODES = new Set([undefined, 'default', 'acceptEdits', 'plan', 'auto']);
function reasonFor(result) {
  if (result.rule === 'pinned-github') {
    // 導入元は ask になった部分の値（echo などの別の部分の文字列ではない）
    return `pinned-skill-gate: install of ${result.source}\nCheck that this owner/repo and the full commit SHA match the ones you inspected.`;
  }
  return REASONS[result.rule] ?? `pinned-skill-gate: ${result.rule}`;
}

export function readCommand(payload) {
  if (payload.toolCall !== undefined) {
    const command = payload.toolCall?.args?.CommandLine;
    return { command: typeof command === 'string' ? command : null, agent: 'antigravity' };
  }
  const command = payload.tool_input?.command;
  return { command: typeof command === 'string' ? command : null, agent: 'claude' };
}

export function respond(result, ctx) {
  if (result.decision === 'allow') return null;
  let decision = result.decision;
  let reason = reasonFor(result);
  if (ctx.agent === 'antigravity') {
    return { decision: decision === 'ask' ? 'force_ask' : 'deny', reason };
  }
  if (decision === 'ask' && !ASKING_MODES.has(ctx.permissionMode)) {
    decision = 'deny';
    reason += `\nDenied because the permission mode (${ctx.permissionMode}) shows no confirmation prompt. Switch to a mode that asks, then run it again.`;
  }
  return claudeOutput(decision, reason);
}

function claudeOutput(decision, reason) {
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason },
    systemMessage: reason,
  };
}

const claudeDeny = (reason) => JSON.stringify(claudeOutput('deny', reason));

export function main(argv, env, stdinText) {
  let agent = 'claude';
  try {
    let payload;
    try {
      payload = JSON.parse(stdinText);
    } catch {
      return { stdout: claudeDeny('pinned-skill-gate: hook input was not valid JSON'), exitCode: 0 };
    }
    const read = readCommand(payload);
    agent = read.agent;
    if (read.command === null) return { stdout: '', exitCode: 0 };
    let result = classify(read.command);
    // cwd の取り方は payload.cwd、toolCall.args.Cwd、workspacePaths[0] の順（Antigravity は Cwd が載らないことがある）
    const cwd = payload.cwd ?? payload.toolCall?.args?.Cwd ?? payload.workspacePaths?.[0] ?? process.cwd();
    if (result.decision !== 'deny' && hasLocalLauncher(read.command, String(cwd))) result = { decision: 'deny', rule: 'local-launcher' };
    if (/^(off|0|false)$/i.test(env.PINNED_SKILL_GATE ?? '')) {
      // 無効化中は通すが、止めるはずだったことを Claude Code の利用者に伝える
      if (result.decision === 'allow' || agent !== 'claude') return { stdout: '', exitCode: 0 };
      return { stdout: JSON.stringify({ systemMessage: `pinned-skill-gate is disabled (PINNED_SKILL_GATE); it would have returned ${result.decision} (${result.rule}).` }), exitCode: 0 };
    }
    const out = respond(result, { agent, permissionMode: payload.permission_mode, command: read.command });
    return { stdout: out ? JSON.stringify(out) : '', exitCode: 0 };
  } catch (err) {
    // Antigravity は非ゼロ終了でシェル実行をすべて拒否するため、何も出さずに通す
    if (agent === 'antigravity') return { stdout: '', exitCode: 0 };
    return { stdout: claudeDeny(`pinned-skill-gate: internal error (${err?.name ?? 'Error'})`), exitCode: 0 };
  }
}

// import.meta.main は Node 22.18 以降。それより古い Node でも何も出さずに通さないよう、パスでも判定する
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { stdout, exitCode } = main(process.argv.slice(2), process.env, Buffer.concat(chunks).toString('utf8'));
  if (stdout) process.stdout.write(stdout);
  process.exitCode = exitCode;
}
