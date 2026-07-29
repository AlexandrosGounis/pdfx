import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let server
let fitSegments

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent'
  })
  ;({ fitSegments } = await server.ssrLoadModule('/src/renderer/src/pdfx/translate-fit.ts'))
})

after(async () => {
  await server?.close()
})

const font = {
  widthOfTextAtSize(text, size) {
    return text.length * size
  }
}

const proportionalFont = (factor) => ({
  widthOfTextAtSize(text, size) {
    return text.length * size * factor
  }
})

function segment({
  index,
  line,
  block = 0,
  text,
  widthPts,
  flowX,
  fontSize = 10,
  bold = false,
  fontName = 'FixtureSans'
}) {
  return {
    index,
    line,
    block,
    text,
    rect: { x: flowX / 500, y: line / 20, w: widthPts / 500, h: 0.02 },
    fontSize,
    widthPts,
    baselineX: flowX / 500,
    baselineY: line / 20,
    family: 'sans',
    bold,
    italic: false,
    condensed: false,
    fontName
  }
}

function input({
  index,
  line,
  block,
  source,
  replacement,
  widthPts = source.length * 10,
  flowX = 0,
  fontSize = 10,
  inkX = flowX,
  inkWidth = widthPts,
  fixed = false,
  bold = false,
  fontName = 'FixtureSans',
  pickedFont = font,
  capHeightEm = null,
  widthSafety = 1
}) {
  return {
    segment: segment({
      index,
      line,
      block,
      text: source,
      widthPts,
      flowX,
      fontSize,
      bold,
      fontName
    }),
    text: replacement,
    picked: { font: pickedFont, capHeightEm, widthSafety },
    inkRect: { x: inkX, y: line * 20, w: inkWidth, h: 10 },
    flowX,
    fixed
  }
}

test('rewraps prose after a fixed metric without crossing the metric', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: '84%',
        replacement: '84%',
        flowX: 0,
        fixed: true,
        bold: true
      }),
      input({
        index: 1,
        line: 0,
        source: 'old',
        replacement: 'one two',
        flowX: 30
      }),
      input({
        index: 2,
        line: 1,
        source: 'old old old',
        replacement: 'three four',
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 110],
        [1, 110],
        [2, 110]
      ])
    }
  )

  assert.equal(fitted[0].text, '84%')
  assert.equal(fitted[1].text, 'one two')
  assert.equal(fitted[2].text, 'three four')
  assert.equal(fitted[1].segment.line, 0)
  assert.equal(fitted[2].segment.line, 1)
})

test('reflows prose runs on both sides of an anchor using their final widths', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a',
        widthPts: 70,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'aaaa aaaaa',
        widthPts: 40,
        flowX: 0
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 40,
        fixed: true
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'aaa aaaa',
        widthPts: 40,
        flowX: 50
      }),
      input({
        index: 4,
        line: 2,
        source: 'src',
        replacement: 'a',
        widthPts: 70,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 70],
        [1, 100],
        [2, 100],
        [3, 100],
        [4, 70]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'a aaaa', size: 10, scale: 1 },
      { text: 'aaaaa', size: 10, scale: 1 },
      { text: '|', size: 10, scale: 1 },
      { text: 'aaa', size: 10, scale: 1 },
      { text: 'aaaa a', size: 10, scale: 1 }
    ]
  )
})

test('finds a joint full-size wrap when sequential anchor reflow gets stuck', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a',
        widthPts: 40,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'a aaa',
        widthPts: 20,
        flowX: 0
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 20,
        fixed: true
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'a a',
        widthPts: 30,
        flowX: 30
      }),
      input({
        index: 4,
        line: 2,
        source: 'src',
        replacement: 'a',
        widthPts: 40,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 40],
        [1, 60],
        [2, 60],
        [3, 60],
        [4, 40]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'a a', size: 10, scale: 1 },
      { text: 'aaa', size: 10, scale: 1 },
      { text: '|', size: 10, scale: 1 },
      { text: 'a', size: 10, scale: 1 },
      { text: 'a a', size: 10, scale: 1 }
    ]
  )
})

test('includes initially fitting runs in an overflowing anchor component', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'a a',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 30,
        fixed: true
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'a',
        widthPts: 10,
        flowX: 40
      }),
      input({
        index: 4,
        line: 2,
        source: 'src',
        replacement: 'a a',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 5,
        line: 2,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 30,
        fixed: true
      }),
      input({
        index: 6,
        line: 2,
        source: 'src',
        replacement: 'a a a',
        widthPts: 9,
        flowX: 40
      }),
      input({
        index: 7,
        line: 3,
        source: 'src',
        replacement: 'a',
        widthPts: 30,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 30],
        [1, 70],
        [2, 70],
        [3, 70],
        [4, 49],
        [5, 49],
        [6, 49],
        [7, 30]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'a a', size: 10, scale: 1 },
      { text: 'a', size: 10, scale: 1 },
      { text: '|', size: 10, scale: 1 },
      { text: 'a a a', size: 10, scale: 1 },
      { text: '', size: 10, scale: 1 },
      { text: '|', size: 10, scale: 1 },
      { text: 'a a', size: 10, scale: 1 },
      { text: 'a a', size: 10, scale: 1 }
    ]
  )
})

test('uses the maximum feasible size for jointly constrained anchor runs', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a',
        widthPts: 40,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'a aaa',
        widthPts: 12,
        flowX: 0
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 12,
        fixed: true
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'a a',
        widthPts: 20,
        flowX: 22
      }),
      input({
        index: 4,
        line: 2,
        source: 'src',
        replacement: 'a',
        widthPts: 40,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 40],
        [1, 42],
        [2, 42],
        [3, 42],
        [4, 40]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text }) => text),
    ['a a', 'aaa', '|', 'a', 'a a']
  )
  for (const result of fitted.filter(({ text }) => text !== '|')) {
    assert.ok(Math.abs(result.size - 8) < 1e-6)
    assert.equal(result.scale, 1)
  }
  assert.equal(fitted[2].size, 10)
  assert.equal(fitted[2].scale, 1)
})

test('includes a single-slot prose run in the joint size solution', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a',
        widthPts: 40,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'aaa',
        widthPts: 20,
        flowX: 0
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: '|',
        widthPts: 10,
        flowX: 20,
        fixed: true
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'bbbb',
        widthPts: 40,
        flowX: 30
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 40],
        [1, 70],
        [2, 70],
        [3, 70]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text }) => text),
    ['a', 'aaa', '|', 'bbbb']
  )
  for (const result of [fitted[0], fitted[1], fitted[3]]) {
    assert.ok(Math.abs(result.size - 60 / 7) < 1e-6)
    assert.equal(result.scale, 1)
  }
  assert.equal(fitted[2].size, 10)
  assert.equal(fitted[2].scale, 1)
})

test(
  'rejects a locally impossible late run before exploring every prefix partition',
  { timeout: 1000 },
  () => {
    const inputs = []
    const segmentFlowRight = new Map()
    let index = 0
    const add = (options) => {
      const current = index++
      inputs.push(input({ index: current, block: 0, source: 'src', ...options }))
      const lineRight =
        options.line === 0 ? 120 : options.line === 7 ? 40 : options.line === 8 ? 30 : 310
      segmentFlowRight.set(current, lineRight)
    }

    for (let run = 0; run < 8; run++) {
      add({
        line: run,
        replacement: 'a a a a a a a',
        widthPts: run === 0 ? 120 : 10,
        flowX: run === 0 ? 0 : 20
      })
      add({
        line: run + 1,
        replacement: 'a',
        widthPts: run === 7 ? 30 : 10,
        flowX: 0
      })
      if (run < 7) {
        add({
          line: run + 1,
          replacement: '|',
          widthPts: 10,
          flowX: 10,
          fixed: true
        })
      }
    }

    const fitted = fitSegments(inputs, [], { segmentFlowRight })
    assert.equal(fitted.length, 23)
    assert.equal(fitted.filter(({ text }) => text === '|').length, 7)
    assert.ok(fitted.every(({ size, scale }) => Number.isFinite(size) && Number.isFinite(scale)))
  }
)

test('memoizes globally impossible anchor-chain capacity states', { timeout: 1000 }, () => {
  const runCount = 8
  const wordCount = 16
  const initialLimit = 7
  const finalMinimum = 9
  const firstSlot = Array(wordCount - 1)
    .fill('a')
    .join(' ')
  const widthForWords = (count) => (count === 0 ? 0 : (2 * count - 1) * 10)
  const inputs = []
  const segmentFlowRight = new Map()
  let index = 0
  const add = ({ line, replacement, flowX, right, fixed = false }) => {
    const current = index++
    inputs.push(
      input({
        index: current,
        block: 0,
        source: 'src',
        replacement,
        widthPts: 10,
        flowX,
        fixed
      })
    )
    segmentFlowRight.set(current, right)
  }

  add({
    line: 0,
    replacement: firstSlot,
    flowX: 0,
    right: widthForWords(initialLimit)
  })
  for (let line = 1; line < runCount; line++) {
    add({ line, replacement: 'a', flowX: 0, right: (2 * wordCount - 1) * 10 })
    add({
      line,
      replacement: '|',
      flowX: 10,
      right: (2 * wordCount - 1) * 10,
      fixed: true
    })
    add({
      line,
      replacement: firstSlot,
      flowX: 20,
      right: (2 * wordCount - 1) * 10
    })
  }
  add({
    line: runCount,
    replacement: 'a',
    flowX: 0,
    right: widthForWords(wordCount - finalMinimum)
  })

  const fitted = fitSegments(inputs, [], { segmentFlowRight })
  assert.equal(fitted.length, 23)
  assert.ok(fitted.every(({ size, scale }) => Number.isFinite(size) && Number.isFinite(scale)))
})

test('reflows multiple prose slots that share a line', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'aaa',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 1,
        line: 0,
        source: 'src',
        replacement: 'aaa aaa',
        widthPts: 40,
        flowX: 40
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: 'aaa',
        widthPts: 80,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 80],
        [1, 80],
        [2, 80]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'aaa', size: 10, scale: 1 },
      { text: 'aaa', size: 10, scale: 1 },
      { text: 'aaa aaa', size: 10, scale: 1 }
    ]
  )
})

test('does not condense a fixed metric when neighbouring prose overflows', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: '84%',
        replacement: '84%',
        flowX: 0,
        fixed: true,
        bold: true
      }),
      input({
        index: 1,
        line: 0,
        source: 'old',
        replacement: 'one two',
        flowX: 30
      })
    ],
    [],
    {}
  )

  assert.equal(fitted[0].size, 10)
  assert.equal(fitted[0].scale, 1)
  assert.ok(fitted[1].scale < 1)
})

test('fits tab-stop-separated chains independently', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        block: 0,
        source: 'head',
        replacement: 'heading-long',
        flowX: 0
      }),
      input({
        index: 1,
        line: 0,
        block: 1,
        source: 'date',
        replacement: 'date',
        flowX: 200,
        fixed: true
      })
    ],
    [],
    {}
  )

  assert.equal(fitted[0].size, 10)
  assert.equal(fitted[0].scale, 1)
  assert.equal(fitted[1].size, 10)
  assert.equal(fitted[1].scale, 1)
})

test('does not move words or size reductions across parallel position-chain lanes', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'aa aa bb',
        widthPts: 50,
        flowX: 0
      }),
      input({
        index: 1,
        line: 0,
        source: 'src',
        replacement: 'RR',
        widthPts: 20,
        flowX: 100
      }),
      input({
        index: 2,
        line: 1,
        source: 'src',
        replacement: 'cc',
        widthPts: 50,
        flowX: 0
      }),
      input({
        index: 3,
        line: 1,
        source: 'src',
        replacement: 'SS',
        widthPts: 20,
        flowX: 100
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 50],
        [1, 120],
        [2, 50],
        [3, 120]
      ])
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'aa aa', size: 10, scale: 1 },
      { text: 'RR', size: 10, scale: 1 },
      { text: 'bb cc', size: 10, scale: 1 },
      { text: 'SS', size: 10, scale: 1 }
    ]
  )
})

test('does not merge a distant isolated chain into an established lane', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'a a a a',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'b b',
        widthPts: 30,
        flowX: 0
      }),
      input({
        index: 2,
        line: 2,
        source: 'src',
        replacement: 'ZZ',
        widthPts: 70,
        flowX: 300
      })
    ],
    [],
    {
      segmentFlowRight: new Map([
        [0, 30],
        [1, 30],
        [2, 370]
      ])
    }
  )

  assert.equal(
    fitted
      .slice(0, 2)
      .map(({ text }) => text)
      .join(' ')
      .replace(/\s+/g, ' '),
    'a a a a b b'
  )
  assert.equal(fitted[2].text, 'ZZ')
  assert.equal(fitted[2].size, 10)
  assert.equal(fitted[2].scale, 1)
})

test('does not move words or size reductions across font face and size boundaries', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'src',
        replacement: 'aa aa',
        widthPts: 30,
        flowX: 0,
        fontSize: 10,
        fontName: 'BodyFace'
      }),
      input({
        index: 1,
        line: 1,
        source: 'src',
        replacement: 'BB',
        widthPts: 100,
        flowX: 0,
        fontSize: 20,
        fontName: 'DisplayFace'
      })
    ],
    [],
    {}
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'aa aa', size: 6, scale: 1 },
      { text: 'BB', size: 20, scale: 1 }
    ]
  )
})

test('uses visual flow coordinates for a rotated line', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'left',
        replacement: 'left',
        widthPts: 40,
        flowX: 0,
        inkX: 100,
        inkWidth: 10
      }),
      input({
        index: 1,
        line: 0,
        source: 'right',
        replacement: 'right',
        widthPts: 50,
        flowX: 50,
        inkX: 100,
        inkWidth: 10
      })
    ],
    [],
    {}
  )

  assert.deepEqual(
    fitted.map(({ size, scale }) => ({ size, scale })),
    [
      { size: 10, scale: 1 },
      { size: 10, scale: 1 }
    ]
  )
})

test('keeps source size when translated words fit across the existing line slots', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'aaaaaaa',
        replacement: 'aaaa bbbb cccc',
        widthPts: 70,
        flowX: 0
      }),
      input({
        index: 1,
        line: 1,
        source: 'dd',
        replacement: 'dd',
        widthPts: 20,
        flowX: 0
      })
    ],
    [],
    {
      freeSpanRight: () => 100,
      contentRight: 100,
      flowSpanRight: () => 100,
      flowContentRight: 100
    }
  )

  assert.deepEqual(
    fitted.map(({ text, size, scale }) => ({ text, size, scale })),
    [
      { text: 'aaaa bbbb', size: 10, scale: 1 },
      { text: 'cccc dd', size: 10, scale: 1 }
    ]
  )
})

test('keeps a full-size ordered wrap in the six-slot anchored paragraph shape', () => {
  const sourceParts = [
    'additional margin',
    'Indirect sales starts with shared plans and clear coverage.',
    'Partners are activated in each market with measurable objectives.',
    'The same operating model connects every commercial team.',
    'The industry changes, but the method remains stable.',
    'Teams use reliable data and practical tools until adoption lasts.'
  ]
  const translatedParts = [
    'zusätzlicher Inhalt für eine deutlich längere übersetzte Zeile.',
    'Dieser neutrale Absatz verteilt seine Wörter über vorhandene Zeilen und bewahrt ihre Reihenfolge.',
    'Längere Übersetzungen nutzen den freien Platz, ohne feste Zahlen oder andere Spalten zu verschieben.',
    'Die Schriftgröße bleibt gleich, sobald eine geordnete Aufteilung in die ursprünglichen Felder passt.',
    'Schriftstile, Anker und Tabulatoren bleiben dabei sauber getrennt.',
    'Jede Zeile erhält nur die Wörter, die ihre gemessene Breite sicher aufnehmen kann, bis der Absatz vollständig gesetzt ist.'
  ]
  const translated = translatedParts.join(' ')
  const slotWidths = [64.2364677, 501.697387, 501.697387, 501.697387, 501.697387, 501.697387]
  const blockRight = 501.697387
  const fixtureFont = proportionalFont(0.455)
  const makeInputs = (parts, capHeightEm, widthSafety) =>
    slotWidths.map((widthPts, index) =>
      input({
        index,
        line: index,
        source: sourceParts[index],
        replacement: parts[index],
        widthPts,
        flowX: index === 0 ? blockRight - widthPts : 0,
        fontSize: 9,
        pickedFont: fixtureFont,
        capHeightEm,
        widthSafety
      })
    )
  const glyphs = slotWidths.map((widthPts, index) => ({
    box: {
      x: index === 0 ? blockRight - widthPts : 0,
      y: index * 20,
      w: widthPts,
      h: 10
    },
    color: [0, 0, 0],
    capHeightPts: 9 * 0.708,
    invisible: false
  }))
  const segmentFlowRight = new Map(slotWidths.map((_, index) => [index, blockRight]))
  const sourceFitted = fitSegments(makeInputs(sourceParts, 0.708, 1), glyphs, { segmentFlowRight })
  const translatedFitted = fitSegments(makeInputs(translatedParts, 0.718, 1.01), glyphs, {
    segmentFlowRight
  })

  assert.equal(
    translatedFitted
      .map(({ text }) => text)
      .join(' ')
      .replace(/\s+/g, ' '),
    translated
  )
  assert.deepEqual(
    translatedFitted.map(({ size, scale }) => ({ size, scale })),
    sourceFitted.map(({ size, scale }) => ({ size, scale }))
  )
  assert.deepEqual(
    sourceFitted.map(({ size, scale }) => ({ size, scale })),
    slotWidths.map(() => ({ size: 9, scale: 1 }))
  )
  for (const [index, fitted] of translatedFitted.entries()) {
    const flowX = index === 0 ? blockRight - slotWidths[index] : 0
    assert.ok(
      flowX + fixtureFont.widthOfTextAtSize(fitted.text, fitted.size) * fitted.widthSafety <=
        blockRight
    )
  }
})

test('uses the maximum feasible size when a full-size ordered wrap is impossible', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'aaaaaaaaaa',
        replacement: 'aaaaa aaaaa',
        widthPts: 100
      }),
      input({
        index: 1,
        line: 1,
        source: 'aaaaaaaaaa',
        replacement: 'aaaaa',
        widthPts: 100
      })
    ],
    [],
    {}
  )

  const maximum = 100 / 11
  for (const fittedSegment of fitted) {
    assert.ok(Math.abs(fittedSegment.size - maximum) < 0.001)
    assert.equal(fittedSegment.scale, 1)
  }
})

test('shrinks an oversized first word instead of accepting it and condensing', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'aaaaaaaa',
        replacement: 'abcdefghij',
        widthPts: 80
      }),
      input({
        index: 1,
        line: 1,
        source: 'aaaaaaaa',
        replacement: '',
        widthPts: 80
      })
    ],
    [],
    {}
  )

  assert.ok(Math.abs(fitted[0].size - 8) < 0.001)
  assert.equal(fitted[0].scale, 1)
})

test('uses body-size reduction before horizontal condensation', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'aaaaaaaa',
        replacement: 'abcdefghij',
        widthPts: 80
      })
    ],
    [],
    {}
  )

  assert.ok(Math.abs(fitted[0].size - 8) < 0.001)
  assert.equal(fitted[0].scale, 1)
})

test('keeps the extracted size when the original embedded font is reused', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'copy',
        replacement: 'copy',
        widthPts: 40,
        capHeightEm: 1
      })
    ],
    [
      {
        box: { x: 0, y: 0, w: 40, h: 10 },
        color: [0, 0, 0],
        capHeightPts: 8,
        invisible: false
      }
    ],
    {}
  )

  assert.equal(fitted[0].size, 10)
  assert.equal(fitted[0].scale, 1)
})

test('keeps nominal extracted size for fallback prose when it fits', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'copy',
        replacement: 'copy',
        widthPts: 40,
        fontSize: 9,
        capHeightEm: 0.718,
        widthSafety: 1.01
      })
    ],
    [
      {
        box: { x: 0, y: 0, w: 40, h: 10 },
        color: [0, 0, 0],
        capHeightPts: 9 * 0.708,
        invisible: false
      }
    ],
    {}
  )

  assert.equal(fitted[0].size, 9)
  assert.equal(fitted[0].scale, 1)
})

test('caps a position chain at its original column lane', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: 'left',
        replacement: 'abcdefghijklmno',
        widthPts: 80,
        flowX: 0
      })
    ],
    [],
    {
      segmentFlowRight: new Map([[0, 100]]),
      flowSpanRight: () => 300
    }
  )

  assert.ok(
    font.widthOfTextAtSize(fitted[0].text, fitted[0].size) *
      fitted[0].widthSafety *
      fitted[0].scale <=
      100
  )
})

test('keeps a fixed anchor at its extracted size even with a fallback font', () => {
  const fitted = fitSegments(
    [
      input({
        index: 0,
        line: 0,
        source: '84%',
        replacement: '84%',
        widthPts: 30,
        fixed: true,
        capHeightEm: 1
      })
    ],
    [
      {
        box: { x: 0, y: 0, w: 30, h: 10 },
        color: [0, 0, 0],
        capHeightPts: 8,
        invisible: false
      }
    ],
    {}
  )

  assert.equal(fitted[0].size, 10)
  assert.equal(fitted[0].scale, 1)
})
