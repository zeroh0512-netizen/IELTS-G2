import type { Step } from './session'

/** A practice pack: the candidate's own question bank. Loaded at runtime, never bundled. */
export interface InterviewItem {
  id: string
  category: string
  questions: string[]        // variants; one is picked at random each session
  keywords?: string          // short cue line (optional hint on the glasses)
  reference?: string         // the candidate's prepared answer, used for feedback only
  guardrail?: string         // facts / limits to keep the answer accurate
}

export interface InterviewPack {
  title: string
  program?: string
  timing?: { prep?: number; answer?: number; targetMin?: number; targetMax?: number }
  guidance?: string[]        // general delivery advice
  rules?: string[]           // "do not overclaim" style rules
  facts?: string[]           // verified facts the answers must stay consistent with
  sets?: Record<string, string[]>   // named sets of item ids
  items: InterviewItem[]
}

export const DEFAULT_PACK: InterviewPack = {
  title: 'General recorded interview',
  timing: { prep: 30, answer: 90, targetMin: 45, targetMax: 75 },
  guidance: ['Aim for 45-75 seconds. Situation, your own role, result, what you learned.'],
  items: [
    { id: 'A', category: 'Core', questions: ['Tell me about yourself.', 'Walk me through your background.'] },
    { id: 'B', category: 'Core', questions: ['Why do you want to study this program?', 'Why this field?'] },
    { id: 'C', category: 'Core', questions: ['Why did you choose our university?'] },
    { id: 'D', category: 'Core', questions: ['What are your career goals?', 'Where do you see yourself in five years?'] },
    { id: 'E', category: 'Core', questions: ['What is your greatest strength and weakness?'] },
    { id: 'S1', category: 'Behavioural', questions: ['Tell me about a time you found and fixed an error.'] },
    { id: 'S2', category: 'Behavioural', questions: ['Tell me about a time you disagreed with someone.'] },
    { id: 'S3', category: 'Behavioural', questions: ['Tell me about a failure and what you learned.'] },
    { id: 'S4', category: 'Behavioural', questions: ['Describe an ethical dilemma you faced.'] },
  ],
}

export function parsePack(text: string): InterviewPack {
  const p = JSON.parse(text) as InterviewPack
  if (!p || !Array.isArray(p.items) || !p.items.length) throw new Error('Pack has no items.')
  for (const it of p.items) {
    if (!it.id || !Array.isArray(it.questions) || !it.questions.length) throw new Error(`Item ${it.id ?? '?'} has no questions.`)
  }
  return p
}

/**
 * Plain-text cue cards, one per block:
 *   [1] Tell me about yourself.
 *   background / key skill / goal
 * Any lines after the question are its key words; "(no keywords)" or nothing means none.
 */
export function parseCueCards(text: string): InterviewItem[] {
  const items: InterviewItem[] = []
  let cur: { q: string; kw: string[] } | null = null
  const flush = () => {
    if (!cur) return
    const kw = cur.kw.join(' / ').trim()
    items.push({ id: `C${items.length + 1}`, category: 'Cue cards', questions: [cur.q],
      keywords: kw && !/^\(?\s*no\s*key\s*words?\s*\)?$/i.test(kw) ? kw : undefined })
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('```')) continue
    const m = line.match(/^\[?(\d{1,2})[\].):]\s*(.+)$/)
    if (m) { flush(); cur = { q: m[2].trim(), kw: [] } } else if (cur) cur.kw.push(line)
  }
  flush()
  return items
}

/** Set names offered in the UI: pack-defined sets, then categories, then "random". */
export function setOptions(p: InterviewPack): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = []
  for (const [name, ids] of Object.entries(p.sets || {})) out.push({ value: `set:${name}`, label: `${name} (${ids.length})` })
  const cats = [...new Set(p.items.map((i) => i.category))]
  for (const c of cats) out.push({ value: `cat:${c}`, label: `${c} (${p.items.filter((i) => i.category === c).length})` })
  out.push({ value: 'random:5', label: 'Random 5' })
  out.push({ value: 'random:10', label: 'Random 10' })
  return out
}

const shuffle = <T,>(a: T[]) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]] } return b }
/** The glasses font may lack arrows and smart quotes. */
const plain = (t: string) => t.replace(/→/g, '>').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)]

export type Stage = 1 | 2 | 3
export const STAGE_NAMES: Record<Stage, string> = { 1: 'Example answer', 2: 'Key words', 3: 'Real interview' }
export interface InterviewOptions { prep: number; answer: number; stage: Stage; shuffle: boolean }

/** Split text into glasses-sized pages (estimated: ~46 chars per line, 7 lines per page). */
export function paginate(text: string, cols = 46, rows = 7): string[] {
  const lines: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const w of para.split(/\s+/).filter(Boolean)) {
      if (line && (line + ' ' + w).length > cols) { lines.push(line); line = w } else line = line ? `${line} ${w}` : w
    }
    lines.push(line)
  }
  const pages: string[] = []
  let cur: string[] = []
  for (const l of lines) {
    if (cur.length >= rows) { pages.push(cur.join('\n').trim()); cur = [] }
    if (!cur.length && !l) continue // no blank line at the top of a page
    cur.push(l)
  }
  if (cur.length) pages.push(cur.join('\n').trim())
  return pages.filter(Boolean)
}

export function buildInterviewSteps(p: InterviewPack, choice: string, o: InterviewOptions): Step[] {
  let items: InterviewItem[]
  if (choice.startsWith('ids:')) {
    items = choice.slice(4).split(',').map((id) => p.items.find((i) => i.id === id)).filter((i): i is InterviewItem => !!i)
  } else if (choice.startsWith('set:')) {
    const ids = p.sets?.[choice.slice(4)] || []
    items = ids.map((id) => p.items.find((i) => i.id === id)).filter((i): i is InterviewItem => !!i)
  } else if (choice.startsWith('cat:')) {
    items = p.items.filter((i) => i.category === choice.slice(4))
  } else {
    items = shuffle(p.items).slice(0, Number(choice.split(':')[1]) || 5)
  }
  if (o.shuffle) items = shuffle(items)
  const tMin = p.timing?.targetMin ?? 45, tMax = p.timing?.targetMax ?? 75
  const steps: Step[] = []
  items.forEach((it, i) => {
    const q = pick(it.questions)
    const tag = `Q${i + 1}/${items.length}`
    const stage = o.stage
    const cue = stage < 3 && it.keywords ? plain(it.keywords) : undefined
    const base = { tag, itemId: it.id, stage }
    if (stage === 1) {
      // Untimed: read the prepared answer at your own pace, then tap to answer.
      const study = it.reference ? `Q: ${q}\n\nEXAMPLE ANSWER\n${it.reference}` : `Q: ${q}${cue ? `\n\nKey words: ${cue}` : ''}`
      steps.push({ ...base, label: 'READ', text: q, mode: 'countup', seconds: 0, record: false, pages: paginate(plain(study)) })
    } else if (o.prep > 0) {
      steps.push({ ...base, label: 'PREP', text: q, cue, mode: 'countdown', seconds: o.prep, record: false, autoNext: true })
    }
    steps.push({ ...base, label: 'ANSWER', text: q, cue, mode: 'countdown', seconds: o.answer, record: true, hardStop: true, target: [tMin, tMax] })
    if (i < items.length - 1) steps.push({ tag, label: 'DONE', text: '', mode: 'countup', seconds: 0, record: false, wait: true })
  })
  return steps
}
