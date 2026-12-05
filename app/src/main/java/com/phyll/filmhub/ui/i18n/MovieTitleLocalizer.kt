package com.phyll.filmhub.ui.i18n

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import com.phyll.filmhub.model.ContentType
import com.phyll.filmhub.model.MovieItem
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import java.net.URLEncoder
import java.util.Collections
import java.util.concurrent.TimeUnit

object MovieTitleLocalizer {

    private val RE_VI = Regex("[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]", RegexOption.IGNORE_CASE)
    private val RE_HANZI = Regex("[\\u4e00-\\u9fff]")
    private val RE_HANGUL = Regex("[\\uac00-\\ud7af]")
    private val RE_THAI = Regex("[\\u0e00-\\u0e7f]")
    private val RE_CJK_OR_THAI = Regex("[\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af\\u0e00-\\u0e7f]")
    private val RE_PINYIN_SLUG = Regex("^[a-z0-9_-]{6,}$")
    private val RE_COMPARE_STRIP = Regex("[^\\p{L}\\p{N}]+")

    val cachedTranslations = mutableStateMapOf<String, String>()
    private val inFlight = Collections.synchronizedSet(HashSet<String>())

    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    fun isBogusOrigin(raw: String): Boolean {
        val s = raw.trim()
        if (s.isEmpty()) return true
        if (s.equals("World Public Cinema", ignoreCase = true)) return true
        if (!s.contains(' ') && RE_PINYIN_SLUG.matches(s)) return true
        return false
    }

    fun stripRedundantParenOrigin(title: String, origin: String): String {
        var clean = title.trim()
        val orig = origin.trim()
        if (clean.isEmpty()) return ""
        if (orig.isNotEmpty() && clean.length > orig.length + 2) {
            val pattern = Regex("\\s*\\(\\s*${Regex.escape(orig)}\\s*\\)\\s*$", RegexOption.IGNORE_CASE)
            clean = clean.replace(pattern, "").trim()
        }
        return clean.ifEmpty { title.trim() }
    }

    fun isSameMovieTitle(a: String, b: String): Boolean {
        val na = RE_COMPARE_STRIP.replace(a.lowercase(), "")
        val nb = RE_COMPARE_STRIP.replace(b.lowercase(), "")
        if (na.isEmpty() || nb.isEmpty()) return false
        return na == nb
    }

    fun resolvePrimaryOriginalTitle(movie: MovieItem): String {
        if (movie.contentType == ContentType.LIVE_CHANNEL || movie.providerId == "direct") {
            return movie.title.ifBlank { movie.originalTitle }
        }
        val orig = movie.originalTitle.trim()
        val cleanTitle = stripRedundantParenOrigin(movie.title, orig)
        if (!isBogusOrigin(orig)) return orig
        return cleanTitle.ifBlank { movie.titleEn.ifBlank { movie.titleVi.ifBlank { movie.id } } }
    }

    fun resolveImmediateSubtitle(movie: MovieItem, lang: AppLanguage): Pair<String, String> {
        if (movie.contentType == ContentType.LIVE_CHANNEL || movie.providerId == "direct") {
            return "" to ""
        }
        val orig = resolvePrimaryOriginalTitle(movie)
        if (orig.isEmpty()) return "" to ""
        val cleanTitle = stripRedundantParenOrigin(movie.title, orig)

        val direct = when (lang) {
            AppLanguage.VI -> movie.titleVi.trim().ifEmpty {
                if (RE_VI.containsMatchIn(cleanTitle) || movie.providerId == "modern_vod") cleanTitle else ""
            }
            AppLanguage.EN -> movie.titleEn.trim().also {
                if (it.isEmpty() && !RE_VI.containsMatchIn(orig) && !RE_CJK_OR_THAI.containsMatchIn(orig)) {
                    return "" to ""
                }
            }
            AppLanguage.TH -> movie.titleTh.trim().also {
                if (it.isEmpty() && RE_THAI.containsMatchIn(orig)) return "" to ""
            }
            AppLanguage.ZH -> movie.titleZh.trim().ifEmpty {
                if (RE_HANZI.containsMatchIn(cleanTitle)) cleanTitle else ""
            }.also {
                if (it.isEmpty() && RE_HANZI.containsMatchIn(orig)) return "" to ""
            }
            AppLanguage.KO -> movie.titleKo.trim().also {
                if (it.isEmpty() && RE_HANGUL.containsMatchIn(orig)) return "" to ""
            }
        }

        if (direct.isNotEmpty()) {
            return (if (isSameMovieTitle(direct, orig)) "" else direct) to ""
        }

        val seed = movie.titleEn.trim()
            .ifEmpty { if (!isBogusOrigin(movie.originalTitle)) movie.originalTitle.trim() else "" }
            .ifEmpty { cleanTitle }
            .ifEmpty { orig }

        if (seed.isEmpty()) return "" to ""
        val cacheKey = "${lang.code}::${seed.lowercase()}"
        val cached = cachedTranslations[cacheKey]
        if (cached != null) {
            return (if (isSameMovieTitle(cached, orig)) "" else cached) to ""
        }
        return "" to seed
    }

    suspend fun fetchNeuralTranslation(seed: String, lang: AppLanguage) {
        val cleanSeed = seed.trim()
        if (cleanSeed.isEmpty()) return
        val cacheKey = "${lang.code}::${cleanSeed.lowercase()}"
        if (cachedTranslations.containsKey(cacheKey) || !inFlight.add(cacheKey)) return
        try {
            val tl = if (lang == AppLanguage.ZH) "zh-CN" else lang.code
            val encQ = URLEncoder.encode(cleanSeed, "UTF-8")
            val url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=$tl&dt=t&q=$encQ"
            val translated = withContext(Dispatchers.IO) {
                runCatching {
                    val req = Request.Builder().url(url).get().build()
                    http.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) return@use ""
                        val arr = JSONArray(resp.body?.string().orEmpty().ifBlank { "[]" })
                        val segs = arr.optJSONArray(0) ?: return@use ""
                        buildString {
                            for (i in 0 until segs.length()) {
                                append(segs.optJSONArray(i)?.optString(0).orEmpty())
                            }
                        }.trim()
                    }
                }.getOrDefault("")
            }
            if (translated.isNotEmpty()) {
                cachedTranslations[cacheKey] = translated
            }
        } finally {
            inFlight.remove(cacheKey)
        }
    }
}

fun MovieItem.primaryOriginalTitle(): String = MovieTitleLocalizer.resolvePrimaryOriginalTitle(this)

@Composable
fun rememberTranslatedMovieSubtitle(movie: MovieItem): String {
    val lang = LocalAppStrings.current.lang
    val (immediate, pendingSeed) = MovieTitleLocalizer.resolveImmediateSubtitle(movie, lang)
    if (pendingSeed.isNotEmpty()) {
        LaunchedEffect(lang, pendingSeed) {
            MovieTitleLocalizer.fetchNeuralTranslation(pendingSeed, lang)
        }
    }
    return immediate
}
