import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import '../gz-tokens.css';
import '../styles.css';
import '../gz-pages.css';
import '../experience-notes.css';
import '../home-first-screen.css';
import '../v2/tokens.css';
import '../v2/legacy-cosmos.css';
import '../ui-motion.css';
import '../graph-motion.css';
import Home from '../v2/HomeV2Page';
import Search from '../v2/SearchV2Page';
import Topics from '../v2/TopicsV2Page';
import Topic from '../v2/TopicV2Page';
import Capture from '../v2/CaptureV2Page';
import Attempt from '../v2/AttemptV2Page';
import Graph from '../v2/GraphV2Page';
import Memories from '../v2/MemoriesV2Page';
import Experiences from '../v2/ExperiencesV2Page';
import Experience from '../pages/ExperienceDetailPage';
import Activity from '../pages/ActivityPage';
import Schedule from '../v2/ScheduleV2Page';
import Ask from '../v2/AskV2Page';
import V2Shell from '../v2/V2Shell';
import { About, Diary, Resources, Unavailable } from './Pages';
import './competition.css';

const root = createRoot(document.getElementById('root')!);
root.render(
  <HashRouter>
    <div className="app v2-mode competition-app">
      <div className="app-main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/search" element={<Search />} />
          <Route path="/capture/:captureId" element={<Capture />} />
          <Route path="/attempt/:attemptId" element={<Attempt />} />
          <Route path="/topics" element={<Topics />} />
          <Route path="/topics/:topicId" element={<Topic />} />
          <Route path="/schedule" element={<Schedule />} />
          <Route path="/graph" element={<Graph />} />
          <Route path="/memories" element={<Memories />} />
          <Route path="/ask" element={<Ask />} />
          <Route path="/experiences" element={<Experiences />} />
          <Route path="/experience/:id" element={<V2Shell statusLeft="知识大脑 · 经验"><Experience /></V2Shell>} />
          <Route path="/activity" element={<V2Shell statusLeft="拾念 · 操作动态"><Activity /></V2Shell>} />
          <Route path="/resources" element={<Resources />} />
          <Route path="/diary" element={<Diary />} />
          <Route path="/review" element={<Navigate to="/diary" replace />} />
          <Route path="/about" element={<About />} />
          <Route path="*" element={<Unavailable />} />
        </Routes>
      </div>
    </div>
  </HashRouter>,
);
