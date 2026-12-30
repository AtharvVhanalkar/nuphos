// Temporary capture run for review screenshots of #9039 and #9042. Not for merge.
import { chain } from '../chain.ts'
import { captureScenarios } from '../capture-scenarios.ts'
import { signInScenarios } from '../sign-in-scenarios.ts'

chain('capture', [...signInScenarios, ...captureScenarios])
