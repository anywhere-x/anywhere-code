import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFileLink, extractFileLinks, parseFileHref, renderMarkdownLink, fileUrlOf } from '../src/utils/markdownLinks';
import { extractAtomicTokens } from '../src/utils/editorParser';
import { userMessageView } from '../src/components/chat/messageView';
import type { MessageItem } from '../src/api';
import { Parser } from '@anywhere-x/markdown-renderer';

test('candidate → encoding → atomic chip → message → open locator preserves POSIX, drive and UNC paths', () => {
  for (const [path, expected] of [['/project/中文 空格(1).ts', '/project/中文 空格(1).ts'], ['C:\\project\\中文 空格(1).ts', 'C:/project/中文 空格(1).ts'], ['\\\\server\\share\\project\\中文 空格(1).ts', '//server/share/project/中文 空格(1).ts'], ['/C:/合法POSIX/a.ts', '/C:/合法POSIX/a.ts']]) {
    const encoded = encodeFileLink('remote', path);
    const [reference] = extractFileLinks(encoded);
    assert.equal(reference.path, expected, encoded);
    const [atomic] = extractAtomicTokens(encoded);
    assert.equal(atomic.block.type, 'file');
    if (atomic.block.type === 'file') assert.equal(atomic.block.location.path, expected);
    const href = encoded.slice(encoded.indexOf('](') + 2, -1);
    const parsed = parseFileHref(href)!;
    assert.equal(parsed.path, expected); assert.equal(parsed.deviceId, 'remote'); assert.equal(parsed.suffix, '');
    const message = userMessageView({ blocks: [{ type: 'text', text: encoded }] } as MessageItem);
    assert.equal(message.body[0].kind, 'file');
    if (message.body[0].kind === 'file') assert.equal(message.body[0].path, expected);
    const parser = new Parser({ renderers: { link: token => renderMarkdownLink(token.href, token.text) } });
    const html = parser.parse(parser.tokenize(message.markdown));
    assert.ok(html.includes(`data-path="${expected}"`)); assert.ok(!html.includes('data-suffix'));
  }
});
test('Windows metadata is consumed while other query/fragment and line remain; invalid metadata cannot become a clickable web link', () => {
  assert.deepEqual(parseFileHref('file://remote/C%3A/work/a.html:12?x=1&anywhere_path=windows#section'), { deviceId: 'remote', path: 'C:/work/a.html', line: 12, isDir: false, suffix: '?x=1#section' });
  for (const href of ['file://remote/C%3A/work/a?anywhere_path=bogus', 'file://remote/C%3A/work/a?anywhere_path=windows&anywhere_path=windows', 'file://remote/posix/a?anywhere_path=windows']) {
    assert.equal(parseFileHref(href), null);
    const html = renderMarkdownLink(href, 'invalid');
    assert.ok(!html.includes('<a '), html); assert.ok(!html.includes('data-path='));
  }
  assert.equal(parseFileHref('file://remote/C%3A/work/a')?.path, '/C:/work/a');
  assert.equal(parseFileHref(encodeFileLink('remote', 'C:\\work\\folder', 'folder', true).slice(9, -1))?.isDir, true);
  assert.equal(fileUrlOf('C:/work/a b.html', '?x=1#section'), 'file:///C:/work/a%20b.html?x=1#section');
  assert.equal(fileUrlOf('//server/share/a b.html', '#section'), 'file://server/share/a%20b.html#section');
});
test('shared atomic limits include long Unicode labels and percent-encoded hrefs; overflow rejects encoding', () => {
  const label = '中'.repeat(4096);
  const link = encodeFileLink('remote', '/work/' + '中'.repeat(3000), label);
  assert.equal(extractAtomicTokens(link).length, 1);
  assert.equal(extractFileLinks(link)[0].filename.length, 4096);
  assert.throws(() => encodeFileLink('remote', '/work/a', 'a'.repeat(4097)));
  assert.throws(() => encodeFileLink('remote', '/work/' + '中'.repeat(8000)));
  assert.equal(extractAtomicTokens('@file[remote:old|dir:/work/old]')[0].block.type, 'file');
});
