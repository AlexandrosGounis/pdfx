import type { PDFFont } from 'pdf-lib'

export interface WrapMember {
  envelope: number
  baseSize: number
  font: PDFFont
  widthSafety: number
  text: string
}

export interface WrappedMember {
  text: string
  size: number
}

export const SIZE_SEARCH_STEPS = 32

function measure(font: PDFFont, text: string, size: number, fallback: number): number {
  try {
    return font.widthOfTextAtSize(text, size)
  } catch {
    return text.length * size * fallback
  }
}

function distribute(
  members: WrapMember[],
  words: string[],
  factor: number,
  fallback: number
): string[] | null {
  const lines: string[] = []
  let index = 0
  for (const [i, member] of members.entries()) {
    const size = member.baseSize * factor
    let line = ''
    while (index < words.length) {
      const candidate = line.length === 0 ? words[index] : `${line} ${words[index]}`
      const overflows =
        measure(member.font, candidate, size, fallback) * member.widthSafety > member.envelope
      if (overflows) {
        if (i < members.length - 1) break
        return null
      }
      line = candidate
      index++
    }
    lines.push(line)
  }
  return index >= words.length ? lines : null
}

export function rewrapMembers(
  members: WrapMember[],
  minFactor: number,
  fallback: number
): WrappedMember[] {
  const words = members
    .map((m) => m.text)
    .join(' ')
    .split(/\s+/)
    .filter((w) => w.length > 0)
  const fullSize = distribute(members, words, 1, fallback)
  if (fullSize) {
    return members.map((m, i) => ({ text: fullSize[i], size: m.baseSize }))
  }

  const floor = distribute(members, words, minFactor, fallback)
  if (floor) {
    let feasibleFactor = minFactor
    let infeasibleFactor = 1
    let lines = floor
    for (let i = 0; i < SIZE_SEARCH_STEPS; i++) {
      const candidateFactor = (feasibleFactor + infeasibleFactor) / 2
      const candidate = distribute(members, words, candidateFactor, fallback)
      if (candidate) {
        feasibleFactor = candidateFactor
        lines = candidate
      } else {
        infeasibleFactor = candidateFactor
      }
    }
    return members.map((m, i) => ({
      text: lines[i],
      size: m.baseSize * feasibleFactor
    }))
  }

  const forced: string[] = members.map(() => '')
  const perLine = Math.ceil(words.length / members.length)
  for (const [i] of members.entries()) {
    forced[i] = words.slice(i * perLine, (i + 1) * perLine).join(' ')
  }
  return members.map((m, i) => ({ text: forced[i], size: m.baseSize * minFactor }))
}
