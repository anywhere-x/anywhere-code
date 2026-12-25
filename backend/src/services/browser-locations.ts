/** Product labels for device-discovered directories. OS discovery belongs to the device, never this backend. */
import path from 'node:path'
import type { Device } from '@anywhere-x/engine-sdk'
import type { SupportedLang } from '../i18n/negotiate'
import { renderError } from '../i18n/messages'

const LABELS: Record<string, Readonly<Record<SupportedLang, string>>> = {
  home: { 'zh-CN': '用户目录', en: 'Home' },
  desktop: { 'zh-CN': '桌面', en: 'Desktop' },
  downloads: { 'zh-CN': '下载', en: 'Downloads' },
  documents: { 'zh-CN': '文稿', en: 'Documents' },
  pictures: { 'zh-CN': '图片', en: 'Pictures' },
  music: { 'zh-CN': '音乐', en: 'Music' },
  movies: { 'zh-CN': '影片', en: 'Movies' },
}
export interface BrowserLocations {
  os: string
  user_home: string
  locations: Array<{ id: string; name: string; path: string }>
  locations_error?: string
}
type Facts = Pick<Awaited<ReturnType<Device['capabilities']>>, 'os' | 'directories'>
const OFFLINE_CODES = new Set(['DEVICE_UNREACHABLE', 'DEVICE_UNAVAILABLE', 'ENGINE_UNAVAILABLE'])

export async function readBrowserLocations(
  device: { capabilities(): Promise<Facts> },
  lang: SupportedLang = 'zh-CN',
  knownFacts?: Facts,
): Promise<BrowserLocations> {
  const unavailable = (os: string): BrowserLocations => ({ os, user_home: '', locations: [],
    locations_error: renderError('BROWSER_LOCATIONS_UNAVAILABLE', lang) })
  let facts: Facts
  try {
    facts = knownFacts ?? await device.capabilities()
  } catch (error) {
    // An offline device can still have a saved data root. Authorization and protocol failures must reach the caller.
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === 'string' && OFFLINE_CODES.has(code)) return unavailable('unknown')
    throw error
  }

  const declaredOs = facts.os?.toLowerCase() || 'unknown'
  const os = declaredOs === 'win32' ? 'windows' : declaredOs
  const paths = os === 'windows' ? path.win32 : path.posix
  const locations: BrowserLocations['locations'] = []
  const directories = facts.directories ?? {}
  for (const [id, label] of Object.entries(LABELS)) {
    if (!Object.hasOwn(directories, id)) continue
    const target = directories[id]
    if (typeof target !== 'string' || !paths.isAbsolute(target)) continue
    if (!locations.some(item => item.path === target)) locations.push({ id, name: label[lang], path: target })
  }
  const user_home = locations.find(item => item.id === 'home')?.path ?? ''
  return locations.length ? { os, user_home, locations } : unavailable(os)
}
