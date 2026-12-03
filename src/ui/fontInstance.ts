// 가변 폰트(TrueType 윤곽 + gvar)에서 축 값 하나의 static 인스턴스를 뽑아 TTF 로 쓴다.
//
// 왜 직접 쓰는가 (lib/fontFile.ts 의 실측 메모 참고):
//   · fontkit 2.0.4 의 getVariation() + createSubset() 은 인스턴스 글리프를 다시 쓰는 곳
//     (TTFGlyphEncoder.encodeSimple)에서 EncodeStream 에 숫자를 넘겨 DataView 로 죽는다.
//   · 그 인코더는 고쳐도 경로(path)에서 점을 다시 만드느라 소수 좌표·곡선 점을 잃는다.
// 그래서 fontkit 으로 축 값을 적용한 **점(contour)** 만 받아 glyf 를 우리가 쓴다. 겹친 윤곽·합성
// 글리프는 펼쳐서 단순 글리프로, 힌팅(명령어)은 축 값에 맞지 않으니 뺀다. GSUB·GPOS·cmap 같은
// 나머지 표는 그대로 옮기고, 가변 표(fvar·gvar·HVAR …)는 버린다.
//
// 결과는 글리프가 전부 든 static 파일이다(Inter 기준 수백 KB). 저장은 압축(fontPack)되고,
// PDF 에는 원래대로 쓰인 글자만 서브셋으로 들어간다 — 2KB 대.
//
// CFF2(가변 OTF)는 대상이 아니다: CFF 를 다시 쓰는 인코더가 없다. 호출자가 canInstance 로 거른다.

import * as fontkit from 'fontkit'

import { embeddingForbidden, FontFacts } from '../lib/fontFile'
import {
  InstancePlan,
  NamedInstance,
  planInstance,
  VariationAxis,
  VariationInfo,
  weightRange
} from '../lib/fontVariation'
import { FontUsage, Reason } from '../lib/types'
import { createProbe, FontProbe, namesOf } from './fontkitAdapter'

type Point = { x: number; y: number; onCurve: boolean }

type InstanceGlyph = {
  _getContours: () => Point[][]
  advanceWidth: number
}

type VariableFont = FontProbe & {
  getVariation: (coords: Record<string, number>) => FontProbe
  getGlyph: (id: number) => unknown
}

/** 축 값을 적용하면 static 이 되는 가변 TrueType 인가 — gvar 가 있는 glyf 폰트만 */
export function canInstance(tables: readonly string[]): boolean {
  return tables.includes('glyf') && tables.includes('fvar') && tables.includes('gvar')
}

/** fontkit 이 읽은 fvar 를 순수 판정(lib/fontVariation)이 쓰는 모양으로 */
export function variationOf(font: FontProbe, italic?: boolean): VariationInfo {
  const fvar = (
    font as unknown as {
      fvar?: {
        axis?: Array<{ axisTag: string; minValue: number; defaultValue: number; maxValue: number }>
        instance?: Array<{ name?: Record<string, string>; coord?: number[] }>
      } | null
    }
  ).fvar
  const axes: VariationAxis[] = (fvar?.axis ?? []).map((axis) => ({
    tag: axis.axisTag,
    min: axis.minValue,
    default: axis.defaultValue,
    max: axis.maxValue
  }))
  const instances: NamedInstance[] = []
  for (const instance of fvar?.instance ?? []) {
    const names = instance.name ?? {}
    const name = names.en ?? Object.values(names)[0]
    if (name === undefined || instance.coord === undefined) continue
    const coords: Record<string, number> = {}
    axes.forEach((axis, index) => {
      const value = instance.coord?.[index]
      if (value !== undefined) coords[axis.tag] = value
    })
    instances.push({ name, coords })
  }
  return { axes, instances, italic }
}

export type InstanceNames = {
  family: string
  style: string
  weight: number
  italic: boolean
}

/** 버린다 — 가변 정보거나, 축 값에 맞지 않는 힌팅·장치 지표 */
const DROP = new Set([
  'fvar',
  'gvar',
  'avar',
  'cvar',
  'HVAR',
  'VVAR',
  'MVAR',
  'STAT',
  'DSIG',
  'hdmx',
  'LTSH',
  'VDMX',
  'cvt ',
  'fpgm',
  'prep'
])
/** 다시 쓴다 */
const REWRITE = new Set(['glyf', 'loca', 'hmtx', 'hhea', 'head', 'maxp', 'OS/2', 'name'])

type Table = { tag: string; data: Uint8Array }

function readTables(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(4)
  const tables = new Map<string, Uint8Array>()
  for (let i = 0; i < count; i += 1) {
    const record = 12 + i * 16
    const tag = String.fromCharCode(
      bytes[record],
      bytes[record + 1],
      bytes[record + 2],
      bytes[record + 3]
    )
    const offset = view.getUint32(record + 8)
    const length = view.getUint32(record + 12)
    tables.set(tag, bytes.slice(offset, offset + length))
  }
  return tables
}

/** 쓰기 쉬운 바이트 버퍼 */
class Writer {
  private bytes = new Uint8Array(1024)
  private view = new DataView(this.bytes.buffer)
  length = 0

  private ensure(extra: number): void {
    if (this.length + extra <= this.bytes.length) return
    let size = this.bytes.length * 2
    while (size < this.length + extra) size *= 2
    const next = new Uint8Array(size)
    next.set(this.bytes.subarray(0, this.length))
    this.bytes = next
    this.view = new DataView(next.buffer)
  }

  u8(value: number): void {
    this.ensure(1)
    this.view.setUint8(this.length, value)
    this.length += 1
  }

  u16(value: number): void {
    this.ensure(2)
    this.view.setUint16(this.length, value)
    this.length += 2
  }

  i16(value: number): void {
    this.ensure(2)
    this.view.setInt16(this.length, value)
    this.length += 2
  }

  u32(value: number): void {
    this.ensure(4)
    this.view.setUint32(this.length, value >>> 0)
    this.length += 4
  }

  raw(data: Uint8Array): void {
    this.ensure(data.length)
    this.bytes.set(data, this.length)
    this.length += data.length
  }

  pad4(): void {
    while (this.length % 4 !== 0) this.u8(0)
  }

  done(): Uint8Array {
    return this.bytes.slice(0, this.length)
  }
}

const ON_CURVE = 0x01
const X_SHORT = 0x02
const Y_SHORT = 0x04
const REPEAT = 0x08
const X_SAME_OR_POSITIVE = 0x10
const Y_SAME_OR_POSITIVE = 0x20
const OVERLAP_SIMPLE = 0x40

type EncodedGlyph = {
  data: Uint8Array
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  points: number
  contours: number
}

const EMPTY_GLYPH: EncodedGlyph = {
  data: new Uint8Array(0),
  xMin: 0,
  yMin: 0,
  xMax: 0,
  yMax: 0,
  points: 0,
  contours: 0
}

function toInt16(value: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(value)))
}

/** 점 목록 → glyf 단순 글리프. 명령어는 넣지 않는다 */
export function encodeSimpleGlyph(contours: readonly (readonly Point[])[]): EncodedGlyph {
  const kept = contours.filter((contour) => contour.length > 0)
  if (kept.length === 0) return EMPTY_GLYPH

  const points = kept.flat().map((point) => ({
    x: toInt16(point.x),
    y: toInt16(point.y),
    onCurve: point.onCurve
  }))
  let xMin = Infinity
  let yMin = Infinity
  let xMax = -Infinity
  let yMax = -Infinity
  for (const point of points) {
    xMin = Math.min(xMin, point.x)
    yMin = Math.min(yMin, point.y)
    xMax = Math.max(xMax, point.x)
    yMax = Math.max(yMax, point.y)
  }

  const flags: number[] = []
  const xs = new Writer()
  const ys = new Writer()
  let lastX = 0
  let lastY = 0
  points.forEach((point, index) => {
    let flag = point.onCurve ? ON_CURVE : 0
    if (index === 0) flag |= OVERLAP_SIMPLE // 가변 폰트는 윤곽이 겹친 채로 온다
    const dx = point.x - lastX
    const dy = point.y - lastY
    if (dx === 0) flag |= X_SAME_OR_POSITIVE
    else if (dx >= -255 && dx <= 255) {
      flag |= X_SHORT
      if (dx > 0) flag |= X_SAME_OR_POSITIVE
      xs.u8(Math.abs(dx))
    } else xs.i16(dx)
    if (dy === 0) flag |= Y_SAME_OR_POSITIVE
    else if (dy >= -255 && dy <= 255) {
      flag |= Y_SHORT
      if (dy > 0) flag |= Y_SAME_OR_POSITIVE
      ys.u8(Math.abs(dy))
    } else ys.i16(dy)
    flags.push(flag)
    lastX = point.x
    lastY = point.y
  })

  const out = new Writer()
  out.i16(kept.length)
  out.i16(xMin)
  out.i16(yMin)
  out.i16(xMax)
  out.i16(yMax)
  let end = -1
  for (const contour of kept) {
    end += contour.length
    out.u16(end)
  }
  out.u16(0) // instructionLength
  // 같은 플래그가 이어지면 REPEAT 로 묶는다
  for (let i = 0; i < flags.length;) {
    let run = 1
    while (i + run < flags.length && flags[i + run] === flags[i] && run < 256) run += 1
    if (run > 1) {
      out.u8(flags[i] | REPEAT)
      out.u8(run - 1)
    } else out.u8(flags[i])
    i += run
  }
  out.raw(xs.done())
  out.raw(ys.done())
  out.pad4()

  return {
    data: out.done(),
    xMin,
    yMin,
    xMax,
    yMax,
    points: points.length,
    contours: kept.length
  }
}

/** 큰 배열(CJK 6만 글리프)을 펼쳐 Math.max 에 넘기면 스택이 넘친다 */
function maxOf(values: readonly number[]): number {
  let max = 0
  for (const value of values) if (value > max) max = value
  return max
}

function copy(data: Uint8Array): { bytes: Uint8Array; view: DataView } {
  const bytes = data.slice()
  return { bytes, view: new DataView(bytes.buffer) }
}

/** PostScript 이름에 쓸 수 있는 글자만(ASCII 33–126, 괄호·슬래시 등 제외) */
function postscriptPart(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, '')
}

const RIBBI = new Set(['regular', 'italic', 'bold', 'bolditalic'])

/**
 * name 표를 다시 쓴다. 이름(1·2·3·4·6·16·17)만 이 인스턴스 것으로 바꾸고, 저작권·라이선스 같은 나머지는
 * 그대로 둔다. 256 이상(fvar·STAT 이 가리키던 인스턴스 이름)은 표와 함께 버린다.
 */
function rewriteName(original: Uint8Array | undefined, names: InstanceNames): Uint8Array {
  const replaced = new Set([1, 2, 3, 4, 6, 16, 17, 21, 22, 25])
  type NameRecord = {
    platform: number
    encoding: number
    language: number
    nameId: number
    data: Uint8Array
  }
  const records: NameRecord[] = []

  if (original !== undefined && original.length >= 6) {
    const view = new DataView(original.buffer, original.byteOffset, original.byteLength)
    const count = view.getUint16(2)
    const storage = view.getUint16(4)
    for (let i = 0; i < count; i += 1) {
      const at = 6 + i * 12
      if (at + 12 > original.length) break
      const nameId = view.getUint16(at + 6)
      if (nameId >= 256 || replaced.has(nameId)) continue
      const length = view.getUint16(at + 8)
      const offset = view.getUint16(at + 10)
      records.push({
        platform: view.getUint16(at),
        encoding: view.getUint16(at + 2),
        language: view.getUint16(at + 4),
        nameId,
        data: original.slice(storage + offset, storage + offset + length)
      })
    }
  }

  const styleKey = names.style.toLowerCase().replace(/\s+/g, '')
  const ribbi = RIBBI.has(styleKey)
  const full = `${names.family} ${names.style}`
  const postscript =
    `${postscriptPart(names.family) || 'Font'}-${postscriptPart(names.style) || 'Regular'}`.slice(
      0,
      63
    )
  const legacyStyle = names.italic ? 'Italic' : 'Regular'
  const strings: Record<number, string> = {
    1: ribbi ? names.family : full,
    2: ribbi ? names.style : legacyStyle,
    3: postscript,
    4: full,
    6: postscript
  }
  if (!ribbi) {
    strings[16] = names.family
    strings[17] = names.style
  }
  const utf16 = (value: string): Uint8Array => {
    const out = new Uint8Array(value.length * 2)
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i)
      out[i * 2] = code >> 8
      out[i * 2 + 1] = code & 0xff
    }
    return out
  }
  for (const [id, value] of Object.entries(strings)) {
    records.push({
      platform: 3,
      encoding: 1,
      language: 0x409,
      nameId: Number(id),
      data: utf16(value)
    })
  }
  records.sort(
    (a, b) =>
      a.platform - b.platform ||
      a.encoding - b.encoding ||
      a.language - b.language ||
      a.nameId - b.nameId
  )

  const out = new Writer()
  out.u16(0)
  out.u16(records.length)
  out.u16(6 + records.length * 12)
  let offset = 0
  for (const record of records) {
    out.u16(record.platform)
    out.u16(record.encoding)
    out.u16(record.language)
    out.u16(record.nameId)
    out.u16(record.data.length)
    out.u16(offset)
    offset += record.data.length
  }
  for (const record of records) out.raw(record.data)
  return out.done()
}

function checksum(data: Uint8Array): number {
  let sum = 0
  const padded =
    data.length % 4 === 0
      ? data
      : (() => {
          const out = new Uint8Array(data.length + (4 - (data.length % 4)))
          out.set(data)
          return out
        })()
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength)
  for (let i = 0; i < padded.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0
  return sum
}

function writeFont(tables: Table[]): Uint8Array {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
  const count = sorted.length
  let power = 1
  let log = 0
  while (power * 2 <= count) {
    power *= 2
    log += 1
  }
  const out = new Writer()
  out.u32(0x00010000)
  out.u16(count)
  out.u16(power * 16)
  out.u16(log)
  out.u16(count * 16 - power * 16)
  let offset = 12 + count * 16
  const offsets: number[] = []
  for (const table of sorted) {
    offsets.push(offset)
    offset += table.data.length + ((4 - (table.data.length % 4)) % 4)
  }
  sorted.forEach((table, index) => {
    for (let i = 0; i < 4; i += 1) out.u8(table.tag.charCodeAt(i))
    out.u32(checksum(table.data))
    out.u32(offsets[index])
    out.u32(table.data.length)
  })
  for (const table of sorted) {
    out.raw(table.data)
    out.pad4()
  }
  const bytes = out.done()
  // head.checkSumAdjustment = 0xB1B0AFBA − 파일 전체 합
  const headIndex = sorted.findIndex((table) => table.tag === 'head')
  if (headIndex >= 0) {
    const adjustment = (0xb1b0afba - checksum(bytes)) >>> 0
    new DataView(bytes.buffer).setUint32(offsets[headIndex] + 8, adjustment)
  }
  return bytes
}

/**
 * 가변 TrueType 바이트 → 이 축 값의 static TTF 바이트. 이름표(name·OS/2)는 names 로 적는다 —
 * 저장 자리는 Figma 가 부르는 이름이고, 파일 이름표는 PDF 의 글꼴 목록에 보일 뿐이다.
 */
export function instanceFont(
  bytes: Uint8Array,
  coords: Record<string, number>,
  names: InstanceNames
): Uint8Array {
  const tables = readTables(bytes)
  for (const tag of ['glyf', 'loca', 'hmtx', 'hhea', 'head', 'maxp']) {
    if (!tables.has(tag)) throw new Error(`variable font has no ${tag} table`)
  }

  const base = fontkit.create(bytes as Buffer) as unknown as VariableFont
  const font = base.getVariation(coords) as unknown as VariableFont
  const numGlyphs = (base as unknown as { numGlyphs: number }).numGlyphs

  const glyphs: EncodedGlyph[] = []
  const advances: number[] = []
  for (let id = 0; id < numGlyphs; id += 1) {
    const glyph = font.getGlyph(id) as unknown as InstanceGlyph
    const encoded = encodeSimpleGlyph(glyph._getContours())
    glyphs.push(encoded)
    advances.push(Math.max(0, Math.round(glyph.advanceWidth)))
  }

  // glyf + loca(long)
  const glyf = new Writer()
  const loca = new Writer()
  for (const glyph of glyphs) {
    loca.u32(glyf.length)
    glyf.raw(glyph.data)
  }
  loca.u32(glyf.length)

  // hmtx — 글리프마다 advance·lsb. lsb 는 xMin 과 같게 둔다(head.flags bit 1 관행)
  const hmtx = new Writer()
  glyphs.forEach((glyph, index) => {
    hmtx.u16(advances[index])
    hmtx.i16(glyph.data.length === 0 ? 0 : glyph.xMin)
  })

  const drawn = glyphs.filter((glyph) => glyph.data.length > 0)
  const bounds = drawn.reduce(
    (box, glyph) => ({
      xMin: Math.min(box.xMin, glyph.xMin),
      yMin: Math.min(box.yMin, glyph.yMin),
      xMax: Math.max(box.xMax, glyph.xMax),
      yMax: Math.max(box.yMax, glyph.yMax)
    }),
    { xMin: 0, yMin: 0, xMax: 0, yMax: 0 }
  )

  // head — bbox, loca 는 long 형식
  const head = copy(tables.get('head') as Uint8Array)
  head.view.setUint32(8, 0)
  head.view.setInt16(36, toInt16(bounds.xMin))
  head.view.setInt16(38, toInt16(bounds.yMin))
  head.view.setInt16(40, toInt16(bounds.xMax))
  head.view.setInt16(42, toInt16(bounds.yMax))
  let macStyle = head.view.getUint16(44) & ~0x0003
  if (names.weight >= 700) macStyle |= 0x0001
  if (names.italic) macStyle |= 0x0002
  head.view.setUint16(44, macStyle)
  head.view.setInt16(50, 1)

  // hhea — 지표 극값과 numberOfHMetrics
  const hhea = copy(tables.get('hhea') as Uint8Array)
  let minRsb = Infinity
  let xMaxExtent = -Infinity
  let minLsb = Infinity
  glyphs.forEach((glyph, index) => {
    if (glyph.data.length === 0) return
    minLsb = Math.min(minLsb, glyph.xMin)
    minRsb = Math.min(minRsb, advances[index] - glyph.xMax)
    xMaxExtent = Math.max(xMaxExtent, glyph.xMax)
  })
  hhea.view.setUint16(10, Math.min(65535, maxOf(advances)))
  hhea.view.setInt16(12, toInt16(Number.isFinite(minLsb) ? minLsb : 0))
  hhea.view.setInt16(14, toInt16(Number.isFinite(minRsb) ? minRsb : 0))
  hhea.view.setInt16(16, toInt16(Number.isFinite(xMaxExtent) ? xMaxExtent : 0))
  hhea.view.setUint16(34, numGlyphs)

  // maxp — 단순 글리프만 남고 명령어는 없다
  const maxp = copy(tables.get('maxp') as Uint8Array)
  if (maxp.view.getUint32(0) === 0x00010000 && maxp.bytes.length >= 32) {
    maxp.view.setUint16(6, Math.min(65535, maxOf(glyphs.map((glyph) => glyph.points))))
    maxp.view.setUint16(8, Math.min(65535, maxOf(glyphs.map((glyph) => glyph.contours))))
    maxp.view.setUint16(10, 0) // maxCompositePoints
    maxp.view.setUint16(12, 0) // maxCompositeContours
    maxp.view.setUint16(26, 0) // maxSizeOfInstructions
    maxp.view.setUint16(28, 0) // maxComponentElements
    maxp.view.setUint16(30, 0) // maxComponentDepth
  }

  const out: Table[] = [
    { tag: 'glyf', data: glyf.done() },
    { tag: 'loca', data: loca.done() },
    { tag: 'hmtx', data: hmtx.done() },
    { tag: 'head', data: head.bytes },
    { tag: 'hhea', data: hhea.bytes },
    { tag: 'maxp', data: maxp.bytes },
    { tag: 'name', data: rewriteName(tables.get('name'), names) }
  ]

  // OS/2 — 굵기·기울기 표시를 이 인스턴스에 맞춘다
  const os2Raw = tables.get('OS/2')
  if (os2Raw !== undefined && os2Raw.length >= 64) {
    const os2 = copy(os2Raw)
    os2.view.setUint16(4, Math.max(1, Math.min(1000, Math.round(names.weight))))
    let selection = os2.view.getUint16(62) & ~(0x0001 | 0x0020 | 0x0040)
    if (names.italic) selection |= 0x0001
    if (names.weight >= 700) selection |= 0x0020
    if (!names.italic && names.weight < 700) selection |= names.weight === 400 ? 0x0040 : 0
    os2.view.setUint16(62, selection)
    out.push({ tag: 'OS/2', data: os2.bytes })
  }

  for (const [tag, data] of tables) {
    if (DROP.has(tag) || REWRITE.has(tag)) continue
    out.push({ tag, data })
  }
  return writeFont(out)
}

export type SlotInstance =
  | { ok: true; bytes: Uint8Array; probe: FontProbe; plan: InstancePlan }
  | { ok: false; reason: Reason }

/**
 * 가변 파일 하나를 이 자리(Figma family+style)에 넣을 static 인스턴스로. 한 번 올리기와 폴더 스캔이
 * 같이 쓴다 — 경로마다 다르게 뽑으면 한쪽에서 된 파일이 다른 쪽에서 안 된다.
 * 축이 없는 파일은 부르지 않는다(호출자가 facts.axes 로 거른다).
 */
export function instanceForSlot(
  bytes: Uint8Array,
  probe: FontProbe,
  facts: FontFacts,
  slot: FontUsage
): SlotInstance {
  const slotStyle = `${slot.family} ${slot.style}`
  if (!canInstance(facts.tables)) {
    return { ok: false, reason: { code: 'fontFile.variableCff2', params: { slotStyle } } }
  }
  const forbidden = embeddingForbidden(facts)
  if (forbidden !== null) return { ok: false, reason: forbidden }

  const info = variationOf(probe, facts.italic)
  const plan = planInstance(info, {
    style: slot.style,
    weight: slot.weight,
    italic: slot.italic,
    size: slot.size
  })
  if (plan === null) {
    const range = weightRange(info)
    return {
      ok: false,
      reason:
        range === undefined
          ? { code: 'fontFile.variableNoStyle', params: { slotStyle } }
          : {
              code: 'fontFile.variableOutOfRange',
              params: { slotStyle, min: Math.round(range.min), max: Math.round(range.max) }
            }
    }
  }

  try {
    const family = namesOf(probe).family || slot.family
    const instanced = instanceFont(bytes, plan.coords, {
      family,
      style: slot.style,
      weight: plan.weight,
      italic: plan.italic
    })
    return { ok: true, bytes: instanced, probe: createProbe(instanced), plan }
  } catch (error) {
    return {
      ok: false,
      reason: {
        code: 'fontFile.variableFailed',
        params: { slotStyle, error: error instanceof Error ? error.message : String(error) }
      }
    }
  }
}
