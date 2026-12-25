import type { ProviderItem } from '../../api'

/** UI draft only. Requests and secret update semantics belong to ModelsSettings. */
export type ProviderCreateForm = Pick<ProviderItem, 'name' | 'provider_type'> & {
  base_url: string
  api_key: string
}
export interface ProviderTypeOption { value: string; label: string }
export type ProviderCreateField = 'name' | 'provider_type' | 'base_url'
export type ProviderCreateIssue = 'nameRequired' | 'typeRequired' | 'invalidUrl'

export function providerCreateIssues(form: ProviderCreateForm, options: readonly ProviderTypeOption[]): Partial<Record<ProviderCreateField, ProviderCreateIssue>> {
  const issues: Partial<Record<ProviderCreateField, ProviderCreateIssue>> = {}
  if (!form.name.trim()) issues.name = 'nameRequired'
  if (!options.some(option => option.value === form.provider_type)) issues.provider_type = 'typeRequired'
  if (form.base_url.trim()) {
    try {
      const url = new URL(form.base_url.trim())
      if (!['https:', 'http:'].includes(url.protocol) || !url.hostname) issues.base_url = 'invalidUrl'
    } catch { issues.base_url = 'invalidUrl' }
  }
  return issues
}

export function providerCreateSnapshot(form: ProviderCreateForm): string {
  return JSON.stringify([form.name, form.provider_type, form.base_url, form.api_key])
}
