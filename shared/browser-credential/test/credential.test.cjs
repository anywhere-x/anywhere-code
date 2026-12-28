'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { BROWSER_CREDENTIAL_PREFIX, encodeBrowserCredential, browserCredentialPrincipal } = require('../index.cjs');

const binding = Object.freeze({
  owner_user_id: 'owner-A', connection_id: 'connection-A', product_id: 'product',
  product_session_id: 'product-session-A', engine_session_id: 'engine-session',
});

// The whole point of the credential: its text is a pure function of (account, binding). Nothing that
// changes between launches enters it, so a Run that resumes after a restart still presents a value
// the bridge accepts.
test('the same account and binding always encode to the same text', () => {
  const first = encodeBrowserCredential('owner-A', binding);
  assert.equal(encodeBrowserCredential('owner-A', { ...binding }), first);
  assert.equal(encodeBrowserCredential('owner-A'), encodeBrowserCredential('owner-A'));
  assert.ok(first.startsWith(`Bearer ${BROWSER_CREDENTIAL_PREFIX}`));
});

test('decoding returns the account and an immutable binding, or the account alone without a binding', () => {
  const scoped = browserCredentialPrincipal(encodeBrowserCredential('owner-A', binding));
  assert.deepEqual(scoped, { userId: 'owner-A', binding });
  assert.ok(Object.isFrozen(scoped) && Object.isFrozen(scoped.binding));
  assert.deepEqual(browserCredentialPrincipal(encodeBrowserCredential('owner-A')), { userId: 'owner-A' });
});

test('a different account or any different binding field yields a different credential', () => {
  const base = encodeBrowserCredential('owner-A', binding);
  assert.notEqual(encodeBrowserCredential('owner-B', { ...binding, owner_user_id: 'owner-B' }), base);
  for (const key of Object.keys(binding)) {
    const changed = { ...binding, [key]: `${binding[key]}-other` };
    if (key === 'owner_user_id') continue; // a foreign owner is refused at encode time, covered below
    assert.notEqual(encodeBrowserCredential('owner-A', changed), base, key);
  }
});

test('encoding refuses a missing account and a binding that is not the account\'s own complete tuple', () => {
  assert.throws(() => encodeBrowserCredential('', binding), /account/);
  assert.throws(() => encodeBrowserCredential('owner-A', { ...binding, owner_user_id: 'owner-B' }), /binding/);
  for (const invalid of [undefined, null, {}, [], { ...binding, extra: true }, { ...binding, product_session_id: '' },
    { ...binding, engine_session_id: 'invalid/id' }, { ...binding, connection_id: 'line\nbreak' }].filter(value => value !== undefined)) {
    assert.throws(() => encodeBrowserCredential('owner-A', invalid), /binding/);
  }
});

test('decoding refuses everything that is not exactly one issued credential', () => {
  const good = encodeBrowserCredential('owner-A', binding);
  const body = good.slice(`Bearer ${BROWSER_CREDENTIAL_PREFIX}`.length);
  const reencode = fields => `Bearer ${BROWSER_CREDENTIAL_PREFIX}${Buffer.from(JSON.stringify(fields)).toString('base64url')}`;
  const audience = 'anywhere-browser-service';
  for (const bad of [
    undefined, null, '', 'Bearer ', good.slice(7), `Bearer x.${body}`, `${good}.`, `${good}x`, `Basic ${body}`,
    reencode(['other-audience', 'owner-A', []]), reencode([audience, '', []]), reencode([audience, 7, []]),
    reencode([audience, 'owner-A']), reencode([audience, 'owner-A', [], 'extra']),
    reencode([audience, 'owner-A', 'not-a-list']), reencode([audience, 'owner-A', ['only-one']]),
    reencode([audience, 'owner-A', ['owner-B', 'c', 'p', 'ps', 'es']]),
    reencode([audience, 'owner-A', ['owner-A', 'c', 'p', 'ps', 'bad/id']]),
  ]) assert.throws(() => browserCredentialPrincipal(bad), /无效浏览器账号凭据/, String(bad));
  assert.throws(() => browserCredentialPrincipal(`Bearer ${BROWSER_CREDENTIAL_PREFIX}!!!not-base64!!!`), /无效浏览器账号凭据/);
});
