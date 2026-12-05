package com.phyll.filmhub

import com.phyll.filmhub.cloud.CloudSyncClient
import com.phyll.filmhub.model.Episode
import com.phyll.filmhub.model.MovieItem
import com.phyll.filmhub.model.SubtitleCue
import com.phyll.filmhub.offline.OfflineDownloadManager
import com.phyll.filmhub.subtitle.SavedEpisodeSubtitleBundle
import com.phyll.filmhub.subtitle.ThaiSubtitleManager
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class AndroidV35FeaturesTest {

    @Test
    fun wrongScriptGuard_blocksChineseUnderVietnameseAndThai_butAllowsValidTargets() {
        val chineseCues = listOf(
            SubtitleCue(1, 0L, 3_000L, "你好，今天天气真好"),
            SubtitleCue(2, 3_500L, 7_000L, "我们一起去看电影吧"),
            SubtitleCue(3, 7_500L, 11_000L, "不要忘记带上爆米花"),
            SubtitleCue(4, 11_500L, 15_000L, "这部电影非常精彩")
        )
        assertTrue(CloudSyncClient.hasWrongScriptForLang(chineseCues, "vi"))
        assertTrue(CloudSyncClient.hasWrongScriptForLang(chineseCues, "th"))
        assertTrue(CloudSyncClient.hasWrongScriptForLang(chineseCues, "en"))
        assertFalse(CloudSyncClient.hasWrongScriptForLang(chineseCues, "zh"))

        val vietnameseCues = listOf(
            SubtitleCue(1, 0L, 3_000L, "Xin chào, hôm nay thời tiết thật đẹp"),
            SubtitleCue(2, 3_500L, 7_000L, "Chúng ta cùng đi xem phim nhé"),
            SubtitleCue(3, 7_500L, 11_000L, "Đừng quên mang theo bắp rang bơ"),
            SubtitleCue(4, 11_500L, 15_000L, "Bộ phim này thực sự rất tuyệt vời")
        )
        assertFalse(CloudSyncClient.hasWrongScriptForLang(vietnameseCues, "vi"))
        assertTrue(CloudSyncClient.hasWrongScriptForLang(vietnameseCues, "th"))
    }

    @Test
    fun mergeTimeRanges_mergesWeb38sWindowsAndPreservesGaps() {
        val raw = listOf(
            0L to 38_000L,
            37_000L to 76_000L,
            75_000L to 114_000L,
            240_000L to 278_000L,
            277_500L to 316_000L
        )
        val merged = CloudSyncClient.mergeTimeRanges(raw)
        assertEquals(2, merged.size)
        assertEquals(0L to 114_000L, merged[0])
        assertEquals(240_000L to 316_000L, merged[1])

        val decoded = CloudSyncClient.decodeTimeRanges(
            JSONArray()
                .put(JSONArray().put(0L).put(38_000L))
                .put(JSONArray().put(37_000L).put(120_000L))
        )
        assertEquals(listOf(0L to 120_000L), decoded)
    }

    @Test
    fun episodeSubtitleCache_blocksPoisonedSave_andMergesMonotonically() {
        val tmpDir = File(System.getProperty("java.io.tmpdir"), "chillfilm_v35_test_${System.nanoTime()}")
        tmpDir.mkdirs()
        try {
            val mgr = ThaiSubtitleManager(cacheDir = tmpDir, persistentSubDir = tmpDir)
            val movie = MovieItem(id = "modern_test-drama", title = "Test Drama", detailLookupId = "test-drama")
            val ep = Episode(id = "ep-01", name = "Tập 01", streamUrl = "https://example.com/1.m3u8")

            // 1. Poisoned Chinese Hanzi under `vi` must be rejected
            val badBundle = SavedEpisodeSubtitleBundle(
                movieId = movie.id,
                episodeId = ep.id,
                primaryLangCode = "vi",
                secondaryLangCode = "",
                sourceLangCode = "zh",
                sourcePlatform = "Gemini Audio",
                isAiAudio = true,
                completedAudioSlots = setOf(0),
                translatedCueIds = setOf(1, 2, 3, 4),
                sourceCues = emptyList(),
                primaryCues = listOf(
                    SubtitleCue(1, 1000L, 4000L, "你好世界，这是一个测试"),
                    SubtitleCue(2, 5000L, 8000L, "今天我们要去哪里吃饭"),
                    SubtitleCue(3, 9000L, 12000L, "我非常喜欢看这部电影"),
                    SubtitleCue(4, 13000L, 16000L, "请不要忘记明天的会议")
                ),
                secondaryCues = emptyList(),
                isFullyTranslated = false,
                savedAtMs = 1000L
            )
            assertFalse(mgr.saveEpisodeSubCache(movie, ep, badBundle, uploadToCloud = false))
            assertNull(mgr.loadEpisodeSubCache(movie, ep, "vi"))

            // 2. Valid 20-minute Vietnamese AI Audio bundle saved
            val bigCues = (1..20).map { i ->
                val start = (i - 1) * 60_000L + 1_000L
                SubtitleCue(i, start, start + 4_000L, "Câu thoại tiếng Việt số $i trong bộ phim này")
            }
            val bigBundle = SavedEpisodeSubtitleBundle(
                movieId = movie.id,
                episodeId = ep.id,
                primaryLangCode = "vi",
                secondaryLangCode = "",
                sourceLangCode = "auto",
                sourcePlatform = "NKI AI Audio",
                isAiAudio = true,
                completedAudioSlots = (0..19).toSet(),
                translatedCueIds = bigCues.mapTo(HashSet()) { it.id },
                sourceCues = bigCues,
                primaryCues = bigCues,
                secondaryCues = emptyList(),
                isFullyTranslated = false,
                savedAtMs = 2000L,
                translatedRanges = listOf(0L to 1_200_000L),
                audioTranslatedUntilMs = 1_200_000L,
                totalDurationMs = 2_400_000L
            )
            assertTrue(mgr.saveEpisodeSubCache(movie, ep, bigBundle, uploadToCloud = false))

            // 3. Smaller partial save (e.g. only first 5 minutes) must NEVER erase minutes 5-20!
            val smallCues = bigCues.take(5)
            val smallBundle = bigBundle.copy(
                completedAudioSlots = (0..4).toSet(),
                primaryCues = smallCues,
                sourceCues = smallCues,
                translatedRanges = listOf(0L to 300_000L),
                audioTranslatedUntilMs = 300_000L,
                savedAtMs = 3000L
            )
            assertTrue(mgr.saveEpisodeSubCache(movie, ep, smallBundle, uploadToCloud = false))

            val reloaded = mgr.loadEpisodeSubCache(movie, ep, "vi")
            assertNotNull(reloaded)
            assertEquals(20, reloaded!!.primaryCues.size)
            assertEquals(20, reloaded.completedAudioSlots.size)
            assertTrue(reloaded.audioTranslatedUntilMs >= 1_200_000L)
            mgr.release()
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun offlineDownloadId_isCanonicalAcrossMoviePrefixVariants() {
        val m1 = MovieItem(id = "modern_nu-hoang-nuoc-mat", title = "Queen of Tears")
        val m2 = MovieItem(id = "kkphim_nu-hoang-nuoc-mat", title = "Queen of Tears", detailLookupId = "nu-hoang-nuoc-mat")
        val ep1 = Episode(id = "1", name = "Tập 01", streamUrl = "https://cdn.test/1.m3u8")
        val ep2 = Episode(id = "tap-1", name = "EP 1", streamUrl = "https://cdn.test/1.m3u8")
        assertEquals(
            OfflineDownloadManager.buildDownloadId(m1, ep1),
            OfflineDownloadManager.buildDownloadId(m2, ep2)
        )
        assertEquals("nu-hoang-nuoc-mat__tap-1", OfflineDownloadManager.buildDownloadId(m1, ep1))
    }

    @Test
    fun mergeCuesChronological_neverExponentiallyDoublesEqualTimestampCues() {
        val mgr = ThaiSubtitleManager(cacheDir = null)
        try {
            val base = listOf(
                SubtitleCue(1, 12_000L, 14_500L, "Tiêu Viêm cẩn thận!"),
                SubtitleCue(2, 12_000L, 15_000L, "Đấu Đế đã xuất hiện rồi!"),
                SubtitleCue(3, 12_400L, 15_200L, "Chạy mau đi!")
            )
            var acc = base
            // Merging the same overlapping cues 25 times previously exploded to 2^25 = 33M cues!
            repeat(25) {
                acc = mgr.mergeCuesChronological(acc, base)
            }
            assertEquals(3, acc.size)
            // Slightly shifted boundary overlap (+600ms) with identical text also deduplicates cleanly
            val shifted = listOf(SubtitleCue(99, 12_600L, 15_300L, "Tiêu Viêm cẩn thận!"))
            val merged = mgr.mergeCuesChronological(acc, shifted)
            assertEquals(3, merged.size)

            // Exact screenshot cases: rephrased duplicate lines collapse to 1 single best line!
            val pair1 = listOf(
                SubtitleCue(1, 2_558_500L, 2_561_500L, "Tiêu Viêm đâu? Mọi người có thấy huynh ấy không?"),
                SubtitleCue(2, 2_558_700L, 2_561_800L, "Tiêu Viêm đâu rồi? Mọi người có thấy huynh ấy không?")
            )
            assertEquals(1, mgr.mergeCuesChronological(pair1, emptyList(), isAudioMode = true).size)

            val pair2 = listOf(
                SubtitleCue(1, 2_739_000L, 2_741_800L, "Này, đằng kia có thứ gì vậy?"),
                SubtitleCue(2, 2_739_200L, 2_742_200L, "Này, đằng kia có thứ gì thế? Mau đi xem thử!")
            )
            val cleaned2 = mgr.mergeCuesChronological(pair2, emptyList(), isAudioMode = true)
            assertEquals(1, cleaned2.size)
            assertEquals("Này, đằng kia có thứ gì thế? Mau đi xem thử!", cleaned2[0].text)

            val pair3 = listOf(
                SubtitleCue(1, 2_735_000L, 2_737_500L, "Sắp xảy ra đại sự rồi."),
                SubtitleCue(2, 2_735_200L, 2_737_600L, "Sắp xảy ra đại họa rồi.")
            )
            assertEquals(1, mgr.mergeCuesChronological(pair3, emptyList(), isAudioMode = true).size)
        } finally {
            mgr.release()
        }
    }

    @Test
    fun aiSubtitleProSuite_hallucinationFilterCpsPolisherAndRollingContextWorkCleanly() {
        // #2 Hallucination filter
        assertTrue(com.phyll.filmhub.subtitle.SubtitleParser.isAudioHallucinationLine("Cảm ơn các bạn đã xem video!"))
        assertTrue(com.phyll.filmhub.subtitle.SubtitleParser.isAudioHallucinationLine("Hãy đăng ký kênh để không bỏ lỡ"))
        assertTrue(com.phyll.filmhub.subtitle.SubtitleParser.isAudioHallucinationLine("[music]"))
        assertTrue(com.phyll.filmhub.subtitle.SubtitleParser.isAudioHallucinationLine("à à à à à à"))
        assertFalse(com.phyll.filmhub.subtitle.SubtitleParser.isAudioHallucinationLine("Tiêu Viêm sư huynh, cẩn thận!"))

        // #2 Chunk repetition collapse + #3 Long cue auto-split + >=1.1s duration + 40ms breathing gap
        val input = listOf(
            SubtitleCue(1, 1_000L, 2_000L, "Cảm ơn các bạn đã theo dõi!"),
            SubtitleCue(2, 3_000L, 4_000L, "Đi thôi!"),
            SubtitleCue(3, 4_500L, 5_500L, "Đi thôi!"),
            SubtitleCue(4, 6_000L, 7_000L, "Đi thôi!"),
            SubtitleCue(
                5,
                10_000L,
                15_200L,
                "Tiêu Viêm sư huynh, lần này Hồn Điện kéo tới rất đông cao thủ, chúng ta tuyệt đối không thể khinh địch được!"
            ),
            SubtitleCue(6, 16_000L, 16_300L, "Cẩn thận!"),
            SubtitleCue(7, 17_000L, 19_000L, "Đánh tới rồi!")
        )
        val polished = com.phyll.filmhub.subtitle.SubtitleParser.sanitizeAndPolishAudioCues(input)
        // 1 hallucination stripped, 3x "Đi thôi!" collapsed to 1, long line split into 2, plus 2 remaining = 5 cues
        assertEquals(5, polished.size)
        assertTrue(polished[1].text.length <= 80 && polished[2].text.length <= 80)
        assertTrue(polished[2].startMs - polished[1].endMs >= 40L)
        assertTrue(polished[3].endMs - polished[3].startMs >= 950L)
        assertTrue(polished[4].startMs - polished[3].endMs >= 40L)

        // #1 Rolling context picks preceding cues strictly within 45s before window start
        val mgr = ThaiSubtitleManager(cacheDir = null)
        try {
            val prev = mgr.collectPreviousContextLines(polished, beforeMs = 17_500L, count = 3)
            assertEquals(3, prev.size)
            assertEquals("Đánh tới rồi!", prev.last())
        } finally {
            mgr.release()
        }
    }

    @Test
    fun movieTitleLocalizer_resolvesOriginalTitleFirstAndUiTranslatedSubtitleBelow() {
        val kkMovie = MovieItem(
            id = "modern_nu-hoang-nuoc-mat",
            title = "Nữ Hoàng Nước Mắt (Queen of Tears)",
            originalTitle = "Queen of Tears",
            titleVi = "Nữ Hoàng Nước Mắt",
            titleTh = "ราชินีแห่งน้ำตา",
            titleKo = "눈물의 여왕"
        )
        assertEquals("Queen of Tears", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolvePrimaryOriginalTitle(kkMovie))
        assertEquals("Nữ Hoàng Nước Mắt" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(kkMovie, com.phyll.filmhub.ui.i18n.AppLanguage.VI))
        assertEquals("ราชินีแห่งน้ำตา" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(kkMovie, com.phyll.filmhub.ui.i18n.AppLanguage.TH))
        assertEquals("눈물의 여왕" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(kkMovie, com.phyll.filmhub.ui.i18n.AppLanguage.KO))
        // English UI on an already-English original title suppresses duplicate identical text
        assertEquals("" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(kkMovie, com.phyll.filmhub.ui.i18n.AppLanguage.EN))

        // Bogus MacCMS pinyin slug is rejected in favor of real title
        val macMovie = MovieItem(
            id = "cloud_maccms_1",
            title = "庆余年第二季",
            originalTitle = "qingyuniandierji",
            titleEn = "Joy of Life Season 2",
            titleVi = "Khánh Dư Niên Phần 2"
        )
        assertEquals("庆余年第二季", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolvePrimaryOriginalTitle(macMovie))
        assertEquals("Joy of Life Season 2" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(macMovie, com.phyll.filmhub.ui.i18n.AppLanguage.EN))
        assertEquals("Khánh Dư Niên Phần 2" to "", com.phyll.filmhub.ui.i18n.MovieTitleLocalizer.resolveImmediateSubtitle(macMovie, com.phyll.filmhub.ui.i18n.AppLanguage.VI))
    }

    @Test
    fun dynamicGeminiModelTieringAndAdtsM4aMuxer_avoidObsoleteHardcodedModelsAndProduceValidM4a() {
        // 1. Dynamic Economy model resolver prioritizes newest live Lite -> Fast and blocks Heavy Pro/Carbon models
        val livePool = listOf(
            "gemini-4-carbon",
            "gemini-4-hydrogen",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-pro-preview"
        )
        val econChain = com.phyll.filmhub.subtitle.GeminiAudioSubtitleGenerator.buildFastModelChain(
            preferredModelId = "gemini-4-carbon",
            economyMode = true,
            liveModels = livePool
        )
        assertEquals("gemini-3.5-flash-lite", econChain.first())
        assertTrue(econChain.contains("gemini-4-hydrogen"))
        assertFalse(econChain.contains("gemini-4-carbon"))
        assertFalse(econChain.contains("gemini-3.1-pro-preview"))
        // Never injects retired/obsolete hardcoded 2.0/2.5 models
        assertFalse(econChain.contains("gemini-2.0-flash"))
        assertFalse(econChain.contains("gemini-2.5-flash"))

        // 2. Gemini 3.5+ / 4.x+ omits deprecated `temperature` while keeping MINIMAL thinking
        val g35LiteCfg = com.phyll.filmhub.subtitle.GeminiAudioSubtitleGenerator.buildLowLatencyGenerationConfig(
            modelId = "gemini-3.5-flash-lite",
            jsonOutput = false
        )
        assertFalse(g35LiteCfg.has("temperature"))
        assertFalse(g35LiteCfg.has("responseMimeType"))
        assertEquals("MINIMAL", g35LiteCfg.getJSONObject("thinkingConfig").getString("thinkingLevel"))

        // 3. Pure-Kotlin ADTS AAC -> ISO-BMFF M4A muxer produces valid ftyp + moov + mdat container for Groq Whisper
        // Build 2 valid 7-byte-header ADTS AAC-LC 44.1kHz stereo frames with 16-byte raw AAC payloads (frameLen = 23)
        val singleFrame = ByteArray(23).apply {
            this[0] = 0xFF.toByte()
            this[1] = 0xF1.toByte() // MPEG-4, Layer 0, protection_absent = 1 (7-byte header)
            this[2] = 0x50.toByte() // profile=1 (AAC-LC), sfIdx=4 (44100Hz), priv=0, ch_hi=0
            this[3] = 0x80.toByte() // ch_lo=2 (stereo), len_hi=0
            this[4] = 0x02.toByte() // frameLen = 23 -> (23 shl 5) = 0x02E0 -> byte4 = 0x02, byte5 = 0xE0
            this[5] = 0xE0.toByte()
            this[6] = 0xFC.toByte() // 1 block (1024 samples)
            for (k in 7 until 23) this[k] = (0x20 + k).toByte()
        }
        val twoFrames = singleFrame + singleFrame
        val m4a = com.phyll.filmhub.subtitle.GeminiAudioSubtitleGenerator.wrapAdtsToM4a(twoFrames)
        assertTrue(m4a != null && m4a.size > 120)
        val asciiHeader = String(m4a!!.copyOfRange(4, 12), Charsets.US_ASCII)
        assertEquals("ftypM4A ", asciiHeader)
        val fullAscii = String(m4a, Charsets.ISO_8859_1)
        assertTrue(fullAscii.contains("moov"))
        assertTrue(fullAscii.contains("mp4a"))
        assertTrue(fullAscii.contains("mdat"))
    }

    @Test
    fun v372_shortCategoryHhpandaPiecewiseAudioTimingAndDisableSubGuard() {
        // 1. Short & HHPanda categories resolve and localize across all 5 languages
        assertEquals(com.phyll.filmhub.model.CountryCategory.SHORT, com.phyll.filmhub.model.CountryCategory.fromSlugOrName("phim-ngan"))
        assertEquals(com.phyll.filmhub.model.CountryCategory.SHORT, com.phyll.filmhub.model.CountryCategory.fromSlugOrName("短剧"))
        assertEquals(com.phyll.filmhub.model.CountryCategory.HHPANDA, com.phyll.filmhub.model.CountryCategory.fromSlugOrName("hhpanda"))
        for (lang in com.phyll.filmhub.ui.i18n.AppLanguage.entries) {
            val s = com.phyll.filmhub.ui.i18n.AppStrings.forLanguage(lang)
            assertTrue(s.countryName(com.phyll.filmhub.model.CountryCategory.SHORT).isNotBlank())
            assertTrue(s.countryName(com.phyll.filmhub.model.CountryCategory.HHPANDA).isNotBlank())
        }

        // 2. Suggestive short dramas ("擦边短剧") are strictly blocked while normal Short Drama passes
        assertTrue(com.phyll.filmhub.data.ContentSafetyFilter.isBlockedCategoryTag("擦边短剧"))
        assertFalse(com.phyll.filmhub.data.ContentSafetyFilter.isBlockedCategoryTag("短剧"))

        // 3. Piecewise segmentTimeline eliminates cumulative HLS segment gap/drop drift
        // Segment 0: audio 0..4000ms -> video 10000..14000ms
        // Segment 1 (after a dropped 4s segment): audio 4000..8000ms -> video 18000..22000ms
        val segTimeline = JSONArray()
            .put(org.json.JSONObject().put("cs", 0L).put("ce", 4_000L).put("vs", 10_000L).put("ve", 14_000L))
            .put(org.json.JSONObject().put("cs", 4_000L).put("ce", 8_000L).put("vs", 18_000L).put("ve", 22_000L))
        assertEquals(
            12_000L,
            com.phyll.filmhub.subtitle.GeminiAudioSubtitleGenerator.mapConcatAudioMsToVideoMs(2_000L, segTimeline, 10_000L)
        )
        assertEquals(
            20_000L,
            com.phyll.filmhub.subtitle.GeminiAudioSubtitleGenerator.mapConcatAudioMsToVideoMs(6_000L, segTimeline, 10_000L)
        )

        // 4. Disabling subtitles stops active jobs and clears rendered lines immediately
        val mgr = ThaiSubtitleManager(cacheDir = null)
        try {
            mgr.setSubtitlesEnabled(false, config = com.phyll.filmhub.model.SubtitleStyleConfig(subtitlesEnabled = false))
            assertNull(mgr.renderState.value.primaryThaiText)
            assertFalse(mgr.renderState.value.isTranslating)
            assertEquals("Sub: Đang tắt", mgr.renderState.value.statusBadge)
        } finally {
            mgr.release()
        }
    }
}
