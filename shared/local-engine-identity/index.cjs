'use strict';
const { secureWindowsStorage } = require('./windows-private.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');

const IDENTITY_FILE = 'local-identity.json';
class LocalEngineIdentityError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function unavailable() {
  throw new LocalEngineIdentityError('ENGINE_LOCAL_IDENTITY_UNAVAILABLE', 'Local engine identity is invalid or unavailable; explicit offline recovery is required', 503);
}
function unresolved() {
  throw new LocalEngineIdentityError('ENGINE_LOCAL_IDENTITY_UNRESOLVED', 'Missing local engine identity requires offline profile confirmation', 409);
}

/** One atomic host-owned record: sealing and transport keys can never be published separately. */
function ensureLocalEngineIdentity(dataRoot, options) {
  const directory = path.join(dataRoot, 'engine');
  const target = path.join(directory, IDENTITY_FILE);
  function read() {
    const directoryStat = fs.lstatSync(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return unavailable();
    const observed = fs.lstatSync(target, { bigint: true });
    if (!observed.isFile() || observed.isSymbolicLink()) return unavailable();
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const held=fs.fstatSync(fd,{bigint:true}),current=fs.lstatSync(target,{bigint:true});
      if (!held.isFile() || !current.isFile() || current.isSymbolicLink()
        || held.dev !== observed.dev || held.ino !== observed.ino
        || held.dev !== current.dev || held.ino !== current.ino) return unavailable();
      if (process.platform === 'win32') secureWindowsStorage(directory, target);
      const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!value || Object.keys(value).sort().join(',') !== 'format_version,master_key,transport_private_key_pem'
        || value.format_version !== 1 || typeof value.transport_private_key_pem !== 'string'
        || !value.master_key || Object.keys(value.master_key).sort().join(',') !== 'key,kid'
        || value.master_key.kid !== 'product' || typeof value.master_key.key !== 'string'
        || !/^[A-Za-z0-9+/]{43}=$/.test(value.master_key.key)
        || Buffer.from(value.master_key.key, 'base64').length !== 32) return unavailable();
      const transport = createPrivateKey(value.transport_private_key_pem);
      if (transport.asymmetricKeyType !== 'rsa' || (transport.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return unavailable();
      if (process.platform !== 'win32') { fs.chmodSync(directory, 0o700); fs.fchmodSync(fd, 0o600); }
      return Object.freeze({ ...value, master_key: Object.freeze(value.master_key) });
    } finally { fs.closeSync(fd); }
  }
  try { return read(); }
  catch (error) { if (error.code !== 'ENOENT') return unavailable(); }
  if (!options.initializeNewProfile || options.hasHistoricalData) return unresolved();
  let temporary;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return unavailable();
    // Refuse all other layouts and historical data. Only competing unpublished current records are allowed.
    if (fs.readdirSync(directory).some(name => !/^\.local-identity-[0-9a-f-]+\.tmp$/.test(name))) {
      // Another host may have published between the first read and this directory check.
      try { return read(); } catch (error) { if (error.code !== 'ENOENT') return unavailable(); }
      return unresolved();
    }
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const identity = { format_version: 1, transport_private_key_pem: privateKey, master_key: { kid: 'product', key: randomBytes(32).toString('base64') } };
    temporary = path.join(directory, `.local-identity-${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      if (process.platform === 'win32') secureWindowsStorage(directory, temporary);
      fs.writeFileSync(fd, JSON.stringify(identity));
      fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
    // link is an exclusive atomic publication: concurrent hosts converge on the winner without overwriting it.
    try { fs.linkSync(temporary, target); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (process.platform !== 'win32') {
      const directoryFd = fs.openSync(directory, fs.constants.O_RDONLY);
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    }
    return read();
  } catch (error) {
    if (error instanceof LocalEngineIdentityError) throw error;
    return unavailable();
  } finally {
    if (temporary) { try { fs.unlinkSync(temporary); } catch { /* Only remove our own unpublished temporary name. */ } }
  }
}
module.exports = { IDENTITY_FILE, LocalEngineIdentityError, ensureLocalEngineIdentity, secureWindowsStorage };
