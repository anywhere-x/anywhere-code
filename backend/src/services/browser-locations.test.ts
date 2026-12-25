import { describe, expect, it, vi } from 'vitest'
import { readBrowserLocations } from './browser-locations'
function client(os: string, directories: Record<string, unknown>) {
  return { capabilities: vi.fn().mockResolvedValue({ os, directories }) }
}
describe('device common locations', () => {
  it('reads declared directories without exec, filters unknown keys and relative paths, deduplicates', async () => {
    const sdk = client('darwin', { home: '/Users/a b', downloads: '/Volumes/Downloads', documents: '/Users/a b/Documents', music: '/Users/a b/Documents', unknown: '/etc', desktop: 'relative' })
    expect(await readBrowserLocations(sdk)).toEqual({ os: 'darwin', user_home: '/Users/a b', locations: [
      { id: 'home', name: '用户目录', path: '/Users/a b' }, { id: 'downloads', name: '下载', path: '/Volumes/Downloads' }, { id: 'documents', name: '文稿', path: '/Users/a b/Documents' },
    ] })
    expect(sdk.capabilities).toHaveBeenCalledOnce()
  })
  it('uses the declared Windows OS and preserves redirected known folders', async () => {
    const sdk = client('win32', { home: 'C:\\Users\\fixture', documents: 'D:\\OneDrive\\Documents' })
    expect(await readBrowserLocations(sdk, 'en')).toEqual({ os: 'windows', user_home: 'C:\\Users\\fixture', locations: [
      { id: 'home', name: 'Home', path: 'C:\\Users\\fixture' }, { id: 'documents', name: 'Documents', path: 'D:\\OneDrive\\Documents' },
    ] })
  })
  it('never substitutes the data root or guesses directories when facts are unavailable', async () => {
    const sdk = client('linux', {})
    expect(await readBrowserLocations(sdk)).toMatchObject({ os: 'linux', user_home: '', locations: [], locations_error: expect.any(String) })
    sdk.capabilities.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'DEVICE_UNREACHABLE' }))
    expect(await readBrowserLocations(sdk, 'en')).toMatchObject({ os: 'unknown', locations_error: "Cannot read this device's common folders" })
  })
  it('uses other declared locations even when the device cannot report its home', async () => {
    const sdk = client('linux', { downloads: '/mnt/downloads' })
    expect(await readBrowserLocations(sdk, 'en')).toEqual({ os: 'linux', user_home: '', locations: [
      { id: 'downloads', name: 'Downloads', path: '/mnt/downloads' },
    ] })
  })
  it('reuses already-probed facts and counts home even if another identifier shares its path', async () => {
    const sdk = client('linux', {})
    const directories = JSON.parse('{"__proto__":"/etc","downloads":"/home/me","home":"/home/me"}')
    const result = await readBrowserLocations(sdk, 'en', { os: 'linux', directories })
    expect(result.locations).toEqual([{ id: 'home', name: 'Home', path: '/home/me' }])
    expect(sdk.capabilities).not.toHaveBeenCalled()
  })
})
