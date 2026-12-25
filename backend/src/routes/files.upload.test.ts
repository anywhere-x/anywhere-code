/**POST /api/files/upload multer over-limit mapping unit test: LIMIT_FILE_SIZE → 413 + JSON. */

import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { createFilesRouter } from './files'

function makeApp(uploadLimitBytes: number): express.Express {
  const app = express()
  app.use('/api/files', createFilesRouter(uploadLimitBytes))
  return app
}

describe('POST /api/files/upload over limit', () => {
  it('LIMIT_FILE_SIZE → 413 + JSON error body (error/code/retryable)', async () => {
    const res = await request(makeApp(16))
      .post('/api/files/upload')
      .attach('file', Buffer.alloc(64, 'x'), 'big.bin')

    expect(res.status).toBe(413)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    expect(res.body.error).toContain('upload size limit')
    expect(res.body.code).toBe('FILE_TOO_LARGE')
    expect(res.body.retryable).toBe(false)
  })

  it('requests under the limit are unaffected (a missing file field still hits the handler 400 branch)', async () => {
    const res = await request(makeApp(1024)).post('/api/files/upload').field('x', 'y')

        // multer parses fine (no file, no text overflow), so the handler runs: the file field is missing
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('MISSING_FIELD')
  })
})
