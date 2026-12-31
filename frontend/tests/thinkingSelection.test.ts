import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope,nextTick } from 'vue'
import { useModelSelection } from '../src/composables/useModelSelection'
import { modelsCache,availableModelsCache } from '../src/caches/resources'
test('saved thinking choices follow model identity and preserve removed historical tiers',async()=>{
 const old=modelsCache.items.value,oldAvailable=availableModelsCache.items.value,scope=effectScope()
 const items=[{id:'a',model:'same',created_at:''},{id:'b',model:'same',created_at:''}]
 modelsCache.set(items)
 availableModelsCache.set(items.map((m,index)=>({...m,input_types:['text/plain'],capabilities:{tool_calling:true,structured_output:false,reasoning:true},thinking_options:index?[{value:'low',label:'低'}]:[{value:'深',label:'深'},{value:'最高',label:'最高'}]})))
 try{
  await scope.run(async()=>{
   const selection=useModelSelection({store:{currentSession:null}as never})
   selection.restoreRuntimeModel({id:'a',name:'same',provider:'openai-responses',thinking_level:'最高'})
   assert.equal(selection.thinkingMode.value,'最高')
   selection.resetForSessionSwitch()
   selection.restoreRuntimeModel({id:'b',name:'same',provider:'openai-responses',thinking_level:'removed'})
   assert.equal(selection.thinkingMode.value,'')
   assert.equal(selection.thinkingGhost.value,'removed')
   selection.handleThinkingChange('low');await nextTick()
   assert.equal(selection.thinkingMode.value,'low')
  })
 }finally{scope.stop();modelsCache.set(old);availableModelsCache.set(oldAvailable)}
})

test('首页选择模型时保留可用档位，否则立即选中第一档，单档也可发送', async () => {
  const previous = availableModelsCache.items.value
  const scope = effectScope()
  const model = (id: string, ...tiers: string[]) => ({
    id, model: id, created_at: '', input_types: ['text/plain'],
    capabilities: { tool_calling: true, structured_output: false, reasoning: true },
    thinking_options: tiers.map(value => ({ value, label: value })),
  })
  try {
    availableModelsCache.set([])
    const selection = scope.run(() => useModelSelection({
      store: {} as never, defaults: { modelId: 'a', thinking: '最高' },
    }))!
    availableModelsCache.set([model('a', '深', '最高'), model('b', 'low', '最高'), model('c', 'only'), model('d')])
    await nextTick()
    assert.equal(selection.thinkingMode.value, '最高')
    selection.handleModelSwitch('b')
    assert.equal(selection.thinkingMode.value, '最高')
    selection.handleModelSwitch('c')
    assert.equal(selection.thinkingMode.value, 'only')
    selection.handleModelSwitch('d')
    assert.equal(selection.thinkingMode.value, '')
    selection.handleModelSwitch('a')
    assert.equal(selection.thinkingMode.value, '深')
  } finally {
    scope.stop()
    availableModelsCache.set(previous)
  }
})
