import { BrowserWindow, session } from 'electron'
import { randomUUID } from 'crypto'
import fetch from 'node-fetch'
import logger from 'electron-log'
import { AUTH_PROFILE } from './config.js'
import * as store from './store.js'

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const HTTP_TIMEOUT_MS = 20 * 1000
const REFRESH_BEFORE_MS = 5 * 60 * 1000
const SHARED_PARTITION = 'altarik-msa-auth'

const NETWORK_MESSAGE = 'Impossible de contacter Microsoft. Vérifiez votre connexion.'
const GENERIC_MESSAGE = 'Une erreur de connexion est survenue. Réessayez plus tard.'
const GENERIC_XBOX_MESSAGE = 'Une erreur de connexion à Xbox est survenue.'
const EXPIRED_MESSAGE = 'Votre session a expiré. Reconnectez-vous.'

export class AuthError extends Error {
  constructor (reason, userMessage, { cause = null } = {}) {
    super(userMessage || reason)
    this.name = 'AuthError'
    this.reason = reason
    this.userMessage = userMessage || null
    if (cause) {
      this.cause = cause
    }
  }
}

export function isCancel (err) {
  return err instanceof AuthError && err.reason === 'AUTH_CANCELLED'
}

async function requestJson (url, options = {}) {
  let response
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    })
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new AuthError('AUTH_TIMEOUT', NETWORK_MESSAGE, { cause: err })
    }
    throw new AuthError('AUTH_NETWORK', NETWORK_MESSAGE, { cause: err })
  }

  const text = await response.text().catch(() => '')
  let body = null
  if (text !== '') {
    try {
      body = JSON.parse(text)
    } catch (err) {
      body = null
    }
  }
  return { status: response.status, ok: response.ok, body, text }
}

function buildAuthorizeUrl ({ redirectUri, prompt }) {
  const url = new URL(AUTH_PROFILE.authorize)
  url.searchParams.set('client_id', AUTH_PROFILE.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', AUTH_PROFILE.scope)
  if (prompt) {
    url.searchParams.set('prompt', prompt)
  }
  return url.toString()
}

function createAuthWindow (parentWindow) {
  const options = {
    width: 500,
    height: 650,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: SHARED_PARTITION
    }
  }

  if (parentWindow && !parentWindow.isDestroyed()) {
    options.parent = parentWindow
    options.modal = true
  }

  const win = new BrowserWindow(options)
  win.setMenuBarVisibility(false)
  return win
}

function createLoginState (parentWindow) {
  return {
    parentWindow,
    settled: false,
    authWindow: null,
    timer: null,
    redirectUri: null,

    cleanup () {
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
    },

    finish (fn, value) {
      if (this.settled) {
        return false
      }
      this.settled = true
      this.cleanup()
      const windowToClose = this.authWindow
      this.authWindow = null
      if (windowToClose && !windowToClose.isDestroyed()) {
        setImmediate(() => {
          if (!windowToClose.isDestroyed()) {
            windowToClose.destroy()
          }
        })
      }
      fn(value)
      return true
    }
  }
}

function isRedirectUrl (url) {
  return url.href.startsWith(AUTH_PROFILE.redirectUri)
}

function interpretCallback (url) {
  const error = url.searchParams.get('error')
  if (error) {
    if (error === 'access_denied') {
      return { cancel: true }
    }
    if (error === 'login_required' || error === 'interaction_required') {
      return { error: new AuthError('AUTH_LOGIN_REQUIRED', GENERIC_MESSAGE) }
    }
    const description = url.searchParams.get('error_description') || ''
    logger.warn(`[MS login] OAuth error: ${error} ${description}`)
    return { error: new AuthError('AUTH_OAUTH_ERROR', GENERIC_MESSAGE) }
  }

  const code = url.searchParams.get('code')
  return code ? { code } : null
}

function createRedirectHandler (state, { resolveCode, rejectWith, cancel }) {
  return (rawUrl) => {
    if (state.settled) {
      return false
    }

    let url
    try {
      url = new URL(rawUrl)
    } catch (err) {
      return false
    }
    if (!isRedirectUrl(url)) {
      return false
    }

    const outcome = interpretCallback(url)
    if (!outcome) {
      return false
    }
    if (outcome.code) {
      resolveCode(outcome.code)
    } else if (outcome.cancel) {
      cancel()
    } else {
      rejectWith(outcome.error)
    }
    return true
  }
}

function wireAuthWindow (state, { handleRedirect, rejectWith, cancel }) {
  const { authWindow } = state
  const contents = authWindow.webContents

  contents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const interceptNavigation = (event, url) => {
    if (handleRedirect(url)) {
      event.preventDefault()
    }
  }
  contents.on('will-redirect', interceptNavigation)
  contents.on('will-navigate', interceptNavigation)
  contents.on('did-navigate', (event, url) => handleRedirect(url))
  contents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || state.settled || errorCode === -3) {
      // -3 is ERR_ABORTED, when we close the window per example
      return
    }
    logger.warn(`[MS login] unable to load the Microsoft page: ${errorCode} ${errorDescription}`)
    rejectWith(new AuthError('AUTH_NETWORK', NETWORK_MESSAGE))
  })

  authWindow.once('ready-to-show', () => {
    if (state.authWindow && !state.authWindow.isDestroyed()) {
      state.authWindow.show()
    }
  })
  authWindow.on('closed', () => {
    state.authWindow = null
    if (!state.settled) {
      logger.info('[MS login] login window closed by the user')
      cancel()
    }
  })
}

async function launchLoginWindow (state, prompt, handlers) {
  state.redirectUri = AUTH_PROFILE.redirectUri
  const authorizeUrl = buildAuthorizeUrl({
    redirectUri: state.redirectUri,
    prompt
  })

  state.authWindow = createAuthWindow(state.parentWindow)
  wireAuthWindow(state, handlers)

  state.timer = setTimeout(() => {
    handlers.rejectWith(new AuthError('AUTH_TIMEOUT', NETWORK_MESSAGE))
  }, LOGIN_TIMEOUT_MS)

  await state.authWindow.webContents.loadURL(authorizeUrl)
}

function openLoginWindow (parentWindow, { prompt = 'select_account' } = {}) {
  return new Promise((resolve, reject) => {
    const state = createLoginState(parentWindow)

    const resolveCode = (code) => state.finish(resolve, {
      code,
      redirectUri: state.redirectUri
    })
    const rejectWith = (err) => state.finish(reject, err)
    const cancel = () => state.finish(reject, new AuthError('AUTH_CANCELLED', null))
    const handleRedirect = createRedirectHandler(state, { resolveCode, rejectWith, cancel })

    launchLoginWindow(state, prompt, { handleRedirect, rejectWith, cancel }).catch((err) => {
      if (!state.settled) {
        rejectWith(err instanceof AuthError
          ? err
          : new AuthError('AUTH_NETWORK', NETWORK_MESSAGE, { cause: err }))
      }
    })
  })
}

async function tokenRequest (params) {
  const response = await requestJson(AUTH_PROFILE.token, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: params.toString()
  })

  if (!response.ok) {
    const oauthError = response.body && response.body.error
    logger.warn(`[MS login] token endpoint returned ${response.status}: ${oauthError || 'unknown error'}${response.text ? ` - ${response.text.slice(0, 500)}` : ''}`)

    if (oauthError === 'invalid_client' || oauthError === 'unauthorized_client') {
      throw new AuthError('AUTH_PROFILE_MISCONFIGURED', GENERIC_MESSAGE)
    }
    if (oauthError === 'invalid_grant') {
      throw new AuthError('AUTH_INVALID_GRANT', EXPIRED_MESSAGE)
    }
    if (oauthError === 'invalid_request' || oauthError === 'unsupported_response_type' || oauthError === 'invalid_scope') {
      throw new AuthError('AUTH_PROFILE_MISCONFIGURED', GENERIC_MESSAGE)
    }
    throw new AuthError('AUTH_OAUTH_ERROR', GENERIC_MESSAGE)
  }

  if (!response.body || !response.body.access_token) {
    throw new AuthError('AUTH_OAUTH_ERROR', GENERIC_MESSAGE)
  }

  return response.body
}

async function exchangeCode ({ code, redirectUri }) {
  const params = new URLSearchParams({
    client_id: AUTH_PROFILE.clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri
  })

  const body = await tokenRequest(params)
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token
  }
}

async function refreshMicrosoft (refreshToken) {
  const params = new URLSearchParams({
    client_id: AUTH_PROFILE.clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  })

  const body = await tokenRequest(params)
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || refreshToken
  }
}

function xstsError (xerr) {
  switch (Number(xerr)) {
    case 2148916233:
      return new AuthError('AUTH_XBOX_NO_PROFILE', "Ce compte n'a pas encore de profil Xbox. Connectez-vous une fois sur xbox.com puis réessayez.")
    case 2148916235:
      return new AuthError('AUTH_XBOX_COUNTRY', "Xbox Live n'est pas disponible dans votre pays.")
    case 2148916236:
    case 2148916237:
      return new AuthError('AUTH_XBOX_ADULT_VERIFICATION', 'Votre compte nécessite une vérification d\'âge. Connectez-vous sur xbox.com pour résoudre le problème.')
    case 2148916238:
      return new AuthError('AUTH_XBOX_CHILD', 'Ce compte est un compte enfant rattaché à un groupe familial. Un adulte doit autoriser la connexion à Minecraft.')
    default:
      return null
  }
}

async function authenticateXbox (msAccessToken) {
  const userResponse = await requestJson('https://user.auth.xboxlive.com/user/authenticate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      Properties: {
        AuthMethod: 'RPS',
        SiteName: 'user.auth.xboxlive.com',
        RpsTicket: `d=${msAccessToken}`
      },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT'
    })
  })

  if (!userResponse.ok || !userResponse.body || !userResponse.body.Token) {
    logger.warn(`[MS login] Xbox user auth failed with status ${userResponse.status}${userResponse.text ? ` - ${userResponse.text.slice(0, 500)}` : ''}`)
    throw new AuthError('AUTH_XBOX_ERROR', GENERIC_XBOX_MESSAGE)
  }

  const userToken = userResponse.body.Token
  const userHash = userResponse.body.DisplayClaims &&
    userResponse.body.DisplayClaims.xui &&
    userResponse.body.DisplayClaims.xui[0] &&
    userResponse.body.DisplayClaims.xui[0].uhs

  if (!userHash) {
    throw new AuthError('AUTH_XBOX_ERROR', GENERIC_XBOX_MESSAGE)
  }

  const xstsResponse = await requestJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      Properties: {
        SandboxId: 'RETAIL',
        UserTokens: [userToken]
      },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT'
    })
  })

  if (!xstsResponse.ok || !xstsResponse.body || !xstsResponse.body.Token) {
    const xerr = xstsResponse.body && xstsResponse.body.XErr
    const mapped = xstsError(xerr)
    if (mapped) {
      logger.warn(`[MS login] XSTS error ${xerr}`)
      throw mapped
    }
    logger.warn(`[MS login] XSTS failed with status ${xstsResponse.status}${xerr ? ` (XErr ${xerr})` : ''}`)
    throw new AuthError('AUTH_XBOX_ERROR', GENERIC_XBOX_MESSAGE)
  }

  const claims = xstsResponse.body.DisplayClaims && xstsResponse.body.DisplayClaims.xui
  const xuid = claims && claims[0] && claims[0].xid
  const xstsToken = xstsResponse.body.Token

  return {
    userHash,
    xuid: xuid || null,
    identityToken: `XBL3.0 x=${userHash};${xstsToken}`
  }
}

async function loginMinecraft (identityToken) {
  const login = await requestJson('https://api.minecraftservices.com/authentication/login_with_xbox', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ identityToken })
  })

  if (login.status === 403) {
    const body = login.text || ''
    if (/invalid app registration|app registration/i.test(body)) {
      throw new AuthError('AUTH_PROFILE_NOT_ALLOWLISTED', GENERIC_MESSAGE)
    }
    logger.warn('[MS login] Minecraft login forbidden: ' + body)
    throw new AuthError('AUTH_MINECRAFT_ERROR', GENERIC_MESSAGE)
  }

  if (!login.ok || !login.body || !login.body.access_token) {
    logger.warn(`[MS login] Minecraft login failed with status ${login.status}${login.text ? ` - ${login.text.slice(0, 500)}` : ''}`)
    throw new AuthError('AUTH_MINECRAFT_ERROR', GENERIC_MESSAGE)
  }

  const accessToken = login.body.access_token
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }

  const profileResponse = await requestJson('https://api.minecraftservices.com/minecraft/profile', { headers })

  if (profileResponse.status === 404) {
    throw new AuthError('AUTH_NO_MINECRAFT_PROFILE', 'Créez votre profil Minecraft sur minecraft.net avant de vous connecter.')
  }
  if (!profileResponse.ok || !profileResponse.body || !profileResponse.body.id) {
    logger.warn(`[MS login] unable to read the Minecraft profile (status ${profileResponse.status})`)
    throw new AuthError('AUTH_MINECRAFT_ERROR', GENERIC_MESSAGE)
  }

  const entitlements = await requestJson('https://api.minecraftservices.com/entitlements/mcstore', { headers })
  if (!entitlements.ok) {
    logger.warn(`[MS login] unable to read the entitlements (status ${entitlements.status})`)
    throw new AuthError('AUTH_MINECRAFT_ERROR', GENERIC_MESSAGE)
  }

  const items = (entitlements.body && Array.isArray(entitlements.body.items) ? entitlements.body.items : [])
    .map(item => item && item.name)
  if (!items.includes('game_minecraft') && !items.includes('product_minecraft')) {
    throw new AuthError('AUTH_NO_LICENSE', 'Vous ne possédez pas de licence Minecraft sur ce compte')
  }

  return {
    accessToken,
    expiresIn: Number(login.body.expires_in) || 86400,
    profile: profileResponse.body
  }
}

function toMclcAuthorization (mcToken, profile, xuid, expiresIn) {
  return {
    access_token: mcToken,
    client_token: randomUUID(),
    uuid: profile.id,
    name: profile.name,
    user_properties: {},
    meta: {
      xuid,
      type: 'msa',
      demo: false,
      exp: Date.now() + (Number(expiresIn) || 86400) * 1000
    }
  }
}

async function runFlow (parentWindow) {
  logger.info('[MS login] starting the Microsoft login flow')
  const { code, redirectUri } = await openLoginWindow(parentWindow)
  const tokens = await exchangeCode({ code, redirectUri })
  const xbox = await authenticateXbox(tokens.accessToken)
  const minecraft = await loginMinecraft(xbox.identityToken)

  return {
    authorization: toMclcAuthorization(minecraft.accessToken, minecraft.profile, xbox.xuid, minecraft.expiresIn),
    refreshToken: tokens.refreshToken
  }
}

export async function interactiveLogin (parentWindow) {
  const result = await runFlow(parentWindow)

  try {
    await store.save({
      refreshToken: result.refreshToken
    })
  } catch (err) {
    logger.warn('[auth store] unable to save the account: ' + (err && err.message ? err.message : err))
  }

  logger.info('[MS login] User has been connected successfully')
  return {
    authorization: result.authorization
  }
}

/**
 * Restore a session from the stored refresh token. Returns null when there is
 * no stored account and throws an AuthError for any authentication failure
 */
export async function silentLogin (storedAccount) {
  if (!storedAccount || !storedAccount.refreshToken) {
    return null
  }

  try {
    const tokens = await refreshMicrosoft(storedAccount.refreshToken)
    // Save refresh token before auth: a network failure still remember the token for future attempts
    try {
      await store.save({
        refreshToken: tokens.refreshToken
      })
    } catch (err) {
      logger.warn('[auth store] unable to save the refreshed account: ' + (err && err.message ? err.message : err))
    }

    const xbox = await authenticateXbox(tokens.accessToken)
    const minecraft = await loginMinecraft(xbox.identityToken)
    const authorization = toMclcAuthorization(minecraft.accessToken, minecraft.profile, xbox.xuid, minecraft.expiresIn)

    return { authorization }
  } catch (err) {
    if (err instanceof AuthError) {
      logger.warn(`[MS login] silent restore failed (${err.reason})${err.userMessage ? `: ${err.userMessage}` : ''}`)
      if (err.reason === 'AUTH_INVALID_GRANT') {
        try {
          store.clear()
        } catch (clearErr) {
          logger.warn('[MS login] unable to clear the invalid stored account: ' + (clearErr && clearErr.message ? clearErr.message : clearErr))
        }
      }
      throw err
    }

    logger.warn('[MS login] silent restore failed: ' + (err && err.message ? err.message : err))
    throw new AuthError('AUTH_OAUTH_ERROR', GENERIC_MESSAGE, { cause: err })
  }
}

export async function clearAuthSession () {
  const authSession = session.fromPartition(SHARED_PARTITION)
  await authSession.clearStorageData()
}

export async function refreshAuthorization (current) {
  if (!current) {
    throw new AuthError('AUTH_NO_SESSION', EXPIRED_MESSAGE)
  }

  const exp = current.meta && current.meta.exp
  if (typeof exp === 'number' && exp - Date.now() > REFRESH_BEFORE_MS) {
    return current
  }

  const storedAccount = await store.load()
  if (!storedAccount) {
    throw new AuthError('AUTH_NO_SESSION', EXPIRED_MESSAGE)
  }

  const result = await silentLogin(storedAccount)
  if (!result) {
    throw new AuthError('AUTH_NO_SESSION', EXPIRED_MESSAGE)
  }

  logger.info('[MS login] Minecraft token refreshed before launch')
  return result.authorization
}
