// Cleans "poisoned" Qwen output. Since 14.12.2026 Qwen returns text for an account whose IP it classifies
// as a special region (/api/config: enable_manage_cookies + no app download) with Latin/Greek look-alikes
// in place of Cyrillic letters and runs of invisible format characters between words. The text looks
// normal but breaks search, TTS and EPUB, and the novel validator passes it.
//
// Cleaning is line-local (no state crosses a '\n'), so a stream can be cleaned one complete line at a time
// and the result equals cleaning the whole text at once.

const INVISIBLE_RE = /[​-‏‪-‮⁠-⁯︀-️﻿]/g
// ZWNJ and the bidi marks/embeddings are legitimate in these scripts — leave them alone on such lines.
const BIDI_OR_ZWNJ_RE = /[‌‎‏‪-‮]/
const NEEDS_BIDI_RE = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Devanagari}\p{Script=Bengali}]/u
// ZWJ and VS-15/16 are part of emoji sequences (👨‍👩, ❤️, 1️⃣) — keep them next to a pictograph or keycap.
const EMOJI_JOINER_RE = /[‍︎️]/
const PICTO_RE = /\p{Extended_Pictographic}/u

const LOOKALIKE = {
    a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у',
    A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х',
    'ο': 'о', 'Α': 'А', 'Β': 'В', 'Ε': 'Е', 'Η': 'Н', 'Κ': 'К', 'Μ': 'М', 'Ο': 'О', 'Ρ': 'Р', 'Τ': 'Т', 'Χ': 'Х',
}
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKE).join('')}]`, 'g')
const LOOKALIKE_TEST_RE = new RegExp(`[${Object.keys(LOOKALIKE).join('')}]`)
const GREEK_RE = /[Ͱ-Ͽ]/
const CYRILLIC_RE = /[Ѐ-ӿ]/
const WORD_RE = /[\p{L}\p{M}]+/gu

function sanitizeText(text) {
    const stats = { invisible: 0, lookalike: 0 }
    const out = String(text).split('\n').map(line => {
        const before = stats.invisible
        const stripped = stripInvisible(line, stats)
        return fixLookalikes(stripped, stats, stats.invisible > before)
    }).join('\n')
    return { text: out, invisible: stats.invisible, lookalike: stats.lookalike }
}

// Stream helper: push() raw deltas, complete lines go to emit() cleaned; flush() emits the held-back tail.
function createLineSanitizer(emit) {
    let pending = ''
    return {
        push(delta) {
            pending += delta
            const cut = pending.lastIndexOf('\n')
            if (cut < 0) return
            emit(sanitizeText(pending.slice(0, cut + 1)).text)
            pending = pending.slice(cut + 1)
        },
        flush() {
            if (pending) emit(sanitizeText(pending).text)
            pending = ''
        },
    }
}

function stripInvisible(line, stats) {
    const keepBidi = NEEDS_BIDI_RE.test(line)
    return line.replace(INVISIBLE_RE, (ch, i, s) => {
        if (keepBidi && BIDI_OR_ZWNJ_RE.test(ch)) return ch
        if (EMOJI_JOINER_RE.test(ch)) {
            const prev = Array.from(s.slice(Math.max(0, i - 2), i)).pop() || ''
            const next = i + 1 < s.length ? String.fromCodePoint(s.codePointAt(i + 1)) : ''
            if (PICTO_RE.test(prev) || PICTO_RE.test(next) || next === '⃣') return ch
        }
        stats.invisible++
        return ''
    })
}

// A word with Cyrillic in it gets its look-alikes mapped back. A word made only of look-alikes ("c", "a",
// "ee") sits next to a Cyrillic word and is mapped only when it holds a Greek look-alike or the line is
// already proven poisoned (invisibles stripped / a mixed word): real Russian text uses standalone Latin
// for grades and codes ("уровня C", "класса E9"). Repeat so runs of such words resolve.
// Words with any other Latin/Greek letter are left alone, so real English stays intact.
function fixLookalikes(line, stats, poisoned) {
    const words = [...line.matchAll(WORD_RE)].map(m => ({ start: m.index, end: m.index + m[0].length, text: m[0] }))
    if (!words.some(w => CYRILLIC_RE.test(w.text))) return line
    const isCyr = words.map(w => CYRILLIC_RE.test(w.text))
    const onlyLookalike = words.map(w => [...w.text].every(ch => ch in LOOKALIKE))
    const lineProven = poisoned || words.some((w, k) => isCyr[k] && LOOKALIKE_TEST_RE.test(w.text))
    const standaloneOk = words.map((w, k) => onlyLookalike[k] && (lineProven || GREEK_RE.test(w.text)))
    const fixed = new Array(words.length).fill(false)
    for (let changed = true; changed;) {
        changed = false
        words.forEach((w, k) => {
            if (fixed[k] || !(isCyr[k] || (standaloneOk[k] && (isCyr[k - 1] || isCyr[k + 1])))) return
            fixed[k] = true
            const before = w.text
            w.text = before.replace(LOOKALIKE_RE, ch => { stats.lookalike++; return LOOKALIKE[ch] })
            if (!isCyr[k] && w.text !== before) { isCyr[k] = true; changed = true }
        })
    }
    let out = '', pos = 0
    for (const w of words) { out += line.slice(pos, w.start) + w.text; pos = w.end }
    return out + line.slice(pos)
}

module.exports = { sanitizeText, createLineSanitizer }
