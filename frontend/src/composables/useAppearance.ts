import { readonly, ref } from 'vue'
import { appStorage } from '../utils/appStorage'
import type { AgentAvatarConfig } from '../types/agentAvatar'
import { isAgentAvatarConfig } from '../utils/agentAvatar'

export const ACCENT_COLORS = ['blue', 'purple', 'green', 'orange', 'pink'] as const
export type AccentColor = (typeof ACCENT_COLORS)[number]
export const TEXT_SIZES = ['small', 'standard', 'large', 'extraLarge'] as const
export type TextSize = (typeof TEXT_SIZES)[number]

const ACCENT_KEY = 'anywhere.appearance.accent'
const TEXT_SIZE_KEY = 'anywhere.appearance.text-size'
const MAIN_AVATAR_KEY = 'anywhere.appearance.main-avatar'
const mainAvatar = ref<AgentAvatarConfig>({ shape: 'blob', color: 'blue' })
const accent = ref<AccentColor>('blue')
const textSize = ref<TextSize>('standard')

export function initAppearance(): void {
  const savedAccent = appStorage.getItem(ACCENT_KEY)
  const savedAvatar = appStorage.getItem(MAIN_AVATAR_KEY)
  let parsed: unknown = null
  try { parsed = savedAvatar ? JSON.parse(savedAvatar) : null } catch { /* Ignore malformed visual preferences. */ }
  mainAvatar.value = isAgentAvatarConfig(parsed) ? parsed : { shape: 'blob', color: 'blue' }
  const savedSize = appStorage.getItem(TEXT_SIZE_KEY)
  accent.value = ACCENT_COLORS.find((value) => value === savedAccent) ?? 'blue'
  textSize.value = TEXT_SIZES.find((value) => value === savedSize) ?? 'standard'
  applyAppearance()
}

function applyAppearance(): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.accent = accent.value
  document.documentElement.dataset.textSize = textSize.value
}

function setAccent(value: AccentColor): void {
  if (!ACCENT_COLORS.includes(value)) return
  accent.value = value
  applyAppearance()
  appStorage.setItem(ACCENT_KEY, value)
}

function setTextSize(value: TextSize): void {
  if (!TEXT_SIZES.includes(value)) return
  textSize.value = value
  applyAppearance()
  appStorage.setItem(TEXT_SIZE_KEY, value)
}

function setMainAvatar(value: AgentAvatarConfig): void {
  if (!isAgentAvatarConfig(value)) return
  appStorage.setItem(MAIN_AVATAR_KEY, JSON.stringify(value))
  mainAvatar.value = { ...value }
}

export function useAppearance() {
  return { accent: readonly(accent), textSize: readonly(textSize), setAccent, setTextSize,
    mainAvatar: readonly(mainAvatar), setMainAvatar }
}
