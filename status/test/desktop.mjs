import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_DESKTOP_AUTH_PARTS, desktopAuthFile } from '../desktop.js'

test('the desktop login file defaults under the user home, built from parts', () => {
  assert.equal(desktopAuthFile({}, {}), join(homedir(), ...DEFAULT_DESKTOP_AUTH_PARTS))
})

test('plugin config can point at a full file or a directory, and beats env vars', () => {
  assert.equal(
    desktopAuthFile({ desktopAuthFile: 'D:\\custom\\login.json' }, { RACCOON_STATUS_DESKTOP_AUTH: 'C:\\env\\auth.json' }),
    'D:\\custom\\login.json',
  )
  assert.equal(
    desktopAuthFile({ desktopAuthDir: 'D:\\custom' }, { RACCOON_STATUS_DESKTOP_DIR: 'C:\\env' }),
    join('D:\\custom', 'auth.json'),
  )
  assert.equal(
    desktopAuthFile({ desktopAuthDir: 'D:\\custom' }, {}),
    join('D:\\custom', 'auth.json'),
  )
})

test('environment variables still work when no plugin config is given', () => {
  assert.equal(
    desktopAuthFile({}, { RACCOON_STATUS_DESKTOP_AUTH: 'D:\\env\\auth.json' }),
    'D:\\env\\auth.json',
  )
  assert.equal(
    desktopAuthFile({}, { RACCOON_STATUS_DESKTOP_DIR: 'D:\\env' }),
    join('D:\\env', 'auth.json'),
  )
})
