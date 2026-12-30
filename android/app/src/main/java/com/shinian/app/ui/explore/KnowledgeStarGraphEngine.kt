package com.shinian.app.ui.explore

import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.KnowledgeLinkEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.ui.components.cleanMarkdownFirstLine
import com.shinian.app.ui.components.cleanMarkdownPreview
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

enum class StarKind { TOPIC, THOUGHT, EXPERIENCE }

enum class StarEdgeKind(val label: String) {
    MANUAL("手动连线"),
    TOPIC_MEMBER("主题归属"),
    PRACTICE_CHAIN("同脉络共鸣"),
    SEMANTIC_KEYWORD("关键词共现"),
}

data class StarNode(
    val id: String,
    val title: String,
    val subtitle: String,
    val kind: StarKind,
    val normX: Float, // 0..1
    val normY: Float, // 0..1
    val radiusDp: Float,
    val isOrphan: Boolean = false,
    val keywords: Set<String> = emptySet(),
)

data class StarEdge(
    val fromId: String,
    val toId: String,
    val kind: StarEdgeKind,
    val reason: String,
    val manualLinkId: String? = null,
)

data class StarGraphModel(
    val nodes: List<StarNode>,
    val edges: List<StarEdge>,
)

/**
 * 拾念 SHINIAN · 多维真实知识星图构建引擎（纯函数，易于单测）
 *
 * 解决“零主题或未手动归类时星图一根连线都没有”的核心痛点，建立 4 层诚实且有据可查的连线：
 * 1. MANUAL：用户在星图内手动连接的任意两颗星体（持久化于 Room knowledge_links 表）；
 * 2. TOPIC_MEMBER：全量主题归属边（Topic ↔ Capture/Experience，支持多主题全部展示）；
 * 3. PRACTICE_CHAIN：同主题内经验与念头之间、或由同一实践主题相连的脉络边；
 * 4. SEMANTIC_KEYWORD：基于真实文本提取的关键词/标签共现（如共同提到“红黑树”“STM32”“拾念”等），每条边附带明确共现词依据。
 */
object KnowledgeStarGraphEngine {

    private val STOP_WORDS = setOf(
        "今天", "明天", "昨天", "现在", "目前", "还是", "觉得", "感觉", "可以", "需要",
        "应该", "如果", "因为", "所以", "但是", "然后", "或者", "已经", "没有", "一些",
        "一个", "这个", "那个", "这些", "那些", "自己", "我们", "你们", "他们", "就是",
        "非常", "比较", "一下", "一点", "方面", "问题", "方法", "东西", "内容", "时间",
        "进行", "完成", "开始", "记录", "使用", "通过", "关于", "对于", "以及", "其实",
        "不过", "可能", "还有", "这样", "那样", "这里", "那里", "什么", "怎么", "为什么",
        "the", "and", "for", "with", "that", "this", "from", "have", "are", "was", "not",
        "http", "https", "www", "com", "org", "net",
    )

    private val ASCII_TOKEN_REGEX = Regex("[a-zA-Z][a-zA-Z0-9_+#-]{1,20}")
    private val HASHTAG_REGEX = Regex("#([\\u4e00-\\u9fa5a-zA-Z0-9_]{2,16})")
    private val CJK_SEQ_REGEX = Regex("[\\u4e00-\\u9fa5]{2,}")

    /**
     * 从清洗后的文本中提取真实有意义的关键词（标签、英文/技术术语、中文实词）。
     */
    fun extractKeywords(rawText: String): Set<String> {
        val cleaned = cleanMarkdownPreview(rawText)
        if (cleaned.isBlank()) return emptySet()
        val result = linkedSetOf<String>()

        // 1. 显式 #标签
        HASHTAG_REGEX.findAll(rawText).forEach { m ->
            val tag = m.groupValues[1].lowercase()
            if (tag !in STOP_WORDS) result.add(tag)
        }

        // 2. 英文/技术缩写词（如 STM32、OLED、Kotlin、Compose、MBTI）
        ASCII_TOKEN_REGEX.findAll(cleaned).forEach { m ->
            val tok = m.value.lowercase()
            if (tok.length >= 2 && tok !in STOP_WORDS) result.add(tok)
        }

        // 3. 中文 2-3 字实词片段（避开停用词，用于发现真实中文概念共现如“红黑树”“复盘”“日程”）
        CJK_SEQ_REGEX.findAll(cleaned).forEach { m ->
            val seg = m.value
            if (seg.length in 2..4 && seg !in STOP_WORDS) {
                result.add(seg)
            } else if (seg.length > 4) {
                for (i in 0..(seg.length - 2)) {
                    val bi = seg.substring(i, i + 2)
                    if (bi !in STOP_WORDS) result.add(bi)
                }
                for (i in 0..(seg.length - 3)) {
                    val tri = seg.substring(i, i + 3)
                    if (tri !in STOP_WORDS) result.add(tri)
                }
            }
        }
        return result.take(24).toSet()
    }

    fun build(
        topics: List<TopicEntity>,
        thoughts: List<CaptureEntity>,
        experiences: List<CaptureEntity>,
        members: List<TopicMemberEntity>,
        attempts: List<AttemptEntity>,
        manualLinks: List<KnowledgeLinkEntity>,
        onlyOrphans: Boolean = false,
        showSemanticLinks: Boolean = true,
    ): StarGraphModel {
        val visibleTopics = if (onlyOrphans) emptyList() else topics.take(8)
        val allCaptures = (thoughts + experiences).distinctBy { it.id }.take(22)

        // 先构造全量有效边，判断哪些节点真正处于孤立状态
        val visibleTopicIds = visibleTopics.map { it.id }.toSet()
        val captureIds = allCaptures.map { it.id }.toSet()

        // 收集所有节点关键词
        val keywordsByNode = mutableMapOf<String, Set<String>>()
        visibleTopics.forEach { t ->
            keywordsByNode[t.id] = extractKeywords("${t.title} ${t.description.orEmpty()}")
        }
        allCaptures.forEach { c ->
            keywordsByNode[c.id] = extractKeywords(c.rawText)
        }

        val edgeMap = linkedMapOf<Pair<String, String>, StarEdge>()
        fun putEdge(a: String, b: String, kind: StarEdgeKind, reason: String, manualId: String? = null) {
            if (a == b) return
            val key = if (a < b) a to b else b to a
            val existing = edgeMap[key]
            // 优先级：MANUAL > TOPIC_MEMBER > PRACTICE_CHAIN > SEMANTIC_KEYWORD
            if (existing == null || kind.ordinal < existing.kind.ordinal) {
                edgeMap[key] = StarEdge(
                    fromId = key.first,
                    toId = key.second,
                    kind = kind,
                    reason = reason,
                    manualLinkId = manualId ?: existing?.manualLinkId,
                )
            }
        }

        // 1. 显式手动连线（最高优先级）
        manualLinks.forEach { link ->
            val srcValid = link.sourceId in visibleTopicIds || link.sourceId in captureIds
            val dstValid = link.targetId in visibleTopicIds || link.targetId in captureIds
            if (srcValid && dstValid) {
                putEdge(link.sourceId, link.targetId, StarEdgeKind.MANUAL, link.label.ifBlank { "手动连线" }, link.id)
            }
        }

        // 2. 全量主题归属连线（支持多主题）
        val topicNameById = visibleTopics.associate { it.id to it.title }
        if (!onlyOrphans) {
            members.forEach { m ->
                if (m.topicId in visibleTopicIds && m.captureId in captureIds) {
                    putEdge(
                        m.topicId,
                        m.captureId,
                        StarEdgeKind.TOPIC_MEMBER,
                        "归属主题「${topicNameById[m.topicId].orEmpty()}」",
                    )
                }
            }
        }

        // 3. 实践主题间接连线（某念头衍生出的实践归属某主题时，把念头与该主题连起来）
        if (!onlyOrphans) {
            attempts.forEach { att ->
                val capId = att.captureId
                val topId = att.topicId
                if (!capId.isNullOrBlank() && !topId.isNullOrBlank() && capId in captureIds && topId in visibleTopicIds) {
                    putEdge(
                        topId,
                        capId,
                        StarEdgeKind.PRACTICE_CHAIN,
                        "经由实践「${att.step.take(16)}」关联",
                    )
                }
            }
        }

        // 4. 真实关键词共现连线（让未建主题或不同念头之间也能自然长出真实知识脉络）
        if (showSemanticLinks) {
            val allCandidateIds = (visibleTopics.map { it.id } + allCaptures.map { it.id })
            // 统计词频，剔除超过 70% 节点都出现的泛词（仅在节点数 >= 5 时过滤）
            val docFreq = mutableMapOf<String, Int>()
            allCandidateIds.forEach { id ->
                keywordsByNode[id].orEmpty().forEach { kw ->
                    docFreq[kw] = (docFreq[kw] ?: 0) + 1
                }
            }
            val maxAllowedDf = if (allCandidateIds.size >= 5) (allCandidateIds.size * 0.72f).toInt().coerceAtLeast(3) else Int.MAX_VALUE

            // 为每个节点最多保留 2 条最强共现边，防止画布变成蜘蛛网
            val semanticDegree = mutableMapOf<String, Int>()
            val scoredPairs = mutableListOf<Triple<Pair<String, String>, Int, String>>()

            for (i in allCandidateIds.indices) {
                val idA = allCandidateIds[i]
                val kwA = keywordsByNode[idA].orEmpty()
                if (kwA.isEmpty()) continue
                for (j in (i + 1) until allCandidateIds.size) {
                    val idB = allCandidateIds[j]
                    val kwB = keywordsByNode[idB].orEmpty()
                    if (kwB.isEmpty()) continue
                    val common = kwA.intersect(kwB)
                        .filter { (docFreq[it] ?: 0) <= maxAllowedDf }
                        .sortedByDescending { it.length }
                    if (common.isNotEmpty()) {
                        val score = common.sumOf { it.length }
                        val bestWord = common.first()
                        scoredPairs.add(Triple(idA to idB, score, bestWord))
                    }
                }
            }

            scoredPairs.sortedByDescending { it.second }.forEach { (pair, _, word) ->
                val (a, b) = pair
                val degA = semanticDegree[a] ?: 0
                val degB = semanticDegree[b] ?: 0
                if (degA < 2 && degB < 2) {
                    putEdge(a, b, StarEdgeKind.SEMANTIC_KEYWORD, "共同关键词：$word")
                    semanticDegree[a] = degA + 1
                    semanticDegree[b] = degB + 1
                }
            }
        }

        val connectedIds = buildSet {
            edgeMap.values.forEach {
                add(it.fromId)
                add(it.toId)
            }
        }

        val finalCaptures = if (onlyOrphans) {
            allCaptures.filter { it.id !in connectedIds }
        } else {
            allCaptures
        }
        val finalNodeIds = visibleTopics.map { it.id }.toSet() + finalCaptures.map { it.id }.toSet()
        val finalEdges = edgeMap.values.filter { it.fromId in finalNodeIds && it.toId in finalNodeIds }

        // ---------- 确定性初始坐标 + 轻量化防重叠斥力松弛 ----------
        val posX = mutableMapOf<String, Float>()
        val posY = mutableMapOf<String, Float>()

        val topicCenters = mutableMapOf<String, Pair<Float, Float>>()
        visibleTopics.forEachIndexed { idx, topic ->
            val angle = (2.0 * PI * idx / visibleTopics.size.coerceAtLeast(1)) - PI / 2
            val ringR = if (visibleTopics.size == 1) 0f else 0.22f
            val cx = (0.5f + ringR * cos(angle).toFloat()).coerceIn(0.20f, 0.80f)
            val cy = (0.48f + ringR * sin(angle).toFloat()).coerceIn(0.22f, 0.76f)
            topicCenters[topic.id] = cx to cy
            posX[topic.id] = cx
            posY[topic.id] = cy
        }

        val firstTopicByCapture = mutableMapOf<String, String>()
        finalEdges.forEach { e ->
            if (e.fromId in topicCenters && e.toId !in firstTopicByCapture) {
                firstTopicByCapture[e.toId] = e.fromId
            } else if (e.toId in topicCenters && e.fromId !in firstTopicByCapture) {
                firstTopicByCapture[e.fromId] = e.toId
            }
        }

        val satellitesByTopic = finalCaptures.groupBy { firstTopicByCapture[it.id] }
        satellitesByTopic.forEach { (topicId, caps) ->
            if (topicId != null && topicId in topicCenters) {
                val (tcx, tcy) = topicCenters[topicId]!!
                caps.forEachIndexed { i, cap ->
                    val angle = (2.0 * PI * i / caps.size.coerceAtLeast(1)) + 0.45
                    val r = 0.16f + (i % 2) * 0.055f
                    posX[cap.id] = (tcx + r * cos(angle).toFloat()).coerceIn(0.11f, 0.89f)
                    posY[cap.id] = (tcy + r * sin(angle).toFloat()).coerceIn(0.14f, 0.84f)
                }
            } else {
                caps.forEachIndexed { i, cap ->
                    val angle = (2.0 * PI * i / caps.size.coerceAtLeast(1)) - PI / 3
                    val r = if (visibleTopics.isEmpty()) {
                        if (i % 2 == 0) 0.24f else 0.36f
                    } else {
                        0.38f
                    }
                    posX[cap.id] = (0.5f + r * cos(angle).toFloat()).coerceIn(0.11f, 0.89f)
                    posY[cap.id] = (0.48f + r * sin(angle).toFloat()).coerceIn(0.14f, 0.84f)
                }
            }
        }

        // 12 轮轻量松弛（连线微弱吸引 + 近邻节点防重叠斥力），保证画面舒展美观且完全确定性
        val orderedIds = visibleTopics.map { it.id } + finalCaptures.map { it.id }
        repeat(12) {
            for (i in orderedIds.indices) {
                for (j in (i + 1) until orderedIds.size) {
                    val a = orderedIds[i]
                    val b = orderedIds[j]
                    val dx = (posX[b] ?: 0.5f) - (posX[a] ?: 0.5f)
                    val dy = (posY[b] ?: 0.5f) - (posY[a] ?: 0.5f)
                    val dist = hypot(dx, dy).coerceAtLeast(0.01f)
                    val minGap = 0.155f
                    if (dist < minGap) {
                        val push = (minGap - dist) * 0.32f
                        val ux = dx / dist
                        val uy = dy / dist
                        posX[a] = ((posX[a] ?: 0.5f) - ux * push).coerceIn(0.10f, 0.90f)
                        posY[a] = ((posY[a] ?: 0.5f) - uy * push).coerceIn(0.14f, 0.84f)
                        posX[b] = ((posX[b] ?: 0.5f) + ux * push).coerceIn(0.10f, 0.90f)
                        posY[b] = ((posY[b] ?: 0.5f) + uy * push).coerceIn(0.14f, 0.84f)
                    }
                }
            }
            finalEdges.forEach { e ->
                val ax = posX[e.fromId] ?: return@forEach
                val ay = posY[e.fromId] ?: return@forEach
                val bx = posX[e.toId] ?: return@forEach
                val by = posY[e.toId] ?: return@forEach
                val dx = bx - ax
                val dy = by - ay
                val dist = hypot(dx, dy).coerceAtLeast(0.01f)
                val ideal = 0.24f
                if (dist > ideal) {
                    val pull = (dist - ideal) * 0.08f
                    val ux = dx / dist
                    val uy = dy / dist
                    posX[e.fromId] = (ax + ux * pull).coerceIn(0.10f, 0.90f)
                    posY[e.fromId] = (ay + uy * pull).coerceIn(0.14f, 0.84f)
                    posX[e.toId] = (bx - ux * pull).coerceIn(0.10f, 0.90f)
                    posY[e.toId] = (by - uy * pull).coerceIn(0.14f, 0.84f)
                }
            }
        }

        val nodes = buildList {
            visibleTopics.forEach { t ->
                add(
                    StarNode(
                        id = t.id,
                        title = t.title,
                        subtitle = cleanMarkdownPreview(t.description.orEmpty()).ifBlank { "主题星群 · 点选查看全部连线" },
                        kind = StarKind.TOPIC,
                        normX = posX[t.id] ?: 0.5f,
                        normY = posY[t.id] ?: 0.5f,
                        radiusDp = 12f,
                        isOrphan = t.id !in connectedIds,
                        keywords = keywordsByNode[t.id].orEmpty(),
                    )
                )
            }
            finalCaptures.forEach { c ->
                val cleanBody = cleanMarkdownPreview(c.rawText)
                add(
                    StarNode(
                        id = c.id,
                        title = cleanMarkdownFirstLine(c.rawText, maxChars = 22).ifBlank { "未命名念头" },
                        subtitle = cleanBody,
                        kind = if (c.kind == "experience") StarKind.EXPERIENCE else StarKind.THOUGHT,
                        normX = posX[c.id] ?: 0.5f,
                        normY = posY[c.id] ?: 0.5f,
                        radiusDp = if (c.kind == "experience") 9f else 7.5f,
                        isOrphan = c.id !in connectedIds,
                        keywords = keywordsByNode[c.id].orEmpty(),
                    )
                )
            }
        }

        return StarGraphModel(nodes = nodes, edges = finalEdges)
    }
}
