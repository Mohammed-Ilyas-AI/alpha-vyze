/**
 * ALPHA VYZE — Browser Real-Time Voice Audio Engine
 * Handles arbitrary hardware microphone sample-rate resampling to 16kHz 16-bit LE mono PCM,
 * 24kHz PCM decoding for Gemini Live playback, RMS level metering, and AudioWorklet capture.
 */

export const GEMINI_INPUT_SAMPLE_RATE = 16000;
export const GEMINI_OUTPUT_SAMPLE_RATE = 24000;

/**
 * Linearly resamples mono Float32 PCM audio from any device hardware sample rate
 * (e.g. 48000 Hz, 44100 Hz, 32000 Hz) to the exact Gemini Live target rate (16000 Hz).
 */
export function resampleFloat32(
  input: Float32Array,
  sourceSampleRate: number,
  targetSampleRate = GEMINI_INPUT_SAMPLE_RATE
): Float32Array {
  if (input.length === 0) return new Float32Array(0);
  if (sourceSampleRate === targetSampleRate || sourceSampleRate <= 0 || targetSampleRate <= 0) {
    return input;
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const low = Math.floor(srcIndex);
    const high = Math.min(low + 1, input.length - 1);
    const frac = srcIndex - low;
    output[i] = input[low] + (input[high] - input[low]) * frac;
  }

  return output;
}

/** Computes normalized root-mean-square amplitude in [0, 1]. */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

/** Encodes mono Float32 samples [-1, 1] to Little-Endian 16-bit PCM Base64. */
export function encodePcm16Base64(float32: Float32Array): string {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/** Decodes Little-Endian 16-bit PCM Base64 (from Gemini Live 24kHz output) into Float32Array. */
export function decodePcm16Base64ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const float32 = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

/** Decodes Base64 WAV audio into an ArrayBuffer for AudioContext.decodeAudioData. */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/** Inline AudioWorklet processor source that buffers ~100ms chunks cleanly off the UI thread. */
const PCM_CAPTURE_WORKLET_CODE = `
class VyzePcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkTarget = Math.max(1600, Math.round(sampleRate * 0.1));
    this._buffer = new Float32Array(this._chunkTarget);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel) return true;

    let read = 0;
    while (read < channel.length) {
      const space = this._chunkTarget - this._offset;
      const toCopy = Math.min(space, channel.length - read);
      this._buffer.set(channel.subarray(read, read + toCopy), this._offset);
      this._offset += toCopy;
      read += toCopy;

      if (this._offset >= this._chunkTarget) {
        const out = this._buffer.slice(0);
        this.port.postMessage(out, [out.buffer]);
        this._offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('vyze-pcm-capture', VyzePcmCaptureProcessor);
`;

export function createPcmWorkletBlobUrl(): string {
  const blob = new Blob([PCM_CAPTURE_WORKLET_CODE], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
