function replace(source, from, to) {
  const first = source.indexOf(from);
  if (first === -1 || source.indexOf(from, first + from.length) !== -1) {
    throw new Error(`Competition overlay expected one match: ${from.slice(0, 110)}`);
  }
  return source.slice(0, first) + to + source.slice(first + from.length);
}

function between(source, start, end, replacement) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  if (first === -1 || last === -1) throw new Error(`Competition overlay markers not found: ${start} / ${end}`);
  return source.slice(0, first) + replacement + source.slice(last);
}

function home(code) {
  const modes = "['companion', 'practice', 'capture', 'ask']";
  code = code.replaceAll("['companion', 'assist', 'discuss', 'explore', 'plan', 'practice', 'capture', 'ask']", modes);
  code = replace(code, "const [useMemoryForTurn, setUseMemoryForTurn] = useState(true);", "const [useMemoryForTurn, setUseMemoryForTurn] = useState(false);");
  code = replace(code, "        if (!aiRes.configured || !aiRes.config?.enabled) {\n          setMode('capture');\n        }", '');
  code = between(code, '  async function runCompanionCall(', '  async function resolveCompanionAmbiguity(', `  async function runCompanionCall(
    turnId: string, promptText: string, intent: CompanionIntent | null,
    topicId: string | null, topicTitle: string | null, _skipAmbiguity = false
  ) {
    try {
      const demo = demoReply(promptText, topicId, effectiveUseMemory, intent);
      setTurns((prev) => prev.map((turn) => turn.id === turnId && turn.kind === 'companion' ? {
        ...turn, loading: false, status: 'answered', answer: demo.answer, resolvedIntent: demo.intent,
        topicId, topicTitle: demo.topicTitle ?? topicTitle, citations: demo.sources, modelId: '本地规则演示', error: null,
      } : turn));
    } catch {
      setTurns((prev) => prev.map((turn) => turn.id === turnId && turn.kind === 'companion' ? {
        ...turn, loading: false, modelId: '本地规则演示', error: '暂时无法读取本地记录，请重试。',
      } : turn));
    } finally {
      setSubmitting(false);
    }
  }

`);
  code = between(code, '      {!isOnline && (', '      {sessionExpired && (', '');
  code = replace(code, '      {sessionExpired && (', `      <div className="competition-home-label"><span>AI 伙伴 · 本地规则演示</span><Link to="/about">比赛版 · 五步体验</Link></div>
      {sessionExpired && (`);
  code = between(code, '                <div className={styles.menuDivider} />\n                <span className={styles.menuGroupLabel}>独立工作台</span>', '              </div>\n            )}\n          </div>', '');
  code = code.split('\n').filter((line) => ![
    "intent: 'plan' as CompanionIntent", "intent: 'research' as CompanionIntent", "intent: 'schedule' as CompanionIntent",
  ].some((marker) => line.includes(marker))).join('\n');
  code = code.replace('自然交流（自动理解）', '自然交流（规则演示）')
    .replace('普通聊天不自动扩大到完整主题记录；由系统按需识别意图', '按当前输入匹配本地演示场景')
    .replace('当前主题信息：计划进度、实践与未解问题（关记忆时不含已确认决定）', '在本地对话里参考选中的主题记录')
    .replace('仅控制长期记忆与主题已确认决定；不影响当前会话、历史检索与主动资料', '只控制本轮本地规则是否参考已确认的记忆')
    .replace('服务端按请求强制拦截，本轮不发送任何长期记忆', '可在个人记忆页更改当前浏览器的设置');
  code = code.replace(/title=\{\n\s+useMemoryForTurn\n\s+\? '当前已授权使用长期记忆[^']*'\n\s+: '本轮已关闭长期记忆[^']*'\n\s+\}/, 'title="切换本轮本地规则是否参考已确认的记忆"');
  code = code.replace('长期记忆已在全局关闭，服务端会按请求拒绝发送任何长期记忆；点击前往管理', '当前浏览器的长期记忆已关闭，点击前往管理');
  code = between(code, '          <h3 className={styles.sideSectionTitle}>规划与草案</h3>', '          {asks.length > 0 && (', `          <h3 className={styles.sideSectionTitle}>沿着记录继续</h3>
          <Link to="/topics" className="v2-leftMore">从主题打开实践 →</Link>
          <Link to="/graph" className="v2-leftMore">在知识网络里找经验 →</Link>
          <Link to="/memories" className="v2-leftMore">查看个人记忆 →</Link>
          <Link to="/diary" className="v2-leftMore">打开成长日记 →</Link>

`);
  code = replace(code, 'mobileLeftLabel="最近记录 / 规划"', 'mobileLeftLabel="最近记录 · 体验入口"');
  code = replace(code, '<h1 className={styles.welcomeTitle}>今天想聊点什么，或记下什么？</h1>', `<h1 className={styles.welcomeTitle}>今天想聊点什么，或记下什么？</h1>
            <div className="competition-start">
              <button type="button" onClick={() => {
                selectMode('companion'); setExplicitIntent(null);
                setInput('上次校园河道观察遇到了什么问题？我下一步可以试什么？');
                textareaRef.current?.focus();
              }}>试问校园河道观察</button>
              <button type="button" onClick={() => { selectMode('practice'); textareaRef.current?.focus(); }}>记录一次实践</button>
              <Link to="/diary">成长日记演示 →</Link>
            </div>`);
  return `import { demoReply } from '../competition/adapter';\n${code}`;
}

function rail(code) {
  code = code.split('\n').filter((line) => !['/plans', '/research', '/settings/ai'].some((route) => line.includes(`{ to: '${route}'`))).join('\n');
  code = code.replaceAll("{ to: '/review', label: '回顾'", "{ to: '/diary', label: '成长日记'")
    .replace("label: '个人资料'", "label: '观察方法卡'");
  code = replace(code, "  { to: '/activity', label: '操作动态', icon: 'pulse', section: 'manage' },", "  { to: '/activity', label: '操作动态', icon: 'pulse', section: 'manage' },\n  { to: '/about', label: '关于与体验指南', icon: 'spark', section: 'manage' },");
  code = code.replaceAll('href="/promo.html"', 'href="#/about"').replaceAll('拾念宣传页', '关于拾念').replace('查看关于拾念', '关于拾念与版本').replace('资料、记忆与设置', '资料、记忆与关于');
  return between(code, '            <button type="button" role="menuitem" className={styles.panelItem} onClick={() => void logout()}>', '          </div>\n        </>', '');
}

function memories(code) {
  code = between(code, '            <p className={styles.switchNote}>', '          </div>\n        </>', `            <p className={styles.switchNote}>开启后，你可以选择让本轮本地演示参考已确认、未过期的记忆。设置保存在此浏览器。</p>
`);
  code = between(code, '      right={', '      statusLeft=', `      right={<>
        <h3 className="v2-groupTitle">候选如何变成记忆</h3>
        <p className="v2-groupNote">先看来源，再选择确认或拒绝。只有已确认且开启的条目能进入本地规则对话。</p>
        <h3 className="v2-groupTitle">比赛体验数据</h3>
        <p className="v2-groupNote">预置条目与来源均为合成样例。你可以在当前浏览器里新增、编辑、停用或删除记忆。</p>
      </>}
`);
  return code.replace('账户级全局启用长期记忆', '在此浏览器启用长期记忆')
    .replace('管理拾念在跨会话对话中可参考的个人偏好、阶段目标与知识结论。所有条目均绑定真实来源，可随时核对、编辑、停用或删除。', '查看合成的长期记忆，以及你在此浏览器新保存的内容。每条记忆都可以回到来源核对。')
    .replace('全局长期记忆当前已关闭：AI 对话不会注入以下记忆，但主题上下文与历史记录检索仍正常运作。', '长期记忆已关闭。本地规则演示仍可以查阅主题与历史记录。');
}

function companion(code) {
  return replace(code, '  const sentSources = turn.sentSources;', `  if (turn.modelId === '本地规则演示') {
    return <div className={homeStyles.botCard + ' competition-companion'} data-testid="home-companion-turn">
      <div className="competition-kicker">模拟回复 · 本地规则</div>
      {turn.error && <p role="alert">{turn.error}</p>}
      {turn.answer && <RichReplyText text={turn.answer} />}
      {turn.citations.length > 0 && <details open>
        <summary>本轮参考的本地来源（{turn.citations.length}）</summary>
        <ul>{turn.citations.map((source) => <li key={source.ref}>
          {source.href ? <Link to={source.href}>{source.title}</Link> : source.title}
        </li>)}</ul>
      </details>}
      <div className={homeStyles.replyActionRow}>
        {turn.answer && <button type="button" className={homeStyles.ghostActionBtn} onClick={() => onCopyText(turn.answer!)}>{turn.copied ? '已复制' : '复制示例回复'}</button>}
        <button type="button" className={homeStyles.ghostActionBtn} onClick={onRestoreInput}>编辑提问</button>
      </div>
    </div>;
  }
  const sentSources = turn.sentSources;`);
}

export function applyCompetitionOverlay(code, name) {
  if (name.startsWith('competition/')) return null;
  code = code.replace(/(['"])shinian\.(?!qoder-competition\.)/g, '$1shinian.qoder-competition.');
  switch (name) {
    case 'v2/HomeV2Page.tsx': return home(code);
    case 'v2/ui/Rail.tsx': return rail(code);
    case 'v2/MemoriesV2Page.tsx': return memories(code);
    case 'v2/companion/CompanionTurnView.tsx': return companion(code);
    case 'v2/TopicV2Page.tsx':
    case 'v2/TopicsV2Page.tsx': return code.replaceAll('/?mode=discuss&topicId=', '/?mode=companion&topicId=');
    case 'standalone/store.ts':
      return `import { seedRecords } from '../competition/data';\n${replace(code, '  cache = emptyDb();\n  saveDb(cache);\n  return cache;', '  cache = { ...emptyDb(), ...seedRecords() };\n  saveDb(cache);\n  return cache;')}`;
    default: return code;
  }
}
