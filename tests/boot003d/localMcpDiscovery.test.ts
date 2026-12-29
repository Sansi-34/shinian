import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { createLocalMcpDiscovery } from '../../desktop/localMcpDiscovery.js';
import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.js';

after(cleanupTempRoots);

function fixture() {
  const home = makeTempRoot();
  const file = path.join(home, '.shinian-mcp-endpoint.json');
  return { file, home, publish: createLocalMcpDiscovery(home) };
}

test('端口发现记录仅包含当前进程的本机地址，重绑与正常停机保持同步', () => {
  const { file, publish } = fixture();
  for (const port of [49161, 55045]) {
    publish(port);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const host = 'http://127.0.0.1:' + port;
    assert.equal(Number.isSafeInteger(data.updatedAt), true);
    assert.deepEqual(data, {
      mcpUrl: host + '/mcp', restBaseUrl: host + '/api/agent/v1', openApiUrl: host + '/api/agent/v1/openapi.json',
      port, pid: process.pid, updatedAt: data.updatedAt,
    });
  }
  publish(null);
  publish(null);
  assert.equal(fs.existsSync(file), false);
});

test('一份工作空间退出时，保留其他运行实例的记录和用户修改', () => {
  const { home, file, publish } = fixture();
  publish(49161);
  const previous = fs.readFileSync(file, 'utf8');
  const alternate = createLocalMcpDiscovery(home);
  alternate(49162);
  alternate(null);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  for (const text of ['user note', previous + ' ', '{}']) {
    fs.writeFileSync(file, text);
    publish(49164);
    publish(null);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('端口发现文件被改为硬链接时保留两端原件', () => {
  const { home, file, publish } = fixture();
  const note = writeTextFile(path.join(home, 'note'), 'personal');
  fs.linkSync(note, file);
  publish(49161);
  publish(null);
  assert.equal(fs.readFileSync(file, 'utf8'), 'personal');
  assert.equal(fs.readFileSync(note, 'utf8'), 'personal');
});
