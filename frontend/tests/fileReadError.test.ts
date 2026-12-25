import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/api';
import { setLocale, t } from '../src/composables/useLocale';
import { dirLoadErrorMessage, fileReadErrorMessage } from '../src/utils/fileReadError';

test('read errors use producer codes and update with locale, not generic filesystem messages', () => {
  const cases = [
    ['PATH_NOT_FOUND', '文件不存在或已被删除', 'The file does not exist or has been deleted'],
    ['PERMISSION_DENIED', '没有权限读取此文件', 'You do not have permission to read this file'],
    ['NOT_A_FILE', '目标不是文件，无法读取', 'The selected path is not a file'],
    ['NOT_A_DIRECTORY', '文件路径中的目录不存在或不是目录', 'A directory in the file path does not exist or is not a directory'],
  ];
  try {
    for (const [code, zh, en] of cases) {
      const error = new ApiError('Filesystem operation failed', code, false, 404);
      setLocale('zh-CN');
      assert.equal(fileReadErrorMessage(error), zh);
      setLocale('en');
      assert.equal(fileReadErrorMessage(error), en);
      assert.equal(error.message, 'Filesystem operation failed');
      assert.equal(error.code, code);
    }
  } finally { setLocale('zh-CN'); }
});

test('unknown read errors retain useful producer details without text or HTTP-status guessing', () => {
  assert.equal(fileReadErrorMessage(new ApiError('Filesystem operation failed', 'CUSTOM_ERROR', false, 404)), 'Filesystem operation failed');
  assert.equal(fileReadErrorMessage(new Error('PATH_NOT_FOUND')), 'PATH_NOT_FOUND');
  assert.equal(fileReadErrorMessage({ code: 'UNKNOWN', message: 'Disk disconnected' }), 'Disk disconnected');
  assert.equal(fileReadErrorMessage('legacy detail'), 'legacy detail');
});

test('a device-level read failure says the device is unavailable, with the same copy as the directory load', () => {
  // The producer code is the only input: a raw message that merely mentions a device must not be classified by its text.
  // Both the file read and the directory load are asserted against the same locale entry, so the two paths cannot drift.
  for (const code of ['DEVICE_NOT_AVAILABLE', 'DEVICE_UNAVAILABLE', 'SSH_DEVICE_DISCONNECTED', 'SSH_DEVICE_NOT_INSTALLED', 'ENGINE_UNAVAILABLE']) {
    try {
      setLocale('zh-CN');
      const zh = t('workspace.fileBrowser.error.deviceUnavailable');
      assert.match(zh, /设备/, `zh-CN copy for ${code}`);
      assert.equal(fileReadErrorMessage(new ApiError('Filesystem operation failed', code, false, 503)), zh);
      assert.equal(dirLoadErrorMessage(new ApiError('Filesystem operation failed', code, false, 503)), zh);
      setLocale('en');
      const en = t('workspace.fileBrowser.error.deviceUnavailable');
      assert.match(en, /[Dd]evice/, `en copy for ${code}`);
      assert.equal(fileReadErrorMessage(new ApiError('Filesystem operation failed', code, false, 503)), en);
      assert.equal(dirLoadErrorMessage(new ApiError('Filesystem operation failed', code, false, 503)), en);
    } finally { setLocale('zh-CN'); }
  }
  // No code, no classification: a bare message equal to a code name is still just a message.
  assert.equal(fileReadErrorMessage(new Error('DEVICE_NOT_AVAILABLE')), 'DEVICE_NOT_AVAILABLE');
});
