import test from 'node:test'
import { scenarios, runIsolated } from '../scripts/acceptance.mjs'

for (const [name, scenario] of Object.entries(scenarios)) {
  test(name, () => runIsolated(scenario))
}
