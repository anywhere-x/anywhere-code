import { assertWindowsPrivate } from "../../../desktop/test/windows-permission-fixture";
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { upgradeProductSchema, schemaDigest } from './migrations'
import { getDb, closeDb, resetDbForTesting } from './index'
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from './schema'

const CURRENT = CURRENT_SCHEMA_VERSION

let root: string
let dbPath: string

beforeEach(() => {
  resetDbForTesting()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-db-'))
  dbPath = path.join(root, 'product.db')
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDb()
  resetDbForTesting()
  fs.rmSync(root, { recursive: true, force: true })
})

function schema(db: Database.Database) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all()
}

function initializeExistingDb() {
  const existing = new Database(dbPath)
  existing.exec(SCHEMA_SQL)
  existing.close()
}

describe('getDb without a path', () => {
  it('fails loudly before startup has opened the database, and never creates one under the working directory', () => {
    const cwdDatabase = path.join(process.cwd(), 'data', 'product.db')
    expect(fs.existsSync(cwdDatabase)).toBe(false)
    expect(() => getDb()).toThrow(/database not initialised/)
    // The rejected call published nothing and wrote nothing: no database anywhere, least of all under cwd.
    expect(fs.existsSync(cwdDatabase)).toBe(false)
    expect(fs.existsSync(path.join(process.cwd(), 'data'))).toBe(false)
  })

  it('answers with the connection startup published, without reopening it', () => {
    const opened = getDb(dbPath)
    expect(getDb()).toBe(opened)
  })
})

describe('getDb baseline initialization', () => {
  it(`initializes an empty database at the current version and publishes one connection`, () => {
    expect(CURRENT).toBe(1)
    const db = getDb(dbPath)
    expect(db.pragma('user_version', { simple: true })).toBe(CURRENT)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sessions'").get()).toEqual({ name: 'sessions' })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='schema_migrations'").get()).toBeUndefined()
    expect(getDb()).toBe(db)
  })

  it('reopens the current version without changing persisted rows or schema', () => {
    const db = getDb(dbPath)
    db.prepare("INSERT INTO sessions(id,agent_id,title,model_id,created_at,updated_at) VALUES('s','a','Keep title','model','created','updated')").run()
    const rows = db.prepare('SELECT * FROM sessions').all()
    const revisions = db.prepare('SELECT * FROM session_catalog_revisions').all()
    const before = schema(db)
    closeDb()
    const reopened = getDb(dbPath)
    expect(reopened.prepare('SELECT * FROM sessions').all()).toEqual(rows)
    expect(reopened.prepare('SELECT * FROM session_catalog_revisions').all()).toEqual(revisions)
    expect(schema(reopened)).toEqual(before)
    expect(reopened.pragma('user_version', { simple: true })).toBe(CURRENT)
  })

  // A database carrying tables but no recognised schema: no version at all, an unknown one, or the current
  // version number stamped onto tables that are not the product baseline.
  it.each([0, CURRENT, 4, 99])('rejects a nonempty database at version %i without DDL or data changes and allows retry', (version) => {
    const old = new Database(dbPath)
    old.exec("CREATE TABLE legacy(id TEXT PRIMARY KEY, payload TEXT); INSERT INTO legacy VALUES('keep','original')")
    old.pragma(`user_version = ${version}`)
    const before = schema(old)
    old.close()

    const close = vi.spyOn(Database.prototype, 'close')
    const exec = vi.spyOn(Database.prototype, 'exec')
    expect(() => getDb(dbPath)).toThrow(/unsupported|version|baseline|legacy|不支持|版本/i)
    expect(close).toHaveBeenCalledTimes(1)
    expect(close.mock.contexts[0]).toMatchObject({ open: false })
    expect(exec).not.toHaveBeenCalled()
    close.mockRestore()
    exec.mockRestore()
    const verify = new Database(dbPath)
    try {
      expect(schema(verify)).toEqual(before)
      expect(verify.prepare('SELECT * FROM legacy').all()).toEqual([{ id: 'keep', payload: 'original' }])
      expect(verify.pragma('user_version', { simple: true })).toBe(version)
      // A failed initialization must release its connection and any transaction locks.
      expect(() => verify.exec('BEGIN EXCLUSIVE; ROLLBACK')).not.toThrow()
    } finally {
      verify.close()
    }
    const fresh = getDb(path.join(root, 'fresh.db'))
    expect(fresh.pragma('user_version', { simple: true })).toBe(CURRENT)
    expect(fresh.prepare("SELECT name FROM sqlite_master WHERE name='legacy'").get()).toBeUndefined()
  })

  it('rejects a version stamp without the schema that should carry it, even when there are no user tables', () => {
    const old = new Database(dbPath)
    old.pragma(`user_version = ${CURRENT}`)
    old.close()
    expect(() => getDb(dbPath)).toThrow(/unsupported|version|baseline|legacy|不支持|版本/i)
    const verify = new Database(dbPath)
    try {
      expect(schema(verify)).toEqual([])
      expect(verify.pragma('user_version', { simple: true })).toBe(CURRENT)
    } finally {
      verify.close()
    }
  })

  it('rolls back baseline DDL on failure and does not publish a failed singleton', () => {
    const exec = Database.prototype.exec
    const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      const result = exec.call(this, sql)
      if (sql === SCHEMA_SQL) throw new Error('Injected baseline failure')
      return result
    })
    expect(() => getDb(dbPath)).toThrow('Injected baseline failure')
    spy.mockRestore()
    const verify = new Database(dbPath)
    try {
      expect(schema(verify)).toEqual([])
      expect(verify.pragma('user_version', { simple: true })).toBe(0)
      expect(() => verify.exec('BEGIN EXCLUSIVE; ROLLBACK')).not.toThrow()
    } finally {
      verify.close()
    }
    expect(getDb(dbPath).pragma('user_version', { simple: true })).toBe(CURRENT)
  })
})

describe('getDb permission hardening', () => {
  const fileMode = (file: string) => fs.statSync(file).mode & 0o777

  it('creates a data root with no group or other permission bits', () => {
    const dir = path.join(root, 'data-root')
    getDb(path.join(dir, 'product.db'))
    closeDb()
    if (process.platform === 'win32') assertWindowsPrivate([dir, path.join(dir, 'product.db')])
    else expect(fileMode(dir) & 0o077).toBe(0)
  })

  it('tightens existing baseline databases, WAL and SHM to 0600 and the data root to 0700', () => {
    initializeExistingDb()
    fs.chmodSync(dbPath, 0o644)
    fs.chmodSync(root, 0o755)
    const db = getDb(dbPath)
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('permission-check','yes','now')").run()
    if (process.platform === 'win32') {
      assertWindowsPrivate([root, dbPath])
      assertWindowsPrivate([dbPath + '-wal', dbPath + '-shm'], false)
    } else {
      for (const suffix of ['', '-wal', '-shm']) expect(fileMode(dbPath + suffix)).toBe(0o600)
      expect(fileMode(root)).toBe(0o700)
    }
  })

  it('tightens matching backups without touching unrelated files or subdirectories', () => {
    const bak = dbPath + '.bak-20260801'
    const walBak = dbPath + '-wal.bak-20260801'
    const unrelated = path.join(root, 'skills.json')
    const directory = dbPath + '-backups'
    fs.writeFileSync(bak, 'backup')
    fs.writeFileSync(walBak, 'wal backup')
    fs.writeFileSync(unrelated, '{}')
    fs.mkdirSync(directory)
    for (const file of [bak, walBak, unrelated, directory]) fs.chmodSync(file, 0o644)
    getDb(dbPath)
    closeDb()
    if (process.platform === 'win32') {
      assertWindowsPrivate([bak, walBak])
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('{}')
      expect(fs.readdirSync(directory)).toEqual([])
    } else {
      expect(fileMode(bak)).toBe(0o600)
      expect(fileMode(walBak)).toBe(0o600)
      expect(fileMode(unrelated)).toBe(0o644)
      expect(fileMode(directory)).toBe(0o644)
    }
  })

  it('applies native storage privacy through the normal database entry', () => {
    initializeExistingDb()
    getDb(dbPath)
    closeDb()
    if (process.platform === 'win32') assertWindowsPrivate([root, dbPath])
    else expect(fileMode(dbPath)).toBe(0o600)
  })
})


describe('offline product schema steps', () => {
  it('backs up before the first write, rolls back on a failed step, and preserves the old version', () => {
    const db = new Database(dbPath)
    try {
      db.exec("CREATE TABLE fixture(v INTEGER); INSERT INTO fixture VALUES(7); PRAGMA user_version=1")
      const source = schemaDigest(db)
      const run = (sql: string, digest = source) => db.transaction(() =>
        upgradeProductSchema(db, 1, 2, [{ from: 1, digest, sql }]),
      ).immediate()
      expect(() => run('UPDATE fixture SET v=8', 'unknown')).toThrow(/schema/i)
      expect(fs.readdirSync(root)).toEqual(['product.db'])
      expect(() => run('UPDATE fixture SET v=8; INVALID STATEMENT')).toThrow()
      expect(db.pragma('user_version', { simple: true })).toBe(1)
      expect(db.prepare('SELECT v FROM fixture').pluck().get()).toBe(7)
      run('UPDATE fixture SET v=8')
      expect(db.pragma('user_version', { simple: true })).toBe(2)
      expect(db.prepare('SELECT v FROM fixture').pluck().get()).toBe(8)
      const backups = fs.readdirSync(root).filter(file => file.startsWith('product.db.v1-backup-'))
      expect(backups).toHaveLength(2)
      for (const file of backups) {
        const before = new Database(path.join(root, file), { readonly: true })
        try {
          expect(before.pragma('user_version', { simple: true })).toBe(1)
          expect(before.prepare('SELECT v FROM fixture').pluck().get()).toBe(7)
        } finally { before.close() }
      }
    } finally { db.close() }
  })
})
