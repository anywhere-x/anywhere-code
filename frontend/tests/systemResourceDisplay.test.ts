import assert from 'node:assert/strict';
import test from 'node:test';
import { computed } from 'vue';
import { setLocale } from '../src/composables/useLocale';
import { deviceDisplayName, deviceDisplayDescription } from '../src/utils/deviceDisplay';
import { engineDisplayName } from '../src/utils/engineDisplay';
import { groupDiscoveredResources, resourceDiscoverySource, resourceDiscoveryTitle, resourceSourcePath } from '../src/utils/resourceDisplay';
import { devicesState, listBindingDevices, listPickerDevices } from '../src/caches/devices';

test('resource discovery uses complete paths and canonical source metadata, never names', () => {
  const item = (path: string) => ({ source: 'discovered' as const, state_key: 'discovered:unknown/reader', discovered_from: null, source_path: path });
  for (const path of ['/Users/test/.agents/skills/reader', 'C:\\Users\\test\\.agents\\rules\\one.md', '~/.agents/agents/one.md']) {
    assert.equal(resourceDiscoverySource(item(path)), 'agents');
  }
  for (const path of ['/tmp/.agents-backup/skills/reader', '/tmp/.agent-backup/reader', '/tmp/.agents.json', '/tmp/my.agents/reader']) {
    assert.equal(resourceDiscoverySource({ ...item(path), discovered_from: 'Agents convention' }), 'other');
  }
  assert.equal(resourceDiscoverySource({ ...item('/tmp/unknown/reader'), state_key: 'discovered:unknown/.agents' }), 'other');
  assert.equal(resourceDiscoverySource({ source: 'discovered', state_key: 'discovered:agents/reader', discovered_from: 'Agents convention' }), 'agents');
  for (const [path, source] of [['~/.cursor/rules/one.mdc', 'cursor'], ['~/.codex/skills/one', 'codex'], ['~/.claude/agents/one.md', 'claude'], ['~/.claude.json', 'claude']]) {
    assert.equal(resourceDiscoverySource(item(path!)), source);
  }
  assert.equal(resourceDiscoverySource({ source: 'discovered', state_key: 'discovered:codex/reader', discovered_from: 'Codex' }), 'codex');
});

test('four discovery titles react to locale and preserve formal provider names', () => {
  const common = { source: 'discovered' as const, state_key: 'discovered:agents/reader', discovered_from: 'Agents convention' };
  const title = computed(() => resourceDiscoveryTitle(common, 'skills'));
  try {
    setLocale('zh-CN');
    assert.equal(title.value, '通用技能发现');
    for (const [kind, expected] of [['skills', '通用技能发现'], ['rules', '通用规则发现'], ['tools', '通用工具发现'], ['subagents', '通用子智能体发现']] as const) assert.equal(resourceDiscoveryTitle(common, kind), expected);
    assert.equal(resourceDiscoveryTitle({ ...common, state_key: 'discovered:cursor/reader' }, 'skills'), 'Cursor 技能发现');
    assert.equal(resourceDiscoveryTitle({ ...common, state_key: 'discovered:codex/reader' }, 'rules'), 'Codex 规则发现');
    assert.equal(resourceDiscoveryTitle({ ...common, state_key: 'discovered:claude/reader' }, 'tools'), 'Claude Code 工具发现');
    assert.equal(resourceDiscoveryTitle({ ...common, state_key: 'discovered:windsurf/reader', discovered_from: 'Windsurf' }, 'skills'), 'Windsurf 技能发现');
    setLocale('en');
    assert.equal(title.value, 'Common skill discovery');
    assert.equal(resourceDiscoveryTitle({ ...common, state_key: 'discovered:claude/reader' }, 'subagents'), 'Claude Code subagent discovery');
  } finally { setLocale('zh-CN'); }
});

test('discovery groups merge per-file origins while retaining identities, enable state and real hover paths', () => {
  const rows = [
    { source: 'local' as const, state_key: 'product/one', discovered_from: null, enabled: true },
    { source: 'builtin' as const, state_key: 'builtin/one', discovered_from: null, enabled: true },
    { source: 'discovered' as const, state_key: 'discovered:~/.agents/rules/a.md', discovered_from: '~/.agents/rules/a.md', enabled: false },
    { source: 'discovered' as const, state_key: 'discovered:~/.agents/rules/b.md', discovered_from: '~/.agents/rules/b.md', enabled: true },
    { source: 'discovered' as const, state_key: 'discovered:cursor/one', discovered_from: 'Cursor', enabled: false },
  ];
  const before = JSON.stringify(rows);
  const groups = groupDiscoveredResources(rows, 'rules');
  assert.deepEqual(groups.map(group => [group.key, group.items.length]), [['agents', 2], ['cursor', 1]]);
  assert.equal(groups[0]!.items[0], rows[2]);
  assert.equal(groups[0]!.items[0]!.enabled, false);
  assert.equal(resourceSourcePath(rows[2]!), '~/.agents/rules/a.md');
  assert.equal(resourceSourcePath(rows[4]!), '', 'no fabricated file path for source-only DTOs');
  assert.equal(JSON.stringify(rows), before);
});

const builtin = { device_id: 'local', name: 'Local device', managed_by: 'builtin' as const, description: 'Built-in local file and execution environment' };

test('system device names and descriptions react to locale without mutating producer facts', () => {
  const name = computed(() => deviceDisplayName(builtin));
  const description = computed(() => deviceDisplayDescription(builtin));
  const before = JSON.stringify(builtin);
  try {
    setLocale('zh-CN');
    assert.equal(name.value, '本地设备');
    assert.equal(description.value, '内置本地文件与执行环境');
    setLocale('en');
    assert.equal(name.value, 'Local device');
    assert.equal(description.value, 'Built-in local file and execution environment');
    assert.equal(JSON.stringify(builtin), before);
  } finally { setLocale('zh-CN'); }
});

test('default labels require builtin identity; user names and descriptions are never translated', () => {
  try {
    setLocale('zh-CN');
    assert.equal(deviceDisplayName({ device_id: 'remote', name: 'Local device' }), 'Local device');
    assert.equal(deviceDisplayName({ device_id: 'remote', managed_by: 'deployment', name: 'Local device' }), 'Local device');
    assert.equal(deviceDisplayName({ device_id: 'local', name: 'Local Device' }), 'Local Device');
    assert.equal(deviceDisplayName({ ...builtin, name: 'My workstation' }), 'My workstation');
    assert.equal(deviceDisplayDescription({ ...builtin, description: 'My execution environment' }), 'My execution environment');
    assert.equal(deviceDisplayName({ id: 'local', name: 'Local device' }), '本地设备');
    assert.equal(deviceDisplayName({ device_id: 'unknown' }), 'unknown');
    assert.equal(deviceDisplayName(undefined, '设备未知'), '设备未知');
  } finally { setLocale('zh-CN'); }
});

test('device picker and emitted bindings retain raw names when the display language changes', () => {
  const original = devicesState.deviceCatalog.value;
  try {
    devicesState.deviceCatalog.value = [{ ...builtin, type: 'local' }, { device_id: 'remote', name: 'My server', type: 'http' }];
    const expected = [{ device_id: 'local', name: 'Local device', type: 'local' }, { device_id: 'remote', name: 'My server', type: 'http' }];
    for (const locale of ['zh-CN', 'en', 'zh-CN'] as const) {
      setLocale(locale);
      assert.equal(deviceDisplayName(listPickerDevices()[0]), locale === 'en' ? 'Local device' : '本地设备');
      assert.equal(listPickerDevices()[0].name, 'Local device');
      assert.deepEqual(listBindingDevices(), expected);
    }
  } finally { devicesState.deviceCatalog.value = original; setLocale('zh-CN'); }
});

test('builtin engine default labels switch live; manually named local and remote engines retain their names', () => {
  const connection = { kind: 'builtin_local', name: 'Local Engine' };
  const label = computed(() => engineDisplayName(connection));
  try {
    setLocale('en');
    assert.equal(label.value, 'This computer');
    assert.equal(engineDisplayName({ kind: 'builtin_local', name: '本地引擎' }), 'This computer');
    assert.equal(engineDisplayName({ kind: 'manual_remote', name: '本地引擎' }), '本地引擎');
    assert.equal(engineDisplayName({ kind: 'builtin_local', name: 'My local engine' }), 'My local engine');
    setLocale('zh-CN');
    assert.equal(label.value, '此电脑');
    assert.equal(engineDisplayName({ kind: 'builtin_local', name: 'Local engine' }), '此电脑');
    assert.equal(engineDisplayName({ kind: 'manual_remote', name: 'Local Engine' }), 'Local Engine');
    assert.equal(engineDisplayName(null, 'choose'), 'choose');
    assert.equal(connection.name, 'Local Engine');
  } finally { setLocale('zh-CN'); }
});

test('picker preserves builtin provenance from both catalog and managed-device sources', () => {
  const originalCatalog = devicesState.deviceCatalog.value;
  const originalManaged = devicesState.managedDevices.value;
  const device = { ...builtin, device_id: 'intrinsic-runtime', type: 'local' as const,
    id: 'builtin:runtime', enabled: true, headers_configured: false, sandbox_enabled: true, created_at: '', updated_at: '' };
  try {
    setLocale('zh-CN');
    for (const source of ['catalog', 'managed']) {
      devicesState.deviceCatalog.value = source === 'catalog' ? [device] : [];
      devicesState.managedDevices.value = source === 'managed' ? [device] : [];
      const option = listPickerDevices()[0];
      assert.equal(option.managed_by, 'builtin');
      assert.equal(option.name, 'Local device');
      assert.equal(deviceDisplayName(option), '本地设备');
      assert.ok(listBindingDevices().every(binding => !('managed_by' in binding)));
    }
  } finally {
    devicesState.deviceCatalog.value = originalCatalog;
    devicesState.managedDevices.value = originalManaged;
    setLocale('zh-CN');
  }
});
