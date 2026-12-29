import './style.css'
import { Glasses, type InputKind } from './glasses'
import { generateQuestions, type QuestionSet } from './questions'
import { buildSteps, headerFor, fmt, type Step, type Answer, type PartChoice } from './session'
import { PcmRecorder, analyze } from './audio'
import { SonioxStream } from './soniox'
import { getFeedback, sessionText, CLAUDE_APP_PROMPT, type Feedback,
  getInterviewFeedback, interviewText, INTERVIEW_CLAUDE_PROMPT, type InterviewFeedback } from './feedback'
import { DEFAULT_PACK, parsePack, parseCueCards, setOptions, buildInterviewSteps, STAGE_NAMES, type InterviewPack, type Stage } from './interview'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const glasses = new Glasses()

let questions: QuestionSet | null = null
let steps: Step[] = []
let idx = -1                   // -1 = ready screen, steps.length = finished
let startedAt = 0
let ticker: number | undefined
let recorder: PcmRecorder | null = null
let stt: SonioxStream | null = null
let micBytes = 0
let answers: Answer[] = []
let photo: { base64: string; mimeType: string } | null = null
type Mode = 'interview' | 'ielts'
let mode: Mode = 'interview'
let pack: InterviewPack = DEFAULT_PACK
let packIsDefault = true
let page = 0                   // page of a READ step
let lastChoice = ''            // question set of the last interview session (ids:...)
let lastStage: Stage = 3
let progress: Record<string, number> = {}   // item id -> highest stage answered

// ---------- storage (bridge storage persists in the Even app; localStorage elsewhere) ----------
async function load(key: string) {
  try { if (glasses.bridge) return (await glasses.bridge.getLocalStorage(key)) || '' } catch { /* fall through */ }
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
async function save(key: string, val: string) {
  try { if (glasses.bridge) await glasses.bridge.setLocalStorage(key, val) } catch { /* ignore */ }
  try { localStorage.setItem(key, val) } catch { /* ignore */ }
}

// ---------- glasses screens ----------
function idleScreen() {
  if (mode === 'interview') {
    glasses.show('RECORDED INTERVIEW PRACTICE',
      `${pack.title}\n\nTap to start.\nDouble-tap to exit.`)
    return
  }
  glasses.show('IELTS SPEAKING', questions
    ? `Topic: ${questions.topic}\n\nTap to start.\nDouble-tap to exit.`
    : 'Take a photo of a topic\non your phone to begin.\n\nDouble-tap to exit.')
}

function readyScreen() {
  if (mode === 'interview') {
    const n = steps.filter((s) => s.label === 'ANSWER').length
    const ans = steps.find((s) => s.label === 'ANSWER')
    const prep = steps.find((s) => s.label === 'PREP')
    const help = lastStage === 1
      ? `Read the example answer (swipe to turn pages),\nthen tap to answer. Key words stay visible.`
      : lastStage === 2 ? `Key words are shown while you prepare and answer.`
      : `One take. Recording stops at the time limit.`
    glasses.show(`RECORDED INTERVIEW  -  STAGE ${lastStage}: ${STAGE_NAMES[lastStage].toUpperCase()}`,
      `${n} questions  -  ${prep ? prep.seconds + 's prep, ' : ''}${ans ? fmt(ans.seconds) : ''} max answer\n` +
      `${help}\n\nTap: start / finish answer early\nDouble-tap: end session\n\nTap when ready.`)
    return
  }
  const parts = [...new Set(steps.map((s) => s.tag))].join(', ')
  glasses.show(`IELTS  ${questions!.topic}`.slice(0, 60),
    `${parts}  -  ${steps.length} steps\n\nTap: start / next question\nDouble-tap: end session\n\nTap when ready.`)
}

function renderStep() {
  const step = steps[idx]
  const elapsed = (Date.now() - startedAt) / 1000
  let body = step.text + (step.cue ? `\n\nKey words: ${step.cue}` : '')
  if (step.pages) {
    page = Math.min(page, step.pages.length - 1)
    const more = step.pages.length > 1 ? `  ${page + 1}/${step.pages.length} swipe` : ''
    glasses.show(`${step.tag}  READ   |   ${fmt(elapsed)}${more}   |   tap to answer`, step.pages[page])
    $('timer').classList.remove('good', 'over')
    $('timer').textContent = fmt(elapsed)
    return
  }
  if (step.label === 'PREP') body = mode === 'interview'
    ? `${body}\n\n(Think. Recording starts automatically. Tap to start now.)`
    : `${step.text}\n\n(Prepare - notes allowed. Tap to start speaking early.)`
  if (step.wait) {
    const last = answers[answers.length - 1]
    body = `Answer saved${last ? ` (${fmt(last.elapsed)})` : ''}.\n\nTake a breath.\nTap for the next question.\nDouble-tap to end.`
  }
  glasses.show(headerFor(step, elapsed), body)
  const timer = $('timer')
  if (step.target) {
    timer.textContent = fmt(elapsed)
    timer.classList.toggle('good', elapsed >= step.target[0] && elapsed <= step.target[1])
    timer.classList.toggle('over', elapsed > step.target[1])
  } else {
    timer.classList.remove('good')
    timer.textContent = step.mode === 'countdown' ? fmt(Math.max(0, Math.ceil(step.seconds - elapsed))) : fmt(elapsed)
    timer.classList.toggle('over', step.mode === 'countdown' ? elapsed >= step.seconds : elapsed > step.seconds)
  }
  if (step.mode === 'countdown' && (step.autoNext || step.hardStop) && elapsed >= step.seconds) next()
}

// ---------- session flow ----------
function startSession(choice: PartChoice) {
  if (!questions) return
  steps = buildSteps(questions, choice)
  beginSession()
}

function startInterview() {
  runInterview($<HTMLSelectElement>('ivSet').value, Number($<HTMLSelectElement>('ivStage').value) as Stage,
    $<HTMLInputElement>('ivShuffle').checked)
}

function runInterview(choice: string, stage: Stage, shuffle: boolean) {
  lastStage = stage
  steps = buildInterviewSteps(pack, choice, {
    prep: Math.max(0, Number($<HTMLInputElement>('ivPrep').value) || 0),
    answer: Math.max(15, Number($<HTMLInputElement>('ivAnswer').value) || 90),
    stage, shuffle,
  })
  if (!steps.length) return
  lastChoice = 'ids:' + [...new Set(steps.map((s) => s.itemId).filter(Boolean))].join(',')
  beginSession()
}

/** Same questions, same order, one stage harder. */
function nextStage() {
  if (lastStage >= 3) return
  const s = (lastStage + 1) as Stage
  $<HTMLSelectElement>('ivStage').value = String(s)
  void save('iv_stage', String(s))
  runInterview(lastChoice, s, s === 3 && $<HTMLInputElement>('ivShuffle').checked)
}

function beginSession() {
  answers = []
  idx = -1
  showView('practice')
  $('stepInfo').textContent = 'Ready'
  $('timer').textContent = '0:00'
  readyScreen()
}

async function finishStep() {
  clearInterval(ticker)
  const step = steps[idx]
  if (!step) return
  const elapsed = (Date.now() - startedAt) / 1000
  let audio: Blob | undefined
  let metrics
  if (recorder) {
    await glasses.mic(false)
    if (!recorder.isEmpty) { audio = recorder.toWav(); metrics = analyze(recorder.joined()) }
    recorder = null
  }
  if (!step.record) return
  const answer: Answer = { step, elapsed, audio, metrics }
  answers.push(answer)
  if (step.itemId && step.stage && elapsed >= 10 && step.stage > (progress[step.itemId] || 0)) {
    progress[step.itemId] = step.stage
    void save(progressKey(), JSON.stringify(progress))
  }
  if (stt) {
    const s = stt
    stt = null
    answer.pendingTranscript = s.finish().then((text) => {
      if (!answer.transcript?.trim()) answer.transcript = text
      if (!text && s.error) answer.sttError = s.error
      answer.pendingTranscript = undefined
      refreshTranscript(answer)
    })
  }
}

async function next() {
  if (idx >= 0) await finishStep()
  idx++
  if (idx >= steps.length) return endSession()
  const step = steps[idx]
  startedAt = Date.now()
  page = 0
  $('stepInfo').textContent = `${step.tag} - ${step.label}`
  $('stepText').textContent = step.wait ? 'Tap Next for the next question.'
    : step.pages ? step.pages.join('\n')
    : step.text + (step.cue ? `\n\nKey words: ${step.cue}` : '')
  $('liveText').textContent = ''
  $('sttStatus').textContent = ''
  micBytes = 0
  if (step.record && glasses.bridge) {
    recorder = new PcmRecorder()
    const key = $<HTMLInputElement>('sonioxKey').value.trim()
    if (key) {
      stt = new SonioxStream(key, step.text)
      stt.onText = (t) => { $('liveText').textContent = t }
      stt.onStatus = (st) => { $('sttStatus').textContent = `Mic ${(micBytes / 32000).toFixed(1)}s - ${st}` }
    } else {
      $('sttStatus').textContent = 'No Soniox key in Settings: live captions are off.'
    }
    await glasses.mic(true)
  }
  renderStep()
  ticker = window.setInterval(renderStep, 250)
}

async function endSession() {
  if (idx >= 0 && idx < steps.length) await finishStep()
  idx = steps.length
  const total = answers.reduce((s, a) => s + a.elapsed, 0)
  const up = mode === 'interview' && lastStage < 3
  glasses.show('SESSION COMPLETE', `${answers.length} answers  -  ${fmt(total)} speaking\n\nReview recordings on your phone.\n\n` +
    (up ? `Tap: same questions at stage ${lastStage + 1} (${STAGE_NAMES[(lastStage + 1) as Stage]})\n` : 'Tap: new session\n') + 'Double-tap: exit')
  $('nextStageBtn').hidden = !up
  if (up) $('nextStageBtn').textContent = `Same questions - stage ${lastStage + 1}: ${STAGE_NAMES[(lastStage + 1) as Stage]}`
  renderReview()
  renderPackList()
  showView('review')
}

function onInput(k: InputKind) {
  const view = currentView()
  if (view === 'practice') {
    const step = steps[idx]
    if (step?.pages && (k === 'up' || k === 'down')) {
      page = Math.max(0, Math.min(step.pages.length - 1, page + (k === 'down' ? 1 : -1)))
      renderStep()
    } else if (k === 'tap') next()
    else if (k === 'double') endSession()
  } else if (view === 'review') {
    if (k === 'tap' && mode === 'interview' && lastStage < 3 && answers.length) nextStage()
    else if (k === 'tap') { showView('home'); idleScreen() }
    else if (k === 'double') glasses.exit()
  } else {
    if (k === 'tap' && mode === 'interview') startInterview()
    else if (k === 'tap' && questions) startSession(selectedPart())
    else if (k === 'double') glasses.exit()
  }
}

// ---------- phone UI ----------
type View = 'home' | 'practice' | 'review'
function showView(v: View) {
  document.querySelectorAll<HTMLElement>('main[data-view]').forEach((el) => { el.hidden = el.dataset.view !== v })
  document.body.dataset.view = v
}
const currentView = () => document.body.dataset.view as View
const selectedPart = () => (document.querySelector<HTMLInputElement>('input[name=part]:checked')?.value || 'full') as PartChoice

function setPhoto(base64: string, mimeType: string) {
  photo = { base64, mimeType }
  $<HTMLImageElement>('preview').src = `data:${mimeType};base64,${base64}`
  $('preview').hidden = false
}

async function fileToBase64(file: Blob): Promise<{ base64: string; mimeType: string }> {
  // Downscale large camera photos to keep the request small.
  const img = await createImageBitmap(file)
  const scale = Math.min(1, 1568 / Math.max(img.width, img.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale)
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
  return { base64: canvas.toDataURL('image/jpeg', 0.85).split(',')[1], mimeType: 'image/jpeg' }
}

function renderQuestions() {
  if (!questions) return
  const q = questions
  $('qTopic').textContent = q.topic
  $('qList').innerHTML = `
    <h3>Part 1</h3><ol>${q.part1.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>
    <h3>Part 2</h3><p><b>${esc(q.part2.title)}</b></p><ul>${q.part2.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
    <p class="muted">Follow-up: ${esc(q.part2.followUp)}</p>
    <h3>Part 3</h3><ol>${q.part3.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>`
  $('questionsCard').hidden = false
  idleScreen()
}

function renderReview() {
  $('reviewList').innerHTML = ''
  $('feedbackOut').innerHTML = ''
  answers.forEach((a, i) => {
    const li = document.createElement('li')
    const over = a.elapsed > a.step.seconds && a.step.mode === 'countup'
    const short = (a.step.label === 'SPEAK' && a.elapsed < 100) || (!!a.step.target && a.elapsed < a.step.target[0])
    const long = !!a.step.target && a.elapsed > a.step.target[1]
    const m = a.metrics
    const aim = a.step.target ? ` (aim ${fmt(a.step.target[0])}-${fmt(a.step.target[1])})` : ' (aim for 1:40-2:00)'
    li.innerHTML = `<div class="rmeta">${a.step.tag} - ${a.step.label}
      <span class="${over || short || long ? 'warn' : ''}">${fmt(a.elapsed)}${over || long ? ' (long)' : ''}${short ? aim : ''}</span></div>
      <div class="rq">${esc(a.step.text.split('\n')[0])}</div>
      ${m ? `<div class="muted small">Voice ${Math.round(m.speechSec)}s - pauses over 1.5s: ${m.pauseCount} - longest ${m.longestPause.toFixed(1)}s</div>` : ''}`
    if (a.audio) {
      const au = document.createElement('audio')
      au.controls = true; au.src = URL.createObjectURL(a.audio)
      li.appendChild(au)
    }
    const ta = document.createElement('textarea')
    ta.rows = 3
    ta.addEventListener('input', () => { a.transcript = ta.value })
    li.appendChild(ta)
    transcriptBoxes.set(a, ta)
    refreshTranscript(a)
    $('reviewList').appendChild(li)
  })
}

const transcriptBoxes = new WeakMap<Answer, HTMLTextAreaElement>()
function refreshTranscript(a: Answer) {
  const ta = transcriptBoxes.get(a)
  if (!ta) return
  if (document.activeElement !== ta) ta.value = a.transcript || ''
  ta.placeholder = a.pendingTranscript ? 'Transcribing...'
    : a.sttError ? `${a.sttError} Paste or type what you said.`
    : 'Paste or type what you said'
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true } catch { /* not a secure context */ }
  const ta = document.createElement('textarea')
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0'
  document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length)
  const ok = document.execCommand('copy'); ta.remove()
  return ok
}

async function copyForClaude() {
  await Promise.all(answers.map((a) => a.pendingTranscript))
  const text = mode === 'interview'
    ? INTERVIEW_CLAUDE_PROMPT + interviewText(answers)
    : CLAUDE_APP_PROMPT + sessionText(questions?.topic || '', answers)
  const ok = await copyText(text)
  $<HTMLTextAreaElement>('exportText').value = text
  $('exportBox').hidden = ok
  $('reviewStatus').textContent = ok ? 'Copied. Paste it into the Claude app.' : 'Copy blocked here: select the text below and copy it.'
}

async function runFeedback() {
  const key = $<HTMLInputElement>('apiKey').value.trim()
  if (!key) { $('reviewStatus').textContent = 'Enter your Anthropic API key in settings first.'; return }
  if (answers.some((a) => a.pendingTranscript)) {
    $('reviewStatus').textContent = 'Finishing transcription...'
    await Promise.all(answers.map((a) => a.pendingTranscript))
  }
  if (!answers.some((a) => a.transcript?.trim())) { $('reviewStatus').textContent = 'Add at least one transcript first (paste or Transcribe).'; return }
  $<HTMLButtonElement>('feedbackBtn').disabled = true
  $('reviewStatus').textContent = 'Claude is assessing your answers...'
  glasses.show('FEEDBACK', 'Assessing your answers...')
  try {
    if (mode === 'interview') {
      const fb = await getInterviewFeedback(key, pack, answers)
      renderInterviewFeedback(fb)
      $('reviewStatus').textContent = ''
      glasses.show(`FEEDBACK  readiness ${fb.overall.readiness}/5`,
        fb.overall.priorities.map((p, i) => `${i + 1}. ${p}`).join('\n') + '\n\nTap: new session')
      return
    }
    const fb = await getFeedback(key, questions?.topic || '', answers)
    renderFeedback(fb)
    $('reviewStatus').textContent = ''
    glasses.show(`FEEDBACK  ~Band ${fb.overall.estimate}`,
      `Fluency ${fb.overall.fluency}  Vocab ${fb.overall.lexical}  Grammar ${fb.overall.grammar}\n\n` +
      fb.overall.priorities.map((p, i) => `${i + 1}. ${p}`).join('\n') + '\n\nTap: new session')
  } catch (err) {
    $('reviewStatus').textContent = `Error: ${(err as Error).message}`
  } finally { $<HTMLButtonElement>('feedbackBtn').disabled = false }
}

function renderFeedback(fb: Feedback) {
  const o = fb.overall
  $('feedbackOut').innerHTML = `
    <div class="bands">
      <div><b>${o.estimate}</b><span>Estimate*</span></div>
      <div><b>${o.fluency}</b><span>Fluency</span></div>
      <div><b>${o.lexical}</b><span>Vocabulary</span></div>
      <div><b>${o.grammar}</b><span>Grammar</span></div>
    </div>
    <p>${esc(o.summary)}</p>
    <h3>Practise next</h3><ol>${o.priorities.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>
    ${fb.answers.map((f) => {
      const a = answers[f.index - 1]
      return `<details class="fb"><summary>[${f.index}] ${a ? `${a.step.tag} ${a.step.label}` : ''}: ${esc(a?.step.text.split('\n')[0] || '')}</summary>
        <p>👍 ${esc(f.strengths)}</p>
        <ul>${f.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        ${f.corrections.map((c) => `<p class="corr"><s>${esc(c.original)}</s><br>→ ${esc(c.better)}</p>`).join('')}
        <p class="model"><b>Model answer</b><br>${esc(f.modelAnswer)}</p></details>`
    }).join('')}
    <p class="muted small">*Pronunciation isn't scored, so this estimate is based on the transcript only.</p>`
}

function renderInterviewFeedback(fb: InterviewFeedback) {
  const o = fb.overall
  const tick = (b: boolean, label: string) => `<span class="chip ${b ? 'ok' : 'no'}">${b ? '✓' : '✗'} ${label}</span>`
  $('feedbackOut').innerHTML = `
    <div class="bands one"><div><b>${o.readiness}/5</b><span>Interview readiness</span></div></div>
    <p>${esc(o.summary)}</p>
    <h3>Practise next</h3><ol>${o.priorities.map((p) => `<li>${esc(p)}</li>`).join('')}</ol>
    ${fb.answers.map((f) => {
      const a = answers[f.index - 1]
      return `<details class="fb"${f.accuracyFlags.length ? ' open' : ''}><summary>[${f.index}] ${esc(a?.step.text || '')}</summary>
        <p class="muted small">${esc(f.timing)}</p>
        <p>${tick(f.structure.situation, 'Situation')}${tick(f.structure.role, 'My role')}${tick(f.structure.result, 'Result')}${tick(f.structure.learning, 'Learning')}</p>
        ${f.accuracyFlags.length ? `<div class="flag"><b>Accuracy check</b><ul>${f.accuracyFlags.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
        <p>👍 ${esc(f.strengths)}</p>
        <ul>${f.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        ${f.missingPoints.length ? `<p class="muted small">Missing: ${f.missingPoints.map(esc).join(' / ')}</p>` : ''}
        ${f.languageFixes.map((c) => `<p class="corr"><s>${esc(c.original)}</s><br>→ ${esc(c.better)}</p>`).join('')}
        <p class="model"><b>Improved answer</b><br>${esc(f.improvedAnswer)}</p></details>`
    }).join('')}`
}

// ---------- interview pack ----------
async function setPack(p: InterviewPack, isDefault: boolean, persist: boolean) {
  pack = p; packIsDefault = isDefault
  if (persist) await save('interview_pack', isDefault ? '' : JSON.stringify(p))
  $('packName').textContent = `${p.title} - ${p.items.length} questions${isDefault ? ' (sample)' : ''}`
  $('packClear').hidden = isDefault
  const sel = $<HTMLSelectElement>('ivSet')
  sel.innerHTML = setOptions(p).map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')
  if (p.timing?.prep !== undefined) $<HTMLInputElement>('ivPrep').value = String(p.timing.prep)
  if (p.timing?.answer !== undefined) $<HTMLInputElement>('ivAnswer').value = String(p.timing.answer)
  try { progress = JSON.parse((await load(progressKey())) || '{}') } catch { progress = {} }
  renderPackList()
  if (currentView() === 'home') idleScreen()
}

const progressKey = () => `iv_progress:${pack.title}`
function renderPackList() {
  const dots = (n: number) => [1, 2, 3].map((s) => (s <= n ? '●' : '○')).join('')
  $('ivList').innerHTML = pack.items.map((it) =>
    `<li><span class="stage" title="stages done">${dots(progress[it.id] || 0)}</span> <b>${esc(it.id)}</b> ${esc(it.questions[0])}</li>`).join('')
}

async function importPackText(text: string) {
  const t = text.trim()
  try {
    if (t.startsWith('{')) {
      await setPack(parsePack(t), false, true)
      $('packStatus').textContent = 'Pack loaded and saved on this device.'
      return
    }
    const cards = parseCueCards(t)
    if (!cards.length) throw new Error('paste a JSON pack, or cue cards like "[1] Question" with key words on the next line.')
    // Keep the loaded pack's facts and rules (used for the accuracy check); the cards replace its questions.
    const fromDefault = packIsDefault
    const base: InterviewPack = fromDefault ? { title: 'Cue cards', items: [] } : pack
    const title = fromDefault ? 'Cue cards' : `${pack.title.replace(/ - cue cards$/, '')} - cue cards`
    await setPack({ ...base, title,
      timing: { ...(base.timing || {}), prep: 45, answer: 90 }, sets: {}, items: cards }, false, true)
    const bare = cards.filter((c) => !c.keywords).length
    $('packStatus').textContent = `${cards.length} cue cards loaded${bare ? ` (${bare} without key words)` : ''}. Prep 45s, answer 90s.` +
      (fromDefault ? '' : ' Facts and rules from your pack are kept for feedback.')
  } catch (err) {
    $('packStatus').textContent = `Could not read pack: ${(err as Error).message}`
  }
}

function setMode(m: Mode) {
  mode = m
  void save('mode', m)
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m))
  $('interviewMode').hidden = m !== 'interview'
  $('ieltsMode').hidden = m !== 'ielts'
  idleScreen()
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

function setBusy(on: boolean, msg = '') {
  $<HTMLButtonElement>('generate').disabled = on
  $('status').textContent = msg
}

async function init() {
  showView('home')
  glasses.onInput = onInput
  glasses.onAudio = (pcm) => {
    micBytes += pcm.byteLength
    recorder?.push(pcm); stt?.push(pcm)
    if (!stt && recorder) $('sttStatus').textContent = `Mic ${(micBytes / 32000).toFixed(1)}s`
  }
  glasses.onPreview = (h, b) => { $('hudHeader').textContent = h; $('hudBody').textContent = b }

  const connected = await glasses.connect()
  $('conn').textContent = connected ? 'G2 connected' : 'Browser preview (no glasses)'
  $('conn').classList.toggle('ok', connected)
  idleScreen()

  $<HTMLInputElement>('apiKey').value = await load('anthropic_key')
  const saved = await load('questions')
  if (saved) { try { questions = JSON.parse(saved); renderQuestions() } catch { /* ignore */ } }

  const savedPack = await load('interview_pack')
  if (savedPack) { try { await setPack(parsePack(savedPack), false, false) } catch { await setPack(DEFAULT_PACK, true, false) } }
  else await setPack(DEFAULT_PACK, true, false)
  setMode(((await load('mode')) as Mode) || 'interview')
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)))
  $('packFileBtn').addEventListener('click', () => $<HTMLInputElement>('packFile').click())
  $('packFile').addEventListener('change', async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0]
    if (f) await importPackText(await f.text())
  })
  $('packPaste').addEventListener('paste', (e) => {
    const t = (e as ClipboardEvent).clipboardData?.getData('text/plain')
    if (t) { e.preventDefault(); void importPackText(t); ($('packPaste') as HTMLTextAreaElement).value = '' }
  })
  $('packPasteBtn').addEventListener('click', () => {
    const t = $<HTMLTextAreaElement>('packPaste').value.trim()
    if (t) void importPackText(t)
  })
  $('packClear').addEventListener('click', async () => { await setPack(DEFAULT_PACK, true, true); $('packStatus').textContent = 'Removed. Using the sample questions.' })
  $('ivStart').addEventListener('click', () => startInterview())
  const st = await load('iv_stage')
  if (st) $<HTMLSelectElement>('ivStage').value = st
  $('ivStage').addEventListener('change', (e) => save('iv_stage', (e.target as HTMLSelectElement).value))
  $('nextStageBtn').addEventListener('click', () => nextStage())

  $<HTMLInputElement>('sonioxKey').value = await load('soniox_key')
  $('sonioxKey').addEventListener('change', (e) => save('soniox_key', (e.target as HTMLInputElement).value.trim()))

  // Paste a screenshot / copied image of the topic straight into the topic box.
  $('topicText').addEventListener('paste', async (e) => {
    const item = [...((e as ClipboardEvent).clipboardData?.items || [])].find((it) => it.type.startsWith('image/'))
    const file = item?.getAsFile()
    if (file) { e.preventDefault(); const p = await fileToBase64(file); setPhoto(p.base64, p.mimeType) }
  })
  $('pasteBtn').addEventListener('click', async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'))
        if (type) { const p = await fileToBase64(await item.getType(type)); return setPhoto(p.base64, p.mimeType) }
        if (item.types.includes('text/plain')) {
          $<HTMLTextAreaElement>('topicText').value = await (await item.getType('text/plain')).text()
          return
        }
      }
    } catch {
      $('topicText').focus()
      $('status').textContent = 'Long-press the text box and choose Paste.'
    }
  })

  $('feedbackBtn').addEventListener('click', () => runFeedback())
  $('copyBtn').addEventListener('click', () => copyForClaude())

  $('apiKey').addEventListener('change', (e) => save('anthropic_key', (e.target as HTMLInputElement).value.trim()))

  $('camera').addEventListener('click', async () => {
    if (glasses.bridge) {
      const img = await glasses.bridge.captureImageFromCamera().catch(() => null)
      if (img) return setPhoto(img.base64.replace(/^data:[^,]+,/, ''), img.mimeType || 'image/jpeg')
      return
    }
    $<HTMLInputElement>('fileCam').click()
  })
  $('album').addEventListener('click', async () => {
    if (glasses.bridge) {
      const img = await glasses.bridge.pickImageFromAlbum().catch(() => null)
      if (img) return setPhoto(img.base64.replace(/^data:[^,]+,/, ''), img.mimeType || 'image/jpeg')
      return
    }
    $<HTMLInputElement>('fileAlbum').click()
  })
  for (const id of ['fileCam', 'fileAlbum']) {
    $(id).addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0]
      if (f) { const p = await fileToBase64(f); setPhoto(p.base64, p.mimeType) }
    })
  }

  $('generate').addEventListener('click', async () => {
    const key = $<HTMLInputElement>('apiKey').value.trim()
    const text = $<HTMLTextAreaElement>('topicText').value
    if (!key) return setBusy(false, 'Enter your Anthropic API key first.')
    if (!photo && !text.trim()) return setBusy(false, 'Take a photo or type a topic.')
    await save('anthropic_key', key)
    setBusy(true, 'Reading the topic and writing questions...')
    glasses.show('IELTS SPEAKING', 'Generating questions...')
    try {
      questions = await generateQuestions(key, { imageBase64: photo?.base64, mimeType: photo?.mimeType, text })
      await save('questions', JSON.stringify(questions))
      renderQuestions()
      setBusy(false, '')
    } catch (err) {
      setBusy(false, `Error: ${(err as Error).message}`)
      idleScreen()
    }
  })

  $('start').addEventListener('click', () => startSession(selectedPart()))
  $('nextBtn').addEventListener('click', () => next())
  $('endBtn').addEventListener('click', () => endSession())
  $('againBtn').addEventListener('click', () => { showView('home'); idleScreen() })
  document.addEventListener('keydown', (e) => {   // keyboard shortcuts for browser testing
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onInput('tap') }
    if (e.key === 'Escape') onInput('double')
    if (e.key === 'ArrowDown') onInput('down')
    if (e.key === 'ArrowUp') onInput('up')
  })
}

init()
