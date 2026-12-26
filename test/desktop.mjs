import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_DESKTOP_AUTH_PARTS, desktopAuthFile } from '../desktop.js'

test('the desktop login file defaults under the user home, built from parts', () => {
  assert.equal(desktopAuthFile({}, {}), join(homedir(), ...DEFAULT_DESKTOP_AUTH_PARTS))
})

test('plugin config can point at a full file or a directory, and beats env vars', () => {
  const customFile = join('fixtures', 'custom', 'login.json')
  const customDir = join('fixtures', 'custom')
  const envFile = join('fixtures', 'env', 'auth.json')
  const envDir = join('fixtures', 'env')
  assert.equal(
    desktopAuthFile({ desktopAuthFile: customFile }, { RACCOON_STATUS_DESKTOP_AUTH: envFile }),
    customFile,
  )
  assert.equal(
    desktopAuthFile({ desktopAuthDir: customDir }, { RACCOON_STATUS_DESKTOP_DIR: envDir }),
    join(customDir, 'auth.json'),
  )
  assert.equal(
    desktopAuthFile({ desktopAuthDir: customDir }, {}),
    join(customDir, 'auth.json'),
  )
})

test('environment variables still work when no plugin config is given', () => {
  const envFile = join('fixtures', 'env', 'auth.json')
  const envDir = join('fixtures', 'env')
  assert.equal(
    desktopAuthFile({}, { RACCOON_STATUS_DESKTOP_AUTH: envFile }),
    envFile,
  )
  assert.equal(
    desktopAuthFile({}, { RACCOON_STATUS_DESKTOP_DIR: envDir }),
    join(envDir, 'auth.json'),
  )
})
