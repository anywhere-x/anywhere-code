import assert from 'node:assert/strict'
import test from 'node:test'
import { blankModelDefinition, copyModelDefinition } from '../src/utils/modelEditor'
import { clampThinkingToOptions } from '../src/utils/modelConfig'
test('model definition roundtrip keeps editable requests, headers and tier identities', () => {
  const definition=blankModelDefinition()
  definition.extra_headers={'x-codex-beta-features':'remote_compaction_v2'}
  definition.response_header_forwarding={'x-codex-turn-state':'x-codex-turn-state'}
  definition.thinking.levels=[{name:'deep',extra_body:{reasoning:{effort:'high'}}}]
  assert.deepEqual(copyModelDefinition(definition),definition)
  const copy=copyModelDefinition(definition)
  copy.extra_headers={}
  assert.deepEqual(definition.extra_headers,{'x-codex-beta-features':'remote_compaction_v2'})
})
test('a declared tier is kept; a tier the model does not have resolves to no tier, never to another one',()=>{
  const options=[{value:'low',label:'低'},{value:'high',label:'高'}]
  assert.equal(clampThinkingToOptions(options,'high'),'high')
  assert.equal(clampThinkingToOptions(options,''),'')
  // "removed" is not this model's tier. It becomes no tier, not the first — the lowest — one.
  assert.equal(clampThinkingToOptions(options,'removed'),'')
  // A model that declares no tier leaves nothing to choose; "off" is not invented for it.
  assert.equal(clampThinkingToOptions([],'off'),'')
  assert.equal(clampThinkingToOptions([],'high'),'')
})

test('thinking names are translated for display while unknown names keep their identity', async () => {
 const { thinkingNameLabel }=await import('../src/utils/modelConfig')
 const { setLocale }=await import('../src/composables/useLocale')
 try {
  setLocale('zh-CN')
  assert.equal(thinkingNameLabel('high'),'高')
  assert.equal(thinkingNameLabel('none'),'不思考')
  assert.equal(thinkingNameLabel('custom-high'),'custom-high')
  setLocale('en')
  assert.equal(thinkingNameLabel('high'),'High')
  assert.equal(thinkingNameLabel('none'),'Off')
  assert.equal(thinkingNameLabel('自定义'),'自定义')
 } finally { setLocale('zh-CN') }
})
