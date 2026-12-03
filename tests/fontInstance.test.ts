import { readFileSync } from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import { describe, expect, it } from 'vitest'

import { screenFontFile } from '../src/lib/fontFile'
import { storedFileProblem } from '../src/lib/fontStatus'
import { FontUsage, StoredFont } from '../src/lib/types'
import {
  canInstance,
  encodeSimpleGlyph,
  instanceFont,
  instanceForSlot,
  variationOf
} from '../src/ui/fontInstance'
import { createProbe, factsOf, namesOf, pdfLibFontkit } from '../src/ui/fontkitAdapter'

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`./fixtures/fonts/${name}`, import.meta.url)))

const INTER = fixture('InterVariable-subset.ttf')
const ROBOTO = fixture('RobotoVariable-subset.ttf')

function slot(family: string, style: string, weight: number, italic = false): FontUsage {
  return { family, style, weight, italic, nodeCount: 1, charCount: 1, nodeIds: ['1:1'] }
}

/** fontkit 으로 읽은 글자 폭 합 — 굵을수록 넓다 */
function advance(bytes: Uint8Array, text: string): number {
  return createProbe(bytes).layout(text).advanceWidth
}

describe('variationOf', () => {
  it('fvar 의 축과 이름 붙은 인스턴스를 읽는다', () => {
    const info = variationOf(createProbe(INTER))
    expect(info.axes.map((axis) => axis.tag)).toEqual(['opsz', 'wght'])
    expect(info.instances.find((instance) => instance.name === 'Bold')?.coords).toEqual({
      opsz: 14,
      wght: 700
    })
  })

  it('가변 TrueType 만 인스턴스를 뽑을 수 있다', () => {
    expect(canInstance(factsOf(createProbe(INTER)).tables)).toBe(true)
    expect(canInstance(['CFF2', 'fvar'])).toBe(false)
  })
})

describe('instanceFont', () => {
  const regular = instanceFont(
    INTER,
    { opsz: 14, wght: 400 },
    {
      family: 'Inter',
      style: 'Regular',
      weight: 400,
      italic: false
    }
  )
  const bold = instanceFont(
    INTER,
    { opsz: 14, wght: 700 },
    {
      family: 'Inter',
      style: 'Bold',
      weight: 700,
      italic: false
    }
  )

  it('static 파일이 된다 — 가변 표가 없고 검사를 통과한다', () => {
    const facts = factsOf(createProbe(bold))
    expect(facts.axes).toEqual([])
    expect(facts.tables).not.toContain('fvar')
    expect(facts.tables).not.toContain('gvar')
    expect(screenFontFile(facts)).toEqual({ ok: true })
    expect(facts.weightClass).toBe(700)
  })

  it('굵기가 실제로 바뀐다 — Bold 는 Regular 보다 넓고, 원본의 Bold 인스턴스와 폭이 같다', () => {
    const text = 'Hairline Bold'
    expect(advance(bold, text)).toBeGreaterThan(advance(regular, text))
    const reference = createProbe(INTER) as unknown as {
      getVariation: (coords: Record<string, number>) => {
        layout: (text: string) => { advanceWidth: number }
      }
    }
    const expected = reference.getVariation({ opsz: 14, wght: 700 }).layout(text).advanceWidth
    expect(Math.abs(advance(bold, text) - expected)).toBeLessThanOrEqual(text.length)
  })

  it('이름표를 이 인스턴스로 적는다', () => {
    const probe = createProbe(bold)
    expect(probe.postscriptName).toBe('Inter-Bold')
    expect(namesOf(probe)).toEqual({ family: 'Inter', subfamily: 'Bold' })
    const semi = createProbe(
      instanceFont(
        INTER,
        { opsz: 14, wght: 600 },
        {
          family: 'Inter',
          style: 'Semi Bold',
          weight: 600,
          italic: false
        }
      )
    )
    expect(namesOf(semi)).toEqual({ family: 'Inter', subfamily: 'Semi Bold' })
  })

  it('합성 글리프(Ä)도 그려진다 — 펼쳐서 단순 글리프로', () => {
    const glyph = createProbe(bold).glyphForCodePoint(0xc4)
    expect(glyph.path.commands.length).toBeGreaterThan(0)
  })

  it('pdf-lib 으로 서브셋 임베드된다', async () => {
    const document = await PDFDocument.create()
    document.registerFontkit(pdfLibFontkit())
    const font = await document.embedFont(bold, { subset: true })
    document.addPage().drawText('Hello', { font, size: 24 })
    const bytes = await document.save()
    expect(bytes.length).toBeLessThan(20_000)
  })
})

describe('encodeSimpleGlyph', () => {
  it('빈 윤곽은 빈 글리프', () => {
    expect(encodeSimpleGlyph([]).data.length).toBe(0)
  })

  it('소수 좌표를 반올림하고 4바이트로 맞춘다', () => {
    const encoded = encodeSimpleGlyph([
      [
        { x: 0.4, y: 0, onCurve: true },
        { x: 100.6, y: 0, onCurve: true },
        { x: 50, y: 700.2, onCurve: true }
      ]
    ])
    expect(encoded.data.length % 4).toBe(0)
    expect([encoded.xMin, encoded.yMin, encoded.xMax, encoded.yMax]).toEqual([0, 0, 101, 700])
  })
})

describe('instanceForSlot', () => {
  const probe = createProbe(INTER)
  const facts = factsOf(probe)

  it('Bold 자리는 Bold 인스턴스로 채운다', () => {
    const result = instanceForSlot(INTER, probe, facts, slot('Inter', 'Bold', 700))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(factsOf(result.probe).weightClass).toBe(700)
      expect(result.plan.named).toBe(true)
    }
  })

  it('Roboto 의 Condensed Bold 자리는 wdth 75 로', () => {
    const roboto = createProbe(ROBOTO)
    const result = instanceForSlot(
      ROBOTO,
      roboto,
      factsOf(roboto),
      slot('Roboto', 'Condensed Bold', 700)
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan.coords.wdth).toBe(75)
  })

  it('축 범위 밖이나 기울임 축이 없는 자리는 이유와 함께 거절한다', () => {
    const italic = instanceForSlot(INTER, probe, facts, slot('Inter', 'Bold Italic', 700, true))
    expect(italic.ok).toBe(false)
    if (!italic.ok) expect(italic.reason.code).toBe('fontFile.variableOutOfRange')
  })

  it('뽑은 파일은 저장 뒤에도 문제로 잡히지 않는다', () => {
    const result = instanceForSlot(INTER, probe, facts, slot('Inter', 'Bold', 700))
    if (!result.ok) throw new Error('instance failed')
    const stored: StoredFont = {
      family: 'Inter',
      style: 'Bold',
      weight: 700,
      italic: false,
      byteLength: result.bytes.length,
      numGlyphs: result.probe.numGlyphs,
      codePoints: result.probe.characterSet.length,
      fileName: 'Inter[opsz,wght].ttf (Bold)',
      facts: factsOf(result.probe)
    }
    expect(storedFileProblem(stored)).toBeNull()
  })
})

describe('폴더 스캔 — 가변 파일 하나가 여러 굵기 자리를 채운다', () => {
  it('Inter Bold·SemiBold 를 Inter[opsz,wght].ttf 에서 찾고 각 굵기로 뽑는다', async () => {
    const { findFontFiles } = await import('../src/ui/fontFolder')
    const file = new File([INTER as BlobPart], 'Inter[opsz,wght].ttf')
    const missing = [slot('Inter', 'Bold', 700), slot('Inter', 'SemiBold', 600)]
    const result = await findFontFiles([file], missing, () => undefined)
    for (const font of missing) {
      const found = result.found.get(`${font.family}\u0000${font.style}`)
      expect(found, font.style).toBeDefined()
      expect(found?.facts.axes).toEqual([])
      expect(found?.facts.weightClass).toBe(font.weight)
      expect(found?.fileName).toBe(`Inter[opsz,wght].ttf (${font.style})`)
    }
  })

  it('축 범위가 못 내는 자리(Italic)는 찾지 못한 것으로 남는다', async () => {
    const { findFontFiles } = await import('../src/ui/fontFolder')
    const file = new File([INTER as BlobPart], 'Inter[opsz,wght].ttf')
    const missing = [slot('Inter', 'Bold Italic', 700, true)]
    const result = await findFontFiles([file], missing, () => undefined)
    expect(result.found.size).toBe(0)
    expect(result.reasons.get('Inter\u0000Bold Italic')).toBe('style-missing')
  })
})
