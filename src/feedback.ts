import Anthropic from '@anthropic-ai/sdk'
import type { Answer } from './session'
import type { InterviewPack } from './interview'
import { fmt } from './session'

export interface Feedback {
  overall: { fluency: number; lexical: number; grammar: number; estimate: number; summary: string; priorities: string[] }
  answers: { index: number; strengths: string; issues: string[]; corrections: { original: string; better: string }[]; modelAnswer: string }[]
}

const band = { type: 'number', description: 'IELTS band 0-9 in 0.5 steps' }
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['overall', 'answers'],
  properties: {
    overall: {
      type: 'object', additionalProperties: false,
      required: ['fluency', 'lexical', 'grammar', 'estimate', 'summary', 'priorities'],
      properties: {
        fluency: band, lexical: band, grammar: band,
        estimate: { type: 'number', description: 'Overall estimate from the three criteria (pronunciation not assessed)' },
        summary: { type: 'string', description: '2-3 sentences in Korean' },
        priorities: { type: 'array', items: { type: 'string' }, description: 'Top 3 things to fix next, in Korean, concrete' },
      },
    },
    answers: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['index', 'strengths', 'issues', 'corrections', 'modelAnswer'],
        properties: {
          index: { type: 'integer', description: 'Answer number as given, starting at 1' },
          strengths: { type: 'string', description: 'One sentence, Korean' },
          issues: { type: 'array', items: { type: 'string' }, description: '1-3 issues in Korean (length, development, coherence, range, accuracy)' },
          corrections: {
            type: 'array', description: 'Up to 4 concrete fixes quoted from the answer',
            items: { type: 'object', additionalProperties: false, required: ['original', 'better'], properties: { original: { type: 'string' }, better: { type: 'string' } } },
          },
          modelAnswer: { type: 'string', description: 'Band 7.5-8 answer in English that keeps the candidate\'s ideas; natural spoken style, right length for the part' },
        },
      },
    },
  },
} as const

const SYSTEM = `You are a strict but encouraging IELTS Speaking examiner. Assess transcripts against the public band descriptors for Fluency and Coherence, Lexical Resource, and Grammatical Range and Accuracy.
Pronunciation cannot be judged from a transcript: do not score it.
Use the timing and pause data: Part 1 answers should be about 2-4 sentences (15-30 s); the Part 2 long turn should run 1:40-2:00 and cover all cue-card points; Part 3 answers should be developed with reasons and examples (40-60 s). Many long pauses or a short Part 2 lower Fluency.
Transcripts come from speech recognition, so ignore obvious transcription glitches and punctuation. Do not inflate scores.
Write the summary, priorities, strengths and issues in Korean; keep corrections and model answers in English.`

/** Plain-text bundle: used both for the API call and for pasting into the Claude app. */
export function sessionText(topic: string, answers: Answer[]): string {
  return [`Topic: ${topic}`, '', ...answers.map((a, i) => {
    const m = a.metrics
    const timing = `${fmt(a.elapsed)} (target ${a.step.mode === 'countdown' ? fmt(a.step.seconds) : 'about ' + fmt(a.step.seconds)})`
    const pauses = m ? `, voice ${Math.round(m.speechSec)}s, pauses>1.5s: ${m.pauseCount}, longest pause ${m.longestPause.toFixed(1)}s` : ''
    return `[${i + 1}] ${a.step.tag} ${a.step.label} - ${timing}${pauses}\nQ: ${a.step.text}\nA: ${a.transcript?.trim() || '(no transcript)'}\n`
  })].join('\n')
}

export const CLAUDE_APP_PROMPT = `I'm practising IELTS Speaking. Act as an IELTS examiner and assess my answers below (transcribed from speech).
1. Estimate band scores for Fluency & Coherence, Lexical Resource, and Grammatical Range & Accuracy (pronunciation can't be judged from text).
2. For each answer: what was good, the main problems, and corrections quoting my words.
3. Give a band 7.5-8 model answer for each question that keeps my ideas.
4. Finish with the top 3 things I should practise next. Explanations in Korean, corrections in English.

`

export async function getFeedback(apiKey: string, topic: string, answers: Answer[]): Promise<Feedback> {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
  const response = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: sessionText(topic, answers) }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming)
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this request.')
  if (response.stop_reason === 'max_tokens') throw new Error('Feedback was cut off. Try fewer answers.')
  const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  return JSON.parse(text) as Feedback
}

// ---------------- Recorded interview ----------------

export interface InterviewFeedback {
  overall: { summary: string; priorities: string[]; readiness: number }
  answers: {
    index: number
    timing: string
    structure: { situation: boolean; role: boolean; result: boolean; learning: boolean }
    strengths: string
    issues: string[]
    accuracyFlags: string[]
    missingPoints: string[]
    languageFixes: { original: string; better: string }[]
    improvedAnswer: string
  }[]
}

const I_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['overall', 'answers'],
  properties: {
    overall: {
      type: 'object', additionalProperties: false, required: ['summary', 'priorities', 'readiness'],
      properties: {
        summary: { type: 'string', description: '2-3 sentences in Korean' },
        priorities: { type: 'array', items: { type: 'string' }, description: 'Top 3 concrete things to practise next, Korean' },
        readiness: { type: 'integer', description: '1-5: how ready these answers are for a real recorded interview' },
      },
    },
    answers: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['index', 'timing', 'structure', 'strengths', 'issues', 'accuracyFlags', 'missingPoints', 'languageFixes', 'improvedAnswer'],
        properties: {
          index: { type: 'integer', description: 'Answer number as given, starting at 1' },
          timing: { type: 'string', description: 'Short Korean comment on length vs the target range' },
          structure: {
            type: 'object', additionalProperties: false, required: ['situation', 'role', 'result', 'learning'],
            properties: { situation: { type: 'boolean' }, role: { type: 'boolean' }, result: { type: 'boolean' }, learning: { type: 'boolean' } },
          },
          strengths: { type: 'string', description: 'One sentence, Korean' },
          issues: { type: 'array', items: { type: 'string' }, description: '1-3 issues in Korean: relevance, clarity, structure, delivery' },
          accuracyFlags: { type: 'array', items: { type: 'string' }, description: 'Korean. Any claim that contradicts the verified facts or breaks a rule (overclaiming titles, results, authority). Quote the words. Empty if none.' },
          missingPoints: { type: 'array', items: { type: 'string' }, description: 'Korean. Important points from the prepared material that were missing. Max 3.' },
          languageFixes: {
            type: 'array', description: 'Up to 4 English corrections quoted from the answer',
            items: { type: 'object', additionalProperties: false, required: ['original', 'better'], properties: { original: { type: 'string' }, better: { type: 'string' } } },
          },
          improvedAnswer: { type: 'string', description: 'English, about 110-150 words (45-75 s spoken), short clear sentences at roughly IELTS 6.5-7 speaking level, built from what the candidate said plus the prepared material, no new facts' },
        },
      },
    },
  },
} as const

function packContext(pack: InterviewPack): string {
  const items = pack.items.map((it) => [
    `## ${it.id} (${it.category}) ${it.questions[0]}`,
    it.keywords && `Key words: ${it.keywords}`,
    it.reference && `Prepared answer: ${it.reference}`,
    it.guardrail && `Guardrail: ${it.guardrail}`,
  ].filter(Boolean).join('\n')).join('\n\n')
  return [
    `# Interview: ${pack.title}${pack.program ? ' - ' + pack.program : ''}`,
    pack.guidance?.length ? `# Guidance\n${pack.guidance.map((g) => '- ' + g).join('\n')}` : '',
    pack.rules?.length ? `# Rules (do not overclaim)\n${pack.rules.map((g) => '- ' + g).join('\n')}` : '',
    pack.facts?.length ? `# Verified facts\n${pack.facts.map((g) => '- ' + g).join('\n')}` : '',
    `# Prepared material\n${items}`,
  ].filter(Boolean).join('\n\n')
}

const I_SYSTEM = `You are an admissions interview coach preparing a candidate for a one-way recorded video interview (question appears, short preparation, one timed take, no retakes).
Assess each transcribed answer for: relevance to the question asked, clear structure (situation, the candidate's own role, result, what they learned), concrete evidence, length versus the target range, and clear spoken English.
Accuracy matters most: compare every claim with the verified facts, guardrails and rules below. Flag overclaiming (job titles, authority, results, exam outcomes, promises) and contradictions, quoting the words used.
The candidate should sound natural, not memorised: do not reward reciting the prepared answer word for word; reward clear, honest, specific answers.
Transcripts come from speech recognition; ignore obvious recognition glitches and punctuation.
Each answer is labelled with its practice stage: 1 = the candidate read their example answer just before answering and could see key words, 2 = key words were visible, 3 = real conditions (question only). At stages 1-2 closeness to the prepared answer is expected: focus on delivery, natural phrasing, structure and accuracy, and say whether the answer looks ready to try at the next stage.
Write summary, priorities, timing, strengths, issues, accuracy flags and missing points in Korean. Keep language fixes and the improved answer in English.`

const STAGE_LABEL = { 1: 'read example answer first', 2: 'key words shown', 3: 'question only' } as const

export function interviewText(answers: Answer[]): string {
  return answers.map((a, i) => {
    const m = a.metrics
    const target = a.step.target ? `target ${fmt(a.step.target[0])}-${fmt(a.step.target[1])}` : ''
    const pauses = m ? `, pauses>1.5s: ${m.pauseCount}, longest ${m.longestPause.toFixed(1)}s` : ''
    const stage = a.step.stage ? `stage ${a.step.stage} (${STAGE_LABEL[a.step.stage]}), ` : ''
    return `[${i + 1}] item ${a.step.itemId ?? '?'} - ${stage}spoke ${fmt(a.elapsed)} (${target}${pauses})\nQ: ${a.step.text}\nA: ${a.transcript?.trim() || '(no transcript)'}\n`
  }).join('\n')
}

export const INTERVIEW_CLAUDE_PROMPT = `I'm practising for a one-way recorded admissions interview. Act as an interview coach and review my answers below (transcribed from speech).
For each answer: is it relevant and well structured (situation, my role, result, what I learned)? Is the length right? Do I overclaim anything? What is missing? Correct my English and give an improved 45-75 second version in simple, natural sentences, without adding new facts.
Each answer shows its practice stage (1 = I read my example answer first, 2 = key words shown, 3 = question only); at stages 1-2 focus on delivery and tell me if I'm ready for the next stage.
Finish with the top 3 things to practise. Explanations in Korean, corrections and model answers in English.

`

export async function getInterviewFeedback(apiKey: string, pack: InterviewPack, answers: Answer[]): Promise<InterviewFeedback> {
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
  const response = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: I_SCHEMA } },
    system: [
      { type: 'text', text: I_SYSTEM },
      // The pack is identical across sessions, so cache it.
      { type: 'text', text: packContext(pack), cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: interviewText(answers) }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming)
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this request.')
  if (response.stop_reason === 'max_tokens') throw new Error('Feedback was cut off. Try fewer answers.')
  const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  return JSON.parse(text) as InterviewFeedback
}
