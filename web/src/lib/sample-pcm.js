/*
 * Sound data for the Sample bank builder: mono mix, peak normalization and
 * 16-bit PCM. The input is Float32Array data from Web Audio (-1 to 1); the
 * output is the byte layout that the firmware reads with mod2::readPCM16LE().
 * Pure functions, so Vitest can test them without a browser.
 */

// Normalization scales each slot so that its loudest sample sits at 95% of
// full scale. The 5% margin keeps the firmware's linear interpolation and the
// 10-bit PWM output away from the clip point.
export const NORMALIZE_PEAK = 0.95

// The average of the channels: one Float32Array per channel, all the same
// length. One channel comes back as a copy, so the caller can change it.
export function mixToMono(channels) {
  if (channels.length === 0) return new Float32Array(0)
  const out = Float32Array.from(channels[0])
  if (channels.length === 1) return out
  for (let c = 1; c < channels.length; c++) {
    const ch = channels[c]
    for (let i = 0; i < out.length; i++) out[i] += ch[i]
  }
  const scale = 1 / channels.length
  for (let i = 0; i < out.length; i++) out[i] *= scale
  return out
}

export function peak(samples) {
  let p = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i])
    if (a > p) p = a
  }
  return p
}

// One step of 16-bit PCM. A peak below it rounds to 0 in toPcm16().
export const PCM16_LSB = 1 / 32768

// A copy scaled so that its peak is `target`. Silence stays silence. A peak
// below one 16-bit step counts as silence too: it is dither or noise left by
// a decoder, and to scale it up would turn it into a loud hiss.
export function normalize(samples, target = NORMALIZE_PEAK) {
  const p = peak(samples)
  const out = Float32Array.from(samples)
  if (p < PCM16_LSB) return out
  const gain = target / p
  for (let i = 0; i < out.length; i++) out[i] *= gain
  return out
}

// 16-bit signed little-endian PCM, two bytes per sample. Values outside -1 to
// 1 clip, which matters only when normalization is off.
export function toPcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    // 32767 for +1 and -32767 for -1 keeps the scale symmetric; -32768 is
    // never written.
    view.setInt16(i * 2, Math.round(s * 32767), true)
  }
  return bytes
}

// The reverse of toPcm16(), for the preview: the page plays the converted
// bytes, so the reader hears the same 16-bit data that goes to the unit.
export function fromPcm16(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = new Float32Array(bytes.byteLength >> 1)
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

// The last step of the conversion: optional normalization, then 16-bit PCM.
// The builder keeps each slot's mono mix, so the page-wide normalization
// switch can make every slot again without decoding the files again.
export function monoToPcm(mono, doNormalize = true) {
  return toPcm16(doNormalize ? normalize(mono) : mono)
}
