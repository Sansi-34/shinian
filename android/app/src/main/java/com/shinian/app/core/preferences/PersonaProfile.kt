package com.shinian.app.core.preferences

import androidx.compose.ui.graphics.Color

/**
 * 拾念 SHINIAN · 个性画像与习惯 DIY 模型
 * - MBTI 是快速冷启动模板，绝非刻板限制；每一项偏好均可由用户自由 DIY 覆盖。
 */

enum class AccentColorPreset(
    val key: String,
    val label: String,
    val shortLabel: String,
    val lightAccent: Color,
    val lightAccentSoft: Color,
    val lightOnAccent: Color,
    val darkAccent: Color,
    val darkAccentSoft: Color,
    val darkOnAccent: Color,
) {
    SHINIAN_BLUE(
        key = "blue",
        label = "拾念蓝",
        shortLabel = "拾念蓝",
        lightAccent = Color(0xFF007AFF),
        lightAccentSoft = Color(0x16007AFF),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFF3898FF),
        darkAccentSoft = Color(0x263898FF),
        darkOnAccent = Color(0xFFFFFFFF),
    ),
    FOREST_SAGE(
        key = "sage",
        label = "森系鼠尾草",
        shortLabel = "鼠尾草",
        lightAccent = Color(0xFF2D7A56),
        lightAccentSoft = Color(0x182D7A56),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFF4CC988),
        darkAccentSoft = Color(0x244CC988),
        darkOnAccent = Color(0xFF052013),
    ),
    WARM_AMBER(
        key = "amber",
        label = "暖阳琥珀",
        shortLabel = "琥珀金",
        lightAccent = Color(0xFFB86E1E),
        lightAccentSoft = Color(0x18B86E1E),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFFE5A44D),
        darkAccentSoft = Color(0x26E5A44D),
        darkOnAccent = Color(0xFF1F1200),
    ),
    MIST_LAVENDER(
        key = "lavender",
        label = "暮霭紫罗兰",
        shortLabel = "紫罗兰",
        lightAccent = Color(0xFF6352C7),
        lightAccentSoft = Color(0x186352C7),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFFA78BFA),
        darkAccentSoft = Color(0x26A78BFA),
        darkOnAccent = Color(0xFF130B2E),
    ),
    DUSK_ROSE(
        key = "rose",
        label = "绯雾玫瑰",
        shortLabel = "绯玫瑰",
        lightAccent = Color(0xFFB84D65),
        lightAccentSoft = Color(0x18B84D65),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFFE68398),
        darkAccentSoft = Color(0x26E68398),
        darkOnAccent = Color(0xFF260910),
    ),
    MONOCHROME_INK(
        key = "mono",
        label = "极简墨白",
        shortLabel = "墨黑白",
        lightAccent = Color(0xFF1C1C1C),
        lightAccentSoft = Color(0x141C1C1C),
        lightOnAccent = Color(0xFFFFFFFF),
        darkAccent = Color(0xFFEDEDED),
        darkAccentSoft = Color(0x24FFFFFF),
        darkOnAccent = Color(0xFF0A0A0A),
    );

    companion object {
        fun fromKey(raw: String?): AccentColorPreset =
            entries.firstOrNull { it.key == raw } ?: SHINIAN_BLUE
    }
}

enum class LiquidGlassStyle(
    val key: String,
    val label: String,
    val shortDesc: String,
) {
    CLEAR("clear", "清透水晶", "高通透透镜折射 · 苹果 iOS 26 原生质感"),
    FROSTED("frosted", "克制磨砂", "柔和磨砂折射 · 对比度更高更护眼"),
    PURE("pure", "经典纯净", "关闭实时折射着色器 · 轻盈省电");

    companion object {
        fun fromKey(raw: String?): LiquidGlassStyle =
            entries.firstOrNull { it.key == raw } ?: CLEAR
    }
}

enum class Chronotype(
    val key: String,
    val label: String,
    val subtitle: String,
    val preferredStartHour: Int,
    val preferredEndHour: Int,
) {
    EARLY_BIRD("early", "晨型人", "黄金时段 07:00 – 12:00", 7, 21),
    BALANCED("balanced", "均衡作息", "黄金时段 09:00 – 18:00", 9, 22),
    NIGHT_OWL("night", "夜猫子", "黄金时段 19:00 – 01:00", 14, 23),
    FLEXIBLE("flexible", "随性流动", "不设固定时段约束", 10, 22);

    companion object {
        fun fromKey(raw: String?): Chronotype =
            entries.firstOrNull { it.key == raw } ?: BALANCED
    }
}

enum class CompanionTone(
    val key: String,
    val label: String,
    val shortDesc: String,
    val systemDirective: String,
    val quickPrompts: List<String>,
) {
    ANALYTICAL(
        key = "analytical",
        label = "理性拆解派",
        shortDesc = "直击本质、结构清晰、主动指出逻辑盲点",
        systemDirective = "请采用理性、客观、结构化的分析风格：先给核心结论或底层逻辑，再列出 2-3 个高杠杆可执行步骤，必要时温和指出假设中的盲点，减少空泛寒暄。",
        quickPrompts = listOf(
            "帮我把当前最棘手的问题拆成第一性原理与 3 个验证步骤",
            "审视我最近的念头与日程，找出最值得聚焦的一件事",
            "用结构化框架总结我近期记录里的思考主线",
        ),
    ),
    EMPATHETIC(
        key = "empathetic",
        label = "温柔共鸣派",
        shortDesc = "先接住情绪、温和陪伴、减少推进焦虑",
        systemDirective = "请采用温暖、真诚、无压迫感的共鸣风格：先看见用户的感受与已经做到的部分，再用轻盈没有负担的小步骤陪伴用户前进，绝不居高临下或制造焦虑。",
        quickPrompts = listOf(
            "有点不知道从哪开始，陪我慢慢理清今天的头绪吧",
            "结合我最近的念头，帮我写一段温柔的阶段回顾",
            "帮我选一件此刻最轻松、5 分钟就能开动的小事",
        ),
    ),
    EXECUTOR(
        key = "executor",
        label = "干练执行派",
        shortDesc = "清单导向、明确时间块、聚焦最小下一步",
        systemDirective = "请采用高效、务实、行动导向的风格：优先把想法转化为清晰的任务清单、预估耗时与优先级（P0/P1），聚焦可落地的最小下一步，回复简洁有力。",
        quickPrompts = listOf(
            "结合我今天的日程空档，帮我排出清晰的行动优先级清单",
            "把我的零散念头整理成今天就能勾选完成的 3 个任务",
            "复盘我最近已完成的实践，给出下一阶段的行动计划",
        ),
    ),
    SPARK(
        key = "spark",
        label = "灵感激发派",
        shortDesc = "发散联想、跨界视角、鼓励动手做小实验",
        systemDirective = "请采用富有好奇心与创造力的风格：善于跨领域类比、提供意想不到的切入视角，鼓励用户把想法变成低成本的有趣小实验并观察结果。",
        quickPrompts = listOf(
            "从我最近的念头里找两个看似无关的点，碰撞一个新想法",
            "帮我设计一个 30 分钟就能跑通的趣味动手小实验",
            "给我一个反常识的视角，重新看待我最近卡住的问题",
        ),
    );

    companion object {
        fun fromKey(raw: String?): CompanionTone =
            entries.firstOrNull { it.key == raw } ?: ANALYTICAL
    }
}

enum class ReplyVerbosity(val key: String, val label: String, val directive: String) {
    CONCISE("concise", "极简精炼", "回答控制在 150 字以内，多用短句与要点，绝不啰嗦。"),
    BALANCED("balanced", "适中清晰", "回答长短适中，条理分明，重点加粗或分段。"),
    DEEP("deep", "深度展开", "可以充分展开背景推理、方法论细节与延伸思考。");

    companion object {
        fun fromKey(raw: String?): ReplyVerbosity =
            entries.firstOrNull { it.key == raw } ?: BALANCED
    }
}

enum class TodayModuleKey(val key: String, val label: String, val desc: String) {
    HERO_NOW("hero_now", "此刻与下一项日程", "顶部专注焦点与当前进行中的日程"),
    RECENT_THOUGHTS("recent_thoughts", "最近念头手账", "无框手账卡片，快速回看与行内速记"),
    PAIR_METRICS("pair_metrics", "推进统计与早晚复盘", "等高双列卡：7 日迷你柱状图 & 早报复盘"),
    FOCUS_ACTIONS("focus_actions", "今日重点行动", "极简圆环待办清单与状态推进");

    companion object {
        val DEFAULT_ORDER = listOf(HERO_NOW, RECENT_THOUGHTS, PAIR_METRICS, FOCUS_ACTIONS)

        fun decodeOrder(raw: String?): List<TodayModuleKey> {
            if (raw.isNullOrBlank()) return DEFAULT_ORDER
            val parsed = raw.split(",").mapNotNull { token -> entries.firstOrNull { it.key == token.trim() } }.distinct()
            val missing = DEFAULT_ORDER.filterNot { it in parsed }
            return parsed + missing
        }

        fun encodeOrder(order: List<TodayModuleKey>): String =
            order.distinct().joinToString(",") { it.key }

        fun decodeHidden(raw: String?): Set<TodayModuleKey> {
            if (raw.isNullOrBlank()) return emptySet()
            return raw.split(",").mapNotNull { token -> entries.firstOrNull { it.key == token.trim() } }.toSet()
        }

        fun encodeHidden(hidden: Set<TodayModuleKey>): String =
            hidden.joinToString(",") { it.key }
    }
}

enum class MbtiGroup(val label: String) {
    NT("分析家 · NT"),
    NF("理想家 · NF"),
    SJ("守护者 · SJ"),
    SP("探险家 · SP"),
}

data class MbtiPresetRecommendation(
    val tone: CompanionTone,
    val verbosity: ReplyVerbosity,
    val chronotype: Chronotype,
    val focusMinutes: Int,
    val accent: AccentColorPreset,
    val moduleOrder: List<TodayModuleKey>,
    val defaultCaptureKey: String, // thought | task | schedule | practice
    val defaultExploreKey: String, // flow | constellation | journal | experience
    val greetingMotto: String,
)

enum class MbtiType(
    val code: String,
    val title: String,
    val group: MbtiGroup,
    val traitHint: String,
    val recommendation: MbtiPresetRecommendation,
) {
    INTJ(
        "INTJ", "建筑师", MbtiGroup.NT, "系统思考 · 长期主义 · 追求高杠杆",
        MbtiPresetRecommendation(
            tone = CompanionTone.ANALYTICAL, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.NIGHT_OWL,
            focusMinutes = 90, accent = AccentColorPreset.MIST_LAVENDER,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.RECENT_THOUGHTS),
            defaultCaptureKey = "thought", defaultExploreKey = "constellation",
            greetingMotto = "保持系统视野，推进最关键的一步",
        ),
    ),
    INTP(
        "INTP", "逻辑学家", MbtiGroup.NT, "追问原理 · 灵感密集 · 爱构建知识网",
        MbtiPresetRecommendation(
            tone = CompanionTone.ANALYTICAL, verbosity = ReplyVerbosity.DEEP, chronotype = Chronotype.NIGHT_OWL,
            focusMinutes = 60, accent = AccentColorPreset.SHINIAN_BLUE,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.HERO_NOW, TodayModuleKey.PAIR_METRICS, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "constellation",
            greetingMotto = "把脑海里的好奇心连成星图",
        ),
    ),
    ENTJ(
        "ENTJ", "指挥官", MbtiGroup.NT, "目标驱动 · 节奏紧凑 · 高效闭环",
        MbtiPresetRecommendation(
            tone = CompanionTone.EXECUTOR, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.EARLY_BIRD,
            focusMinutes = 60, accent = AccentColorPreset.MONOCHROME_INK,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.RECENT_THOUGHTS),
            defaultCaptureKey = "task", defaultExploreKey = "flow",
            greetingMotto = "聚焦核心目标，用结果验证判断",
        ),
    ),
    ENTP(
        "ENTP", "辩论家", MbtiGroup.NT, "头脑风暴 · 跨界联想 · 乐于实验",
        MbtiPresetRecommendation(
            tone = CompanionTone.SPARK, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.FLEXIBLE,
            focusMinutes = 45, accent = AccentColorPreset.SHINIAN_BLUE,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS),
            defaultCaptureKey = "thought", defaultExploreKey = "constellation",
            greetingMotto = "先记下奇思妙想，再挑一个做实验",
        ),
    ),
    INFJ(
        "INFJ", "提倡者", MbtiGroup.NF, "深度洞察 · 内在秩序 · 热爱复盘日记",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.DEEP, chronotype = Chronotype.BALANCED,
            focusMinutes = 60, accent = AccentColorPreset.FOREST_SAGE,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "journal",
            greetingMotto = "安静聆听内心，让成长有迹可循",
        ),
    ),
    INFP(
        "INFP", "调停者", MbtiGroup.NF, "细腻敏感 · 珍视微光 · 拒绝压迫感",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.NIGHT_OWL,
            focusMinutes = 25, accent = AccentColorPreset.DUSK_ROSE,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.HERO_NOW, TodayModuleKey.PAIR_METRICS, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "journal",
            greetingMotto = "慢慢来没关系，每一朵念头都算数",
        ),
    ),
    ENFJ(
        "ENFJ", "主人公", MbtiGroup.NF, "温暖笃定 · 愿景清晰 · 双向成长",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.EARLY_BIRD,
            focusMinutes = 45, accent = AccentColorPreset.WARM_AMBER,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.PAIR_METRICS, TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "journal",
            greetingMotto = "带着热忱与清晰感迎接今天",
        ),
    ),
    ENFP(
        "ENFP", "竞选者", MbtiGroup.NF, "灵感爆发 · 轻盈开启 · 怕枯燥长清单",
        MbtiPresetRecommendation(
            tone = CompanionTone.SPARK, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.FLEXIBLE,
            focusMinutes = 25, accent = AccentColorPreset.WARM_AMBER,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "constellation",
            greetingMotto = "今天也有新的灵感正在冒芽",
        ),
    ),
    ISTJ(
        "ISTJ", "物流师", MbtiGroup.SJ, "踏实可靠 · 节奏精准 · 偏爱清单与时间轴",
        MbtiPresetRecommendation(
            tone = CompanionTone.EXECUTOR, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.EARLY_BIRD,
            focusMinutes = 60, accent = AccentColorPreset.SHINIAN_BLUE,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.RECENT_THOUGHTS),
            defaultCaptureKey = "schedule", defaultExploreKey = "experience",
            greetingMotto = "按部就班，把今天每件事落到实处",
        ),
    ),
    ISFJ(
        "ISFJ", "守卫者", MbtiGroup.SJ, "细水长流 · 温和自律 · 珍视真实记录",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.EARLY_BIRD,
            focusMinutes = 45, accent = AccentColorPreset.FOREST_SAGE,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS),
            defaultCaptureKey = "task", defaultExploreKey = "journal",
            greetingMotto = "稳稳照顾好今天的小目标",
        ),
    ),
    ESTJ(
        "ESTJ", "总经理", MbtiGroup.SJ, "执行干脆 · 讲究效率 · 清晰日程边界",
        MbtiPresetRecommendation(
            tone = CompanionTone.EXECUTOR, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.EARLY_BIRD,
            focusMinutes = 60, accent = AccentColorPreset.MONOCHROME_INK,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.RECENT_THOUGHTS),
            defaultCaptureKey = "task", defaultExploreKey = "flow",
            greetingMotto = "清单已就位，立刻开启高效推进",
        ),
    ),
    ESFJ(
        "ESFJ", "执政官", MbtiGroup.SJ, "热忱有序 · 习惯打卡 · 享受正向反馈",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.BALANCED, chronotype = Chronotype.BALANCED,
            focusMinutes = 45, accent = AccentColorPreset.WARM_AMBER,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.PAIR_METRICS, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.RECENT_THOUGHTS),
            defaultCaptureKey = "task", defaultExploreKey = "journal",
            greetingMotto = "今天也在认真生活、温暖前行",
        ),
    ),
    ISTP(
        "ISTP", "鉴赏家", MbtiGroup.SP, "动手实干 · 极简克制 · 偏爱沉淀实操经验",
        MbtiPresetRecommendation(
            tone = CompanionTone.ANALYTICAL, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.FLEXIBLE,
            focusMinutes = 45, accent = AccentColorPreset.MONOCHROME_INK,
            moduleOrder = listOf(TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.PAIR_METRICS),
            defaultCaptureKey = "practice", defaultExploreKey = "experience",
            greetingMotto = "少说多试，把实践经验留下来",
        ),
    ),
    ISFP(
        "ISFP", "探险家", MbtiGroup.SP, "感受当下 · 审美敏锐 · 自由舒展的节奏",
        MbtiPresetRecommendation(
            tone = CompanionTone.EMPATHETIC, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.FLEXIBLE,
            focusMinutes = 25, accent = AccentColorPreset.FOREST_SAGE,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.HERO_NOW, TodayModuleKey.PAIR_METRICS, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "journal",
            greetingMotto = "留住当下的光与灵感，按自己节奏来",
        ),
    ),
    ESTP(
        "ESTP", "企业家", MbtiGroup.SP, "即刻行动 · 短冲高效 · 现场复盘",
        MbtiPresetRecommendation(
            tone = CompanionTone.SPARK, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.BALANCED,
            focusMinutes = 25, accent = AccentColorPreset.WARM_AMBER,
            moduleOrder = listOf(TodayModuleKey.FOCUS_ACTIONS, TodayModuleKey.HERO_NOW, TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.PAIR_METRICS),
            defaultCaptureKey = "practice", defaultExploreKey = "experience",
            greetingMotto = "先跑起来，在行动中调整方向",
        ),
    ),
    ESFP(
        "ESFP", "表演者", MbtiGroup.SP, "活在当下 · 轻盈记录 · 享受即时正向反馈",
        MbtiPresetRecommendation(
            tone = CompanionTone.SPARK, verbosity = ReplyVerbosity.CONCISE, chronotype = Chronotype.FLEXIBLE,
            focusMinutes = 25, accent = AccentColorPreset.DUSK_ROSE,
            moduleOrder = listOf(TodayModuleKey.RECENT_THOUGHTS, TodayModuleKey.PAIR_METRICS, TodayModuleKey.HERO_NOW, TodayModuleKey.FOCUS_ACTIONS),
            defaultCaptureKey = "thought", defaultExploreKey = "journal",
            greetingMotto = "捕捉今天的精彩瞬间与小小收获",
        ),
    );

    companion object {
        fun fromCode(raw: String?): MbtiType? =
            entries.firstOrNull { it.code.equals(raw?.trim(), ignoreCase = true) }
    }
}

/**
 * 完整的用户个性化 DIY 画像（全部保存在本机 DataStore，可随时自由定制覆盖）。
 */
data class PersonaProfile(
    val nickname: String = "",
    val mbtiCode: String = "", // "" 表示不设 MBTI 标签，完全自由定义
    val customMotto: String = "",
    val personalBio: String = "", // 注入 AI 伙伴的个人背景与偏好说明
    val chronotype: Chronotype = Chronotype.BALANCED,
    val focusDurationMinutes: Int = 60, // 25 | 45 | 60 | 90
    val companionTone: CompanionTone = CompanionTone.ANALYTICAL,
    val replyVerbosity: ReplyVerbosity = ReplyVerbosity.BALANCED,
    val customAiRule: String = "", // 用户手写的专属 AI 交互要求
    val accentPreset: AccentColorPreset = AccentColorPreset.SHINIAN_BLUE,
    val liquidGlassStyle: LiquidGlassStyle = LiquidGlassStyle.CLEAR,
    val todayModulesOrder: List<TodayModuleKey> = TodayModuleKey.DEFAULT_ORDER,
    val hiddenTodayModules: Set<TodayModuleKey> = emptySet(),
    val defaultCaptureKey: String = "thought", // thought | task | schedule | practice | link
    val defaultExploreKey: String = "flow", // flow | constellation | journal | experience
) {
    val mbti: MbtiType?
        get() = MbtiType.fromCode(mbtiCode)

    val displayMotto: String
        get() = customMotto.trim().ifBlank {
            mbti?.recommendation?.greetingMotto ?: "今天也在慢慢向前"
        }

    fun visibleTodayModules(): List<TodayModuleKey> =
        todayModulesOrder.filterNot { it in hiddenTodayModules }

    /**
     * 结合用户作息节律生成更贴合习惯的问候语（例如夜猫子深夜不被说教，晨型人清晨更有精神）。
     */
    fun personalizedGreeting(hour: Int): String = when (chronotype) {
        Chronotype.NIGHT_OWL -> when {
            hour < 4 -> "深夜灵感时间"
            hour < 11 -> "早安，慢慢醒来"
            hour < 18 -> "午后节奏"
            else -> "黄金专注夜晚"
        }
        Chronotype.EARLY_BIRD -> when {
            hour < 6 -> "清晨序幕"
            hour < 11 -> "早安，黄金晨光"
            hour < 18 -> "午后推进"
            else -> "晚安，准备收尾"
        }
        else -> when {
            hour < 6 -> "夜深了"
            hour < 12 -> "早安"
            hour < 18 -> "午安"
            else -> "晚上好"
        }
    }

    /**
     * 汇总为结构化的个人画像提示词，真实注入 AI 成长伙伴，让 AI 真正懂你。
     */
    fun buildAiSystemDirective(): String = buildString {
        if (nickname.isNotBlank()) {
            appendLine("- 请称呼用户为「${nickname.trim()}」。")
        }
        mbti?.let { m ->
            appendLine("- 用户的 MBTI 人格参考为 ${m.code}（${m.title}，特点：${m.traitHint}），请顺应其思维习惯，但切忌僵硬贴标签。")
        }
        appendLine("- 用户作息节律：${chronotype.label}（${chronotype.subtitle}），习惯的单次专注块时长为 ${focusDurationMinutes} 分钟。")
        appendLine("- 沟通风格要求：${companionTone.systemDirective}")
        appendLine("- 回复详略要求：${replyVerbosity.directive}")
        if (personalBio.isNotBlank()) {
            appendLine("- 用户自我设定与当前阶段：${personalBio.trim()}")
        }
        if (customAiRule.isNotBlank()) {
            appendLine("- 用户专属自定义约定（优先遵守）：${customAiRule.trim()}")
        }
    }.trim()

    companion object {
        fun applyMbtiPreset(current: PersonaProfile, mbti: MbtiType): PersonaProfile {
            val rec = mbti.recommendation
            return current.copy(
                mbtiCode = mbti.code,
                chronotype = rec.chronotype,
                focusDurationMinutes = rec.focusMinutes,
                companionTone = rec.tone,
                replyVerbosity = rec.verbosity,
                accentPreset = rec.accent,
                todayModulesOrder = rec.moduleOrder,
                hiddenTodayModules = emptySet(),
                defaultCaptureKey = rec.defaultCaptureKey,
                defaultExploreKey = rec.defaultExploreKey,
            )
        }
    }
}
