// 가변 폰트 파일 하나로 Figma 의 한 자리(family+style)를 채울 수 있는가, 채운다면 축 값은 무엇인가.
// Figma·DOM·fontkit 의존 금지.
//
// 가변 파일은 굵기마다 파일이 따로 없다 — "Inter[opsz,wght].ttf" 하나가 Thin~Black 을 다 낸다.
// 예전에는 이런 파일을 통째로 막았다(lib/fontFile.ts 의 실측 메모: 인스턴스를 안 뽑으면 기본 굵기로
// 나가고, 뽑으면 서브셋이 깨지거나 236배로 커진다). 이제는 자리에 넣는 순간 그 자리의 굵기로 static
// 인스턴스를 뽑아(ui/fontInstance.ts) static 파일처럼 저장한다 — 서브셋·임베드·검사가 전부 그대로다.
// 여기서는 "어느 축 값으로 뽑을지" 만 정한다.

import { normalizeName, widthTerm } from './fontFolder'

export type VariationAxis = { tag: string; min: number; default: number; max: number }

export type NamedInstance = { name: string; coords: Record<string, number> }

export type VariationInfo = {
  axes: readonly VariationAxis[]
  /** fvar 의 이름 붙은 인스턴스("Bold", "Condensed SemiBold") */
  instances: readonly NamedInstance[]
  /** 기본 인스턴스가 기울임인가(Inter-Italic[opsz,wght] 처럼 기울임 전용 가변 파일) */
  italic?: boolean
}

export type InstanceTarget = {
  style: string
  weight: number
  italic: boolean
  /** 문서 글자 크기(px) — Figma 의 광학 크기 "자동" 은 글자 크기를 따른다 */
  size?: number
}

export type InstancePlan = {
  /** 모든 축의 값 — 빠진 축 없이 채운다 */
  coords: Record<string, number>
  /** 인스턴스의 굵기(usWeightClass 로 적는다) */
  weight: number
  italic: boolean
  /** fvar 의 이름 붙은 인스턴스를 그대로 썼는가 */
  named: boolean
}

/**
 * OpenType 의 폭 이름 → wdth 값(%) — OS/2 usWidthClass 표와 같다.
 * lib/fontFolder 의 widthTerm 이 돌려주는 정규화된 이름을 키로 쓴다.
 */
const WIDTH_PERCENT: Record<string, number> = {
  ultracondensed: 50,
  extracondensed: 62.5,
  condensed: 75,
  semicondensed: 87.5,
  semiexpanded: 112.5,
  expanded: 125,
  extraexpanded: 150,
  ultraexpanded: 200,
  semiextended: 112.5,
  extended: 125,
  compressed: 75,
  narrow: 75,
  wide: 125
}

const EPSILON = 0.001

function within(axis: VariationAxis, value: number): boolean {
  return value >= axis.min - EPSILON && value <= axis.max + EPSILON
}

function clamp(axis: VariationAxis, value: number): number {
  return Math.min(axis.max, Math.max(axis.min, value))
}

function defaults(info: VariationInfo): Record<string, number> {
  const coords: Record<string, number> = {}
  for (const axis of info.axes) coords[axis.tag] = axis.default
  return coords
}

/** 이 좌표가 기울임인가 — ital 축이 1 쪽이거나 slnt 가 0 이 아니거나, 파일 자체가 기울임 */
function italicAt(info: VariationInfo, coords: Record<string, number>): boolean {
  const ital = coords.ital
  const slnt = coords.slnt
  if (ital !== undefined && ital >= 0.5) return true
  if (slnt !== undefined && Math.abs(slnt) > EPSILON) return true
  return info.italic === true
}

/** 기울임 여부를 맞춘다. 맞출 수 없으면 false */
function applyItalic(
  info: VariationInfo,
  coords: Record<string, number>,
  italic: boolean
): boolean {
  const ital = info.axes.find((axis) => axis.tag === 'ital')
  const slnt = info.axes.find((axis) => axis.tag === 'slnt')
  if (italic) {
    if (info.italic === true) return true
    if (ital !== undefined && ital.max >= 1) {
      coords.ital = 1
      return true
    }
    // slnt 는 오른쪽 기울임이 음수다(규격). 가장 많이 기운 값을 쓴다
    if (slnt !== undefined && slnt.min < 0) {
      coords.slnt = slnt.min
      return true
    }
    return false
  }
  if (info.italic === true) return false
  if (ital !== undefined) coords.ital = clamp(ital, 0)
  if (slnt !== undefined) coords.slnt = clamp(slnt, 0)
  return true
}

/**
 * 이 가변 파일로 이 자리를 채울 축 값. 채울 수 없으면 null — 비슷한 굵기로 대신하지 않는다
 * (lib/fontMatch 와 같은 원칙: 굵기가 조용히 바뀌는 것보다 "없음" 이 낫다).
 *
 * 1. fvar 의 이름 붙은 인스턴스가 style 과 같은 이름이면 그 값 그대로 — 디자이너가 고른 값이다
 *    (opsz 만은 문서 글자 크기를 따른다).
 * 2. 아니면 wght = 자리의 굵기(축 범위 안이어야 한다), 폭 이름이 있으면 wdth, 기울임은 ital/slnt,
 *    opsz 는 문서 글자 크기(Figma 의 "자동"), 나머지 축은 기본값.
 */
export function planInstance(info: VariationInfo, target: InstanceTarget): InstancePlan | null {
  if (info.axes.length === 0) return null
  const wght = info.axes.find((axis) => axis.tag === 'wght')
  const wdth = info.axes.find((axis) => axis.tag === 'wdth')
  const opsz = info.axes.find((axis) => axis.tag === 'opsz')
  const style = normalizeName(target.style)

  const named = info.instances.find((instance) => normalizeName(instance.name) === style)
  if (named !== undefined) {
    const coords = { ...defaults(info), ...named.coords }
    // Figma 는 이름 붙은 스타일을 골라도 광학 크기를 "자동"(글자 크기)으로 둔다
    if (opsz !== undefined && target.size !== undefined) coords.opsz = clamp(opsz, target.size)
    if (italicAt(info, coords) === target.italic) {
      return {
        coords,
        weight: Math.round(coords.wght ?? target.weight),
        italic: target.italic,
        named: true
      }
    }
    // 이름은 같은데 기울임이 다르다(파일 기본이 기울임 등) — 아래 계산으로 넘어간다
  }

  const coords = defaults(info)
  if (wght !== undefined) {
    if (!within(wght, target.weight)) return null
    coords.wght = clamp(wght, target.weight)
  } else if (target.weight !== 400) {
    // 굵기 축이 없는 가변 파일(폭·광학 크기만)은 기본 굵기만 낸다 — 그게 Regular 일 때만 받는다
    return null
  }

  const width = widthTerm(style)
  if (width !== '') {
    const percent = WIDTH_PERCENT[width]
    if (wdth === undefined || percent === undefined || !within(wdth, percent)) return null
    coords.wdth = clamp(wdth, percent)
  }

  if (opsz !== undefined && target.size !== undefined) coords.opsz = clamp(opsz, target.size)

  if (!applyItalic(info, coords, target.italic)) return null

  return {
    coords,
    weight: Math.round(coords.wght ?? target.weight),
    italic: target.italic,
    named: false
  }
}

/** 이 파일이 낼 수 있는 굵기 범위 — 안내 문구용. 굵기 축이 없으면 undefined */
export function weightRange(info: VariationInfo): { min: number; max: number } | undefined {
  const wght = info.axes.find((axis) => axis.tag === 'wght')
  return wght === undefined ? undefined : { min: wght.min, max: wght.max }
}
