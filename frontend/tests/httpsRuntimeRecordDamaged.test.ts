import assert from 'node:assert/strict'
import test from 'node:test'
import { hasMessage, localePreference, setLocale, t } from '../src/composables/useLocale.ts'

/**
 * A Runtime whose saved installation record cannot be read is refused by the server before any SSH session, as
 * `HTTPS_UPGRADE_RECORD_DAMAGED`. The code is new; before it existed the refusal fell through to the dialog's
 * fallback, "Could not check the SSH host", which sent users to check a connection that was never the problem.
 */
const code = 'HTTPS_UPGRADE_RECORD_DAMAGED'
const key = 'settings.devices.httpsUpgrade.recordDamaged'
/** The fallbacks the dialog would show for a code it does not know, in both of its positions. */
const fallbacks = [
  'settings.devices.httpsInstall.checkFailed',
  'settings.devices.httpsUpgrade.failed',
  'settings.devices.httpsStart.failed',
  'settings.devices.httpsStop.failed',
  'settings.devices.httpsUninstall.failed',
]
/** What the message tells the user to do, by the label those menu items actually carry. */
const menuItems = ['settings.devices.httpsUninstall.menu', 'settings.devices.delete']

for (const language of ['zh-CN', 'en'] as const) {
  test(`a damaged installation record is explained in ${language}, in its own words`, () => {
    const previousLocale = localePreference.value
    setLocale(language)
    try {
      // Present in this table itself: a missing key falls back to English, then to the key, so a Chinese
      // absence would otherwise hide behind the English message.
      assert.ok(hasMessage(key), `${key} is missing from ${language}`)
      const message = t(key)
      assert.notEqual(message, key)
      // Not the generic refusal that names the SSH host: the host was never asked, and cannot fix this.
      for (const fallback of fallbacks) assert.notEqual(message, t(fallback), fallback)
      // It says what is wrong, that retrying is pointless, and names the way out by the menu item's real label.
      assert.match(
        message,
        language === 'zh-CN' ? /安装记录已损坏/ : /installation record .* is damaged/i,
      )
      assert.match(message, language === 'zh-CN' ? /重试没有用/ : /retrying won't help/i)
      for (const item of menuItems) {
        assert.ok(hasMessage(item), `${item} is missing from ${language}`)
        assert.ok(
          message.includes(t(item)),
          `${language} advice does not name the menu item "${t(item)}"`,
        )
      }
      // The data on the device outlives both ways out, and the message says so rather than leaving it to fear.
      assert.match(
        message,
        language === 'zh-CN' ? /数据不会受影响/ : /data on the device is not affected/i,
      )
    } finally {
      setLocale(previousLocale)
    }
  })
}
