package com.phyll.filmhub.subtitle

import com.phyll.filmhub.cloud.CloudSyncClient
import com.phyll.filmhub.model.Episode
import com.phyll.filmhub.model.SubtitleCue
import com.phyll.filmhub.model.SubtitleLanguageCatalog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Multimodal Audio-to-Thai-Subtitle Rolling Engine powered by user-selected Google Gemini models.
 *
 * When a movie or YouTube video has NO external .SRT / TimedText subtitles on any major platform:
 * 1. Extracts lightweight pure audio chunks (~1 MB per 2 minutes) directly from HLS (.m3u8 -> MPEG-TS
 *    -> pure ADTS .aac) or YouTube DASH (.m4a fMP4 ftyp+moov+sidx subsegments) with zero FFmpeg bloat.
 * 2. Sends the audio chunk to the user's chosen Gemini model (e.g. gemini-3-flash-preview,
 *    gemini-3.1-pro-preview, gemini-2.5-pro, etc.) to transcribe spoken dialogue (any language)
 *    and translate directly into time-aligned Cinema Thai subtitles.
 * 3. Pre-loads the opening ~2 minutes before playback starts, then continuously generates
 *    upcoming chunks ahead of the viewer's current playback position (jumping immediately on seek).
 */
class GeminiAudioSubtitleGenerator(
    private val cacheDir: File? = null
) {
    private val streamClient = OkHttpClient.Builder()
        .addInterceptor(HlsPlaylistSanitizer.createOkHttpInterceptor())
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    private val geminiClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .build()

    private val aesKeyCache = ConcurrentHashMap<String, ByteArray>()
    private val timelineCache = ConcurrentHashMap<String, StreamAudioTimeline>()
    private val audioChunkCache = ConcurrentHashMap<String, ExtractedAudioChunk>()

    init {
        cacheDir?.mkdirs()
    }

    sealed class StreamAudioTimeline {
        abstract val totalDurationMs: Long

        data class HlsTimeline(
            val segments: List<HlsSegment>,
            val headers: Map<String, String>,
            override val totalDurationMs: Long
        ) : StreamAudioTimeline()

        data class DashM4aTimeline(
            val audioUrl: String,
            val initHeaderBytes: ByteArray,
            val subsegments: List<DashSubsegment>,
            val headers: Map<String, String>,
            override val totalDurationMs: Long
        ) : StreamAudioTimeline()

        data class DirectRangeFallback(
            val mediaUrl: String,
            val mimeType: String,
            val headers: Map<String, String>,
            override val totalDurationMs: Long = 120_000L
        ) : StreamAudioTimeline()
    }

    data class HlsSegment(
        val sequenceNumber: Long,
        val url: String,
        val startMs: Long,
        val durationMs: Long,
        val aesKeyUrl: String? = null,
        val aesIvHex: String? = null
    )

    data class DashSubsegment(
        val startMs: Long,
        val durationMs: Long,
        val byteStart: Long,
        val byteEndInclusive: Long
    )

    data class ExtractedAudioChunk(
        val actualStartMs: Long,
        val actualEndMs: Long,
        val mimeType: String,
        val audioBytes: ByteArray,
        val segmentTimelineJson: JSONArray? = null
    )

    data class ChunkSubtitleResult(
        val actualStartMs: Long,
        val actualEndMs: Long,
        val cues: List<SubtitleCue>
    )

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        private const val BASE64_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

        private val EXTINF_REGEX = Regex("""#EXTINF:([\d.]+)""")
        private val BANDWIDTH_REGEX = Regex("""BANDWIDTH=(\d+)""")
        private val KEY_METHOD_REGEX = Regex("""METHOD=([A-Z0-9-]+)""")
        private val KEY_URI_REGEX = Regex("""URI="([^"]+)"""")
        private val KEY_IV_REGEX = Regex("""IV=0x([0-9A-Fa-f]+)""")

        @Volatile
        var cachedLiveModels: List<String> = emptyList()

        private const val EVERGREEN_LITE_ALIAS = "gemini-flash-lite-latest"
        private const val EVERGREEN_FAST_ALIAS = "gemini-flash-latest"
        private val ADTS_SAMPLE_RATES = intArrayOf(
            96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350
        )

        fun classifyModelTier(modelId: String): String {
            val low = modelId.trim().removePrefix("models/").lowercase()
            if (!low.startsWith("gemini")) return "other"
            if (low.contains("flash-lite") || Regex("""-lite\b""").containsMatchIn(low)) return "lite"
            if (Regex("""\bpro\b|ultra|carbon|neon|argon|thinking""").containsMatchIn(low)) return "heavy"
            if (Regex("""\bflash\b|hydrogen""").containsMatchIn(low)) return "fast"
            return "other"
        }

        fun scoreModelFreshness(modelId: String): Int {
            val low = modelId.trim().removePrefix("models/").lowercase()
            if (low.endsWith("-latest")) return 1345
            val m = Regex("""gemini-(\d+)(?:\.(\d+))?""").find(low)
            val major = m?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 0
            val minor = m?.groupValues?.getOrNull(2)?.toIntOrNull() ?: 0
            val bonus = when {
                low.contains("exp") || Regex("""-\d{3}$""").containsMatchIn(low) -> -4
                low.contains("preview") -> 1
                else -> 6
            }
            return 1000 + major * 100 + minor * 10 + bonus
        }

        private fun modelSupportsLegacyTemperature(cleanLower: String): Boolean {
            if (cleanLower.isEmpty() || cleanLower.endsWith("-latest")) return false
            val m = Regex("""^gemini-(\d+)(?:\.(\d+))?""").find(cleanLower) ?: return false
            val major = m.groupValues[1].toIntOrNull() ?: 0
            val minor = m.groupValues.getOrNull(2)?.toIntOrNull() ?: 0
            if (major >= 4) return false
            if (major == 3 && minor >= 5) return false
            return true
        }

        /**
         * Builds a future-proof low-latency `generationConfig`:
         * - Omits deprecated `temperature` on Gemini 3.5+, 4.x+, and `-latest` aliases.
         * - Enforces `thinkingLevel = "MINIMAL"` on Gemini 3+/4+ Flash/Lite/Hydrogen and `"LOW"` on Pro/Carbon/Neon.
         * - Enforces `thinkingBudget = 0` on Gemini 2.5 Flash/Lite and `128` on 2.5 Pro.
         */
        fun buildLowLatencyGenerationConfig(
            modelId: String,
            temperature: Double = 0.15,
            includeThinkingConfig: Boolean = true,
            jsonOutput: Boolean = true
        ): JSONObject {
            val clean = modelId.trim().removePrefix("models/").lowercase()
            val cfg = JSONObject()
            if (modelSupportsLegacyTemperature(clean)) {
                cfg.put("temperature", temperature)
            }
            if (jsonOutput) {
                cfg.put("responseMimeType", "application/json")
            }
            if (!includeThinkingConfig) return cfg

            val tier = classifyModelTier(clean)
            val major = Regex("""^gemini-(\d+)""").find(clean)?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 0
            when {
                major >= 3 -> {
                    cfg.put("thinkingConfig", JSONObject().put("thinkingLevel", if (tier == "heavy") "LOW" else "MINIMAL"))
                }
                clean.startsWith("gemini-2.5") -> {
                    cfg.put("thinkingConfig", JSONObject().put("thinkingBudget", if (tier == "heavy") 128 else 0))
                }
            }
            return cfg
        }

        /**
         * Dynamically resolves an ordered fallback chain from live `/v1beta/models` without hardcoding
         * obsolete version numbers (`2.0-flash` / `2.5-flash`).
         * In `economyMode = true`, strictly prioritizes live `lite` -> `fast` models and blocks `heavy` Pro models.
         */
        fun buildFastModelChain(
            preferredModelId: String,
            preferTurboFlash: Boolean = false,
            economyMode: Boolean = false,
            liveModels: List<String> = cachedLiveModels
        ): List<String> {
            val preferred = preferredModelId.trim().removePrefix("models/").ifBlank { EVERGREEN_LITE_ALIAS }
            val validLive = liveModels
                .map { it.trim().removePrefix("models/") }
                .filter { id ->
                    val low = id.lowercase()
                    low.startsWith("gemini") &&
                        !low.contains("embedding") &&
                        !low.contains("imagen") &&
                        !low.contains("veo") &&
                        !low.contains("tts") &&
                        !low.contains("image") &&
                        !low.contains("live")
                }
            val liveLite = validLive.filter { classifyModelTier(it) == "lite" }.sortedByDescending { scoreModelFreshness(it) }
            val liveFast = validLive.filter { classifyModelTier(it) == "fast" }.sortedByDescending { scoreModelFreshness(it) }
            val prefTier = classifyModelTier(preferred)

            val ordered = LinkedHashSet<String>()
            if (economyMode) {
                if (prefTier == "lite") ordered.add(preferred)
                ordered.addAll(liveLite)
                if (prefTier == "fast") ordered.add(preferred)
                ordered.addAll(liveFast)
                ordered.add(EVERGREEN_LITE_ALIAS)
                ordered.add(EVERGREEN_FAST_ALIAS)
            } else if (preferTurboFlash && prefTier == "heavy") {
                if (liveFast.isNotEmpty() || liveLite.isNotEmpty()) {
                    ordered.addAll(liveFast)
                    ordered.addAll(liveLite)
                } else {
                    ordered.add("gemini-3-flash-preview")
                }
                ordered.add(preferred)
                ordered.add(EVERGREEN_FAST_ALIAS)
                ordered.add(EVERGREEN_LITE_ALIAS)
            } else {
                ordered.add(preferred)
                ordered.addAll(liveFast)
                ordered.addAll(liveLite)
                ordered.add(EVERGREEN_FAST_ALIAS)
                ordered.add(EVERGREEN_LITE_ALIAS)
            }
            return ordered.take(4)
        }

        /**
         * Lossless pure-Kotlin ADTS AAC -> ISO-BMFF (.m4a / audio/mp4) muxer (<2ms on Android/Smart TV).
         * Allows raw HLS MPEG-TS demuxed AAC chunks to be sent directly to Groq Whisper (`whisper-large-v3-turbo`).
         */
        fun wrapAdtsToM4a(adtsBytes: ByteArray): ByteArray? {
            if (adtsBytes.size < 16) return null
            val rawFrames = ArrayList<ByteArray>(512)
            var totalRawBytes = 0
            var totalSamples = 0
            var aot = 2
            var sfIdx = 4
            var chCfg = 2
            var locked = false
            var pos = 0
            val len = adtsBytes.size

            while (pos + 7 <= len) {
                if (pos + 10 <= len &&
                    adtsBytes[pos] == 0x49.toByte() &&
                    adtsBytes[pos + 1] == 0x44.toByte() &&
                    adtsBytes[pos + 2] == 0x33.toByte()
                ) {
                    val id3Size = ((adtsBytes[pos + 6].toInt() and 0x7F) shl 21) or
                        ((adtsBytes[pos + 7].toInt() and 0x7F) shl 14) or
                        ((adtsBytes[pos + 8].toInt() and 0x7F) shl 7) or
                        (adtsBytes[pos + 9].toInt() and 0x7F)
                    pos += 10 + id3Size
                    continue
                }
                if (adtsBytes[pos] != 0xFF.toByte() || (adtsBytes[pos + 1].toInt() and 0xF6) != 0xF0) {
                    pos++
                    continue
                }
                val hdrLen = if ((adtsBytes[pos + 1].toInt() and 0x01) != 0) 7 else 9
                val b2 = adtsBytes[pos + 2].toInt() and 0xFF
                val b3 = adtsBytes[pos + 3].toInt() and 0xFF
                val b4 = adtsBytes[pos + 4].toInt() and 0xFF
                val b5 = adtsBytes[pos + 5].toInt() and 0xFF
                val b6 = adtsBytes[pos + 6].toInt() and 0xFF

                val fAot = ((b2 ushr 6) and 0x03) + 1
                val fSf = (b2 ushr 2) and 0x0F
                val fCh = ((b2 and 0x01) shl 2) or ((b3 ushr 6) and 0x03)
                val fLen = ((b3 and 0x03) shl 11) or (b4 shl 3) or ((b5 ushr 5) and 0x07)

                if (fSf >= ADTS_SAMPLE_RATES.size || fLen <= hdrLen || fLen > 8192 || pos + fLen > len) {
                    pos++
                    continue
                }
                if (!locked) {
                    aot = if (fAot > 0) fAot else 2
                    sfIdx = fSf
                    chCfg = if (fCh > 0) fCh else 2
                    locked = true
                }
                val unit = adtsBytes.copyOfRange(pos + hdrLen, pos + fLen)
                if (unit.isNotEmpty()) {
                    rawFrames.add(unit)
                    totalRawBytes += unit.size
                    totalSamples += ((b6 and 0x03) + 1) * 1024
                }
                pos += fLen
            }
            if (rawFrames.isEmpty() || totalRawBytes == 0) return null

            fun box(type: String, vararg parts: ByteArray): ByteArray {
                val total = 8 + parts.sumOf { it.size }
                val bb = ByteBuffer.allocate(total)
                bb.putInt(total)
                bb.put(type.toByteArray(Charsets.US_ASCII), 0, 4)
                for (p in parts) bb.put(p)
                return bb.array()
            }
            fun fullBox(type: String, ver: Int, flags: Int, vararg parts: ByteArray): ByteArray {
                val vf = byteArrayOf(
                    (ver and 0xFF).toByte(),
                    ((flags ushr 16) and 0xFF).toByte(),
                    ((flags ushr 8) and 0xFF).toByte(),
                    (flags and 0xFF).toByte()
                )
                return box(type, vf, *parts)
            }
            fun u32(v: Int): ByteArray = ByteBuffer.allocate(4).putInt(v).array()
            fun u16(v: Int): ByteArray = ByteBuffer.allocate(2).putShort(v.toShort()).array()

            val sr = ADTS_SAMPLE_RATES[sfIdx]
            val count = rawFrames.size
            val asc0 = (((aot and 0x1F) shl 3) or ((sfIdx ushr 1) and 0x07)).toByte()
            val asc1 = (((sfIdx and 0x01) shl 7) or ((chCfg and 0x0F) shl 3)).toByte()

            val ftyp = box(
                "ftyp",
                "M4A ".toByteArray(Charsets.US_ASCII),
                u32(0),
                "M4A ".toByteArray(Charsets.US_ASCII),
                "mp42".toByteArray(Charsets.US_ASCII),
                "isom".toByteArray(Charsets.US_ASCII)
            )
            val matrix = ByteBuffer.allocate(36)
                .putInt(0x00010000).putInt(0).putInt(0)
                .putInt(0).putInt(0x00010000).putInt(0)
                .putInt(0).putInt(0).putInt(0x40000000)
                .array()

            val mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(sr), u32(totalSamples), u32(0x00010000), u16(0x0100), ByteArray(10), matrix, ByteArray(24), u32(2))
            val tkhd = fullBox("tkhd", 0, 7, u32(0), u32(0), u32(1), u32(0), u32(totalSamples), ByteArray(8), u16(0), u16(0), u16(0x0100), u16(0), matrix, u32(0), u32(0))
            val mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(sr), u32(totalSamples), u16(0x55C4), u16(0))
            val hdlr = fullBox("hdlr", 0, 0, u32(0), "soun".toByteArray(Charsets.US_ASCII), ByteArray(12), "SoundHandler\u0000".toByteArray(Charsets.US_ASCII))
            val smhd = fullBox("smhd", 0, 0, u16(0), u16(0))
            val dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)))
            val esds = fullBox(
                "esds", 0, 0,
                byteArrayOf(0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0x00, 0x20, 0x00),
                u32(192000), u32(128000),
                byteArrayOf(0x05, 0x02, asc0, asc1, 0x06, 0x01, 0x02)
            )
            val mp4a = box("mp4a", ByteArray(6), u16(1), ByteArray(8), u16(chCfg), u16(16), u16(0), u16(0), u32(minOf(65535, sr) shl 16), esds)
            val stsd = fullBox("stsd", 0, 0, u32(1), mp4a)
            val stts = fullBox("stts", 0, 0, u32(1), u32(count), u32((totalSamples / count).coerceAtLeast(1024)))
            val stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(count), u32(1))
            val szBb = ByteBuffer.allocate(count * 4)
            rawFrames.forEach { szBb.putInt(it.size) }
            val stsz = fullBox("stsz", 0, 0, u32(0), u32(count), szBb.array())

            fun buildMoov(chunkOff: Int): ByteArray {
                val stco = fullBox("stco", 0, 0, u32(1), u32(chunkOff))
                return box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", smhd, dinf, box("stbl", stsd, stts, stsc, stsz, stco)))))
            }
            val dry = buildMoov(0)
            val moov = buildMoov(ftyp.size + dry.size + 8)
            val mdatHeader = ByteBuffer.allocate(8).putInt(8 + totalRawBytes).put("mdat".toByteArray(Charsets.US_ASCII)).array()

            val out = ByteArrayOutputStream(ftyp.size + moov.size + 8 + totalRawBytes)
            out.write(ftyp)
            out.write(moov)
            out.write(mdatHeader)
            rawFrames.forEach { out.write(it) }
            return out.toByteArray()
        }

        fun measureAdtsDurationMs(adtsBytes: ByteArray): Long {
            if (adtsBytes.size < 16) return 0L
            var totalSamples = 0L
            var sr = 44100
            var locked = false
            var pos = 0
            val len = adtsBytes.size
            while (pos + 7 <= len) {
                if (pos + 10 <= len &&
                    adtsBytes[pos] == 0x49.toByte() &&
                    adtsBytes[pos + 1] == 0x44.toByte() &&
                    adtsBytes[pos + 2] == 0x33.toByte()
                ) {
                    val sz = ((adtsBytes[pos + 6].toInt() and 0x7F) shl 21) or
                        ((adtsBytes[pos + 7].toInt() and 0x7F) shl 14) or
                        ((adtsBytes[pos + 8].toInt() and 0x7F) shl 7) or
                        (adtsBytes[pos + 9].toInt() and 0x7F)
                    pos += 10 + sz
                    continue
                }
                if (adtsBytes[pos] != 0xFF.toByte() || (adtsBytes[pos + 1].toInt() and 0xF6) != 0xF0) {
                    pos++
                    continue
                }
                val hdrLen = if ((adtsBytes[pos + 1].toInt() and 0x01) != 0) 7 else 9
                val b2 = adtsBytes[pos + 2].toInt() and 0xFF
                val b3 = adtsBytes[pos + 3].toInt() and 0xFF
                val b4 = adtsBytes[pos + 4].toInt() and 0xFF
                val b5 = adtsBytes[pos + 5].toInt() and 0xFF
                val b6 = adtsBytes[pos + 6].toInt() and 0xFF
                val fSf = (b2 ushr 2) and 0x0F
                val fLen = ((b3 and 0x03) shl 11) or (b4 shl 3) or ((b5 ushr 5) and 0x07)
                if (fSf >= ADTS_SAMPLE_RATES.size || fLen <= hdrLen || fLen > 8192 || pos + fLen > len) {
                    pos++
                    continue
                }
                if (!locked) {
                    sr = ADTS_SAMPLE_RATES[fSf]
                    locked = true
                }
                totalSamples += ((b6 and 0x03) + 1).toLong() * 1024L
                pos += fLen
            }
            return if (totalSamples > 0L) (totalSamples * 1000L) / sr.toLong() else 0L
        }

        fun mapConcatAudioMsToVideoMs(
            relAudioMs: Long,
            segmentTimeline: JSONArray?,
            fallbackBaseOffsetMs: Long
        ): Long {
            val rel = relAudioMs.coerceAtLeast(0L)
            if (segmentTimeline == null || segmentTimeline.length() == 0) {
                return fallbackBaseOffsetMs + rel
            }
            val n = segmentTimeline.length()
            for (i in 0 until n) {
                val seg = segmentTimeline.optJSONObject(i) ?: continue
                val cs = seg.optLong("cs", 0L)
                val ce = seg.optLong("ce", cs)
                val vs = seg.optLong("vs", fallbackBaseOffsetMs)
                val ve = seg.optLong("ve", vs)
                if (ce > cs && (rel <= ce || i == n - 1)) {
                    val clamped = rel.coerceIn(cs, ce)
                    val frac = (clamped - cs).toDouble() / (ce - cs).coerceAtLeast(1L).toDouble()
                    val mapped = vs + (frac * (ve - vs).coerceAtLeast(0L).toDouble()).toLong()
                    val tail = if (rel > ce) (rel - ce).coerceAtMost(1_800L) else 0L
                    return mapped + tail
                }
            }
            return fallbackBaseOffsetMs + rel
        }

        private fun readPesPts90k(ts: ByteArray, pesOff: Int, pktEnd: Int): Long? {
            if (pesOff + 14 > pktEnd) return null
            val flags = (ts[pesOff + 7].toInt() ushr 6) and 0x03
            if ((flags and 0x02) == 0) return null
            val b9 = (ts[pesOff + 9].toLong() and 0x0EL) shl 29
            val b10 = (ts[pesOff + 10].toLong() and 0xFFL) shl 22
            val b11 = (ts[pesOff + 11].toLong() and 0xFEL) shl 14
            val b12 = (ts[pesOff + 12].toLong() and 0xFFL) shl 7
            val b13 = (ts[pesOff + 13].toLong() and 0xFEL) ushr 1
            return b9 or b10 or b11 or b12 or b13
        }

        fun extractElementaryAudioWithLeadFromMpegTs(
            tsBytes: ByteArray,
            outStream: ByteArrayOutputStream
        ): Pair<String, Long> {
            if (tsBytes.size < 564) return "audio/aac" to 0L
            var startOffset = -1
            val maxScan = minOf(131_072, tsBytes.size - 376)
            for (offset in 0..maxScan) {
                if (tsBytes[offset] == 0x47.toByte() &&
                    tsBytes[offset + 188] == 0x47.toByte() &&
                    tsBytes[offset + 376] == 0x47.toByte()
                ) {
                    startOffset = offset
                    break
                }
            }
            if (startOffset < 0) return "audio/aac" to 0L

            var audioPid = -1
            var firstAudioPts: Long? = null
            var firstVideoPts: Long? = null
            var p = startOffset

            while (p <= tsBytes.size - 188) {
                if (tsBytes[p] != 0x47.toByte()) {
                    p++
                    continue
                }
                val b1 = tsBytes[p + 1].toInt() and 0xFF
                val tei = (b1 and 0x80) != 0
                if (!tei) {
                    val pusi = (b1 and 0x40) != 0
                    val pktPid = ((b1 and 0x1F) shl 8) or (tsBytes[p + 2].toInt() and 0xFF)
                    val afc = (tsBytes[p + 3].toInt() ushr 4) and 0x03

                    if (afc == 1 || afc == 3) {
                        var payloadOff = p + 4
                        if (afc == 3) {
                            val adaptLen = tsBytes[p + 4].toInt() and 0xFF
                            payloadOff = p + 5 + adaptLen
                        }
                        if (payloadOff < p + 188) {
                            if (pusi &&
                                payloadOff + 9 <= p + 188 &&
                                tsBytes[payloadOff] == 0.toByte() &&
                                tsBytes[payloadOff + 1] == 0.toByte() &&
                                tsBytes[payloadOff + 2] == 1.toByte()
                            ) {
                                val streamId = tsBytes[payloadOff + 3].toInt() and 0xFF
                                if (firstVideoPts == null && streamId in 0xE0..0xEF) {
                                    firstVideoPts = readPesPts90k(tsBytes, payloadOff, p + 188)
                                } else if (streamId in 0xC0..0xDF) {
                                    if (audioPid == -1) audioPid = pktPid
                                    if (pktPid == audioPid) {
                                        if (firstAudioPts == null) {
                                            firstAudioPts = readPesPts90k(tsBytes, payloadOff, p + 188)
                                        }
                                        val pesHeaderDataLen = tsBytes[payloadOff + 8].toInt() and 0xFF
                                        val esStart = payloadOff + 9 + pesHeaderDataLen
                                        if (esStart < p + 188) {
                                            outStream.write(tsBytes, esStart, (p + 188) - esStart)
                                        }
                                    }
                                }
                            } else if (audioPid != -1 && pktPid == audioPid) {
                                outStream.write(tsBytes, payloadOff, (p + 188) - payloadOff)
                            }
                        }
                    }
                }
                p += 188
            }

            val leadMs = if (firstAudioPts != null && firstVideoPts != null) {
                val diff = (firstAudioPts - firstVideoPts) / 90L
                if (kotlin.math.abs(diff) <= 3_500L) diff else 0L
            } else 0L

            return "audio/aac" to leadMs
        }

        /**
         * Pure-Kotlin RFC 4648 Base64 encoder (works identically on Android API 24..35 and JVM unit tests).
         */
        fun encodeBase64(data: ByteArray): String {
            if (data.isEmpty()) return ""
            val outLen = ((data.size + 2) / 3) * 4
            val sb = StringBuilder(outLen)
            var i = 0
            while (i < data.size) {
                val b0 = data[i].toInt() and 0xFF
                val b1 = if (i + 1 < data.size) data[i + 1].toInt() and 0xFF else 0
                val b2 = if (i + 2 < data.size) data[i + 2].toInt() and 0xFF else 0

                sb.append(BASE64_ALPHABET[b0 ushr 2])
                sb.append(BASE64_ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
                if (i + 1 < data.size) {
                    sb.append(BASE64_ALPHABET[((b1 and 0x0F) shl 2) or (b2 ushr 6)])
                } else {
                    sb.append('=')
                }
                if (i + 2 < data.size) {
                    sb.append(BASE64_ALPHABET[b2 and 0x3F])
                } else {
                    sb.append('=')
                }
                i += 3
            }
            return sb.toString()
        }

        /**
         * Demuxes raw MPEG-2 Transport Stream (.ts) bytes into pure elementary ADTS AAC / MPEG audio bytes.
         * Automatically skips any fake PNG/JPEG/HTML wrapper bytes prepended by VOD CDNs.
         */
        fun extractElementaryAudioFromMpegTs(tsBytes: ByteArray, outStream: ByteArrayOutputStream): String {
            if (tsBytes.size < 564) return "audio/aac"

            // Locate true 188-byte MPEG-TS packet alignment (3 consecutive 0x47 sync bytes)
            // Scans up to 128 KB to skip any fake PNG/JPEG headers prepended by Asian VOD CDNs
            var startOffset = -1
            val maxScan = minOf(131_072, tsBytes.size - 376)
            for (offset in 0..maxScan) {
                if (tsBytes[offset] == 0x47.toByte() &&
                    tsBytes[offset + 188] == 0x47.toByte() &&
                    tsBytes[offset + 376] == 0x47.toByte()
                ) {
                    startOffset = offset
                    break
                }
            }
            if (startOffset < 0) return "audio/aac"

            var audioPid = -1
            var p = startOffset
            val beforeSize = outStream.size()

            while (p <= tsBytes.size - 188) {
                if (tsBytes[p] != 0x47.toByte()) {
                    // Re-sync if stream had a glitch byte
                    p++
                    continue
                }
                val b1 = tsBytes[p + 1].toInt() and 0xFF
                val tei = (b1 and 0x80) != 0
                if (!tei) {
                    val pusi = (b1 and 0x40) != 0
                    val pktPid = ((b1 and 0x1F) shl 8) or (tsBytes[p + 2].toInt() and 0xFF)
                    val afc = (tsBytes[p + 3].toInt() ushr 4) and 0x03

                    if (afc == 1 || afc == 3) {
                        var payloadOff = p + 4
                        if (afc == 3) {
                            val adaptLen = tsBytes[p + 4].toInt() and 0xFF
                            payloadOff = p + 5 + adaptLen
                        }
                        if (payloadOff < p + 188) {
                            if (pusi &&
                                payloadOff + 9 <= p + 188 &&
                                tsBytes[payloadOff] == 0.toByte() &&
                                tsBytes[payloadOff + 1] == 0.toByte() &&
                                tsBytes[payloadOff + 2] == 1.toByte()
                            ) {
                                val streamId = tsBytes[payloadOff + 3].toInt() and 0xFF
                                // ISO/IEC 13818-1 Audio PES stream_id range: 0xC0..0xDF
                                if (streamId in 0xC0..0xDF) {
                                    if (audioPid == -1) {
                                        audioPid = pktPid
                                    }
                                    if (pktPid == audioPid) {
                                        val pesHeaderDataLen = tsBytes[payloadOff + 8].toInt() and 0xFF
                                        val esStart = payloadOff + 9 + pesHeaderDataLen
                                        if (esStart < p + 188) {
                                            outStream.write(tsBytes, esStart, (p + 188) - esStart)
                                        }
                                    }
                                }
                            } else if (audioPid != -1 && pktPid == audioPid) {
                                outStream.write(tsBytes, payloadOff, (p + 188) - payloadOff)
                            }
                        }
                    }
                }
                p += 188
            }

            // Detect whether extracted elementary stream is ADTS AAC (0xFF 0xF1 / 0xFF 0xF9) or MP3
            if (outStream.size() > beforeSize + 2) {
                val probe = outStream.toByteArray()
                if (probe.size >= 2 &&
                    probe[0] == 0xFF.toByte() &&
                    (probe[1].toInt() and 0xF6) == 0xF0
                ) {
                    return "audio/aac"
                }
            }
            return "audio/aac"
        }
    }

    /**
     * Queries Google's Generative Language API for all live Gemini models available to this API key.
     */
    suspend fun fetchAvailableGeminiModels(apiKey: String): List<String> = withContext(Dispatchers.IO) {
        val cleanKey = apiKey.trim()
        if (cleanKey.isEmpty()) return@withContext emptyList()
        try {
            val req = Request.Builder()
                .url("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=$cleanKey")
                .get()
                .build()

            geminiClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return@withContext emptyList()
                val arr = JSONObject(resp.body?.string().orEmpty()).optJSONArray("models")
                    ?: return@withContext emptyList()

                val models = ArrayList<String>()
                for (i in 0 until arr.length()) {
                    val m = arr.optJSONObject(i) ?: continue
                    val rawName = m.optString("name").removePrefix("models/").trim()
                    if (!rawName.startsWith("gemini-", ignoreCase = true)) continue
                    val lower = rawName.lowercase()
                    if (lower.contains("embedding") ||
                        lower.contains("imagen") ||
                        lower.contains("veo") ||
                        lower.contains("tts") ||
                        lower.contains("image") ||
                        lower.contains("live") ||
                        lower.contains("aqa")
                    ) {
                        continue
                    }
                    val methods = m.optJSONArray("supportedGenerationMethods")?.toString().orEmpty()
                    if (methods.contains("generateContent")) {
                        models.add(rawName)
                    }
                }

                val sorted = models.sortedWith(
                    compareByDescending<String> { scoreModelFreshness(it) }
                        .thenBy {
                            when (classifyModelTier(it)) {
                                "lite" -> 0
                                "fast" -> 1
                                else -> 2
                            }
                        }
                        .thenBy { it }
                )
                if (sorted.isNotEmpty()) {
                    cachedLiveModels = sorted
                }
                sorted
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Inspects the Episode's stream (HLS .m3u8, YouTube DASH M4A, or direct MP4) and builds a
     * millisecond-indexed timeline so any 2-minute window can be extracted on demand.
     */
    suspend fun inspectStreamTimeline(episode: Episode): StreamAudioTimeline? = withContext(Dispatchers.IO) {
        val cacheKey = "${episode.streamUrl.trim()}|${episode.audioStreamUrl.trim()}"
        timelineCache[cacheKey]?.let { return@withContext it }

        val headers = episode.headers

        // 1. Prefer YouTube dedicated M4A audio stream if available (pure audio, ultra fast!)
        val resolved: StreamAudioTimeline? = if (episode.audioStreamUrl.isNotBlank()) {
            parseDashM4aSidxTimeline(episode.audioStreamUrl, headers)
                ?: StreamAudioTimeline.DirectRangeFallback(
                    mediaUrl = episode.audioStreamUrl,
                    mimeType = "audio/mp4",
                    headers = headers
                )
        } else {
            // 2. Check HLS .m3u8 VOD playlist
            val url = episode.streamUrl.trim()
            val hls = if (url.contains(".m3u8", ignoreCase = true) || looksLikeM3u8(url, headers)) {
                parseHlsMediaTimeline(url, headers)
            } else {
                null
            }
            hls ?: if (url.startsWith("http", ignoreCase = true)) {
                // 3. Direct MP4 / progressive fallback
                StreamAudioTimeline.DirectRangeFallback(
                    mediaUrl = url,
                    mimeType = "audio/mp4",
                    headers = headers
                )
            } else {
                null
            }
        }

        if (resolved != null) {
            if (timelineCache.size > 24) timelineCache.clear()
            timelineCache[cacheKey] = resolved
        }
        resolved
    }

    /**
     * Extracts audio for `windowStartMs .. windowStartMs + windowDurationMs`, calls the user's
     * chosen Gemini model with low-latency thinking configuration, and returns time-shifted SubtitleCues.
     */
    suspend fun generateThaiCuesForWindow(
        cacheNamespace: String,
        timeline: StreamAudioTimeline,
        windowStartMs: Long,
        windowDurationMs: Long,
        apiKey: String,
        modelId: String,
        preferTurboFlash: Boolean = false,
        targetLangCode: String = "th",
        previousLines: List<String> = emptyList(),
        retrySensitive: Boolean = false,
        bypassDiskCache: Boolean = false
    ): Result<ChunkSubtitleResult> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanKey = apiKey.trim()
            val localGroq = CloudSyncClient.localGroqApiKey.trim()
            require(cleanKey.isNotEmpty() || localGroq.length >= 15 || CloudSyncClient.canUseServerAi()) {
                "Chưa có Gemini/Groq API Key hoặc NKI Cloud"
            }
            val cleanModel = modelId.trim().removePrefix("models/").ifBlank { EVERGREEN_LITE_ALIAS }
            val langNorm = SubtitleLanguageCatalog.normalizeCode(targetLangCode)
                .replace(Regex("[^A-Za-z0-9_-]"), "_")

            // Check subtitle cue cache on disk (contains ONLY subtitle cues, NEVER any API key!)
            val bucketKey = "${cacheNamespace}_${langNorm}_${cleanModel}_${windowStartMs / 1000L}_${windowDurationMs / 1000L}"
            if (!bypassDiskCache) {
                readCachedChunk(bucketKey)?.let { return@runCatching it }
            }

            val audioChunk = extractAudioChunk(timeline, windowStartMs, windowDurationMs)
                ?: error("Không trích xuất được âm thanh từ luồng phim ở mốc ${windowStartMs / 1000}s")

            if (audioChunk.audioBytes.size < 1024) {
                return@runCatching ChunkSubtitleResult(
                    actualStartMs = audioChunk.actualStartMs,
                    actualEndMs = audioChunk.actualEndMs,
                    cues = emptyList()
                )
            }

            val rawCues = callGeminiMultimodalForThaiSubtitles(
                audioBytes = audioChunk.audioBytes,
                mimeType = audioChunk.mimeType,
                chunkStartOffsetMs = audioChunk.actualStartMs,
                chunkDurationMs = (audioChunk.actualEndMs - audioChunk.actualStartMs).coerceAtLeast(5_000L),
                segmentTimelineJson = audioChunk.segmentTimelineJson,
                apiKey = cleanKey,
                modelId = cleanModel,
                preferTurboFlash = preferTurboFlash,
                targetLangCode = targetLangCode,
                previousLines = previousLines,
                retrySensitive = retrySensitive
            )
            val cues = SubtitleParser.sanitizeAndPolishAudioCues(rawCues)

            val result = ChunkSubtitleResult(
                actualStartMs = audioChunk.actualStartMs,
                actualEndMs = audioChunk.actualEndMs,
                cues = cues
            )
            writeCachedChunk(bucketKey, result)
            result
        }
    }

    /**
     * Speculatively pre-downloads and demuxes an audio window into `audioChunkCache` so subsequent
     * Gemini transcription or Auto-Sync runs with 0ms network download wait!
     */
    suspend fun prefetchAudioWindow(
        timeline: StreamAudioTimeline,
        windowStartMs: Long,
        windowDurationMs: Long
    ) {
        withContext(Dispatchers.IO) {
            runCatching { extractAudioChunk(timeline, windowStartMs, windowDurationMs) }
        }
    }

    suspend fun extractAudioWindow(
        timeline: StreamAudioTimeline,
        windowStartMs: Long,
        windowDurationMs: Long
    ): ExtractedAudioChunk? = withContext(Dispatchers.IO) {
        extractAudioChunk(timeline, windowStartMs, windowDurationMs)
    }

    private fun buildAudioChunkCacheKey(
        timeline: StreamAudioTimeline,
        windowStartMs: Long,
        windowDurationMs: Long
    ): String {
        val streamId = when (timeline) {
            is StreamAudioTimeline.HlsTimeline -> timeline.segments.firstOrNull()?.url.orEmpty()
            is StreamAudioTimeline.DashM4aTimeline -> timeline.audioUrl
            is StreamAudioTimeline.DirectRangeFallback -> timeline.mediaUrl
        }
        return "${streamId.hashCode()}_${windowStartMs / 500L}_${windowDurationMs / 500L}"
    }

    private suspend fun extractAudioChunk(
        timeline: StreamAudioTimeline,
        windowStartMs: Long,
        windowDurationMs: Long
    ): ExtractedAudioChunk? = coroutineScope {
        val cacheKey = buildAudioChunkCacheKey(timeline, windowStartMs, windowDurationMs)
        audioChunkCache[cacheKey]?.let { return@coroutineScope it }

        val windowEndMs = windowStartMs + windowDurationMs

        val extracted: ExtractedAudioChunk? = when (timeline) {
            is StreamAudioTimeline.HlsTimeline -> {
                val matching = timeline.segments.filter { seg ->
                    val segEnd = seg.startMs + seg.durationMs
                    segEnd > windowStartMs && seg.startMs < windowEndMs
                }.take(36)

                if (matching.isEmpty()) return@coroutineScope null
                val actualStart = matching.first().startMs
                val actualEnd = matching.last().let { it.startMs + it.durationMs }

                // Download 8 TS segments concurrently AND demux each segment immediately into ~22 KB pure AAC
                // inside the worker so 1 MB .ts video buffers are discarded immediately (zero TV Box GC spikes!)
                data class SegAudioPiece(val seg: HlsSegment, val mime: String, val bytes: ByteArray, val leadMs: Long)
                val demuxedPieces = ArrayList<SegAudioPiece>(matching.size)
                for (batch in matching.chunked(8)) {
                    val downloaded = batch.map { seg ->
                        async(Dispatchers.IO) {
                            val tsBytes = downloadHlsSegmentDecrypted(seg, timeline.headers)
                                ?: return@async null
                            val segAacOut = ByteArrayOutputStream(32_768)
                            val (mime, leadMs) = extractElementaryAudioWithLeadFromMpegTs(tsBytes, segAacOut)
                            val bytes = segAacOut.toByteArray()
                            if (bytes.isNotEmpty()) SegAudioPiece(seg, mime, bytes, leadMs) else null
                        }
                    }.awaitAll()
                    downloaded.filterNotNull().forEach { demuxedPieces.add(it) }
                }

                if (demuxedPieces.isEmpty()) return@coroutineScope null
                val totalAacBytes = demuxedPieces.sumOf { it.bytes.size }
                if (totalAacBytes <= 0) return@coroutineScope null

                val aacOut = ByteArrayOutputStream(totalAacBytes)
                var detectedMime = "audio/aac"
                val segTimelineJson = JSONArray()
                var concatCursorMs = 0L
                for (piece in demuxedPieces) {
                    detectedMime = piece.mime
                    aacOut.write(piece.bytes)
                    val adtsDurMs = measureAdtsDurationMs(piece.bytes)
                    if (adtsDurMs >= 60L) {
                        val vs = (piece.seg.startMs + piece.leadMs).coerceAtLeast(0L)
                        val ve = (piece.seg.startMs + piece.seg.durationMs).coerceAtLeast(vs + 80L)
                        segTimelineJson.put(
                            JSONObject()
                                .put("cs", concatCursorMs)
                                .put("ce", concatCursorMs + adtsDurMs)
                                .put("vs", vs)
                                .put("ve", ve)
                        )
                        concatCursorMs += adtsDurMs
                    }
                }

                ExtractedAudioChunk(
                    actualStartMs = actualStart,
                    actualEndMs = actualEnd,
                    mimeType = detectedMime,
                    audioBytes = aacOut.toByteArray(),
                    segmentTimelineJson = segTimelineJson
                )
            }

            is StreamAudioTimeline.DashM4aTimeline -> {
                val matching = timeline.subsegments.filter { sub ->
                    val subEnd = sub.startMs + sub.durationMs
                    subEnd > windowStartMs && sub.startMs < windowEndMs
                }
                if (matching.isEmpty()) return@coroutineScope null

                val actualStart = matching.first().startMs
                val actualEnd = matching.last().let { it.startMs + it.durationMs }
                val firstByte = matching.first().byteStart
                val lastByte = minOf(
                    matching.last().byteEndInclusive,
                    firstByte + 2_500_000L
                )

                val fragmentBytes = httpGetRange(
                    url = timeline.audioUrl,
                    headers = timeline.headers,
                    rangeStart = firstByte,
                    rangeEndInclusive = lastByte
                ) ?: return@coroutineScope null

                val combined = ByteArray(timeline.initHeaderBytes.size + fragmentBytes.size)
                System.arraycopy(timeline.initHeaderBytes, 0, combined, 0, timeline.initHeaderBytes.size)
                System.arraycopy(fragmentBytes, 0, combined, timeline.initHeaderBytes.size, fragmentBytes.size)

                ExtractedAudioChunk(
                    actualStartMs = actualStart,
                    actualEndMs = actualEnd,
                    mimeType = "audio/mp4",
                    audioBytes = combined
                )
            }

            is StreamAudioTimeline.DirectRangeFallback -> {
                if (windowStartMs > 5_000L) return@coroutineScope null
                // Fetch opening ~1.4 MB for fast initial progressive MP4/M4A clip
                val bytes = httpGetRange(
                    url = timeline.mediaUrl,
                    headers = timeline.headers,
                    rangeStart = 0L,
                    rangeEndInclusive = 1_400_000L
                ) ?: return@coroutineScope null
                ExtractedAudioChunk(
                    actualStartMs = 0L,
                    actualEndMs = 60_000L,
                    mimeType = timeline.mimeType,
                    audioBytes = bytes
                )
            }
        }

        if (extracted != null && extracted.audioBytes.isNotEmpty()) {
            if (audioChunkCache.size >= 8) {
                audioChunkCache.clear()
            }
            audioChunkCache[cacheKey] = extracted
        }
        extracted
    }

    private suspend fun callGeminiMultimodalForThaiSubtitles(
        audioBytes: ByteArray,
        mimeType: String,
        chunkStartOffsetMs: Long,
        chunkDurationMs: Long,
        segmentTimelineJson: JSONArray? = null,
        apiKey: String,
        modelId: String,
        preferTurboFlash: Boolean = false,
        targetLangCode: String = "th",
        previousLines: List<String> = emptyList(),
        retrySensitive: Boolean = false
    ): List<SubtitleCue> {
        val base64Audio = encodeBase64(audioBytes)
        // Route via centralized NKI Cloud AI Proxy when signed in (uses Server Groq Whisper + Dynamic Flash-Lite!)
        if (CloudSyncClient.canUseServerAi()) {
            val cloudCues = CloudSyncClient.transcribeAudioViaCloudSync(
                audioBase64 = base64Audio,
                mimeType = mimeType,
                chunkStartOffsetMs = chunkStartOffsetMs,
                chunkDurationMs = chunkDurationMs,
                targetLang = targetLangCode,
                modelId = modelId,
                preferTurboFlash = preferTurboFlash,
                previousLines = previousLines,
                retrySensitive = retrySensitive,
                segmentTimelineJson = segmentTimelineJson
            )
            if (cloudCues != null) {
                return cloudCues
            }
            if (apiKey.isBlank() && CloudSyncClient.localGroqApiKey.trim().length < 15) {
                error("NKI Cloud AI audio proxy unavailable")
            }
        }

        // Gói 2 Direct on Android/Smart TV: Groq Whisper Large-v3-Turbo + Hybrid Translation (~98% cheaper!)
        val localGroqKey = CloudSyncClient.localGroqApiKey.trim()
        if (localGroqKey.length >= 15 && CloudSyncClient.subCostMode != "full") {
            val whisperCues = runCatching {
                transcribeWithGroqWhisperDirect(
                    audioBytes = audioBytes,
                    mimeType = mimeType,
                    chunkStartOffsetMs = chunkStartOffsetMs,
                    chunkDurationMs = chunkDurationMs,
                    segmentTimelineJson = segmentTimelineJson,
                    targetLangCode = targetLangCode,
                    groqApiKey = localGroqKey,
                    geminiApiKey = apiKey,
                    geminiModelId = modelId
                )
            }.getOrNull()
            if (whisperCues != null) {
                return whisperCues
            }
            if (apiKey.isBlank()) {
                error("Groq Whisper transcription failed")
            }
        }

        val durationSec = "%.1f".format(chunkDurationMs / 1000.0)
        val langSpec = SubtitleLanguageCatalog.resolve(targetLangCode)
        val continuityBlock = if (previousLines.isNotEmpty()) {
            val linesStr = previousLines.takeLast(4).joinToString("\n") { "- ${it.take(110)}" }
            "\nPreceding dialogue before 0.0s (CONTEXT ONLY — DO NOT repeat):\n$linesStr"
        } else ""
        val sensitivityLine = if (retrySensitive) {
            "\nCapture ALL audible speech across 0.0s..${durationSec}s."
        } else ""
        val prompt = """
            Clip: 0.0s to ${durationSec}s. Translate ALL spoken dialogue directly into ${langSpec.geminiInstructionName}.$sensitivityLine$continuityBlock
            Output ONLY plain lines in exact pipe format: startSec|endSec|translated subtitle in ${langSpec.nativeLabel}
            If 100% silence/music/SFX with zero speech, output: NONE
        """.trimIndent()

        val inlineData = JSONObject()
            .put("mime_type", mimeType)
            .put("data", base64Audio)

        val contentsArray = JSONArray().put(
            JSONObject().put(
                "parts",
                JSONArray()
                    .put(JSONObject().put("inline_data", inlineData))
                    .put(JSONObject().put("text", prompt))
            )
        )

        val candidateModels = buildFastModelChain(
            preferredModelId = modelId,
            preferTurboFlash = preferTurboFlash,
            economyMode = CloudSyncClient.subCostMode != "full"
        )

        var lastErrorMsg = "Không kết nối được Gemini API"
        for ((attemptIdx, activeModel) in candidateModels.withIndex()) {
            val url = "https://generativelanguage.googleapis.com/v1beta/models/$activeModel:generateContent?key=$apiKey"

            for (useThinkingCfg in listOf(true, false)) {
                val payload = JSONObject()
                    .put("contents", contentsArray)
                    .put(
                        "generationConfig",
                        buildLowLatencyGenerationConfig(
                            modelId = activeModel,
                            temperature = 0.15,
                            includeThinkingConfig = useThinkingCfg,
                            jsonOutput = false
                        )
                    )

                val req = Request.Builder()
                    .url(url)
                    .post(payload.toString().toRequestBody(JSON_MEDIA))
                    .build()

                var retrySameModelWithoutThinking = false
                val attemptOutcome = geminiClient.newCall(req).execute().use { resp ->
                    val respBody = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        val errDetail = runCatching {
                            JSONObject(respBody).optJSONObject("error")?.optString("message")
                        }.getOrNull().orEmpty().take(140)
                        lastErrorMsg = "Gemini ($activeModel) HTTP ${resp.code}: $errDetail"

                        if (useThinkingCfg && resp.code == 400 && errDetail.contains("thinking", ignoreCase = true)) {
                            retrySameModelWithoutThinking = true
                            return@use null
                        }

                        // If invalid API key (401/403), fail immediately; if 404/400/429/503, try fallback model!
                        val isRetryableModelErr = resp.code in listOf(404, 429, 500, 502, 503) ||
                            (resp.code == 400 && errDetail.contains("model", ignoreCase = true))
                        if (!isRetryableModelErr || attemptIdx == candidateModels.lastIndex) {
                            error(lastErrorMsg)
                        }
                        null
                    } else {
                        val root = JSONObject(respBody)
                        val textParts = root.optJSONArray("candidates")
                            ?.optJSONObject(0)
                            ?.optJSONObject("content")
                            ?.optJSONArray("parts")

                        if (textParts == null) {
                            emptyList()
                        } else {
                            var rawOutput = ""
                            for (i in 0 until textParts.length()) {
                                val p = textParts.optJSONObject(i) ?: continue
                                if (p.optBoolean("thought", false)) continue
                                val t = p.optString("text").trim()
                                if (t.isNotEmpty()) rawOutput = t
                            }
                            if (rawOutput.isEmpty()) {
                                emptyList()
                            } else {
                                val cleaned = rawOutput
                                    .removePrefix("```json")
                                    .removePrefix("```srt")
                                    .removePrefix("```")
                                    .removeSuffix("```")
                                    .trim()
                                parseGeminiCueOutput(cleaned, chunkStartOffsetMs, chunkDurationMs, segmentTimelineJson)
                            }
                        }
                    }
                }

                if (attemptOutcome != null) {
                    return attemptOutcome
                }
                if (!retrySameModelWithoutThinking) {
                    break
                }
            }
        }
        error(lastErrorMsg)
    }

    private suspend fun transcribeWithGroqWhisperDirect(
        audioBytes: ByteArray,
        mimeType: String,
        chunkStartOffsetMs: Long,
        chunkDurationMs: Long,
        segmentTimelineJson: JSONArray? = null,
        targetLangCode: String,
        groqApiKey: String,
        geminiApiKey: String,
        geminiModelId: String
    ): List<SubtitleCue> {
        val isAac = mimeType.contains("aac", ignoreCase = true) ||
            (audioBytes.size >= 2 && audioBytes[0] == 0xFF.toByte() && (audioBytes[1].toInt() and 0xF6) == 0xF0)
        val uploadBytes = if (isAac) wrapAdtsToM4a(audioBytes) ?: return emptyList() else audioBytes
        val finalMime = if (isAac) "audio/mp4" else mimeType
        val ext = if (isAac || finalMime.contains("mp4")) "m4a" else if (finalMime.contains("mpeg")) "mp3" else "webm"

        val multipart = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("file", "chunk.$ext", uploadBytes.toRequestBody(finalMime.toMediaType()))
            .addFormDataPart("model", "whisper-large-v3-turbo")
            .addFormDataPart("response_format", "verbose_json")
            .addFormDataPart("timestamp_granularities[]", "segment")
            .addFormDataPart("timestamp_granularities[]", "word")
            .addFormDataPart("temperature", "0")
            .build()

        val req = Request.Builder()
            .url("https://api.groq.com/openai/v1/audio/transcriptions")
            .header("Authorization", "Bearer $groqApiKey")
            .post(multipart)
            .build()

        val rawCues = ArrayList<SubtitleCue>()
        val maxRelMs = chunkDurationMs + 12_000L
        geminiClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) error("Groq Whisper HTTP ${resp.code}")
            val root = JSONObject(resp.body?.string().orEmpty())
            val segs = root.optJSONArray("segments") ?: JSONArray()
            val wordsArr = root.optJSONArray("words")
            data class WToken(val word: String, val start: Double, val end: Double)
            val words = ArrayList<WToken>()
            if (wordsArr != null) {
                for (k in 0 until wordsArr.length()) {
                    val wObj = wordsArr.optJSONObject(k) ?: continue
                    val wTxt = wObj.optString("word").trim()
                    val ws = wObj.optDouble("start", Double.NaN)
                    val we = wObj.optDouble("end", Double.NaN)
                    if (wTxt.isNotEmpty() && !ws.isNaN() && !we.isNaN() && ws >= 0.0) {
                        words.add(WToken(wTxt, ws, we))
                    }
                }
            }
            var wCursor = 0
            for (i in 0 until segs.length()) {
                val s = segs.optJSONObject(i) ?: continue
                val text = s.optString("text").trim()
                if (text.isEmpty()) continue
                val nsp = s.optDouble("no_speech_prob", 0.0)
                val alp = s.optDouble("avg_logprob", -0.25)
                val cr = s.optDouble("compression_ratio", 1.0)
                if (nsp > 0.82 || (nsp > 0.62 && alp < -0.75) || cr > 2.65) continue
                val sSec = s.optDouble("start", 0.0)
                val eSec = s.optDouble("end", sSec + 2.2)

                // Snap segment start/end to exact spoken word onset/offset so BGM lead-in never shifts subtitles early!
                val segWords = ArrayList<WToken>()
                while (wCursor < words.size && words[wCursor].end <= sSec + 0.06) wCursor++
                var scan = wCursor
                while (scan < words.size && words[scan].start < eSec - 0.04) {
                    segWords.add(words[scan])
                    scan++
                }
                if (segWords.isNotEmpty()) wCursor = scan

                val snappedStartSec = if (segWords.isNotEmpty()) {
                    (segWords.first().start - 0.05).coerceAtLeast(0.0)
                } else {
                    val maxNat = (text.length * 0.14 + 1.1).coerceIn(1.6, 6.2)
                    if (eSec - sSec > maxNat + 1.1) (eSec - maxNat).coerceAtLeast(sSec) else sSec
                }
                val snappedEndSec = if (segWords.isNotEmpty()) {
                    (segWords.last().end + 0.16).coerceAtLeast(snappedStartSec + 0.55)
                } else {
                    eSec.coerceAtLeast(snappedStartSec + 0.55)
                }

                val relStart = (snappedStartSec * 1000.0).toLong().coerceIn(0L, maxRelMs)
                val relEnd = (snappedEndSec * 1000.0).toLong().coerceIn(relStart + 550L, maxRelMs + 2_000L)
                val vStart = mapConcatAudioMsToVideoMs(relStart, segmentTimelineJson, chunkStartOffsetMs)
                val vEnd = mapConcatAudioMsToVideoMs(relEnd, segmentTimelineJson, chunkStartOffsetMs).coerceAtLeast(vStart + 550L)
                rawCues.add(SubtitleCue(rawCues.size + 1, vStart, vEnd, text))
            }
        }
        if (rawCues.isEmpty()) return emptyList()
        val translator = SubtitleTranslator(cacheDir)
        val mode = if (geminiApiKey.isNotBlank() && CloudSyncClient.subCostMode != "free") {
            com.phyll.filmhub.model.TranslationEngineMode.GEMINI_AI
        } else {
            com.phyll.filmhub.model.TranslationEngineMode.FAST_FREE
        }
        return translator.translateCueBatch(rawCues, targetLangCode, mode, geminiApiKey, geminiModelId)
    }

    private fun parseGeminiCueOutput(
        cleaned: String,
        chunkStartOffsetMs: Long,
        chunkDurationMs: Long,
        segmentTimelineJson: JSONArray? = null
    ): List<SubtitleCue> {
        if (cleaned.isBlank() || cleaned.equals("NONE", ignoreCase = true) || cleaned == "[]") {
            return emptyList()
        }
        val cues = ArrayList<SubtitleCue>()
        val maxRelMs = chunkDurationMs + 5_000L

        // 1. Compact pipe-delimited format: `startSec|endSec|subtitle text`
        for (rawLine in cleaned.lines()) {
            val line = rawLine.trim()
            if (line.isEmpty() || line.equals("NONE", ignoreCase = true)) continue
            val p1 = line.indexOf('|')
            val p2 = if (p1 > 0) line.indexOf('|', p1 + 1) else -1
            if (p1 > 0 && p2 > p1) {
                val sSec = parseFlexibleSeconds(line.substring(0, p1).trim())
                val eSec = parseFlexibleSeconds(line.substring(p1 + 1, p2).trim())
                val text = line.substring(p2 + 1).trim()
                if (sSec != null && text.isNotEmpty()) {
                    val relStartMs = (sSec * 1000.0).toLong().coerceIn(0L, maxRelMs)
                    val relEndMs = ((eSec ?: (sSec + 2.4)) * 1000.0).toLong().coerceIn(relStartMs + 400L, maxRelMs + 2_000L)
                    val vStart = mapConcatAudioMsToVideoMs(relStartMs, segmentTimelineJson, chunkStartOffsetMs)
                    val vEnd = mapConcatAudioMsToVideoMs(relEndMs, segmentTimelineJson, chunkStartOffsetMs).coerceAtLeast(vStart + 400L)
                    cues.add(
                        SubtitleCue(
                            id = cues.size + 1,
                            startMs = vStart,
                            endMs = vEnd,
                            text = text
                        )
                    )
                }
            }
        }
        if (cues.isNotEmpty()) {
            return normalizeGeneratedCues(cues)
        }

        // 1. Primary JSON array format: [{"s": 1.2, "e": 3.8, "t": "..."}]
        val jsonStart = cleaned.indexOf('[')
        val jsonEnd = cleaned.lastIndexOf(']')
        if (jsonStart >= 0 && jsonEnd > jsonStart) {
            val jsonSlice = cleaned.substring(jsonStart, jsonEnd + 1)
            val parsedJson = runCatching { JSONArray(jsonSlice) }.getOrNull()
            if (parsedJson != null) {
                for (i in 0 until parsedJson.length()) {
                    val obj = parsedJson.optJSONObject(i) ?: continue
                    val text = obj.optString("t").ifBlank { obj.optString("text") }.trim()
                    if (text.isEmpty()) continue
                    val sSec = parseFlexibleSeconds(obj.opt("s") ?: obj.opt("start")) ?: continue
                    val eSec = parseFlexibleSeconds(obj.opt("e") ?: obj.opt("end")) ?: (sSec + 2.5)
                    val relStartMs = (sSec * 1000.0).toLong().coerceIn(0L, maxRelMs)
                    val relEndMs = (eSec * 1000.0).toLong().coerceIn(relStartMs + 400L, maxRelMs + 2_000L)

                    cues.add(
                        SubtitleCue(
                            id = i + 1,
                            startMs = chunkStartOffsetMs + relStartMs,
                            endMs = chunkStartOffsetMs + relEndMs,
                            text = text
                        )
                    )
                }
                if (cues.isNotEmpty()) {
                    return normalizeGeneratedCues(cues)
                }
            }
        }

        // 2. Fallback if model emitted standard SRT/VTT text
        val srtFallback = SubtitleParser.parse(cleaned)
        if (srtFallback.isNotEmpty()) {
            return normalizeGeneratedCues(
                srtFallback.map { c ->
                    c.copy(
                        startMs = chunkStartOffsetMs + c.startMs,
                        endMs = chunkStartOffsetMs + c.endMs
                    )
                }
            )
        }
        return emptyList()
    }

    private fun parseFlexibleSeconds(raw: Any?): Double? {
        if (raw == null) return null
        if (raw is Number) return raw.toDouble()
        val s = raw.toString().trim().replace(',', '.')
        s.toDoubleOrNull()?.let { return it }
        // Handle "MM:SS.mmm" or "HH:MM:SS.mmm" if model formatted timestamp as string
        val parts = s.split(':')
        return when (parts.size) {
            2 -> {
                val m = parts[0].toDoubleOrNull() ?: return null
                val sec = parts[1].toDoubleOrNull() ?: return null
                m * 60.0 + sec
            }
            3 -> {
                val h = parts[0].toDoubleOrNull() ?: return null
                val m = parts[1].toDoubleOrNull() ?: return null
                val sec = parts[2].toDoubleOrNull() ?: return null
                h * 3600.0 + m * 60.0 + sec
            }
            else -> null
        }
    }

    private fun normalizeGeneratedCues(cues: List<SubtitleCue>): List<SubtitleCue> {
        val sorted = cues.sortedBy { it.startMs }
        val result = ArrayList<SubtitleCue>(sorted.size)
        for (i in sorted.indices) {
            val cur = sorted[i]
            val nextStart = sorted.getOrNull(i + 1)?.startMs
            val clampedEnd = if (nextStart != null && nextStart > cur.startMs + 250L && cur.endMs > nextStart) {
                nextStart - 20L
            } else {
                cur.endMs
            }
            result.add(cur.copy(id = i + 1, endMs = clampedEnd))
        }
        return result
    }

    private fun looksLikeM3u8(url: String, headers: Map<String, String>): Boolean {
        val sample = httpGetString(url, headers, maxChars = 512) ?: return false
        return sample.trimStart().startsWith("#EXTM3U")
    }

    private fun parseHlsMediaTimeline(
        entryUrl: String,
        headers: Map<String, String>
    ): StreamAudioTimeline.HlsTimeline? {
        val firstBody = httpGetString(entryUrl, headers) ?: return null
        if (!firstBody.contains("#EXTM3U")) return null

        var mediaPlaylistUrl = entryUrl
        var mediaBody = firstBody

        // If Master playlist, pick the LOWEST bandwidth variant (downloads fastest while keeping full audio!)
        if (firstBody.contains("#EXT-X-STREAM-INF")) {
            val lines = firstBody.lines()
            var bestSubUrl: String? = null
            var lowestBw = Long.MAX_VALUE
            var i = 0
            while (i < lines.size) {
                val line = lines[i].trim()
                if (line.startsWith("#EXT-X-STREAM-INF")) {
                    val bw = BANDWIDTH_REGEX.find(line)?.groupValues?.getOrNull(1)?.toLongOrNull()
                        ?: 1_000_000L
                    var j = i + 1
                    while (j < lines.size && (lines[j].isBlank() || lines[j].trim().startsWith("#"))) {
                        j++
                    }
                    if (j < lines.size) {
                        val resolved = resolveRelativeUrl(entryUrl, lines[j].trim())
                        if (bw < lowestBw) {
                            lowestBw = bw
                            bestSubUrl = resolved
                        }
                    }
                    i = j
                }
                i++
            }
            val chosenUrl = bestSubUrl ?: return null
            mediaPlaylistUrl = chosenUrl
            mediaBody = httpGetString(chosenUrl, headers) ?: return null
        }

        // Guarantee injected mid-roll ad segments are stripped even if playlist URL didn't end in .m3u8
        mediaBody = HlsPlaylistSanitizer.sanitizeMediaPlaylist(mediaBody, mediaPlaylistUrl)

        val segments = ArrayList<HlsSegment>(512)
        var accSec = 0.0
        var pendingDurSec = 4.0
        var mediaSeq = 0L
        var activeAesKeyUrl: String? = null
        var activeAesIvHex: String? = null

        for (rawLine in mediaBody.lines()) {
            val line = rawLine.trim()
            if (line.isEmpty()) continue
            when {
                line.startsWith("#EXT-X-MEDIA-SEQUENCE:") -> {
                    mediaSeq = line.substringAfter(':').trim().toLongOrNull() ?: 0L
                }
                line.startsWith("#EXT-X-KEY:") -> {
                    val method = KEY_METHOD_REGEX.find(line)?.groupValues?.getOrNull(1).orEmpty()
                    if (method == "AES-128") {
                        val keyUri = KEY_URI_REGEX.find(line)?.groupValues?.getOrNull(1)
                        activeAesKeyUrl = keyUri?.let { resolveRelativeUrl(mediaPlaylistUrl, it) }
                        activeAesIvHex = KEY_IV_REGEX.find(line)?.groupValues?.getOrNull(1)
                    } else if (method == "NONE") {
                        activeAesKeyUrl = null
                        activeAesIvHex = null
                    }
                }
                line.startsWith("#EXTINF:") -> {
                    pendingDurSec = (EXTINF_REGEX.find(line)?.groupValues?.getOrNull(1)?.toDoubleOrNull() ?: 4.0)
                        .coerceAtLeast(0.2)
                }
                !line.startsWith("#") -> {
                    val segUrl = resolveRelativeUrl(mediaPlaylistUrl, line)
                    val startMs = kotlin.math.round(accSec * 1000.0).toLong()
                    accSec += pendingDurSec
                    val endMs = kotlin.math.round(accSec * 1000.0).toLong()
                    segments.add(
                        HlsSegment(
                            sequenceNumber = mediaSeq++,
                            url = segUrl,
                            startMs = startMs,
                            durationMs = (endMs - startMs).coerceAtLeast(100L),
                            aesKeyUrl = activeAesKeyUrl,
                            aesIvHex = activeAesIvHex
                        )
                    )
                }
            }
        }

        if (segments.isEmpty()) return null
        return StreamAudioTimeline.HlsTimeline(
            segments = segments,
            headers = headers,
            totalDurationMs = kotlin.math.round(accSec * 1000.0).toLong()
        )
    }

    private fun downloadHlsSegmentDecrypted(
        segment: HlsSegment,
        headers: Map<String, String>
    ): ByteArray? {
        val raw = httpGetBytes(segment.url, headers) ?: return null
        val keyUrl = segment.aesKeyUrl ?: return raw

        return try {
            val keyBytes = aesKeyCache[keyUrl] ?: httpGetBytes(keyUrl, headers)?.also {
                if (it.size == 16) aesKeyCache[keyUrl] = it
            } ?: return raw
            if (keyBytes.size != 16) return raw

            val ivBytes = if (!segment.aesIvHex.isNullOrBlank()) {
                hexTo16Bytes(segment.aesIvHex)
            } else {
                ByteBuffer.allocate(16).putLong(0L).putLong(segment.sequenceNumber).array()
            }

            val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), IvParameterSpec(ivBytes))
            cipher.doFinal(raw)
        } catch (_: Exception) {
            raw
        }
    }

    private fun hexTo16Bytes(hex: String): ByteArray {
        val padded = hex.padStart(32, '0').takeLast(32)
        return ByteArray(16) { i ->
            padded.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    /**
     * Parses ISO-BMFF `ftyp` + `moov` + `sidx` boxes from the first 64 KB of a YouTube DASH M4A stream.
     */
    private fun parseDashM4aSidxTimeline(
        audioUrl: String,
        headers: Map<String, String>
    ): StreamAudioTimeline.DashM4aTimeline? {
        return try {
            val head = httpGetRange(audioUrl, headers, 0L, 65_535L) ?: return null
            if (head.size < 64) return null
            val buf = ByteBuffer.wrap(head)

            var pos = 0
            var sidxOffset = -1
            var sidxSize = 0

            while (pos + 8 <= head.size) {
                val boxSize = buf.getInt(pos).toLong() and 0xFFFFFFFFL
                val typeBytes = ByteArray(4) { k -> head[pos + 4 + k] }
                val boxType = String(typeBytes, Charsets.US_ASCII)
                if (boxSize < 8L) break
                if (boxType == "sidx") {
                    sidxOffset = pos
                    sidxSize = boxSize.toInt()
                    break
                }
                if (boxType == "moof" || boxType == "mdat") break
                pos += boxSize.toInt()
            }

            if (sidxOffset <= 0 || sidxOffset + sidxSize > head.size) return null
            val initHeader = head.copyOfRange(0, sidxOffset)

            // Parse ISO 14496-12 `sidx` box
            var cursor = sidxOffset + 8
            val version = head[cursor].toInt() and 0xFF
            cursor += 4 // version(1) + flags(3)
            cursor += 4 // reference_ID(4)
            val timescale = (buf.getInt(cursor).toLong() and 0xFFFFFFFFL).coerceAtLeast(1L)
            cursor += 4

            val firstOffset: Long
            if (version == 0) {
                cursor += 4 // earliest_presentation_time(4)
                firstOffset = buf.getInt(cursor).toLong() and 0xFFFFFFFFL
                cursor += 4
            } else {
                cursor += 8 // earliest_presentation_time(8)
                firstOffset = buf.getLong(cursor)
                cursor += 8
            }

            cursor += 2 // reserved(2)
            val refCount = buf.getShort(cursor).toInt() and 0xFFFF
            cursor += 2

            var byteCursor = sidxOffset.toLong() + sidxSize.toLong() + firstOffset
            var timeTicks = 0L
            val subsegments = ArrayList<DashSubsegment>(refCount)

            for (i in 0 until refCount) {
                if (cursor + 12 > head.size) break
                val word0 = buf.getInt(cursor)
                val refSize = (word0.toLong() and 0x7FFFFFFFL)
                val subDurTicks = buf.getInt(cursor + 4).toLong() and 0xFFFFFFFFL
                cursor += 12

                val startMs = (timeTicks * 1000L) / timescale
                val endMs = ((timeTicks + subDurTicks) * 1000L) / timescale
                val durMs = (endMs - startMs).coerceAtLeast(100L)

                if (refSize > 0L) {
                    subsegments.add(
                        DashSubsegment(
                            startMs = startMs,
                            durationMs = durMs,
                            byteStart = byteCursor,
                            byteEndInclusive = byteCursor + refSize - 1L
                        )
                    )
                    byteCursor += refSize
                    timeTicks += subDurTicks
                }
            }

            if (subsegments.isEmpty()) return null
            val totalMs = subsegments.last().let { it.startMs + it.durationMs }
            StreamAudioTimeline.DashM4aTimeline(
                audioUrl = audioUrl,
                initHeaderBytes = initHeader,
                subsegments = subsegments,
                headers = headers,
                totalDurationMs = totalMs
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun resolveRelativeUrl(baseUrl: String, relative: String): String {
        if (relative.startsWith("http://", true) || relative.startsWith("https://", true)) {
            return relative
        }
        return runCatching { URI(baseUrl).resolve(relative).toString() }.getOrElse { relative }
    }

    private fun httpGetString(
        url: String,
        headers: Map<String, String>,
        maxChars: Int = Int.MAX_VALUE
    ): String? {
        return try {
            val rb = Request.Builder().url(url)
            rb.header(
                "User-Agent",
                headers["User-Agent"] ?: "Mozilla/5.0 (Linux; Android 14) PhyllFilmHub/2.2"
            )
            headers.forEach { (k, v) -> rb.header(k, v) }
            streamClient.newCall(rb.build()).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val s = resp.body?.string().orEmpty()
                if (s.length > maxChars) s.substring(0, maxChars) else s
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun httpGetBytes(url: String, headers: Map<String, String>): ByteArray? {
        return try {
            val rb = Request.Builder().url(url)
            rb.header(
                "User-Agent",
                headers["User-Agent"] ?: "Mozilla/5.0 (Linux; Android 14) PhyllFilmHub/2.2"
            )
            headers.forEach { (k, v) -> rb.header(k, v) }
            streamClient.newCall(rb.build()).execute().use { resp ->
                if (!resp.isSuccessful) null else resp.body?.bytes()
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun httpGetRange(
        url: String,
        headers: Map<String, String>,
        rangeStart: Long,
        rangeEndInclusive: Long
    ): ByteArray? {
        return try {
            val rb = Request.Builder().url(url)
            rb.header(
                "User-Agent",
                headers["User-Agent"] ?: "Mozilla/5.0 (Linux; Android 14) PhyllFilmHub/2.2"
            )
            headers.forEach { (k, v) -> rb.header(k, v) }
            rb.header("Range", "bytes=$rangeStart-$rangeEndInclusive")
            streamClient.newCall(rb.build()).execute().use { resp ->
                if (!resp.isSuccessful && resp.code != 206) null else resp.body?.bytes()
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun readCachedChunk(bucketKey: String): ChunkSubtitleResult? {
        val dir = cacheDir ?: return null
        val safeName = bucketKey.replace(Regex("""[^A-Za-z0-9_.-]"""), "_") + ".json"
        val f = File(dir, safeName)
        if (!f.exists()) return null
        return runCatching {
            val obj = JSONObject(f.readText(Charsets.UTF_8))
            val actualStart = obj.optLong("s", 0L)
            val actualEnd = obj.optLong("e", 0L)
            val arr = obj.optJSONArray("cues") ?: JSONArray()
            val cues = ArrayList<SubtitleCue>(arr.length())
            for (i in 0 until arr.length()) {
                val c = arr.optJSONObject(i) ?: continue
                cues.add(
                    SubtitleCue(
                        id = i + 1,
                        startMs = c.getLong("s"),
                        endMs = c.getLong("e"),
                        text = c.getString("t")
                    )
                )
            }
            ChunkSubtitleResult(actualStart, actualEnd, cues)
        }.getOrNull()
    }

    private fun writeCachedChunk(bucketKey: String, res: ChunkSubtitleResult) {
        val dir = cacheDir ?: return
        runCatching {
            val safeName = bucketKey.replace(Regex("""[^A-Za-z0-9_.-]"""), "_") + ".json"
            val arr = JSONArray()
            for (c in res.cues) {
                arr.put(JSONObject().put("s", c.startMs).put("e", c.endMs).put("t", c.text))
            }
            val root = JSONObject()
                .put("s", res.actualStartMs)
                .put("e", res.actualEndMs)
                .put("cues", arr)
            File(dir, safeName).writeText(root.toString(), Charsets.UTF_8)
        }
    }
}
