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
