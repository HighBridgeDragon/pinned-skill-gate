import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkFrontMatter } from '../skills/pinned-skill-gate/scripts/inspect.mjs';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

test('frontmatter_valid', () => {
  const md = read('../skills/pinned-skill-gate/SKILL.md');
  // 自分の検査を自分の SKILL.md に当てても、front matter で何も挙がらない
  assert.deepEqual(checkFrontMatter(md, 'SKILL.md'), []);
  assert.match(md, /^---\r?\nname: pinned-skill-gate\r?\n/);
});

// 「safe」は否定（not / n't / never / no）と同じ行でだけ使う。検査結果が安全だと読める文を書かない
test('no_safe_claim', () => {
  for (const rel of ['../skills/pinned-skill-gate/SKILL.md', '../README.md']) {
    const bad = read(rel).split(/\r?\n/).filter((l) => /\bsafe\b/i.test(l) && !/\b(not|never|no)\b|n't\b/i.test(l));
    assert.deepEqual(bad, [], rel);
  }
});
