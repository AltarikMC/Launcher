import { app, safeStorage } from 'electron'
import { randomUUID } from 'crypto'
import fs from 'fs'
import logger from 'electron-log'
import { join } from 'path'

const FILE_NAME = 'account.json'
const FILE_VERSION = 1

function accountPath () {
  return join(app.getPath('userData'), FILE_NAME)
}

/**
 * Only keep the fields we actually need
 */
function sanitize (account) {
  return {
    refreshToken: account.refreshToken
  }
}

async function encryptionUnavailable () {
  if (process.platform === 'linux') {
    try {
      if (safeStorage.getSelectedStorageBackend() === 'basic_text') {
        return true
      }
    } catch (err) {
      // Called before app ready, fall through to the async check.
    }
  }

  try {
    return !(await safeStorage.isAsyncEncryptionAvailable())
  } catch (err) {
    return true
  }
}

export async function load () {
  const path = accountPath()
  if (!fs.existsSync(path)) {
    return null
  }

  try {
    const envelope = JSON.parse(fs.readFileSync(path, 'utf8'))
    let payload = envelope

    if (envelope && typeof envelope === 'object' && 'payload' in envelope) {
      if (envelope.encrypted) {
        if (await encryptionUnavailable()) {
          logger.warn('[auth store] stored account is encrypted but encryption is unavailable')
          return null
        }
        const decrypted = await safeStorage.decryptStringAsync(Buffer.from(envelope.payload, 'base64'))
        const result = typeof decrypted === 'string' ? decrypted : decrypted.result
        payload = JSON.parse(result)

        if (decrypted && decrypted.shouldReEncrypt) {
          try {
            await save(payload)
          } catch (err) {
            logger.warn('[auth store] unable to re-encrypt the stored account: ' + (err && err.message ? err.message : err))
          }
        }
      } else {
        payload = envelope.payload
      }
    }

    if (!payload || typeof payload.refreshToken !== 'string' || payload.refreshToken === '') {
      return null
    }

    return payload
  } catch (err) {
    logger.warn('[auth store] unable to read the stored account: ' + (err && err.message ? err.message : err))
    return null
  }
}

export async function save (account) {
  if (!account || !account.refreshToken) {
    throw new Error('Cannot persist an account without a refresh token')
  }

  const path = accountPath()
  const tmpPath = `${path}.${randomUUID()}.tmp`
  const payload = sanitize(account)
  const mode = 0o600

  let content
  if (await encryptionUnavailable()) {
    logger.warn('[auth store] safeStorage encryption unavailable, storing the account in plaintext')
    content = JSON.stringify({
      version: FILE_VERSION,
      encrypted: false,
      payload
    })
  } else {
    const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(payload))
    content = JSON.stringify({
      version: FILE_VERSION,
      encrypted: true,
      payload: encrypted.toString('base64')
    })
  }

  // Atomic write: never leave a truncated account file behind.
  fs.writeFileSync(tmpPath, content, { mode })
  try {
    fs.renameSync(tmpPath, path)
  } catch (err) {
    fs.rmSync(tmpPath, { force: true })
    throw err
  }

  try {
    fs.chmodSync(path, mode)
  } catch (err) {
    // Not supported on every platform (Windows), not critical.
    logger.debug('[auth store] unable to set account file permissions: ' + (err && err.message ? err.message : err))
  }
}

export function clear () {
  const path = accountPath()
  try {
    fs.rmSync(path, { force: true })
  } catch (err) {
    logger.warn('[auth store] unable to delete the stored account: ' + (err && err.message ? err.message : err))
    throw err
  }
}
