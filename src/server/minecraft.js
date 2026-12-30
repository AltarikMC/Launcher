import mlc from 'minecraft-launcher-core'
import fetch from 'node-fetch'
import fs from 'fs'
import crypto from 'crypto'
import { join } from 'path'
import logger from 'electron-log'
import decompress from '@xhmikosr/decompress'
import decompressTar from '@xhmikosr/decompress-targz'
import decompressUnzip from '@xhmikosr/decompress-unzip'
import { interactiveLogin, silentLogin, refreshAuthorization, isCancel, AuthError, clearAuthSession } from './auth/microsoft.js'
import * as authStore from './auth/store.js'

const { Client } = mlc

export default class Minecraft {
  appdata = this.getAppData()
  localappdata = process.env.LOCALAPPDATA || (process.platform === 'darwin' ? process.env.HOME + '/Library/Application Support/' : process.env.HOME + '/.config')
  minecraftpath = join(this.appdata, '.altarik')
  launcher = new Client()
  auth = null
  modsList = undefined
  modsInformationsEndpoint = 'https://launcher.altarik.fr/launcher.json'

  getAppData () {
    const base = process.env.APPDATA || (process.platform === 'darwin'
      ? process.env.HOME + '/Library/Preferences'
      : process.env.HOME + '/.local/share')

    try {
      return fs.realpathSync(base)
    } catch (e) {
      return base
    }
  }

  /**
     * Used to login through a Microsoft account
     */
  async microsoftLogin (event, parentWindow) {
    try {
      const result = await interactiveLogin(parentWindow)
      this.auth = result.authorization
      logger.info('[MS login] User has been connected successfully to their account')
      event.sender.send('loginSuccess')
    } catch (err) {
      if (isCancel(err)) {
        logger.info('Login cancelled')
        event.sender.send('loginCancel')
        return
      }

      logger.error('[MS login] ' + (err && err.message ? err.message : err))
      if (err instanceof AuthError && err.reason) {
        logger.error('[MS login] reason: ' + err.reason)
      }

      const body = err instanceof AuthError && err.userMessage
        ? err.userMessage
        : 'Une erreur de connexion est survenue. Réessayez plus tard.'
      event.sender.send('loginError', { title: 'Erreur de connexion', body })
    }
  }

  /**
     * Restore the previous session from the stored refresh token.
     */
  async restoreSession () {
    const storedAccount = await authStore.load()
    if (!storedAccount) {
      logger.info('[MS login] No stored account, waiting for an interactive login')
      return
    }

    try {
      const result = await silentLogin(storedAccount)
      if (!result) {
        logger.info('[MS login] Unable to restore the stored session')
        return
      }

      this.auth = result.authorization
      logger.info('[MS login] Session restored from the stored refresh token')
    } catch (err) {
      const reason = err instanceof AuthError && err.reason ? ` (${err.reason})` : ''
      logger.info('[MS login] Unable to restore the stored session' + reason)
    }
  }

  /**
     * Refresh the Minecraft token if needed before launching the game.
     */
  async ensureFreshAuth () {
    if (!this.auth) {
      return { ok: false, sessionExpired: true }
    }

    try {
      this.auth = await refreshAuthorization(this.auth)
      return { ok: true }
    } catch (err) {
      logger.warn('[MS login] ' + (err && err.message ? err.message : err))

      const sessionExpired = err instanceof AuthError &&
        (err.reason === 'AUTH_INVALID_GRANT' || err.reason === 'AUTH_NO_SESSION')

      if (sessionExpired) {
        this.auth = null
        return { ok: false, sessionExpired: true }
      }

      return {
        ok: false,
        sessionExpired: false,
        message: err instanceof AuthError && err.userMessage
          ? err.userMessage
          : 'Une erreur de connexion est survenue. Réessayez plus tard.'
      }
    }
  }

  async logout () {
    authStore.clear()
    this.auth = null

    try {
      await clearAuthSession()
    } catch (err) {
      logger.warn('[MS login] unable to clear the Microsoft session: ' + (err && err.message ? err.message : err))
    }

    logger.info('[MS login] User logged out')
  }

  async launch (event, args) {
    const authStatus = await this.ensureFreshAuth()
    if (!authStatus.ok) {
      if (authStatus.sessionExpired) {
        event.sender.send('sessionExpired')
      } else {
        event.sender.send('launchError', { title: 'Erreur de connexion', body: authStatus.message })
        event.sender.send('close', 1)
      }
      return
    }

    this.extractJava(Number(args.chapter), event).then((javaPath) => {
      this.extractMods(Number(args.chapter), event).then((chapter) => {
        this.launcher.launch({
          authorization: this.auth,
          root: this.minecraftpath,
          javaPath,
          version: {
            number: chapter.minecraftVersion,
            type: chapter.type | 'release',
            custom: chapter.customVersion
          },
          memory: {
            max: args.maxMem,
            min: args.minMem
          }
        }).then(v => {
          if (v === null) {
            this.close(event, -1)
          }
        })
        this.launcher.on('debug', (e) => logger.info(`debug: ${e}`))
        this.launcher.on('data', (e) => logger.info(`data: ${e}`))
        this.launcher.on('progress', (e) => {
          event.sender.send('progress', e)
          logger.info(`progress ${e.type} :${e.task} / ${e.total}`)
        })
        this.launcher.on('arguments', (e) => {
          event.sender.send('launch', e)
          logger.info('launching the game')
          logger.info(e)
        })
        this.launcher.on('close', (e) => {
          this.close(event, e)
        })
      }).catch((err) => {
        event.sender.send('launchError', { title: 'Impossible de lancer le jeu', body: 'Erreur inconnue' })
        // this.showNotification('Impossible de lancer le jeu', 'Erreur inconnue', 'error')
        event.sender.send('close', 1)
        logger.error('Unable to launch the game')
        logger.error(err)
      })
    }).catch(err => {
      event.sender.send('launchError', { title: 'Impossible de lancer le jeu', body: 'Impossible d\'installer Java pour votre configuration' })
      // this.showNotification('Impossible de lancer le jeu', "Impossible d'installer Java pour votre configuration", 'error')
      event.sender.send('close', 1)
      logger.warn('Unable to install java')
      logger.warn(err)
    })
  }

  close (event, code) {
    event.sender.send('close', code)
    if (code !== 0) {
      logger.warn("Minecraft didn't close properly")
      logger.warn(code)
      event.sender.send('launchError', { title: 'Une erreur est survenue', body: '"Minecraft ne s\'est pas fermé correctement' })
      // this.showNotification('Une erreur est survenue', "Minecraft ne s'est pas fermé correctement", 'error')
    }
  }

  getModsInformations (event) {
    fetch(this.modsInformationsEndpoint).then(response => {
      if (response.ok) {
        response.json().then(data => {
          const folder = join(this.localappdata, 'altarik-launcher', 'data')
          if (!fs.existsSync(folder)) { fs.mkdirSync(folder, { recursive: true }) }
          const file = join(folder, 'launcher.json')
          if (fs.existsSync(file)) { fs.rmSync(file) }
          fs.writeFileSync(file, JSON.stringify(data))
          event.sender.send('modsInformations', this.extractModsInformations(data))
        }).catch(err => {
          event.sender.send('modsInformations', null)
          logger.warn(err)
          logger.warn('An error occured while trying to connect to server')
        })
      } else {
        logger.warn('Unable to connect to server')
        logger.warn(response.status)
        logger.warn(this.modsInformationsEndpoint)
        event.sender.send('modsInformations', null)
      }
    }).catch(err => {
      logger.warn('Unable to connect to server')
      logger.warn(err)
      event.sender.send('modsInformations', null)
    })
  }

  extractModsInformations (json) {
    this.modsList = json.chapters
    return this.modsList
  }

  async extractMods (chapterId, event) {
    return new Promise((resolve, reject) => {
      const modsFolder = join(this.minecraftpath, 'mods')
      // const shaderFolder = join(this.minecraftpath, 'shaderpacks')
      if (fs.existsSync(modsFolder)) { fs.rmSync(modsFolder, { recursive: true }) }
      // if (fs.existsSync(shaderFolder)) { fs.rmSync(shaderFolder, { recursive: true }) }
      let chapterFound = false
      for (const i in this.modsList) {
        if (Number(i) === chapterId) {
          chapterFound = true
          const chapter = this.modsList[i]
          const modsList = []
          for (const j in chapter.modspack.mods) {
            modsList.push(new Promise((resolve, reject) => {
              event.sender.send('progress', { type: 'mods', task: 0, total: chapter.modspack.mods.length })
              const modpackFolder = join(this.minecraftpath, 'modpack', chapter.title)
              if (!fs.existsSync(modpackFolder)) { fs.mkdirSync(modpackFolder, { recursive: true }) }
              const path = join(modpackFolder, `modpack${j}.zip`)
              try {
                fs.accessSync(path, fs.W_OK)

                this.hashFile(path, { algorithm: 'sha1' }).then(sha1 => {
                  if (sha1 === chapter.modspack.sha1sum[j]) {
                    this.unzipMods(path)
                      .then(() => resolve())
                      .catch(err => reject(err))
                  } else {
                    logger.warn(`sha1sum ${sha1} don't correspond to ${chapter.modspack.sha1sum[j]} of mods ${path}`)
                    this.downloadAndExtractMods(chapter.modspack.mods[j], path).then(() => resolve()).catch(err => reject(err))
                  }
                }).catch(err => {
                  reject(new Error('Can obtain md5 hash of file ' + path + ': ' + err))
                })
                event.sender.send('progress', { type: 'mods', task: Number(j) + 1, total: chapter.modspack.mods.length })
              } catch (err) {
                this.downloadAndExtractMods(chapter.modspack.mods[j], path).then(() => resolve()).catch(err => {
                  reject(err)
                })
              }
            }))
          }
          Promise.all(modsList).then(() => {
            resolve(chapter)
          }).catch(err => {
            reject(err)
          })
        }
      }
      if (chapterFound === false) {
        reject(new Error("didn't found the correct chapter" + chapterId))
      }
    })
  }

  hashFile (filePath, { algorithm = 'sha512' } = {}) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash(algorithm)
      const stream = fs.createReadStream(filePath)

      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', () => resolve(hash.digest('hex')))
      stream.on('error', reject)
    })
  }

  downloadMods (link, path) {
    return new Promise((resolve, reject) => {
      fetch(link).then(response => {
        if (response.ok) {
          if (fs.existsSync(path)) { fs.rmSync(path) }
          const dest = fs.createWriteStream(path)
          response.body.pipe(dest)
          response.body.on('end', () => {
            logger.log('download completed')
            resolve('download completed')
          })
          dest.on('error', () => {
            reject(new Error('An error appenned when using stream'))
          })
        } else {
          reject(response.status)
        }
      }).catch(err => {
        reject(err)
      })
    })
  }

  async unzipMods (zipLocation, outLocation = this.minecraftpath) {
    return new Promise((resolve, reject) => {
      logger.info(`Extracting zip ${zipLocation} file to ${outLocation}`)
      decompress(zipLocation, outLocation, {
        plugins: [
          decompressUnzip()
        ],
        map: (file) => {
          file.mode = 0o755
          return file
        }
      }).then(() => {
        resolve()
      }).catch((e) => {
        logger.error('Failed to extract zip file')
        reject(e)
      })
    })
  }

  async extractTar (tarLocation, outLocation = this.microsoftpath) {
    return new Promise((resolve, reject) => {
      logger.info(`Extracting targz ${tarLocation} file to ${outLocation}`)
      decompress(tarLocation, outLocation, {
        plugins: [
          decompressTar()
        ]
      }).then(() => {
        resolve()
      }).catch((e) => {
        logger.error('Failed to extract targz file')
        reject(e)
      })
    })
  }

  async downloadAndExtractMods (link, path) {
    return new Promise((resolve, reject) => {
      this.downloadMods(link, path).then(() => {
        this.unzipMods(path).then(() => {
          resolve()
        }).catch(err => {
          reject(err)
        })
      }).catch(err => {
        reject(err)
      })
    })
  }

  async extractJava (chapterId, event) {
    return new Promise((resolve, reject) => {
      const runtime = join(this.minecraftpath, 'runtime')
      if (this.modsList[chapterId].java.platform[process.platform] !== undefined &&
            this.modsList[chapterId].java.platform[process.platform][process.arch] !== undefined) {
        event.sender.send('progress', { type: 'java', task: 0, total: 1 })
        const infos = this.modsList[chapterId].java.platform[process.platform][process.arch]
        const jre = join(runtime, infos.name)
        const downloadFolder = join(runtime, 'download')
        const downloadFile = join(downloadFolder, `${infos.name}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`)
        if (fs.existsSync(jre)) { fs.rmSync(jre, { recursive: true, force: true }) }
        if (!fs.existsSync(downloadFolder)) { fs.mkdirSync(downloadFolder, { recursive: true }) }
        if (fs.existsSync(downloadFile)) {
          this.hashFile(downloadFile, { algorithm: 'sha256' }).then(sha1 => {
            if (sha1 === infos.sha256sum) {
              this.extractJavaArchive(downloadFile, runtime).then(() => {
                const filename = process.platform === 'win32' ? 'java.exe' : 'java'
                resolve(join(jre, 'bin', filename))
              }).catch(err => {
                reject(err)
              })
            } else {
              logger.warn(`java sha256sum ${sha1} don't correspond to ${infos.sha256sum}`)
              this.downloadAndExtractJava(infos, downloadFolder, runtime).then(() => resolve(join(jre, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))).catch(err => reject(err))
            }
          }).catch(err => {
            reject(err)
          })
        } else {
          this.downloadAndExtractJava(infos, downloadFolder, runtime).then(() => resolve(join(jre, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))).catch(err => reject(err))
        }
        event.sender.send('progress', { type: 'java', task: 1, total: 1 })
      } else {
        reject(new Error('There is not available version for this system'))
      }
    })
  }

  async downloadAndExtractJava (infos, downloadFolder, runtimeFolder) {
    return new Promise((resolve, reject) => {
      logger.info(`Downloading ${infos.name}`)
      this.downloadMods(infos.link, join(downloadFolder, `${infos.name}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`)).then(() => {
        logger.info('download completed')
        this.extractJavaArchive(join(downloadFolder, `${infos.name}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`), runtimeFolder).then(() => {
          logger.info('File unzipped')
          resolve()
        }).catch(err => {
          const joinS = join(downloadFolder, `${infos.name}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`)
          logger.error(`Failed to unzip ${joinS}`)
          reject(err)
        })
      }).catch(err => {
        logger.err(`Failed to download ${infos.link} to ${infos.name}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`)
        reject(err)
      })
    })
  }

  async extractJavaArchive (zipLocation, outLocation) {
    if (process.platform === 'win32') {
      await this.unzipMods(zipLocation, outLocation)
    } else {
      await this.extractTar(zipLocation, outLocation)
    }
  }

  invalidateData (event) {
    logger.info('invalidate game data...')
    const assets = join(this.minecraftpath, 'assets')
    const librairies = join(this.minecraftpath, 'libraries')
    const natives = join(this.minecraftpath, 'natives')
    const versions = join(this.minecraftpath, 'versions')
    if (fs.existsSync(assets)) { fs.rmSync(assets, { recursive: true }) }
    if (fs.existsSync(librairies)) { fs.rmSync(librairies, { recursive: true }) }
    if (fs.existsSync(natives)) { fs.rmSync(natives, { recursive: true }) }
    if (fs.existsSync(versions)) { fs.rmSync(versions, { recursive: true }) }
    logger.info('Game data invalidated')
    event.sender.send('invalidated')
  }
}
