import assert from 'node:assert/strict'
import test from 'node:test'
import { createSubagentDraft, formatModelReference, matchDefinitionModel, readModelDeclaration, readSubagentModel, splitModelReference, subagentDefinitionModelLabel, subagentDraftError, subagentDraftPayload } from '../src/components/settings/subagentEditor'
import { resolveAgentAvatar } from '../src/utils/agentAvatar'
import { defaultAgentAvatar, AVATAR_COLORS, AVATAR_COLOR_VALUES, isAgentAvatarConfig } from '../src/utils/agentAvatar'
import { AVATAR_ICONS } from '../src/assets/icons/avatar'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { SubagentItem } from '../src/api'

const definitionIdOf = (row: SubagentItem) => `definition:${row.state_key}`
function item(definition: Record<string, unknown>): SubagentItem {
  return { name: 'reviewer', description: '审查', system_prompt: '检查代码', state_key: 'product/reviewer',
    source: 'local', editable: true, enabled: true, discovered_from: null,
    model_mode: 'automatic', model_selection: null, model_source: 'inherit',
    definition: { name: 'reviewer', system_prompt: '检查代码', ...definition },
  }
}

test('头像池每个图标都有素材与中英名称、互不重复，每种配色合法，非法项拒绝', () => {
  // 池是唯一来源：分配、渲染和无障碍名称都读它，所以先守住它自己的完整性。
  assert.equal(new Set(AVATAR_ICONS).size, AVATAR_ICONS.length, '图标池没有重复')
  assert.ok(AVATAR_ICONS.length >= 40, `图标池足够分散不同名字（现有 ${AVATAR_ICONS.length}）`)
  for (const icon of AVATAR_ICONS) {
    assert.match(icon, /^[a-z0-9-]+$/, `图标名是文件名安全的：${icon}`)
    assert.equal(existsSync(new URL(`../src/assets/icons/avatar/${icon}.svg`, import.meta.url)), true, `缺素材：${icon}`)
    for (const locale of ['zh-CN', 'en']) {
      const source = readFileSync(new URL(`../src/i18n/locales/${locale}.ts`, import.meta.url), 'utf8')
      assert.ok(source.includes(`"avatar.icon.${icon}":`), `${locale} 缺无障碍名称：${icon}`)
    }
  }
  // 素材目录里没有池外的孤儿文件，免得有人加了图标却忘了登记。
  const onDisk = readdirSync(new URL('../src/assets/icons/avatar/', import.meta.url)).filter(name => name.endsWith('.svg')).map(name => name.replace(/\.svg$/, ''))
  assert.deepEqual(onDisk.sort(), [...AVATAR_ICONS].sort(), '素材文件与池一一对应')
  assert.equal(AVATAR_COLORS.length, 12)
  assert.equal(AVATAR_COLOR_VALUES.violet, '#9159FE')
  assert.equal(AVATAR_COLOR_VALUES.black, 'var(--color-text-primary, #000000)')
  for (const icon of AVATAR_ICONS) for (const color of AVATAR_COLORS) {
    assert.equal(isAgentAvatarConfig({ icon, color }), true)
  }
  for (const avatar of [{ icon: 'invalid', color: 'blue' }, { icon: 'git-merge', color: 'invalid' }, { icon: '__proto__', color: 'blue' }, { shape: 'blob', color: 'blue' }, null]) {
    assert.equal(isAgentAvatarConfig(avatar), false, JSON.stringify(avatar))
  }
})

test('头像按资源key和name解析为名称哈希，重名label不借用其他定义的身份', () => {
  // 头像不再可配置：目录项没有 avatar，解析结果只取决于命中的那一项叫什么名字。
  const first = { state_key: 'product/reader-a', name: 'reader-a', label: 'reader-b' }
  const second = { state_key: 'product/reader-b', name: 'reader-b', label: '共同显示名' }
  const third = { state_key: 'builtin/reader-c', name: 'reader-c', label: '共同显示名' }
  for (const catalog of [[first, second, third], [third, second, first]]) {
    assert.deepEqual(resolveAgentAvatar('reader-b', catalog), defaultAgentAvatar('reader-b'), '精确name优先于其他项label')
    assert.deepEqual(resolveAgentAvatar('product/reader-b', catalog), defaultAgentAvatar('reader-b'))
    assert.deepEqual(resolveAgentAvatar('reader-c', catalog), defaultAgentAvatar('reader-c'))
    assert.deepEqual(resolveAgentAvatar('共同显示名', catalog), defaultAgentAvatar('共同显示名'), '有歧义label不解析到任何一项')
    assert.deepEqual(resolveAgentAvatar('reader-a', catalog), defaultAgentAvatar('reader-a'), 'key命中时用该项自己的name，不用它的label')
  }
  assert.deepEqual(resolveAgentAvatar('唯一显示名', [{ ...first, label: '唯一显示名' }]), defaultAgentAvatar('reader-a'))
  assert.deepEqual(resolveAgentAvatar('reader-a', []), defaultAgentAvatar('reader-a'))
})

test('子代理头像已退役：草稿和保存载荷都不含 avatar，旧库里的手选值不复活', () => {
  const draft = createSubagentDraft(null)
  Object.assign(draft, { name: 'reader', description: '阅读', systemPrompt: '阅读并汇报' })
  assert.equal('avatar' in draft, false, '草稿没有头像字段')
  assert.equal('avatar' in subagentDraftPayload(draft), false, '保存载荷没有头像字段')
  // 升级前存过的列表项仍可能带 avatar；它不得进入草稿，也不得被原样回写成载荷。
  const legacy = { ...item({}), avatar: { shape: 'flower', color: 'teal' } as const }
  const legacyDraft = createSubagentDraft(legacy)
  assert.equal('avatar' in legacyDraft, false)
  assert.equal('avatar' in subagentDraftPayload(legacyDraft), false)
})

test('新建默认自动选模；仅固定档需要提交模型与思考档位', () => {
  const draft = createSubagentDraft(null)
  Object.assign(draft, { name: 'reader', description: '阅读', systemPrompt: '阅读并汇报' })
  const payload = subagentDraftPayload(draft)
  assert.equal(draft.modelMode, 'automatic')
  assert.equal(payload.model_mode, 'automatic')
  assert.equal(payload.model_selection, null)
  assert.equal(payload.permission, null)
  assert.equal(payload.tools, null)
  assert.equal(draft.skills.mode, 'inherit')
  assert.equal('skills' in payload, false)
  assert.equal(subagentDraftError(draft), '')

  draft.modelMode = 'fixed'
  assert.match(subagentDraftError(draft), /请选择模型/)
  assert.throws(() => subagentDraftPayload(draft), /请选择模型/)
  draft.modelId = 'chosen'
  draft.thinking = 'high'
  assert.equal(subagentDraftPayload(draft).model_mode, 'fixed')
  assert.deepEqual(subagentDraftPayload(draft).model_selection, { model_id: 'chosen', thinking: 'high' })
  draft.modelMode = 'inheritFixed'
  assert.equal(subagentDraftPayload(draft).model_mode, 'inheritFixed')
  assert.equal(subagentDraftPayload(draft).model_selection, null)
  assert.equal(createSubagentDraft({ ...item({}), model_mode: 'inheritFixed' }).modelMode, 'inheritFixed')
})

test('定义模型摘要只显示声明的模型和档位，支持单独声明档位', () => {
  const definitionId = 'definition:product/reviewer'
  const fixedDefinition = (definition: Record<string, unknown>): SubagentItem => ({ ...item(definition), model_mode: 'fixed', model_source: 'definition' })
  const inline = fixedDefinition({ model_config: {
    model: 'inline-model', thinking_level: 'inline-tier', api_key: 'fixture-key', base_url: 'https://fixture.invalid',
  } })
  assert.equal(subagentDefinitionModelLabel(inline, definitionId), '定义：inline-model · 思考强度：inline-tier')
  assert.equal(subagentDefinitionModelLabel(inline, 'catalog-model'), '')
  assert.equal(subagentDefinitionModelLabel(fixedDefinition({ model: 'declared-model', thinking_level: null }), definitionId), '定义：declared-model')
  assert.equal(subagentDefinitionModelLabel(fixedDefinition({ model: null, thinking_level: 'declared-tier' }), definitionId), '定义：主模型 · 思考强度：declared-tier')
})

test('定义的 model 写法是 型号:档位：按型号匹配目录，档位是最后一个冒号之后', () => {
  const models = [
    { id: 'model_glm', model: 'GLM-5.4', provider_name: 'GLM官网', thinking_options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }] },
    { id: 'model_ds', model: 'deepseek-v4.1-flash', provider_name: '公司token平台', thinking_options: [{ value: 'low' }, { value: 'high' }] },
    { id: 'model_glm_other', model: 'GLM-5.4', provider_name: '另一家', thinking_options: [{ value: 'high' }] },
    { id: 'model_llama', model: 'llama3:8b', provider_name: '本地', thinking_options: [{ value: 'high' }] },
  ]
  assert.deepEqual(splitModelReference('GLM-5.4:high'), { name: 'GLM-5.4', tier: 'high' })
  // A model name may itself contain a colon: the LAST colon separates the tier.
  assert.deepEqual(splitModelReference('llama3:8b:high'), { name: 'llama3:8b', tier: 'high' })
  assert.deepEqual(splitModelReference('公司token平台/GLM-5.4:high'), { name: '公司token平台/GLM-5.4', tier: 'high' })
  // No tier is not a reference: there is no default tier.
  assert.equal(splitModelReference('GLM-5.4'), null)
  assert.equal(splitModelReference('GLM-5.4:'), null)
  assert.equal(splitModelReference(':high'), null)

  const fixed = (definition: Record<string, unknown>): SubagentItem => ({ ...item(definition), model_mode: 'fixed', model_source: 'definition' })
  // The picker shows the entry the Markdown names, by model name — never by catalogue id.
  assert.deepEqual(readSubagentModel(fixed({ model: 'deepseek-v4.1-flash:high' }), models), { modelMode: 'fixed', modelId: 'model_ds', thinking: 'high' })
  assert.deepEqual(readSubagentModel(fixed({ model: 'llama3:8b:high' }), models), { modelMode: 'fixed', modelId: 'model_llama', thinking: 'high' })
  // A shared model name must name its provider; without it nothing is selected.
  assert.equal(matchDefinitionModel({ model: 'GLM-5.4:high' }, models), undefined)
  assert.deepEqual(matchDefinitionModel({ model: '另一家/GLM-5.4:high' }, models), { id: 'model_glm_other', thinking: 'high' })
  // A tier the model does not have, an unknown model, or a tier-less reference names no entry.
  assert.equal(matchDefinitionModel({ model: 'deepseek-v4.1-flash:off' }, models), undefined)
  assert.equal(matchDefinitionModel({ model: 'GLM-5.4' }, models), undefined)
  assert.equal(matchDefinitionModel({ model: 'no-such-model:high' }, models), undefined)
  // An older spelling (the model in `model`, the tier in the retired `thinking_level`) still matches.
  assert.deepEqual(matchDefinitionModel({ model: 'deepseek-v4.1-flash', thinking_level: 'high' }, models), { id: 'model_ds', thinking: 'high' })
  // The older spelling used the catalogue id in `model`; it still shows its entry selected.
  assert.deepEqual(matchDefinitionModel({ model: 'model_ds', thinking_level: 'high' }, models), { id: 'model_ds', thinking: 'high' })
  // A shared model name still needs the provider in the older spelling too.
  assert.equal(matchDefinitionModel({ model: 'GLM-5.4', thinking_level: 'low' }, models), undefined)
  // Inheriting the main agent's model is not a fixed pick.
  assert.equal(matchDefinitionModel({ model: '$inherit' }, models), undefined)
  assert.equal(readSubagentModel({ ...item({ model: '$inherit' }), model_mode: 'inheritFixed', model_source: 'inherit' }, models).modelId, '')
  // Without the catalogue nothing can be matched and the definition is shown as unlisted, as before.
  assert.equal(readSubagentModel(fixed({ model: 'deepseek-v4.1-flash:high' })).modelId, definitionIdOf(fixed({ model: 'deepseek-v4.1-flash:high' })))

  const declaration = readModelDeclaration
  assert.deepEqual(declaration('GLM-5.4:high', undefined), { kind: 'fixed', reference: 'GLM-5.4:high' })
  assert.deepEqual(declaration('GLM-5.4:high', 'max'), { kind: 'fixed', reference: 'GLM-5.4:high' }, '引用里的档位优先')
  assert.deepEqual(declaration('$inherit', '$inherit'), { kind: 'inheritModel' })
  assert.deepEqual(declaration(undefined, undefined), { kind: 'inheritModel' })
  assert.deepEqual(declaration('GLM-5.4', '$inherit'), { kind: 'inheritTier', reference: 'GLM-5.4' })
  assert.deepEqual(declaration(undefined, 'high'), { kind: 'inheritModel', tier: 'high' })
  assert.deepEqual(declaration('GLM-5.4', undefined), { kind: 'missingTier', reference: 'GLM-5.4' }, '没有档位不是一种选择')
  assert.equal(formatModelReference('GLM-5.4', 'high'), 'GLM-5.4:high')
})

test('工具和技能按当前各自语义还原，技能缺省继承而显式空数组禁用', () => {
  const source = item({ tools: ['Read'], skills: [] })
  const draft = createSubagentDraft(source)
  assert.equal(draft.tools.mode, 'select')
  assert.equal(draft.skills.mode, 'select')
  assert.deepEqual(draft.skills.names, [])
  draft.tools = { mode: 'inherit', names: ['Read'] }
  draft.skills = { mode: 'select', names: ['review'] }
  const payload = subagentDraftPayload(draft)
  assert.equal(payload.tools, null)
  assert.deepEqual(payload.skills, ['review'])
  assert.deepEqual(source.definition.skills, [])

  const inherited = createSubagentDraft(item({ tools: [], skills: undefined }))
  assert.equal(inherited.tools.mode, 'inherit')
  assert.equal(inherited.skills.mode, 'inherit')
  const inheritedPayload = subagentDraftPayload(inherited)
  assert.equal(inheritedPayload.tools, null)
  assert.equal('skills' in inheritedPayload, false)

  const explicitEmpty = createSubagentDraft(item({ skills: [] }))
  assert.equal(explicitEmpty.skills.mode, 'select')
  assert.deepEqual(subagentDraftPayload(explicitEmpty).skills, [])
})

test('指定技能清单为空时发送显式空数组，保留定义模型和既有权限规则', () => {
  const source = item({ permission: { description: '已有规则', paths: { write: { allow: ['/existing'] } }, rules: [{ tools: 'Bash', match: { command: '*' }, decision: 'deny' }] },
    model_config: { model: 'external-model', api_key: 'not-to-be-submitted' }, context_config: { trigger_ratio: 0.7 } })
  source.model_mode = 'fixed'
  source.model_source = 'definition'
  const draft = createSubagentDraft(source)
  assert.equal(draft.modelMode, 'fixed')
  draft.skills.mode = 'select'
  assert.equal(subagentDraftError(draft), '')
  const payload = subagentDraftPayload(draft)
  assert.deepEqual(payload.skills, [])
  draft.skills.mode = 'inherit'
  const inheritedPayload = subagentDraftPayload(draft)
  assert.equal('skills' in inheritedPayload, false)
  draft.permissionChoice = '__custom__'
  const preservedPayload = subagentDraftPayload(draft)
  assert.equal('model_selection' in preservedPayload, false)
  assert.equal('model_config' in preservedPayload, false)
  assert.equal('context_config' in preservedPayload, false)
  assert.deepEqual((preservedPayload.permission as any).rules, source.definition.permission!.rules)
  assert.deepEqual(preservedPayload.permission, source.definition.permission)
  assert.equal('preset' in (preservedPayload.permission as Record<string, unknown>), false)
  assert.ok(!JSON.stringify(preservedPayload).includes('not-to-be-submitted'))
  const permission = { preset: 'readonly', description: '只读路径限制；审批继承主代理' }
  const validPreset = createSubagentDraft(item({ permission }))
  assert.equal(validPreset.permissionChoice, '__custom__')
  assert.equal(subagentDraftError(validPreset), '')
  assert.deepEqual(subagentDraftPayload(validPreset).permission, permission)
})


test('子代理权限快捷项发送准确片段，未知选项拒绝且不生成引擎preset', () => {
  const draft = createSubagentDraft(item({}))
  const permission = { paths: { write: { allow: ['{tmp}'] } }, description: '仅临时目录可写，审批跟随主代理' }
  draft.permissionChoice = 'readonly_paths'
  const payload = subagentDraftPayload(draft, [{ name: 'readonly_paths', label: '只读路径', permission }])
  assert.deepEqual(payload.permission, permission)
  assert.notEqual(payload.permission, permission)
  assert.equal('preset' in (payload.permission as Record<string, unknown>), false)
  draft.permissionChoice = 'full_access'
  assert.throws(() => subagentDraftPayload(draft, []), /重新选择/)
})


test('非法存量权限和后端diagnostic要求用户明确重选，不自动保存为继承', () => {
  for (const source of [
    item({ permission: { presence: 'unattended' } }),
    { ...item({}), diagnostics: [{ code: 'invalid_field', field: 'permission', message: '旧权限不能生效' }] },
  ]) {
    const draft = createSubagentDraft(source)
    assert.equal(draft.permissionChoice, '__invalid__')
    assert.match(subagentDraftError(draft), /重新选择/)
    assert.throws(() => subagentDraftPayload(draft), /重新选择权限/)
    draft.permissionChoice = ''
    assert.equal(subagentDraftError(draft), '')
    assert.equal(subagentDraftPayload(draft).permission, null)
  }
})


test('PM-25/28 纯预设和权限显示名经编辑再保存原样保留', () => {
  for (const permission of [{ preset: 'readonly' }, { preset: 'readonly', name: '完全访问' }, { name: '  产品自定义标识  ' }]) {
    const draft = createSubagentDraft(item({ permission }))
    assert.equal(subagentDraftError(draft), '')
    assert.deepEqual(subagentDraftPayload(draft).permission, permission)
  }
})

test('内置工具三档：继承发 null、指定是精确清单、排除是纯 "!Tool" 数组（TL-37）', () => {
  const draft = createSubagentDraft(item({}))
  // 默认继承：发送 null（产品 upsert 契约里 null = 继承，后端据此不下发 tools，由引擎继承父代理的生效选择）。
  assert.equal(draft.tools.mode, 'inherit')
  assert.equal(subagentDraftPayload(draft).tools, null)

  // 指定：精确清单。
  draft.tools = { mode: 'select', names: ['Read', 'Grep'] }
  assert.deepEqual(subagentDraftPayload(draft).tools, ['Read', 'Grep'])

  // 排除：每一项都带 "!" 前缀，其余内置工具全部可用。
  draft.tools = { mode: 'exclude', names: ['Bash'] }
  const excluded = subagentDraftPayload(draft)
  assert.deepEqual(excluded.tools, ['!Bash'])
  assert.equal('disabled_tools' in excluded, false, '已废除的按工具禁用键永不下发')

  // 排除但不排除任何工具 = 与继承无法区分，要求用户明确选择。
  draft.tools = { mode: 'exclude', names: [] }
  assert.match(subagentDraftError(draft), /至少勾选一项要排除/)
  assert.throws(() => subagentDraftPayload(draft), /至少勾选一项要排除/)
})

test('从定义还原工具选择：纯排除数组识别为排除，混合数组按指定处理', () => {
  const excluded = createSubagentDraft(item({ tools: ['!Bash', '!Write'] }))
  assert.equal(excluded.tools.mode, 'exclude')
  assert.deepEqual(excluded.tools.names, ['Bash', 'Write'], '前缀已去掉，UI 只显示工具名')
  assert.deepEqual(subagentDraftPayload(excluded).tools, ['!Bash', '!Write'], '再次保存时前缀原样恢复')

  const selected = createSubagentDraft(item({ tools: ['Read', '!Bash'] }))
  // 正项与排除项混用会被引擎拒绝；产品按「指定」还原并保留原样，让用户看到并修正。
  assert.equal(selected.tools.mode, 'select')
  assert.deepEqual(selected.tools.names, ['Read', '!Bash'])

  for (const tools of [undefined, []]) assert.equal(createSubagentDraft(item({ tools })).tools.mode, 'inherit')
})

test('MCP 服务选择：继承不下发、指定下发服务名、显式空数组表示不使用任何服务（TL-38）', () => {
  const inherit = createSubagentDraft(item({}))
  assert.equal(inherit.mcps.mode, 'inherit')
  assert.equal('mcps' in subagentDraftPayload(inherit), false, '省略即继承父代理的全部服务')

  const selected = createSubagentDraft({ ...item({}), mcp_mode: 'selected', mcp_services: ['docs', 'anywhere-browser'] })
  assert.equal(selected.mcps.mode, 'select')
  assert.deepEqual(subagentDraftPayload(selected).mcps, ['docs', 'anywhere-browser'])

  // 显式空数组必须保留：它表示「一个服务都不继承」，不能塌缩回继承。
  const none = createSubagentDraft({ ...item({}), mcp_mode: 'selected', mcp_services: [] })
  assert.equal(none.mcps.mode, 'select')
  assert.deepEqual(subagentDraftPayload(none).mcps, [])
  assert.equal(subagentDraftError(none), '')

  // 非法模式被拦截，不会生成畸形载荷。
  const broken = createSubagentDraft(item({}))
  Object.assign(broken, { name: 'reader', description: '阅读', systemPrompt: '阅读并汇报' })
  ;(broken.mcps as { mode: string }).mode = 'everything'
  assert.match(subagentDraftError(broken), /MCP 服务请选择继承或指定服务/)
})
