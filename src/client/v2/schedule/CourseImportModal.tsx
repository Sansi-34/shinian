// 拾念 V2 · 课程表导入状态与契约对接面板
// 严格遵守：后端 TASK-004 尚未提供课程表导入与存储接口时，如实说明该能力待接入，绝不模拟导入成功。
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Pill from '../ui/Pill';

export default function CourseImportModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      title="课程表导入"
      width={480}
      onClose={onClose}
      footer={
        <Button variant="primary" onClick={onClose}>
          知道了
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13, lineHeight: 1.65 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Pill kind="partial">后端接口待接入（TASK-004）</Pill>
        </div>

        <p style={{ margin: 0, color: 'var(--ink-2)' }}>
          当前服务端尚未开放课程表数据存储与文件导入接口（如 <code>POST /api/courses/import/preview</code> 与{' '}
          <code>POST /api/courses/import/confirm</code>）。为避免用假数据冒充真实导入结果，导入提交暂不可用。
        </p>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--line)',
            background: 'var(--surface-2)',
            color: 'var(--ink-2)',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 6 }}>
            待后端 TASK-004 契约确认后将直接启用的标准导入流：
          </div>
          <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <li>选择课程表文件（如 ICS / JSON / CSV）</li>
            <li>服务端解析并返回结构化课程预览</li>
            <li>自动检测与已有课程/日程的冲突及重复条目</li>
            <li>用户逐条核对与勾选确认</li>
            <li>携带幂等键正式写入课程表，并在周/日/月视图以低饱和微标呈现</li>
          </ol>
        </div>

        <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-3)' }}>
          目前若希望在协调时间时避开固定课程，可先通过「+ 新增日程」手动记录本周关键课程时段，AI 协调助手会自动将其纳入避让参考。
        </p>
      </div>
    </Modal>
  );
}
