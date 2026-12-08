import { useState } from 'react';
import { Link } from 'react-router-dom';
import { loadDb } from '../standalone/store';
import V2Shell from '../v2/V2Shell';
import Button from '../v2/ui/Button';
import { EXPERIENCE_ID, FIRST_ATTEMPT, SAMPLE_TOPIC, SECOND_ATTEMPT, TOPIC_ID, readLocal } from './data';

export const RELEASE = import.meta.env.COMPETITION_VERSION;
const JOURNAL_KEY = 'shinian.qoder-competition.journal.v1';
const PROMPT = '上次校园河道观察遇到了什么问题？我下一步可以试什么？';
export const SAMPLE_CHAT = `/?topicId=${TOPIC_ID}&q=${encodeURIComponent(PROMPT)}`;

export const STEPS = [
  { to: SAMPLE_CHAT, label: '在首页试问 AI 伙伴', detail: '预填校园河道问题，点击发送，沿本地规则回复打开来源。也可切换「直记念头」保存一句想法。' },
  { to: `/topics/${TOPIC_ID}`, label: '打开校园河道主题', detail: '查看两条合成实践，打开一次实践，核对观察结果和仍待验证的问题。' },
  { to: '/graph', label: '沿知识网络查回经验', detail: '选中「先让观察可比较，再解释变化」，查看它与原始念头和实践的联系。' },
  { to: '/memories', label: '确认或停用一条记忆', detail: '打开「候选记忆」，在查看来源后选择确认或拒绝。关闭全局开关可体验本地规则对话跳过记忆。' },
  { to: '/diary', label: '生成一份成长日记草稿', detail: '选取素材、生成模板草稿，写下自己的感受，再确认保存到当前浏览器。' },
];

export function About() {
  return (
    <V2Shell statusLeft="关于拾念" statusRight={RELEASE}>
      <article className="competition-page competition-about">
        <header className="competition-hero">
          <div className="competition-kicker">Qoder 高校创造力大赛 · 网页体验版</div>
          <h1>拾念 <span>SHINIAN</span></h1>
          <p className="competition-lede">让想法自由生长，让行动自然发生，让成长有迹可循。</p>
          <p>从一个来不及想清楚的念头出发，把学习、实践与经验编织成自己的知识网络。等下次回到同一个问题时，你还能找到当时的记录、尝试和理解。</p>
          <div className="competition-actions"><Link className="competition-primary" to={SAMPLE_CHAT}>开始体验 AI 伙伴 →</Link><code data-testid="competition-version">{RELEASE}</code></div>
        </header>
        <section className="competition-pillars" aria-label="三项核心能力">
          <Link to="/graph"><h2>个人知识大脑</h2><p>在念头、主题、实践和经验之间建立可回查的联系。</p></Link>
          <Link to={SAMPLE_CHAT}><h2>AI 成长伙伴</h2><p>从可核对的来源出发，梳理问题和下一步。网页内使用本地规则演示。</p></Link>
          <Link to="/diary"><h2>成长日记</h2><p>沿时间回看记录，挑选素材，再亲手确认自己的阶段回顾。</p></Link>
        </section>
        <section className="competition-guide">
          <h2>五步体验</h2>
          <ol>{STEPS.map((step) => <li key={step.to}><Link to={step.to}>{step.label} →</Link><p>{step.detail}</p></li>)}</ol>
        </section>
        <section className="competition-notes">
          <h2>从浏览器体验到本地优先</h2>
          <p>体验从一套校园河道观察的合成记录开始。你新写的内容保存在当前浏览器。AI 回应使用本地规则，成长日记使用本地模板。</p>
          <p>正式产品愿景是本地优先的开源个人成长软件。你可以保留原始记录、核对来源、选择哪些记忆可被使用，并亲自确认草稿。</p>
          <p><strong>未来规划 · Personal Agent</strong> 经用户授权后接入可替换的协作工具。个人知识和成长记录由用户掌握。</p>
        </section>
      </article>
    </V2Shell>
  );
}

export function Resources() {
  return (
    <V2Shell statusLeft="个人知识大脑 · 合成资料">
      <article className="competition-page">
        <header className="competition-hero">
          <div className="competition-kicker">个人知识大脑 · 合成资料</div>
          <h1>观察方法卡</h1>
          <p className="competition-lede">一张拿到东桥就能用的现场记录清单。</p>
        </header>
        <section className="competition-notes">
          <h2>把两次观察放到同一张记录表里</h2>
          <ul><li>用同一地点和取景方向拍照，写下时段与天气。</li><li>分开描述肉眼看到的现象和可能的解释。</li><li>复测时重新核对条件。照片与目视观察只作为记录线索。</li></ul>
          <p><Link to={`/topics/${TOPIC_ID}`}>{SAMPLE_TOPIC} →</Link> · <Link to={`/experience/${EXPERIENCE_ID}`}>打开实践经验 →</Link></p>
        </section>
      </article>
    </V2Shell>
  );
}

type DiarySource = { href: string; label: string; text: string; time: number; kind: string };
type DiaryDraft = { text: string; links: string[]; confirmedAt: number | null; revisions: Record<string, string> };

function diarySources(): DiarySource[] {
  const db = loadDb();
  return [
    ...db.captures.filter((item) => !item.archivedAt && item.kind === 'thought').map((item) => ({
      href: `/capture/${item.id}`, label: item.rawText, text: item.rawText, time: item.createdAt, kind: '念头',
    })),
    ...db.attempts.filter((item) => item.state === 'done').map((item) => ({
      href: `/attempt/${item.id}`, label: item.step, text: item.resultText ?? item.step, time: item.observedAt ?? item.createdAt, kind: '实践',
    })),
    ...db.experiences.filter((item) => !item.archivedAt).map((item) => ({
      href: `/experience/${item.id}`, label: item.title, text: item.understanding, time: item.createdAt, kind: '经验',
    })),
  ].sort((a, b) => b.time - a.time);
}

export function Diary() {
  const [sources] = useState(diarySources);
  const [draft, setDraft] = useState(() => readLocal<DiaryDraft | null>(JOURNAL_KEY, null));
  const [selected, setSelected] = useState(() => new Set(draft?.links ?? [`/attempt/${FIRST_ATTEMPT}`, `/attempt/${SECOND_ATTEMPT}`, `/experience/${EXPERIENCE_ID}`]));
  const [notice, setNotice] = useState('');
  const included = sources.filter((source) => selected.has(source.href));
  const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
  const referenced = draft?.links.map((href) => {
    const current = sources.find((source) => source.href === href);
    return { href, current, changed: current?.text !== draft?.revisions?.[href] };
  }) ?? [];

  function writeDraft(next: DiaryDraft | null) {
    setDraft(next);
    try {
      localStorage.setItem(JOURNAL_KEY, JSON.stringify(next));
      setNotice(next?.confirmedAt ? '已确认并保存在当前浏览器。' : '');
    } catch {
      setNotice('当前浏览器未允许保存，只保留在本页。');
    }
  }

  function generate() {
    const records = [...included].reverse().map((source, index) => `${index + 1}. ${source.kind}｜${source.text}`).join('\n');
    writeDraft({
      links: included.map((source) => source.href), confirmedAt: null,
      revisions: Object.fromEntries(included.map((source) => [source.href, source.text])),
      text: `【记录摘录】\n${records}\n\n【我的感受】\n\n\n【待验证的推测】\n\n\n【可考虑的下一步】\n`,
    });
  }

  return (
    <V2Shell statusLeft="成长日记 · 交互演示">
      <article className="competition-page">
        <header className="competition-hero">
          <div className="competition-kicker">成长日记 · 交互演示</div>
          <h1>回看走过的几步</h1>
          <p className="competition-lede">选出想带进日记的记录，留一点空白给今天的理解。</p>
          <p>草稿由所选记录与固定模板组成。感受、推测和下一步由你填写。</p>
        </header>
        <div className="competition-diary">
          <section aria-label="选择日记素材">
            <h2>记录时间线</h2>
            <div className="competition-timeline">
              {sources.length === 0 && <p>还没有可用素材。<Link to="/?mode=capture">先记一个念头 →</Link></p>}
              {sources.map((source) => <div className="competition-event" key={source.href}>
                <label><input type="checkbox" checked={selected.has(source.href)} onChange={(event) => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(source.href); else next.delete(source.href);
                  setSelected(next);
                }} /><span>{date.format(source.time)} · {source.kind}</span></label>
                <Link to={source.href}>{source.label} →</Link>
              </div>)}
            </div>
            <Button variant="primary" onClick={generate} disabled={!included.length || Boolean(draft)}>生成模板草稿</Button>
          </section>
          <section aria-label="日记草稿" className="competition-draft">
            <h2>{draft?.confirmedAt ? '已确认日记' : '日记草稿'}</h2>
            {draft ? <>
              <p>{draft.confirmedAt ? '已确认 · 当前浏览器' : '本地模板 · 待你确认'}</p>
              <textarea aria-label="编辑日记草稿" className="v2-input" value={draft.text} readOnly={Boolean(draft.confirmedAt)} onChange={(event) => writeDraft({ ...draft, text: event.target.value })} />
              <div className="competition-diary-sources"><strong>草稿来源</strong><ul>{referenced.map(({ href, current, changed }) => <li key={href}>
                {current ? <Link to={href}>{current.label}</Link> : '原始记录已删除或归档'}{current && changed && ' · 原始内容已更新'}
              </li>)}</ul></div>
              <div className="competition-actions">
                {draft.confirmedAt ? <Button onClick={() => writeDraft({ ...draft, confirmedAt: null })}>继续编辑</Button> : <Button variant="primary" disabled={!draft.text.trim() || referenced.some(({ changed }) => changed)} onClick={() => writeDraft({ ...draft, confirmedAt: Date.now() })}>确认保存</Button>}
                <Button onClick={() => writeDraft(null)}>{draft.confirmedAt ? '删除演示日记' : '丢弃草稿'}</Button>
              </div>
              {referenced.some(({ changed }) => changed) && <p>素材发生变化。请核对来源后丢弃旧草稿，再生成新草稿。</p>}
            </> : <p>勾选左边的记录，生成一份可编辑、带来源的回顾。</p>}
            {notice && <p role="status">{notice}</p>}
          </section>
        </div>
      </article>
    </V2Shell>
  );
}

export function Unavailable() {
  return <V2Shell statusLeft="拾念 · 比赛体验"><article className="competition-page"><h1>参赛体验入口</h1><p>这个入口属于正式产品。打开比赛体验指南可查看当前网页可用的功能。</p><Link className="competition-primary" to="/about">打开五步体验 →</Link></article></V2Shell>;
}
