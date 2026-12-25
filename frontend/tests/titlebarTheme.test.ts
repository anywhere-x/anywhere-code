import assert from 'node:assert/strict';
import test from 'node:test';
import { titlebarOverlayColors } from '../src/utils/titlebarTheme';
test('Windows native buttons read current CSS palette, including appearance changes', () => {
  let background = '#1b1b1e', text = '#e7e7eb';
  const style = { getPropertyValue: (key: string) => key === '--color-bg-secondary' ? ' '+background+' ' : ' '+text+' ' };
  assert.deepEqual(titlebarOverlayColors(style), { color: background, symbolColor: text });
  background = '#abcdef'; text = '#123456';
  assert.deepEqual(titlebarOverlayColors(style), { color: background, symbolColor: text });
});
