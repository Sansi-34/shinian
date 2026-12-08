// FRONTEND-002 · 拾念协同规划独立原型模拟数据与交互状态引擎
// 严格约束：仅用于独立交互原型演示，全部数据驻留前端内存，绝不写入服务端或冒充真实业务结果。

export type MockChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** 仅助手提问阶段可附带轻量快捷回复，帮评审快速体验多轮讨论 */
  quickReplies?: string[];
  createdAtLabel: string;
  isMock: true;
};

export type MockScheduleSlot = {
  date: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endTime: string; // HH:mm
};

export type MockPlanStep = {
  id: string;
  title: string;
  note: string;
  rhythmHint: string; // 轻节奏参考，例如「约 40 分钟」「周六整块」，绝非强制截止日期
  optional?: boolean;
  /** 草案阶段：用户是否勾选采纳 */
  accepted: boolean;
  /** 来源标记：AI 建议 / 用户已编辑 / 手动补充 */
  origin: 'ai' | 'edited' | 'manual';
  /** 最近一轮 AI 讨论刚修订过的高亮提示 */
  recentlyAdjusted?: boolean;
  /** 正式计划阶段：独立日程占位（默认 undefined） */
  schedule?: MockScheduleSlot | null;
  /** 正式计划阶段：用户亲手记录的真实实践观察（初始为空数组，绝不由 AI 代填） */
  practices: Array<{
    id: string;
    note: string;
    createdAtLabel: string;
  }>;
};

export type MockDraftStatus = 'discussing' | 'ready' | 'deferred' | 'rejected' | 'confirmed';

export type MockPlanDraft = {
  id: string;
  title: string;
  goal: string;
  analysis: string;
  uncertainty: string;
  status: MockDraftStatus;
  steps: MockPlanStep[];
  messages: MockChatMessage[];
  round: number;
  updatedAtLabel: string;
  isMock: true;
};

export type MockFormalPlanStatus = 'active' | 'paused' | 'abandoned';

export type MockFormalPlan = {
  id: string;
  title: string;
  goal: string;
  status: MockFormalPlanStatus;
  pauseNote?: string;
  abandonNote?: string;
  steps: MockPlanStep[];
  createdAtLabel: string;
  updatedAtLabel: string;
  isMock: true;
};

export const DEMO_PROMPTS = [
  {
    id: 'stm32',
    label: 'STM32 一个月入门（课程较满）',
    text: '我想在一个月内学习 STM32，但平时课程比较多。',
  },
  {
    id: 'podcast',
    label: '周末跑通第一期个人播客',
    text: '我想在接下来的几个周末录完并发布第一期 5 分钟个人播客，不想买复杂设备。',
  },
  {
    id: 'reading',
    label: '零压力重拾睡前纸质书阅读',
    text: '想用三周时间重新养成睡前看纸质书的习惯，但不想打卡焦虑。',
  },
] as const;

export function nowShortLabel(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `今天 ${hh}:${mm}`;
}

export function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/** 阶段 1 -> 阶段 2：AI 先与用户讨论目标、时间与限制，不直接强推计划 */
export function buildInitialClarification(goalText: string): MockChatMessage {
  const isStm32 = /stm32|单片机|嵌入式|hal|开发板/i.test(goalText);
  if (isStm32) {
    return {
      id: uid('msg'),
      role: 'assistant',
      createdAtLabel: nowShortLabel(),
      isMock: true,
      text:
        '一个月入门 STM32 且平时课多，关键不是“把手册背完”，而是选一条少踩坑、能在碎片时间推进的最小路径。\n\n' +
        '在帮你整理建议草案前，我想先确认三件小事：\n' +
        '1. 周中每天大概能抽出多少零碎时间？周末有没有一块 1.5–2 小时的整块时间？\n' +
        '2. 手头现在有现成的开发板（比如 STM32F103 / F4）吗，还是先看环境与资料？\n' +
        '3. 一个月后做到什么程度，你会觉得“这次没白学”？',
      quickReplies: [
        '周中每天 25 分钟看基础，周六下午有 2 小时动手；手头有 STM32F103 最小系统板；能用 HAL 库点亮 OLED 并读一个传感器就满意。',
        '周中基本没整块时间，主要靠周末各 2 小时；还没买板子；希望先搭好开发环境跑通点灯和串口打印。',
      ],
    };
  }

  return {
    id: uid('msg'),
    role: 'assistant',
    createdAtLabel: nowShortLabel(),
    isMock: true,
    text:
      `听起来是一个很具体的想法：「${goalText.slice(0, 48)}${goalText.length > 48 ? '…' : ''}」。\n\n` +
      '为了不把计划写得太满、让你后面有负担，我想先了解一下：\n' +
      '1. 这段时间你每周大概能轻松留出多少时间？\n' +
      '2. 有没有什么明确不想折腾的部分，或者希望先跑通的最小结果？',
    quickReplies: [
      '平时比较忙，只在周末抽出 2 小时左右，想先跑通一个最小可用版本，不追求完美。',
      '每天有 20 分钟碎片时间，希望步骤尽量轻量，随时可以暂停也不会有负担。',
    ],
  };
}

/** 阶段 2 -> 阶段 3：结合讨论上下文生成结构化规划草案 */
export function buildStructuredDraft(goalText: string, userReply: string): {
  replyMessage: MockChatMessage;
  title: string;
  goal: string;
  analysis: string;
  uncertainty: string;
  steps: MockPlanStep[];
} {
  const isStm32 = /stm32|单片机|嵌入式|hal|开发板/i.test(goalText + ' ' + userReply);
  if (isStm32) {
    const wantsOled = /oled|传感器/i.test(userReply);
    const steps: MockPlanStep[] = [
      {
        id: 'stm32_env',
        title: '用 STM32CubeMX + CubeIDE（或 Keil）搭通最小编译与烧录环境',
        note: '先不深挖寄存器细节，只要能成功编译并把测试固件下载进板子即可。',
        rhythmHint: '周末整块 · 约 60 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: 'stm32_gpio',
        title: '配置 GPIO 点亮板载 LED，并尝试改写闪烁频率',
        note: '借助 CubeMX 图形化生成初始化代码，顺手弄清时钟树和 HAL_Delay 的基本位置。',
        rhythmHint: '周中碎片 · 约 30 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: 'stm32_uart',
        title: '跑通串口（UART）收发，把板子状态打印到电脑终端',
        note: '串口是最实用的“调试眼睛”，后面接传感器排错全靠它。',
        rhythmHint: '周中碎片 · 约 35 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: 'stm32_timer',
        title: '用定时器中断或 PWM 控制呼吸灯，理解非阻塞执行',
        note: '对比上一轮的死等延时，体会单片机并行处理多任务的思路。',
        rhythmHint: '周末整块 · 约 45 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: 'stm32_sensor',
        title: wantsOled
          ? '用 I2C 驱动 OLED 显示屏，并把温湿度/按键数据实时显示出来'
          : '接入一个 I2C 常见模块（温湿度或 OLED），完成一次端到端读取',
        note: '复现一个完整的小闭环，记录接线与上拉电阻等容易踩坑的细节。',
        rhythmHint: '周末整块 · 约 90 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: 'stm32_reg',
        title: '对照参考手册手写一遍寄存器点灯，理解 HAL 底层封装（可选）',
        note: '如果本月课程偏紧，这一步完全可以取消勾选，留待以后有空再补。',
        rhythmHint: '可选延展 · 约 50 分钟',
        optional: true,
        accepted: false, // 刻意展示部分步骤默认/可灵活取消勾选的轻盈感
        origin: 'ai',
        practices: [],
      },
    ];

    return {
      replyMessage: {
        id: uid('msg'),
        role: 'assistant',
        createdAtLabel: nowShortLabel(),
        isMock: true,
        text:
          '收到你的时间节奏和目标了。我按「周中看轻概念、周末动手实操、跳过早期寄存器门槛」的思路，在下方整理了一份 6 步规划草案（第 6 步寄存器对照我先标成了可选且未勾选）。\n\n' +
          '你可以直接在下方改写任何一步、勾选真正想留下的步骤；如果觉得哪里还太重，也可以继续发消息让我一起调。',
      },
      title: '一个月 STM32 轻量实践路径',
      goal: '兼顾平时课程，通过 CubeMX + HAL 库跑通环境、GPIO、串口、定时器与一个传感器/OLED 最小闭环。',
      analysis:
        '考虑到工作日课表较满，把“装环境、接外设”集中在周末整块时间，把“改代码、看串口日志”拆成 30 分钟左右的轻动作，减少上下文切换成本。',
      uncertainty:
        '驱动下载（ST-Link / CH340）与不同板子引脚定义偶发踩坑，第一次环境搭建可能比预计多花 20–30 分钟。',
      steps,
    };
  }

  return {
    replyMessage: {
      id: uid('msg'),
      role: 'assistant',
      createdAtLabel: nowShortLabel(),
      isMock: true,
      text:
        '明白了。我结合你刚才提到的节奏，在下方整理了一份轻量、可随时调整的 4 步建议草案（尚未生效）。\n\n' +
        '你可以直接点击修改文字、删掉不想做的步骤，或者只勾选其中几步再确认。',
    },
    title: goalText.trim().slice(0, 24) + (goalText.trim().length > 24 ? '…' : ''),
    goal: `${goalText.trim()}（按你偏好的轻松节奏先跑通最小闭环，不设焦虑式截止日期。）`,
    analysis: '把第一步压小到 20–30 分钟即可启动，先获得一次真实反馈，再决定是否加量。',
    uncertainty: '具体耗时取决于你当周的实际精力，执行中随时可以暂停或删减步骤。',
    steps: [
      {
        id: uid('step'),
        title: '明确最小完成标准，写下 3 句边界说明',
        note: '先决定这次“只做什么、暂不做什么”，避免范围越滚越大。',
        rhythmHint: '约 20 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: uid('step'),
        title: '准备最小所需材料或环境，不做过度筹备',
        note: '只准备能支撑第一次动手的最少工具。',
        rhythmHint: '约 30 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: uid('step'),
        title: '完成第一次 30 分钟最小实操并记下真实感受',
        note: '不追求成品完美，重点观察卡点在哪里。',
        rhythmHint: '约 35 分钟',
        accepted: true,
        origin: 'ai',
        practices: [],
      },
      {
        id: uid('step'),
        title: '根据第一次实操结果做一次小迭代（可选）',
        note: '如果觉得第一步已经足够，这一步可以不勾选。',
        rhythmHint: '可选 · 约 40 分钟',
        optional: true,
        accepted: false,
        origin: 'ai',
        practices: [],
      },
    ],
  };
}

/** 阶段 2（多轮微调）：用户对已有草案继续提意见，AI 增量修订并保留用户已手改的步骤 */
export function reviseDraftWithDiscussion(
  draft: MockPlanDraft,
  instruction: string
): {
  replyMessage: MockChatMessage;
  steps: MockPlanStep[];
  analysis: string;
} {
  const simplify = /精简|少一点|太满|压缩|周末|轻松|去掉/i.test(instruction);
  const addProject = /项目|综合|实战|蓝牙|小车|温湿度/i.test(instruction);

  const nextSteps = draft.steps.map((s) => ({ ...s, recentlyAdjusted: false }));

  if (simplify) {
    // 保留所有用户手改/手动添加的步骤，仅把未手改的最后一条 AI 步骤取消勾选并标出调整
    let uncheckedTitle = '';
    for (let i = nextSteps.length - 1; i >= 0; i -= 1) {
      const s = nextSteps[i];
      if (s.origin === 'ai' && s.accepted) {
        s.accepted = false;
        s.optional = true;
        s.recentlyAdjusted = true;
        uncheckedTitle = s.title;
        break;
      }
    }
    return {
      replyMessage: {
        id: uid('msg'),
        role: 'assistant',
        createdAtLabel: nowShortLabel(),
        isMock: true,
        text: uncheckedTitle
          ? `好的，我帮你把节奏放轻了：保留了你已经手动修改过的内容，并把「${uncheckedTitle}」先取消勾选、标为可选，减少平日压力。你随时可以再勾回来。`
          : '好的，我保留了你手动调整的所有步骤；目前剩余步骤都已比较精简，如果还想继续减负，可以直接取消勾选不急的步骤。',
      },
      steps: nextSteps,
      analysis: draft.analysis + '（本轮已按课程节奏进一步减负。）',
    };
  }

  if (addProject) {
    const newStep: MockPlanStep = {
      id: uid('step'),
      title: '把前面模块串成一个微型综合作品（例如桌面温湿度小屏幕）',
      note: '按你刚提到的实战想法补充，不需要复杂外壳，面包板稳定运行半小时即可。',
      rhythmHint: '最后一周末 · 约 90 分钟',
      accepted: true,
      origin: 'ai',
      recentlyAdjusted: true,
      practices: [],
    };
    return {
      replyMessage: {
        id: uid('msg'),
        role: 'assistant',
        createdAtLabel: nowShortLabel(),
        isMock: true,
        text: '很棒的想法！我在草案末尾补充了一步微型综合实战（已标出「本轮调整」），你此前手动编辑的步骤都完整保留。',
      },
      steps: [...nextSteps, newStep],
      analysis: draft.analysis,
    };
  }

  // 通用微调：温柔细化第一条未手改的 AI 步骤说明
  const target = nextSteps.find((s) => s.origin === 'ai' && s.accepted);
  if (target) {
    target.note = `${target.note}（按你的反馈补充：${instruction.trim().slice(0, 60)}）`;
    target.recentlyAdjusted = true;
  }
  return {
    replyMessage: {
      id: uid('msg'),
      role: 'assistant',
      createdAtLabel: nowShortLabel(),
      isMock: true,
      text: `已按你的说明「${instruction.trim().slice(0, 40)}」微调了草案中的相关说明，并完整保留了你手动编辑过的内容。确认没问题就可以勾选步骤并生成正式计划。`,
    },
    steps: nextSteps,
    analysis: draft.analysis,
  };
}
