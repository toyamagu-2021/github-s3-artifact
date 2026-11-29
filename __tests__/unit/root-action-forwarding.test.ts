import {describe, expect, it} from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

function parseActionInputs(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/)
  const inputs: string[] = []
  let inInputs = false

  for (const line of lines) {
    if (!inInputs) {
      if (line === 'inputs:') {
        inInputs = true
      }
      continue
    }
    if (line.length > 0 && !line.startsWith(' ') && !line.startsWith('#')) {
      break
    }
    const match = /^ {2}([a-z0-9-]+):$/.exec(line)
    if (match?.[1]) {
      inputs.push(match[1])
    }
  }

  return inputs
}

function parseRootStepForwards(
  yamlText: string
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const lines = yamlText.split(/\r?\n/)
  const forwardsByUses = new Map<string, Map<string, string>>()
  let currentUses: string | undefined
  let inWith = false

  for (const line of lines) {
    if (/^ {4}- /.test(line)) {
      currentUses = undefined
      inWith = false
    }
    const usesMatch = /^ {6}uses:\s*(\.\/[a-z0-9-]+)\s*$/.exec(line)
    if (usesMatch?.[1]) {
      currentUses = usesMatch[1]
      forwardsByUses.set(currentUses, new Map())
      inWith = false
      continue
    }
    if (currentUses && /^ {6}with:\s*$/.test(line)) {
      inWith = true
      continue
    }
    if (inWith && currentUses) {
      if (line.length > 0 && !line.startsWith('        ') && !line.startsWith('#')) {
        inWith = false
        continue
      }
      const entry = /^ {8}([a-z0-9-]+):\s*(.+?)\s*$/.exec(line)
      if (entry?.[1] && entry[2]) {
        forwardsByUses.get(currentUses)!.set(entry[1], entry[2])
      }
    }
  }

  return forwardsByUses
}

describe('root action.yml input forwarding', () => {
  it('declares and forwards every input of upload, download, and merge sub-actions', async () => {
    const rootYaml = await fs.readFile(path.join(REPO_ROOT, 'action.yml'), 'utf8')
    const rootInputs = new Set(parseActionInputs(rootYaml))
    const forwardsByUses = parseRootStepForwards(rootYaml)

    for (const sub of ['upload', 'download', 'merge'] as const) {
      const subYaml = await fs.readFile(
        path.join(REPO_ROOT, sub, 'action.yml'),
        'utf8'
      )
      const subInputs = parseActionInputs(subYaml)
      expect(subInputs.length).toBeGreaterThan(0)

      const forwarded = forwardsByUses.get(`./${sub}`)
      expect(forwarded, `Missing ./${sub} step in root action.yml`).toBeDefined()

      for (const inputName of subInputs) {
        expect(
          rootInputs.has(inputName),
          `Root action.yml is missing input '${inputName}' from ${sub}/action.yml`
        ).toBe(true)
        expect(
          forwarded!.get(inputName),
          `Root action.yml ./${sub} step must forward '${inputName}'`
        ).toBe(`\${{ inputs.${inputName} }}`)
      }

      expect([...forwarded!.keys()].sort()).toEqual([...subInputs].sort())
    }
  })
})
