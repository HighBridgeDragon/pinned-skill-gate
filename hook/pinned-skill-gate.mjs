#!/usr/bin/env node
// pinned-skill-gate: skills CLI（vercel-labs/skills）の導入コマンドを判定する PreToolUse hook。
// commit SHA を固定した GitHub の導入元だけを確認付きで通し、ほかの導入は拒否する。
// CLI の書式の出典: https://github.com/vercel-labs/skills/blob/d466dd73a430742e69b57acca1e97a91f72bf5a3/docs/commands.md
//
// ponytail: シェルの完全な構文解析はしない。精密な判定で読めない形（$( )、cmd /c、npm exec など）は、
// 粗い判定で拒否する。そのため echo "npx skills add ..." のような無害な文字列も拒否される。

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
    if (source?.startsWith('-')) return result('deny', 'unknown-form');
    if (source !== undefined && PINNED_SOURCE.test(source)) return result('ask', 'pinned-github');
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

// 粗い判定。記号を空白にしてから、skills の後ろ 3 語以内に導入系の語があるかを見る
function coarseHit(segment) {
  const words = segment.replace(/[`^"',(){}]/g, ' ').split(/\s+/).filter(Boolean);
  return words.some((w, i) => {
    if (!isSkillsWord(w)) return false;
    const next = words.slice(i + 1, i + 4).map((x) => x.toLowerCase());
    return next.some((x) => RISKY.has(x) || (UPDATE.has(x) && words.includes('--discover')));
  });
}

export function classify(command) {
  if (/PINNED_SKILL_GATE/i.test(command)) return result('deny', 'gate-config');

  let worst = result('allow', 'none');
  let recognized = false;
  for (const segment of splitSegments(command)) {
    let r = classifySegment(segment);
    if (r) recognized = true;
    else if (coarseHit(segment)) r = result('deny', 'unknown-form');
    else continue;
    if (SEVERITY[r.decision] > SEVERITY[worst.decision]) worst = r;
  }
  if (recognized && ENV_OVERRIDE.test(command)) return result('deny', 'env-override');
  return worst;
}
