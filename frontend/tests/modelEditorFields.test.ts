import assert from 'node:assert/strict'
import test from 'node:test'
import { blankModelDefinition, addThinkingLevel, removeThinkingLevel, renameConfigEntry, setConfigEntry, removeConfigEntry, changeHeaderSecrecy, modelWireJson, parseModelWireJson, addOffThinkingConfiguration, thinkingConfigOrder, moveThinkingConfiguration } from '../src/utils/modelEditor'
test('manual model drafts expose an editable default output limit of 8192', () => {
 const definition=blankModelDefinition()
 assert.deepEqual(definition.parameters,{max_tokens:8192})
 assert.deepEqual(definition.extra_headers,{'User-Agent':'anywhere-code/0.1.0'})
 const wire=parseModelWireJson(modelWireJson(definition))
 wire.parameters!.max_tokens=16384
 assert.equal(parseModelWireJson(modelWireJson(wire)).parameters!.max_tokens,16384)
 assert.equal(blankModelDefinition().parameters.max_tokens,8192)
})
test('thinking levels can be added and removed without changing another level configuration',()=>{
 let definition=blankModelDefinition()
 definition=addThinkingLevel(definition)
 definition.thinking.levels[0].extra_body={reasoning:{effort:'high'}}
 definition=addThinkingLevel(definition)
 definition.thinking.levels[1].extra_headers={'X-Level':'second'}
 const first=structuredClone(definition.thinking.levels[0])
 definition=removeThinkingLevel(definition,1)
 assert.deepEqual(definition.thinking.levels,[first])
 assert.equal(addThinkingLevel(definition).thinking.levels[1].name,'level_2')
})
test('typed field operations preserve nested values and reject overwriting another key',()=>{
 const value={reasoning:{effort:'high'},enabled:true,count:3,values:['a']}
 assert.deepEqual(renameConfigEntry(value,'count','budget'),{reasoning:{effort:'high'},enabled:true,budget:3,values:['a']})
 assert.throws(()=>renameConfigEntry(value,'count','enabled'))
 assert.deepEqual(setConfigEntry(value,'enabled',false).enabled,false)
 assert.deepEqual(removeConfigEntry(['a','b'],0),['b'])
 assert.throws(()=>setConfigEntry({},'__proto__',{}))
})

test('a hidden header secret is never converted to a literal public masking string',()=>{
 assert.deepEqual(changeHeaderSecrecy('typed-value',true),{secret:'typed-value'})
 assert.equal(changeHeaderSecrecy({secret:'******'},false),'')
 assert.equal(changeHeaderSecrecy({secret:'typed-value'},false),'typed-value')
})

test('JSON editing preserves wire values and secret masks without copying model identity',()=>{
 const level={name:'high',parameters:{presence_penalty:-0.5},extra_body:{reasoning:{effort:'high'}},extra_headers:{'X-Private':{secret:'******'}},response_header_forwarding:{'X-State':'X-State'}}
 const {name: _name,...wire}=level
 assert.deepEqual(parseModelWireJson(modelWireJson(level)),wire)
 assert.deepEqual(parseModelWireJson('{}'),{})
 for(const text of ['null','[]','{"extra_body":[]}','{"unexpected":{}}','{"name":"other"}','{"extra_headers":{"X-Private":"******"}}']) assert.throws(()=>parseModelWireJson(text))
 assert.throws(()=>parseModelWireJson('{"name_en":"High"}'))
})

test('independent off appends once and sorting preserves identities, wires and persisted position', () => {
 let definition=blankModelDefinition()
 definition.thinking={supports_off:false,off:{extra_body:{reasoning:{effort:'none'}}},levels:[{name:'low',extra_body:{reasoning:{effort:'low'}}},{name:'high',parameters:{max_tokens:4096}}]}
 definition=addOffThinkingConfiguration(definition)
 assert.deepEqual(thinkingConfigOrder(definition),[0,1,'off'])
 assert.deepEqual(addOffThinkingConfiguration(definition),definition,'adding off twice never creates another configuration')
 const moved=moveThinkingConfiguration(definition,2,1)
 assert.deepEqual(thinkingConfigOrder(moved.definition),[0,'off',1])
 assert.deepEqual(moved.definition.thinking.off,definition.thinking.off)
 const reordered=moveThinkingConfiguration(moved.definition,2,0)
 assert.deepEqual(reordered.definition.thinking.levels.map(level=>level.name),['high','low'])
 assert.deepEqual(reordered.levelIndices,[1,0])
 assert.equal(reordered.definition.thinking.off_position,2)
 const restored=JSON.parse(JSON.stringify(reordered.definition))
 assert.deepEqual(thinkingConfigOrder(restored),[0,1,'off'])
 assert.deepEqual(restored.thinking.levels[0].parameters,{max_tokens:4096})
 const removed=removeThinkingLevel(restored,0)
 assert.equal(removed.thinking.off_position,1)
 assert.deepEqual(thinkingConfigOrder(removed),[0,'off'])
 delete removed.thinking.off_position
 assert.deepEqual(thinkingConfigOrder(removed),['off',0],'legacy definitions keep off first')
})
