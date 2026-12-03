import { describe, expect, it } from 'vitest'

import { planInstance, VariationInfo, weightRange } from '../src/lib/fontVariation'

const INTER: VariationInfo = {
  axes: [
    { tag: 'opsz', min: 14, default: 14, max: 32 },
    { tag: 'wght', min: 100, default: 400, max: 900 }
  ],
  instances: [
    { name: 'Regular', coords: { opsz: 14, wght: 400 } },
    { name: 'Bold', coords: { opsz: 14, wght: 700 } },
    { name: 'Display Bold', coords: { opsz: 32, wght: 700 } }
  ]
}

const ROBOTO: VariationInfo = {
  axes: [
    { tag: 'wght', min: 100, default: 400, max: 900 },
    { tag: 'wdth', min: 75, default: 100, max: 100 }
  ],
  instances: [{ name: 'Condensed Bold', coords: { wght: 700, wdth: 75 } }]
}

describe('planInstance', () => {
  it('이름 붙은 인스턴스가 style 과 같으면 그 값을 쓴다', () => {
    const plan = planInstance(INTER, { style: 'Bold', weight: 700, italic: false })
    expect(plan).toEqual({
      coords: { opsz: 14, wght: 700 },
      weight: 700,
      italic: false,
      named: true
    })
  })

  it('이름 붙은 인스턴스라도 광학 크기는 문서 글자 크기를 따른다(Figma 의 자동)', () => {
    const plan = planInstance(INTER, { style: 'Bold', weight: 700, italic: false, size: 24 })
    expect(plan?.coords).toEqual({ opsz: 24, wght: 700 })
    // 축 범위 밖의 크기는 범위 끝으로
    const small = planInstance(INTER, { style: 'Bold', weight: 700, italic: false, size: 9 })
    expect(small?.coords.opsz).toBe(14)
  })

  it('이름이 없으면 자리의 굵기로 wght 를 정한다', () => {
    const plan = planInstance(INTER, { style: 'Semi Bold', weight: 600, italic: false })
    expect(plan).toEqual({
      coords: { opsz: 14, wght: 600 },
      weight: 600,
      italic: false,
      named: false
    })
  })

  it('축 범위 밖의 굵기는 만들지 않는다', () => {
    const narrow: VariationInfo = {
      axes: [{ tag: 'wght', min: 300, default: 400, max: 700 }],
      instances: []
    }
    expect(planInstance(narrow, { style: 'Black', weight: 900, italic: false })).toBeNull()
    expect(planInstance(narrow, { style: 'Light', weight: 300, italic: false })).not.toBeNull()
  })

  it('폭 이름은 wdth 로 — 축이 그 폭을 못 내면 null', () => {
    const condensed = planInstance(ROBOTO, {
      style: 'Condensed SemiBold',
      weight: 600,
      italic: false
    })
    expect(condensed?.coords).toEqual({ wght: 600, wdth: 75 })
    expect(planInstance(INTER, { style: 'Condensed Bold', weight: 700, italic: false })).toBeNull()
    expect(planInstance(ROBOTO, { style: 'Expanded Bold', weight: 700, italic: false })).toBeNull()
  })

  it('기울임 축이 없는 똑바른 파일로 Italic 자리는 채우지 않는다', () => {
    expect(planInstance(INTER, { style: 'Bold Italic', weight: 700, italic: true })).toBeNull()
  })

  it('기울임 전용 가변 파일은 Italic 자리만 채운다', () => {
    const italic: VariationInfo = { ...INTER, instances: [], italic: true }
    expect(
      planInstance(italic, { style: 'Bold Italic', weight: 700, italic: true })?.coords
    ).toEqual({ opsz: 14, wght: 700 })
    expect(planInstance(italic, { style: 'Bold', weight: 700, italic: false })).toBeNull()
  })

  it('ital·slnt 축으로 기울임을 낸다', () => {
    const ital: VariationInfo = {
      axes: [
        { tag: 'wght', min: 100, default: 400, max: 900 },
        { tag: 'ital', min: 0, default: 0, max: 1 }
      ],
      instances: []
    }
    expect(planInstance(ital, { style: 'Italic', weight: 400, italic: true })?.coords.ital).toBe(1)
    expect(planInstance(ital, { style: 'Regular', weight: 400, italic: false })?.coords.ital).toBe(
      0
    )

    const slnt: VariationInfo = {
      axes: [
        { tag: 'wght', min: 100, default: 400, max: 900 },
        { tag: 'slnt', min: -10, default: 0, max: 0 }
      ],
      instances: []
    }
    expect(planInstance(slnt, { style: 'Bold Italic', weight: 700, italic: true })?.coords).toEqual(
      {
        wght: 700,
        slnt: -10
      }
    )
  })

  it('굵기 축이 없으면 Regular 자리만', () => {
    const widthOnly: VariationInfo = {
      axes: [{ tag: 'wdth', min: 75, default: 100, max: 100 }],
      instances: []
    }
    expect(planInstance(widthOnly, { style: 'Regular', weight: 400, italic: false })).not.toBeNull()
    expect(planInstance(widthOnly, { style: 'Bold', weight: 700, italic: false })).toBeNull()
  })

  it('축이 없으면 null', () => {
    expect(
      planInstance({ axes: [], instances: [] }, { style: 'Bold', weight: 700, italic: false })
    ).toBeNull()
  })
})

describe('weightRange', () => {
  it('wght 축의 범위', () => {
    expect(weightRange(INTER)).toEqual({ min: 100, max: 900 })
    expect(weightRange({ axes: [], instances: [] })).toBeUndefined()
  })
})
