import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';

test('Electron 以 file URL 打开构建首页时可以加载入口脚本和样式', async () => {
  const entry = new URL('../desktop/renderer-dist/index.html', import.meta.url);
  const html = await readFile(entry, 'utf8');
  for (const pattern of [/<script\b[^>]*\bsrc="([^"]+)"/g, /<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/g]) {
    const resources = [...html.matchAll(pattern)];
    assert.ok(resources.length > 0);
    for (const [, reference] of resources) {
      assert.ok((await stat(new URL(reference, entry))).isFile());
    }
  }
});
