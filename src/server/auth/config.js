/**
 * Configuration of the Microsoft authentication.
 *
 * Only the legacy profile is used: Mojang's official launcher public client.
 */

export const AUTH_PROFILE = {
  authorize: 'https://login.live.com/oauth20_authorize.srf',
  token: 'https://login.live.com/oauth20_token.srf',
  clientId: '00000000402b5328',
  redirectUri: 'https://login.live.com/oauth20_desktop.srf',
  scope: 'XboxLive.signin offline_access'
}
