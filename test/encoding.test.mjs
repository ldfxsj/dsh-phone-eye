/**
 * test/encoding.test.mjs — 自己的源码必须是干净 UTF-8。
 *
 * 这条测试来自教训：用 PowerShell 的 `Set-Content` / `Get-Content | Set-Content`
 * 改中文文件，会把文件按 GBK 读、按 UTF-8 写，塞进 BOM 和一堆 U+FFFD；
 * 而 JS 里的字符串如果只是 ASCII，坏掉之后照样能跑，于是没人发现。
 *
 * 所以：扫自己所有的源码/文档，任何 BOM、任何替换字符、任何非法 UTF-8 都是失败。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WANTED = new Set(['.js', '.mjs', '.json', '.md', '.yml', '.svg']);
const SKIP = new Set(['node_modules', '.git']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (WANTED.has(extname(entry.name))) out.push(full);
  }
  return out;
}

test('源码与文档都是无 BOM 的合法 UTF-8，且没有 U+FFFD', () => {
  const files = walk(ROOT);
  assert.ok(files.length >= 8, `只扫到 ${files.length} 个文件，路径大概错了`);
  const bad = [];
  for (const file of files) {
    const bytes = readFileSync(file);
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bad.push(`${file}: 有 UTF-8 BOM`);
      continue;
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      bad.push(`${file}: 不是合法 UTF-8`);
      continue;
    }
    const replacements = text.split('\uFFFD').length - 1;
    if (replacements > 0) bad.push(`${file}: ${replacements} 个 U+FFFD`);
  }
  assert.deepEqual(bad, []);
});

test('文件都不为空（空文件通常是写坏了的前兆）', () => {
  const empties = walk(ROOT).filter((file) => statSync(file).size === 0);
  assert.deepEqual(empties, []);
});
