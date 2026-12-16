import type { QuestionSet } from './questions'

export type PartChoice = 'full' | 'p1' | 'p2' | 'p3'

export interface Step {
  tag: string            // e.g. "PART 2", "Q3/7"
  label: string          // e.g. "PREP", "SPEAK", "ANSWER"
  text: string           // shown in the body
  mode: 'countdown' | 'countup'
  seconds: number        // countdown length, or target time for countup
  record: boolean
  autoNext?: boolean     // move on automatically when the countdown hits 0
  hardStop?: boolean     // recording stops at the limit (recorded-interview style)
  target?: [number, number]  // ideal answer length in seconds
  wait?: boolean         // a pause screen between questions
  itemId?: string        // interview pack item this step belongs to
  stage?: 1 | 2 | 3      // interview practice stage: 1 example answer, 2 key words, 3 real
  cue?: string           // key words shown under the question while answering
  pages?: string[]       // untimed reading screens (stage 1 example answer), swipe to turn
}

export interface Answer { step: Step; elapsed: number; audio?: Blob; metrics?: import("./audio").AudioMetrics; transcript?: string; pendingTranscript?: Promise<void>; sttError?: string }

export function buildSteps(q: QuestionSet, choice: PartChoice): Step[] {
  const steps: Step[] = []
  if (choice === 'full' || choice === 'p1') {
    q.part1.forEach((t, i) => steps.push({
      tag: 'PART 1', label: `Q${i + 1}/${q.part1.length}`, text: t, mode: 'countup', seconds: 30, record: true,
    }))
  }
  if (choice === 'full' || choice === 'p2') {
    const card = `${q.part2.title}\n\nYou should say:\n${q.part2.bullets.map((b) => `- ${b}`).join('\n')}`
    steps.push({ tag: 'PART 2', label: 'PREP', text: card, mode: 'countdown', seconds: 60, record: false, autoNext: true })
    steps.push({ tag: 'PART 2', label: 'SPEAK', text: card, mode: 'countdown', seconds: 120, record: true })
    steps.push({ tag: 'PART 2', label: 'FOLLOW-UP', text: q.part2.followUp, mode: 'countup', seconds: 30, record: true })
  }
  if (choice === 'full' || choice === 'p3') {
    q.part3.forEach((t, i) => steps.push({
      tag: 'PART 3', label: `Q${i + 1}/${q.part3.length}`, text: t, mode: 'countup', seconds: 60, record: true,
    }))
  }
  return steps
}

export const fmt = (s: number) => `${Math.floor(Math.abs(s) / 60)}:${String(Math.floor(Math.abs(s)) % 60).padStart(2, '0')}`

/** Header line for the glasses: "PART 2  SPEAK        1:23 left" */
export function headerFor(step: Step, elapsed: number): string {
  const left = `${step.tag}  ${step.label}`
  let right: string
  if (step.wait) {
    right = 'tap for next question'
  } else if (step.target) {
    const [lo, hi] = step.target
    const remain = Math.max(0, step.seconds - elapsed)
    const cue = elapsed < lo ? 'keep going' : elapsed <= hi ? 'GOOD - wrap up when ready' : 'WRAP UP NOW'
    right = `${fmt(elapsed)}  ${cue}  (${fmt(Math.ceil(remain))} left)`
  } else if (step.mode === 'countdown') {
    const remain = step.seconds - elapsed
    if (remain > 0) right = `${fmt(Math.ceil(remain))} left${step.label === 'SPEAK' && remain <= 15 ? ' - WRAP UP' : ''}`
    else right = step.autoNext ? 'GO' : `TIME UP +${fmt(-remain)}`
  } else {
    right = `${fmt(elapsed)} / ${fmt(step.seconds)}${elapsed > step.seconds ? ' OVER' : ''}`
  }
  return `${left}   |   ${right}`
}
