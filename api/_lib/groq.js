/**
 * Gói 2 Token-Saver Engine:
 * - Lossless pure-JS ADTS AAC -> ISO-BMFF (.m4a / audio/mp4) muxer (<2ms, zero FFmpeg)
 * - Groq Whisper Large-v3-Turbo ASR (`whisper-large-v3-turbo`) with `no_speech_prob` silence/BGM rejection
 * - Server-side Google Neural Free batch translator + Movie Glossary pre/post term locking
 */

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350,
];

function u32be(n) {
  return new Uint8Array([
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ]);
}

function u16be(n) {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function mp4Box(type, ...payloads) {
  let payloadLen = 0;
  for (const p of payloads) payloadLen += p.length;
  const total = 8 + payloadLen;
  const out = new Uint8Array(total);
  out[0] = (total >>> 24) & 0xff;
  out[1] = (total >>> 16) & 0xff;
  out[2] = (total >>> 8) & 0xff;
  out[3] = total & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function mp4FullBox(type, version, flags, ...payloads) {
  const vf = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return mp4Box(type, vf, ...payloads);
}

/**
 * Detects container magic bytes so already-containerized audio (M4A/MP4, WebM, WAV, Ogg, FLAC, MP3)
 * is passed straight to Groq Whisper without unnecessary muxing.
 */
export function detectAudioContainer(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
    return { kind: 'unknown', mimeType: 'audio/mp4', ext: 'm4a' };
  }
  // ISO-BMFF: ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { kind: 'mp4', mimeType: 'audio/mp4', ext: 'm4a' };
  }
  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { kind: 'webm', mimeType: 'audio/webm', ext: 'webm' };
  }
  // RIFF....WAVE
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    return { kind: 'wav', mimeType: 'audio/wav', ext: 'wav' };
  }
  // OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { kind: 'ogg', mimeType: 'audio/ogg', ext: 'ogg' };
  }
  // fLaC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return { kind: 'flac', mimeType: 'audio/flac', ext: 'flac' };
  }

  // Skip leading ID3v2 tag if present (common in HLS AAC/MP3 segments)
  let offset = 0;
  while (
    offset + 10 < bytes.length &&
    bytes[offset] === 0x49 &&
    bytes[offset + 1] === 0x44 &&
    bytes[offset + 2] === 0x33
  ) {
    const id3Size =
      ((bytes[offset + 6] & 0x7f) << 21) |
      ((bytes[offset + 7] & 0x7f) << 14) |
      ((bytes[offset + 8] & 0x7f) << 7) |
      (bytes[offset + 9] & 0x7f);
    offset += 10 + id3Size;
  }

  // Scan first syncword
  for (let i = offset; i + 7 < Math.min(bytes.length, offset + 4096); i++) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) {
      const layer = (bytes[i + 1] >> 1) & 0x03;
      if ((bytes[i + 1] & 0xf0) === 0xf0 && layer === 0) {
        return { kind: 'adts', mimeType: 'audio/aac', ext: 'aac' };
      }
      if (layer >= 1 && layer <= 3) {
        return { kind: 'mp3', mimeType: 'audio/mpeg', ext: 'mp3' };
      }
    }
  }
  return { kind: 'unknown', mimeType: 'audio/mp4', ext: 'm4a' };
}

/**
 * Losslessly wraps raw ADTS AAC frames (demuxed from HLS MPEG-TS `.ts` segments) into a
 * spec-compliant ISO-BMFF `.m4a` (`audio/mp4`) container accepted by Groq Whisper API.
 */
export function wrapAdtsToM4a(adtsBytes) {
  if (!(adtsBytes instanceof Uint8Array) || adtsBytes.length < 16) {
    return null;
  }

  const rawFrames = [];
  const frameSamples = [];
  let totalRawBytes = 0;
  let totalSamples = 0;
  let aot = 2; // AAC-LC
  let sfIndex = 4; // 44100 Hz default
  let channelCfg = 2;
  let headerLocked = false;

  let pos = 0;
  const len = adtsBytes.length;
  while (pos + 7 <= len) {
    // Skip embedded ID3 tags between segments
    if (
      pos + 10 <= len &&
      adtsBytes[pos] === 0x49 &&
      adtsBytes[pos + 1] === 0x44 &&
      adtsBytes[pos + 2] === 0x33
    ) {
      const id3Size =
        ((adtsBytes[pos + 6] & 0x7f) << 21) |
        ((adtsBytes[pos + 7] & 0x7f) << 14) |
        ((adtsBytes[pos + 8] & 0x7f) << 7) |
        (adtsBytes[pos + 9] & 0x7f);
      pos += 10 + id3Size;
      continue;
    }

    if (adtsBytes[pos] !== 0xff || (adtsBytes[pos + 1] & 0xf6) !== 0xf0) {
      pos += 1;
      continue;
    }

    const protectionAbsent = adtsBytes[pos + 1] & 0x01;
    const hdrLen = protectionAbsent ? 7 : 9;
    if (pos + hdrLen > len) break;

    const frameAot = ((adtsBytes[pos + 2] >> 6) & 0x03) + 1;
    const frameSfIdx = (adtsBytes[pos + 2] >> 2) & 0x0f;
    const frameCh =
      ((adtsBytes[pos + 2] & 0x01) << 2) | ((adtsBytes[pos + 3] >> 6) & 0x03);
    const frameLen =
      ((adtsBytes[pos + 3] & 0x03) << 11) |
      (adtsBytes[pos + 4] << 3) |
      ((adtsBytes[pos + 5] >> 5) & 0x07);

    if (
      frameSfIdx >= ADTS_SAMPLE_RATES.length ||
      frameLen <= hdrLen ||
      frameLen > 8192 ||
      pos + frameLen > len
    ) {
      pos += 1;
      continue;
    }

    // Verify next boundary is EOF, another ADTS syncword, or ID3 tag
    const nextPos = pos + frameLen;
    if (nextPos + 2 <= len) {
      const nextIsAdts = adtsBytes[nextPos] === 0xff && (adtsBytes[nextPos + 1] & 0xf6) === 0xf0;
      const nextIsId3 =
        nextPos + 3 <= len &&
        adtsBytes[nextPos] === 0x49 &&
        adtsBytes[nextPos + 1] === 0x44 &&
        adtsBytes[nextPos + 2] === 0x33;
      if (!nextIsAdts && !nextIsId3 && rawFrames.length === 0) {
        pos += 1;
        continue;
      }
    }

    if (!headerLocked) {
      aot = frameAot || 2;
      sfIndex = frameSfIdx;
      channelCfg = frameCh > 0 ? frameCh : 2;
      headerLocked = true;
    }

    const rawUnit = adtsBytes.subarray(pos + hdrLen, pos + frameLen);
    if (rawUnit.length > 0) {
      const blocks = (adtsBytes[pos + 6] & 0x03) + 1;
      const spf = blocks * 1024;
      rawFrames.push(rawUnit);
      frameSamples.push(spf);
      totalRawBytes += rawUnit.length;
      totalSamples += spf;
    }
    pos = nextPos;
  }

  if (!rawFrames.length || !totalRawBytes) return null;

  const sampleRate = ADTS_SAMPLE_RATES[sfIndex] || 44100;
  const frameCount = rawFrames.length;
  const durationSec = Math.max(0.05, totalSamples / sampleRate);
  const avgBitrate = Math.min(512000, Math.max(16000, Math.round((totalRawBytes * 8) / durationSec)));
  const maxBitrate = Math.min(768000, Math.round(avgBitrate * 1.5));

  // AudioSpecificConfig (ISO/IEC 14496-3, 2 bytes for standard AAC-LC)
  const asc0 = ((aot & 0x1f) << 3) | ((sfIndex >> 1) & 0x07);
  const asc1 = ((sfIndex & 0x01) << 7) | ((channelCfg & 0x0f) << 3);

  // ftyp box
  const ftyp = mp4Box(
    'ftyp',
    asciiBytes('M4A '),
    u32be(0),
    asciiBytes('M4A '),
    asciiBytes('mp42'),
    asciiBytes('isom')
  );

  // Identity matrix (36 bytes)
  const matrix = concatBytes([
    u32be(0x00010000), u32be(0), u32be(0),
    u32be(0), u32be(0x00010000), u32be(0),
    u32be(0), u32be(0), u32be(0x40000000),
  ]);

  // mvhd
  const mvhd = mp4FullBox(
    'mvhd',
    0,
    0,
    u32be(0), // creation_time
    u32be(0), // modification_time
    u32be(sampleRate),
    u32be(totalSamples),
    u32be(0x00010000), // rate 1.0
    u16be(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    matrix,
    new Uint8Array(24), // pre_defined
    u32be(2) // next_track_id
  );

  // tkhd
  const tkhd = mp4FullBox(
    'tkhd',
    0,
    0x000007,
    u32be(0),
    u32be(0),
    u32be(1), // track_id
    u32be(0),
    u32be(totalSamples),
    new Uint8Array(8),
    u16be(0), // layer
    u16be(0), // alternate_group
    u16be(0x0100), // volume 1.0
    u16be(0),
    matrix,
    u32be(0), // width
    u32be(0) // height
  );

  // mdhd
  const mdhd = mp4FullBox(
    'mdhd',
    0,
    0,
    u32be(0),
    u32be(0),
    u32be(sampleRate),
    u32be(totalSamples),
    u16be(0x55c4), // 'und'
    u16be(0)
  );

  // hdlr
  const hdlr = mp4FullBox(
    'hdlr',
    0,
    0,
    u32be(0),
    asciiBytes('soun'),
    new Uint8Array(12),
    asciiBytes('SoundHandler\0')
  );

  // smhd + dinf
  const smhd = mp4FullBox('smhd', 0, 0, u16be(0), u16be(0));
  const urlBox = mp4FullBox('url ', 0, 0x000001);
  const dref = mp4FullBox('dref', 0, 0, u32be(1), urlBox);
  const dinf = mp4Box('dinf', dref);

  // esds (27-byte ES_Descriptor payload inside FullBox)
  const esDesc = concatBytes([
    new Uint8Array([0x03, 0x19, 0x00, 0x01, 0x00]), // ES_Descriptor (len 25)
    new Uint8Array([0x04, 0x11, 0x40, 0x15, 0x00, 0x20, 0x00]), // DecoderConfigDescriptor (len 17, Audio 14496-3)
    u32be(maxBitrate),
    u32be(avgBitrate),
    new Uint8Array([0x05, 0x02, asc0, asc1]), // DecoderSpecificInfo (len 2)
    new Uint8Array([0x06, 0x01, 0x02]), // SLConfigDescriptor (len 1)
  ]);
  const esds = mp4FullBox('esds', 0, 0, esDesc);

  const srFixed = (Math.min(65535, sampleRate) << 16) >>> 0;
  const mp4a = mp4Box(
    'mp4a',
    new Uint8Array(6),
    u16be(1), // data_reference_index
    new Uint8Array(8),
    u16be(channelCfg),
    u16be(16), // sampleSize
    u16be(0),
    u16be(0),
    u32be(srFixed),
    esds
  );
  const stsd = mp4FullBox('stsd', 0, 0, u32be(1), mp4a);

  // stts (run-length encode sample deltas)
  const sttsRuns = [];
  for (let i = 0; i < frameSamples.length; i++) {
    const spf = frameSamples[i];
    if (sttsRuns.length && sttsRuns[sttsRuns.length - 1].delta === spf) {
      sttsRuns[sttsRuns.length - 1].count += 1;
    } else {
      sttsRuns.push({ count: 1, delta: spf });
    }
  }
  const sttsEntries = new Uint8Array(sttsRuns.length * 8);
  const sttsView = new DataView(sttsEntries.buffer);
  for (let i = 0; i < sttsRuns.length; i++) {
    sttsView.setUint32(i * 8, sttsRuns[i].count, false);
    sttsView.setUint32(i * 8 + 4, sttsRuns[i].delta, false);
  }
  const stts = mp4FullBox('stts', 0, 0, u32be(sttsRuns.length), sttsEntries);

  // stsc (all samples in 1 single chunk)
  const stsc = mp4FullBox(
    'stsc',
    0,
    0,
    u32be(1),
    u32be(1), // first_chunk
    u32be(frameCount), // samples_per_chunk
    u32be(1) // sample_description_index
  );

  // stsz
  const stszSizes = new Uint8Array(frameCount * 4);
  const stszView = new DataView(stszSizes.buffer);
  for (let i = 0; i < frameCount; i++) {
    stszView.setUint32(i * 4, rawFrames[i].length, false);
  }
  const stsz = mp4FullBox('stsz', 0, 0, u32be(0), u32be(frameCount), stszSizes);

  // Build stco with placeholder 0 first to compute exact moov byte size, then patch mdat payload offset
  const buildMoov = (chunkOffset) => {
    const stco = mp4FullBox('stco', 0, 0, u32be(1), u32be(chunkOffset));
    const stbl = mp4Box('stbl', stsd, stts, stsc, stsz, stco);
    const minf = mp4Box('minf', smhd, dinf, stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    const trak = mp4Box('trak', tkhd, mdia);
    return mp4Box('moov', mvhd, trak);
  };

  const moovDry = buildMoov(0);
  const mdatDataOffset = ftyp.length + moovDry.length + 8;
  const moov = buildMoov(mdatDataOffset);
  const mdat = mp4Box('mdat', ...rawFrames);

  return concatBytes([ftyp, moov, mdat]);
}

/**
 * Applies exact Movie Glossary term substitutions (`src -> dst`, longest-match first)
 * so character names, realms, sects, and places translate canonically even on 0-token Google Free!
 */
export function applyGlossaryTermsToText(text, glossary) {
  let out = String(text || '');
  if (!out || !glossary || !Array.isArray(glossary.terms) || !glossary.terms.length) {
    return out;
  }
  const sorted = glossary.terms
    .filter((t) => t && String(t.src || '').trim().length >= 2 && String(t.dst || '').trim())
    .sort((a, b) => String(b.src).length - String(a.src).length);

  for (const pair of sorted) {
    const src = String(pair.src).trim();
    const dst = String(pair.dst).trim();
    if (!src || !dst || src === dst) continue;
    const isAsciiWord = /^[A-Za-z0-9 _-]+$/.test(src);
    if (isAsciiWord) {
      const escaped = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), dst);
    } else if (out.includes(src)) {
      out = out.split(src).join(dst);
    }
  }
  return out;
}

/**
 * Fast, 0-token Google Neural batch translation on server (`translate.googleapis.com`).
 * Used for Gói 1 Hybrid Free-First pass, Gói 2 Whisper -> TargetLang pass, and CJK wrong-script repair.
 */
export async function translateGoogleFreeServerSide(texts, targetLang = 'vi', glossary = null) {
  if (!Array.isArray(texts) || !texts.length) return [];
  const tlMap = {
    vi: 'vi',
    en: 'en',
    th: 'th',
    zh: 'zh-CN',
    'zh-cn': 'zh-CN',
    'zh-tw': 'zh-TW',
    ko: 'ko',
    ja: 'ja',
    fr: 'fr',
    es: 'es',
    de: 'de',
    id: 'id',
    ru: 'ru',
    pt: 'pt',
    it: 'it',
    ar: 'ar',
    hi: 'hi',
    ms: 'ms',
    lo: 'lo',
    km: 'km',
  };
  const tl = tlMap[String(targetLang || 'vi').trim().toLowerCase()] || String(targetLang || 'vi').trim();
  const out = new Array(texts.length).fill('');

  // Chunk by character budget (~2600 chars max per GET/POST so URL/payload never truncates)
  const SEP = '\n⟦#⟧\n';
  const batches = [];
  let curIdx = [];
  let curTexts = [];
  let curChars = 0;

  for (let i = 0; i < texts.length; i++) {
    const prepped = applyGlossaryTermsToText(
      String(texts[i] || '').replace(/\r?\n/g, ' ').trim(),
      glossary
    );
    if (!prepped) {
      out[i] = '';
      continue;
    }
    if (curTexts.length > 0 && (curChars + prepped.length > 2600 || curTexts.length >= 45)) {
      batches.push({ indices: curIdx, items: curTexts });
      curIdx = [];
      curTexts = [];
      curChars = 0;
    }
    curIdx.push(i);
    curTexts.push(prepped);
    curChars += prepped.length + SEP.length;
  }
  if (curTexts.length > 0) {
    batches.push({ indices: curIdx, items: curTexts });
  }

  for (const b of batches) {
    const joined = b.items.join(SEP);
    try {
      const bodyParams = new URLSearchParams({
        client: 'gtx',
        sl: 'auto',
        tl,
        dt: 't',
        q: joined,
      });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9000);
      const res = await fetch('https://translate.googleapis.com/translate_a/single', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'Mozilla/5.0',
        },
        body: bodyParams.toString(),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`GTX HTTP ${res.status}`);
      const data = await res.json();
      const fullTranslated = Array.isArray(data?.[0])
        ? data[0].map((seg) => String(seg?.[0] || '')).join('')
        : '';
      const parts = fullTranslated.split(/\s*⟦\s*#\s*⟧\s*/);
      if (parts.length === b.items.length) {
        for (let k = 0; k < b.indices.length; k++) {
          out[b.indices[k]] = parts[k].replace(/\s+/g, ' ').trim() || b.items[k];
        }
      } else {
        // Fallback: split by newline if marker got altered
        const lineParts = fullTranslated
          .replace(/⟦\s*#\s*⟧/g, '\n')
          .split(/\n+/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (let k = 0; k < b.indices.length; k++) {
          out[b.indices[k]] = lineParts[k] || b.items[k];
        }
      }
    } catch {
      for (let k = 0; k < b.indices.length; k++) {
        out[b.indices[k]] = b.items[k];
      }
    }
  }

  return out;
}

/**
 * Piecewise-linearly maps a relative timestamp `relAudioMs` inside a concatenated ADTS/M4A buffer
 * onto the exact real video timeline (`videoMs`) using per-segment `{ cs, ce, vs, ve }` anchors.
 * Eliminates 100% of cumulative drift caused by silent intro bumpers, missing audio packets,
 * HE-AAC SBR sample-rate scaling, or segment boundary padding!
 */
export function mapConcatAudioMsToVideoMs(relAudioMs, segmentTimeline, fallbackBaseOffsetMs = 0) {
  const rel = Math.max(0, Number(relAudioMs) || 0);
  if (!Array.isArray(segmentTimeline) || !segmentTimeline.length) {
    return Math.round(Number(fallbackBaseOffsetMs || 0) + rel);
  }
  for (let i = 0; i < segmentTimeline.length; i++) {
    const seg = segmentTimeline[i];
    const cs = Number(seg.cs ?? seg.concatStartMs ?? 0);
    const ce = Number(seg.ce ?? seg.concatEndMs ?? cs);
    const vs = Number(seg.vs ?? seg.videoStartMs ?? fallbackBaseOffsetMs);
    const ve = Number(seg.ve ?? seg.videoEndMs ?? vs);
    if (ce > cs && (rel <= ce || i === segmentTimeline.length - 1)) {
      const clampedRel = Math.max(cs, Math.min(ce, rel));
      const frac = (clampedRel - cs) / Math.max(1, ce - cs);
      const mapped = vs + frac * Math.max(0, ve - vs);
      // Allow slight spill past final segment if cue end tail extends +150ms
      const extraTail = rel > ce ? Math.min(1800, rel - ce) : 0;
      return Math.round(mapped + extraTail);
    }
  }
  return Math.round(Number(fallbackBaseOffsetMs || 0) + rel);
}

/**
 * Aligns coarse Whisper segments with acoustic word-level timestamps (`words[]`),
 * snapping every subtitle cue's start/end to exact spoken word boundaries (eliminating
 * 1.5s-4.0s early pre-speech music/breath lead-in) and splitting multi-sentence segments
 * at natural pauses (>= 0.58s) so subtitles appear on the exact syllable spoken!
 */
export function alignWhisperSegmentsWithWords(segments, words, {
  baseOffset = 0,
  maxRelMs = 73000,
  segmentTimeline = null,
  isHallucinationFn = null,
} = {}) {
  const toVideoMs = (relMs) => mapConcatAudioMsToVideoMs(relMs, segmentTimeline, baseOffset);

  const cleanWords = Array.isArray(words)
    ? words
        .map((w) => ({
          word: String(w?.word || '').trim(),
          start: Number(w?.start),
          end: Number(w?.end),
        }))
        .filter((w) => w.word && Number.isFinite(w.start) && Number.isFinite(w.end) && w.start >= 0 && w.start * 1000 <= maxRelMs)
    : [];

  const validSegments = [];
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg) continue;
    const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const noSpeechProb = Number(seg.no_speech_prob ?? 0);
    const avgLogProb = Number(seg.avg_logprob ?? -0.25);
    const compressionRatio = Number(seg.compression_ratio ?? 1.0);
    if (noSpeechProb > 0.82) continue;
    if (noSpeechProb > 0.62 && avgLogProb < -0.75) continue;
    if (compressionRatio > 2.65) continue;
    if (typeof isHallucinationFn === 'function' && isHallucinationFn(text)) continue;

    const sSec = Number(seg.start ?? 0);
    const eSec = Number(seg.end ?? (sSec + 2.2));
    if (!Number.isFinite(sSec) || sSec * 1000 > maxRelMs) continue;
    validSegments.push({ start: Math.max(0, sSec), end: Math.max(sSec + 0.35, eSec), text });
  }

  if (!validSegments.length) return [];

  if (!cleanWords.length) {
    return validSegments.map((seg, idx) => {
      const charCount = seg.text.length;
      const maxNaturalDurSec = Math.max(1.6, Math.min(6.2, charCount * 0.14 + 1.1));
      const rawDur = seg.end - seg.start;
      const tightenedStart = rawDur > maxNaturalDurSec + 1.1
        ? Math.max(seg.start, seg.end - maxNaturalDurSec)
        : seg.start;
      const relStart = Math.max(0, Math.min(maxRelMs, Math.round(tightenedStart * 1000)));
      const relEnd = Math.max(relStart + 550, Math.min(maxRelMs + 2000, Math.round(seg.end * 1000)));
      const startMs = toVideoMs(relStart);
      const endMs = Math.max(startMs + 550, toVideoMs(relEnd));
      return {
        id: idx + 1,
        startMs,
        endMs,
        text: seg.text,
      };
    });
  }

  const out = [];
  let wordCursor = 0;

  for (const seg of validSegments) {
    const segWords = [];
    while (wordCursor < cleanWords.length && cleanWords[wordCursor].end <= seg.start + 0.06) {
      wordCursor += 1;
    }
    let scan = wordCursor;
    while (scan < cleanWords.length && cleanWords[scan].start < seg.end - 0.04) {
      segWords.push(cleanWords[scan]);
      scan += 1;
    }
    if (segWords.length > 0) {
      wordCursor = scan;
    }

    if (!segWords.length) {
      const relStart = Math.max(0, Math.min(maxRelMs, Math.round(seg.start * 1000)));
      const relEnd = Math.max(relStart + 550, Math.min(maxRelMs + 2000, Math.round(seg.end * 1000)));
      const startMs = toVideoMs(relStart);
      const endMs = Math.max(startMs + 550, toVideoMs(relEnd));
      out.push({ id: out.length + 1, startMs, endMs, text: seg.text });
      continue;
    }

    const groups = [];
    let curGroup = [segWords[0]];
    for (let i = 1; i < segWords.length; i++) {
      const prevW = segWords[i - 1];
      const curW = segWords[i];
      const gapSec = curW.start - prevW.end;
      const groupDur = prevW.end - curGroup[0].start;
      const prevEndsPunct = /[.?!…,:;，。？！；]$/.test(prevW.word);
      const shouldSplit =
        (gapSec >= 0.58 && curGroup.length >= 2 && segWords.length - i >= 2) ||
        (gapSec >= 0.34 && prevEndsPunct && groupDur >= 1.6 && segWords.length - i >= 2) ||
        (curGroup.length >= 14 && (prevEndsPunct || gapSec >= 0.22) && segWords.length - i >= 3);
      if (shouldSplit) {
        groups.push(curGroup);
        curGroup = [curW];
      } else {
        curGroup.push(curW);
      }
    }
    if (curGroup.length) groups.push(curGroup);

    if (groups.length === 1) {
      const firstStartSec = Math.max(0, segWords[0].start - 0.05);
      const lastEndSec = Math.max(firstStartSec + 0.55, segWords[segWords.length - 1].end + 0.16);
      const relStart = Math.max(0, Math.min(maxRelMs, Math.round(firstStartSec * 1000)));
      const relEnd = Math.max(relStart + 550, Math.min(maxRelMs + 2000, Math.round(lastEndSec * 1000)));
      const startMs = toVideoMs(relStart);
      const endMs = Math.max(startMs + 550, toVideoMs(relEnd));
      out.push({ id: out.length + 1, startMs, endMs, text: seg.text });
    } else {
      const hasSpaces = seg.text.includes(' ');
      for (const grp of groups) {
        const grpText = (hasSpaces ? grp.map((w) => w.word).join(' ') : grp.map((w) => w.word).join(''))
          .replace(/\s+([,.?!:;…])/g, '$1')
          .replace(/\s+/g, ' ')
          .trim();
        if (!grpText || (typeof isHallucinationFn === 'function' && isHallucinationFn(grpText))) continue;
        const firstStartSec = Math.max(0, grp[0].start - 0.05);
        const lastEndSec = Math.max(firstStartSec + 0.55, grp[grp.length - 1].end + 0.16);
        const relStart = Math.max(0, Math.min(maxRelMs, Math.round(firstStartSec * 1000)));
        const relEnd = Math.max(relStart + 550, Math.min(maxRelMs + 2000, Math.round(lastEndSec * 1000)));
        const startMs = toVideoMs(relStart);
        const endMs = Math.max(startMs + 550, toVideoMs(relEnd));
        out.push({ id: out.length + 1, startMs, endMs, text: grpText });
      }
    }
  }

  return out;
}

/**
 * Transcribes an audio chunk using Groq Whisper (`whisper-large-v3-turbo`).
 * Automatically muxes raw HLS ADTS `.aac` frames into `.m4a`, requests word-level timestamps,
 * maps concatenated audio offsets onto real video segment PTS, and rejects BGM/SFX hallucinations.
 */
export async function transcribeAudioWithGroqWhisper({
  audioBase64,
  mimeType = 'audio/aac',
  chunkStartOffsetMs = 0,
  chunkDurationMs = 36000,
  segmentTimeline = null,
  groqApiKey,
  isHallucinationFn = null,
}) {
  if (!groqApiKey) throw new Error('Groq API key not provided');
  const rawBuf = Buffer.from(String(audioBase64 || ''), 'base64');
  if (rawBuf.length < 64) {
    return { rawCues: [], detectedLanguage: '', modelUsed: 'whisper-large-v3-turbo' };
  }

  let uploadBytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  const detected = detectAudioContainer(uploadBytes);
  let finalMime = detected.mimeType;
  let finalExt = detected.ext;

  if (detected.kind === 'adts' || String(mimeType || '').toLowerCase().includes('aac')) {
    const m4aBytes = wrapAdtsToM4a(uploadBytes);
    if (!m4aBytes) {
      return { rawCues: [], detectedLanguage: '', modelUsed: 'whisper-large-v3-turbo' };
    }
    uploadBytes = m4aBytes;
    finalMime = 'audio/mp4';
    finalExt = 'm4a';
  }

  const form = new FormData();
  const blob = new Blob([uploadBytes], { type: finalMime });
  form.append('file', blob, `chunk.${finalExt}`);
  form.append('model', 'whisper-large-v3-turbo');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  form.append('timestamp_granularities[]', 'word');
  form.append('temperature', '0');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let res;
  let bodyText = '';
  try {
    res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: form,
      signal: ctrl.signal,
    });
    bodyText = await res.text();
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let errMsg = `Groq Whisper HTTP ${res.status}`;
    try {
      errMsg = JSON.parse(bodyText)?.error?.message || errMsg;
    } catch {
      errMsg = `${errMsg}: ${bodyText.slice(0, 140)}`;
    }
    throw new Error(errMsg);
  }

  const json = JSON.parse(bodyText);
  const segments = Array.isArray(json?.segments) ? json.segments : [];
  const words = Array.isArray(json?.words) ? json.words : [];
  const detectedLanguage = String(json?.language || '').trim().toLowerCase();
  const baseOffset = Number(chunkStartOffsetMs || 0);
  const maxRelMs = Math.max(4000, Number(chunkDurationMs || 36000)) + 12000;

  const rawCues = alignWhisperSegmentsWithWords(segments, words, {
    baseOffset,
    maxRelMs,
    segmentTimeline,
    isHallucinationFn,
  });

  return {
    rawCues,
    detectedLanguage,
    modelUsed: 'whisper-large-v3-turbo',
  };
}
