/**
 * Executes the exact production bundle (dist/assets/*.js) inside jsdom
 * and reports the first JavaScript error with its real stack.
 */
import { JSDOM } from 'jsdom'
import { readFileSync, existsSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const assets = join(root, 'dist', 'assets')

const js = readdirSync(assets).find(f => f.endsWith('.js'))
const cssName = readdirSync(assets).find(f => f.endsWith('.css'))
if (!js) { console.error('No bundle found'); process.exit(1) }

const code = readFileSync(join(assets, js), 'utf8')

const virtualConsole = new (await import('jsdom')).VirtualConsole()
const errors = []
virtualConsole.on('jsdomError', (e) => {
  // Filter out noise we deliberately allow in the jsdom environment
  const msg = String(e.message || e)
  if (msg.includes('IntersectionObserver') || msg.includes('scrollTo')) return
  errors.push({ msg, stack: e.detail?.stack || e.stack || '' })
})
virtualConsole.on('error', (...a) => errors.push({ msg: a.map(String).join(' ') }))

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:4173/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  virtualConsole
})

const { window } = dom
window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }))
window.requestAnimationFrame = (cb) => setTimeout(cb, 0)
window.cancelAnimationFrame = (id) => clearTimeout(id)
// jsdom lacks IntersectionObserver — browsers have it; stub for the test only
window.IntersectionObserver = class {
  constructor(cb) { this.cb = cb }
  observe(el) { this.cb([{ isIntersecting: true, target: el }], this) }
  unobserve() {}
  disconnect() {}
}
// jsdom lacks scrollTo animations
window.scrollTo = () => {}

try {
  window.eval(code)
} catch (e) {
  console.error('\n=== SYNC CRASH DURING EVAL ===')
  console.error(e.stack || e.message || String(e))
  process.exit(2)
}

// Let effects/timers run
await new Promise(r => setTimeout(r, 300))

const rootHtml = window.document.getElementById('root').innerHTML
console.log('ROOT LENGTH:', rootHtml.length)
console.log('ROOT SNIPPET:', rootHtml.slice(0, 300).replace(/\s+/g, ' '))
console.log('HAS NAVBAR:', rootHtml.includes('navbar'))
console.log('HAS HERO:', rootHtml.includes('hero'))
console.log('HAS CARDS:', rootHtml.includes('card'))
console.log('\nERRORS CAPTURED:', errors.length)
for (const e of errors.slice(0, 5)) {
  console.error('---', e.msg, '\n', (e.stack || '').split('\n').slice(0, 6).join('\n'))
}
