import { dialog } from 'electron';
import { RecoveryInputError } from '../startupRecovery.js';
import { saveSafetyCopy } from '../recovery/safetyCopy.js';

/** 只在尚未打开工作空间的启动失败对话框中调用。 */
export async function offerSafetyCopy(vaultPath: string, keyStoreDir: string, active: () => boolean): Promise<string | null> {
  const choose = async (title: string, buttonLabel: string, defaultPath?: string) => {
    if (!active()) return null;
    const selection = await dialog.showOpenDialog({
      title, buttonLabel, properties: ['openDirectory'], ...(defaultPath ? { defaultPath } : {}),
    });
    return selection.canceled ? null : selection.filePaths[0] ?? null;
  };
  try {
    const copy = await saveSafetyCopy({
      vaultPath, keyStoreDir, active,
      chooseLegacyBackup: dir => choose('旧版没有恢复记录，请核对并选择恢复前的 pre-restore-* 目录', '核对安全副本', dir),
      chooseParent: () => choose('选择存放新工作空间的目录', '选择另存位置'),
      confirm: async ({ source, parent, attachments, fileCount, bytes }) => (await dialog.showMessageBox({
        type: 'question', title: '拾念 · 另存安全副本',
        message: '确认恢复已停止，并从安全副本另存一份工作空间？',
        detail: [
          '恢复前的安全副本', source, '',
          `共 ${fileCount} 个文件，含 ${attachments} 个附件，约 ${(bytes / 1048576).toFixed(1)} MiB。`,
          '将在以下位置新建「拾念恢复-…」目录', parent, '',
          '核验完成后会打开新目录，今后的改动写入新目录。原工作空间和备份保持不变，两个副本不会自动合并。',
          '如其他进程仍在恢复，或不能确定备份时间，请取消。',
        ].join('\n'),
        buttons: ['取消', '另存并打开'], defaultId: 0, cancelId: 0, noLink: true,
      })).response === 1,
    });
    if (!copy || !active()) return null;
    await dialog.showMessageBox({
      type: 'info', title: '拾念 · 已另存安全副本', message: '新工作空间已通过文件校验',
      detail: copy + '\n\n请在打开后核对最近的记录和附件。原目录仍保留，请勿手动删除暂存文件。',
      buttons: ['知道了'], noLink: true,
    });
    return active() ? copy : null;
  } catch (error) {
    if (active()) await dialog.showMessageBox({
      type: 'error', title: '拾念 · 未能另存安全副本', message: '未打开新的工作空间',
      detail: error instanceof RecoveryInputError ? error.message : '请检查空间、权限和备份内容。原工作空间未被覆盖。',
      buttons: ['返回'], noLink: true,
    });
    return null;
  }
}
