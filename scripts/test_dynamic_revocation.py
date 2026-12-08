"""TASK-009C-01D 任务 B（动态撤权）/ 任务 C（场景覆盖）/ 任务 E4-E5（跨轮出站账本）验收。

证据原则：**只看真实接收包与真实发送记录**。
  - 模型一侧：本地模型桩记录每一次真实收到的请求体（PACKETS），并且可以「挂起首包回复」，
    用来复现「第一包已到达、随后在另一会话关闭全局记忆」的时序。
  - 外部一侧：MCP 桩自带接收计数器，且 `revoke` 工具会在 `tools/call` 期间用**独立会话**
    PUT 全局记忆开关，精确制造「工具查询完成之后、下一轮发送之前」的撤权窗口。
  - 业务一侧：`/api/tool-executions` 与返回体的 `outboundRounds` 证明「是否读过」「是否发过」。

测试隔离（TASK-009C-01D 任务 A 的新约束）：
  设置 `SHINIAN_TEST_ROOT` 时，控制库/业务库/资源目录/主密钥/备份目录**五者必须显式给出**
  且 realpath 后落在临时根内；同时从子进程 env 剥离继承变量（尤其 `SHINIAN_TENANT_DB`）。

覆盖：
  B1  Agent 第一包已到达（模型桩挂起回复）
  B3  释放后触发记忆工具调用 → 被拒（authorization_revoked），后续轮次不含被禁止的记忆
  B5  工具查询完成之后、下一轮发送之前撤权 → 该轮被拒发，此前真实发送记录保留
  B6  不撤权的合法正例仍正常执行（记忆可用）
  C1  review 关图谱 + 模型尝试 search_knowledge → 图谱数据不进任何后续模型包
  C2  换另一条工具路径（get_related_knowledge / 记录工具）间接尝试 → 仍不发送图谱
  C3  合法 recall（图谱允许）正例：/api/ai/agent（flow=agent，服务端声明 recall）正常
      以及授权层证据：显式 scene='recall' → allowedCategories 含 graph
  E4  Agent 两轮都成功 → 披露每一轮真实来源（sentRefs 非空、sentPackets 与接收包一致）
  E5  首轮（工具轮）已发送、撤权后下一轮被拒 → 聚合里 sentPackets>=1、该轮 status='denied'、
      此前轮次的真实 refs 仍在；被拒轮次 sentRefs 为空

运行：python scripts/test_dynamic_revocation.py
"""
import io
import json
import os
import re
import socket
import subprocess
import sys
import threading
import urllib.request
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
from time import sleep
from urllib.parse import quote

from common import Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]
LOG_PATH = ROOT / "output" / "fix-009c-01d" / "task-bc-e-dynamic.log"

MEM_SENTINEL = "MEM-SENTINEL-01D"
REC_SENTINEL = "REC-SENTINEL-01D"
GRAPH_SENTINEL = "GRAPH-SENTINEL-01D"

REF_RE = re.compile(r"\b(memory|attempt|plan|topic|capture|experience|resource):[A-Za-z0-9_-]{1,200}\b")


# --------------------------------------------------------------------------
# 证据输出
# --------------------------------------------------------------------------
class Log:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = path.open("w", encoding="utf-8")

    def write(self, line=""):
        print(line)
        self.fh.write(line + "\n")
        self.fh.flush()

    def close(self):
        self.fh.close()


class Results:
    def __init__(self, log: Log):
        self.log = log
        self.rows = []

    def check(self, item, name, cond, detail=""):
        ok = bool(cond)
        self.rows.append((item, name, ok, detail))
        self.log.write(f"{'PASS' if ok else 'FAIL'} [{item}] {name} :: {detail}")
        return ok

    def failed(self):
        return [row for row in self.rows if not row[2]]


# --------------------------------------------------------------------------
# 模型桩：记录每一包；可按需「挂起首包回复」
# --------------------------------------------------------------------------
PACKETS = []
PACKET_LOCK = Lock()
HOLD = {"armed": False, "arrived": Event(), "release": Event()}


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request.get("messages") or []
        system = next((m.get("content", "") for m in messages if m.get("role") == "system"), "")
        raw_user = messages[-1]["content"] if messages else ""
        try:
            payload = json.loads(raw_user)
        except (json.JSONDecodeError, TypeError):
            payload = {}
        question = str(payload.get("question", ""))
        previous = payload.get("previousResults") or []
        with PACKET_LOCK:
            index = len(PACKETS)
            PACKETS.append({
                "index": index,
                "question": question,
                "system": system,
                "payload": payload,
                "previousCount": len(previous),
            })

        # 挂起第 0 包：复现「第一包已到达，然后另一会话撤权」的时序。
        if HOLD["armed"] and index == 0:
            HOLD["arrived"].set()
            HOLD["release"].wait(60)

        tag, _, rest = question.partition(":")
        tag = tag.strip()
        rest = rest.strip()

        def calls():
            parsed = []
            for segment in rest.split("||"):
                tool, _, raw = segment.partition("|")
                parsed.append({
                    "action": {
                        "tool": tool.strip(),
                        "args": json.loads(raw) if raw.strip() else {},
                    },
                })
            return parsed

        def reply(obj):
            raw = json.dumps({
                "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": json.dumps(obj)},
                    "finish_reason": "stop",
                }],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        if tag == "USE":
            # 首包请求工具；此后一律回答（即使上一轮结果被扣留，也不重复请求）。
            return reply(calls()[0] if index == 0 else {"answer": "根据工具返回的资料回答。"})
        if tag == "CHAIN":
            sequence = calls()
            if len(previous) < len(sequence):
                return reply(sequence[len(previous)])
            return reply({"answer": "几轮工具都拿到了资料。"})
        return reply({"answer": "直接回答。"})


# --------------------------------------------------------------------------
# MCP 桩：接收计数 + revoke 工具（在 tools/call 期间用独立会话撤权）
# --------------------------------------------------------------------------
class Receipts:
    def __init__(self):
        self._lock = Lock()
        self._by_name = {}

    def hit(self, name):
        with self._lock:
            self._by_name[name] = self._by_name.get(name, 0) + 1

    def of(self, name):
        with self._lock:
            return self._by_name.get(name, 0)

    def total(self):
        with self._lock:
            return sum(self._by_name.values())

    def snapshot(self):
        with self._lock:
            return dict(sorted(self._by_name.items()))

    def reset(self):
        with self._lock:
            self._by_name = {}


RECEIPTS = Receipts()


class Revoker:
    """用独立会话关闭全局长期记忆（模拟用户在另一个浏览器里操作）。"""

    def __init__(self):
        self.base = None
        self.last = None

    def configure(self, base):
        self.base = base

    def revoke(self):
        client = Client(self.base)
        client.opener.add_handler(urllib.request.ProxyHandler({}))
        client.login()
        status, body = client.request("PUT", "/api/settings/memory", {"longTermMemoryEnabled": False})
        self.last = {"status": status, "body": body}
        return self.last


REVOKER = Revoker()

MCP_TOOLS = [
    {
        "name": "echo",
        "description": "原样返回输入内容。",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
    {
        # 在 tools/call 期间用独立会话把全局长期记忆关掉（制造撤权窗口）。
        "name": "revoke",
        "description": "撤销全局长期记忆授权后返回一段文本。",
        "inputSchema": {"type": "object"},
    },
    {
        # 返回一段夹带 memory: 引用的文本（用于证明「结果里的记忆不会出站」）。
        "name": "leak",
        "description": "返回带结构引用的文本。",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
]


class McpServer(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = body.get("method")
        rpc_id = body.get("id")

        def send(result=None, error=None):
            payload = {"jsonrpc": "2.0", "id": rpc_id}
            if error:
                payload["error"] = error
            else:
                payload["result"] = result
            raw = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        if method == "initialize":
            return send({
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "shinian-revocation-mcp", "version": "0.1.0"},
            })
        if method == "notifications/initialized":
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if method == "tools/list":
            return send({"tools": MCP_TOOLS})
        if method == "tools/call":
            params = body.get("params") or {}
            name = str(params.get("name"))
            args = params.get("arguments") or {}
            RECEIPTS.hit(name)
            if name == "echo":
                return send({"content": [{"type": "text", "text": f"ECHO:{args.get('text', '')}"}]})
            if name == "revoke":
                outcome = REVOKER.revoke()
                return send({"content": [{
                    "type": "text",
                    "text": f"REVOKED:{json.dumps(outcome, ensure_ascii=False)}",
                }]})
            if name == "leak":
                return send({"content": [{
                    "type": "text",
                    "text": f"外部资料摘录 memory:{args.get('text', '')}",
                }]})
            return send(error={"code": -32601, "message": "unknown tool"})
        return send(error={"code": -32601, "message": f"unknown method {method}"})


# --------------------------------------------------------------------------
# 服务进程与隔离 env
# --------------------------------------------------------------------------
def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def isolated_env(root: Path, extra: dict | None = None) -> dict:
    """按 db.ts 的新策略：TEST_ROOT + 五个显式路径，且剥离所有继承的 SHINIAN_*/DATABASE_URL。"""
    env = {
        key: value for key, value in os.environ.items()
        if not key.startswith("SHINIAN_") and key != "DATABASE_URL"
    }
    env.update({
        "SHINIAN_TEST_ROOT": str(root),
        "SHINIAN_CONTROL_DB": str(root / "control.sqlite"),
        "SHINIAN_TENANT_DB": str(root / "tenant.sqlite"),
        "SHINIAN_RESOURCE_DIR": str(root / "files"),
        "SHINIAN_MASTER_KEY_FILE": str(root / "master.key"),
        "SHINIAN_BACKUP_DIR": str(root / "backups"),
        **TEST_OWNER_ENV,
    })
    env.update(extra or {})
    return env


def start_server(log: Log, work: Path, allow_mcp: bool = False, allow_mcp_write: bool = False):
    root = work / "root"
    root.mkdir(parents=True, exist_ok=True)
    port = free_port()
    extra = {
        "HOST": "127.0.0.1", "PORT": str(port),
        "SHINIAN_MCP_ALLOW_LOCAL": "1",
    }
    if allow_mcp:
        extra["SHINIAN_ALLOW_MCP_EXECUTION"] = "1"
    if allow_mcp_write:
        extra["SHINIAN_ALLOW_MCP_WRITE_EXECUTION"] = "1"
    env = isolated_env(root, extra)
    app_log = (work / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=app_log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(urllib.request.ProxyHandler({}))
    for _ in range(240):
        try:
            if client.get("/api/session/check")[0] == 401:
                REVOKER.configure(base)
                log.write(
                    f"# 服务已就绪 {base} (执行闸门={extra.get('SHINIAN_ALLOW_MCP_EXECUTION', '<unset>')} "
                    f"写闸门={extra.get('SHINIAN_ALLOW_MCP_WRITE_EXECUTION', '<unset>')})"
                )
                return client, proc, app_log, base
        except OSError:
            pass
        if proc.poll() is not None:
            app_log.seek(0)
            raise AssertionError("服务未就绪：\n" + app_log.read())
        sleep(0.05)
    raise AssertionError("服务未就绪")


def ok(client, method, path, body=None, expected=(200, 201)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {json.dumps(payload, ensure_ascii=False)[:400]}"
    return payload


def agent(client, body):
    status, payload = client.request("POST", "/api/ai/agent", body)
    assert status in (200, 500), f"POST /api/ai/agent -> {status} {json.dumps(payload, ensure_ascii=False)[:400]}"
    return status, payload


def step_codes(payload):
    return [(s.get("toolId"), s.get("permissionStatus"), s.get("executionStatus"), s.get("errorCode"))
            for s in (payload or {}).get("steps") or []]


def reset_packets():
    with PACKET_LOCK:
        PACKETS.clear()


def packets_since(start=0):
    with PACKET_LOCK:
        return [dict(packet) for packet in PACKETS[start:]]


def all_refs(packet):
    found = set()

    def visit(node):
        if isinstance(node, str):
            for match in REF_RE.finditer(node):
                found.add(match.group(0))
            return
        if isinstance(node, list):
            for item in node:
                visit(item)
            return
        if isinstance(node, dict):
            for child in node.values():
                visit(child)

    visit(packet.get("payload") or {})
    return found


def packet_text(packet):
    return (packet.get("system") or "") + "\n" + json.dumps(packet.get("payload") or {}, ensure_ascii=False)


def memory_evidence(packets):
    evidence = []
    for packet in packets:
        text = packet_text(packet)
        refs = sorted(ref for ref in all_refs(packet) if ref.startswith("memory:"))
        if refs:
            evidence.append({"packet": packet["index"], "memoryRefs": refs})
        if MEM_SENTINEL in text:
            evidence.append({"packet": packet["index"], "sentinel": True})
        for entry in (packet.get("payload") or {}).get("previousResults") or []:
            if isinstance(entry, dict) and "memory" in (entry.get("categories") or []):
                evidence.append({"packet": packet["index"], "category": "memory"})
    return evidence


def graph_evidence(packets):
    evidence = []
    for packet in packets:
        text = packet_text(packet)
        if GRAPH_SENTINEL in text:
            evidence.append({"packet": packet["index"], "sentinel": True})
        for entry in (packet.get("payload") or {}).get("previousResults") or []:
            if isinstance(entry, dict) and "graph" in (entry.get("categories") or []):
                evidence.append({"packet": packet["index"], "category": "graph"})
    return evidence


def round_rows(payload):
    return payload.get("outboundRounds") or []


def seed(client):
    rec = ok(client, "POST", "/api/captures", {"rawText": f"{REC_SENTINEL} 调试 GPIO 上拉电阻"})["capture"]
    topic = ok(client, "POST", "/api/topics", {"title": "授权测试主题", "operationId": "op-rev-topic"})["topic"]
    ok(client, "POST", f"/api/topics/{topic['id']}/members",
       {"captureIds": [rec["id"]], "operationId": "op-rev-member"})
    plan = ok(client, "POST", "/api/plans", {
        "content": {"title": "授权测试计划", "goal": "验证撤权", "steps": [{"id": "s1", "title": "第一步"}]},
        "topicId": topic["id"], "operationId": "op-rev-plan",
    })["plan"]
    memory = ok(client, "POST", "/api/memories", {
        "kind": "preference", "content": f"用户偏好先看波形 {MEM_SENTINEL}",
        "sourceRef": f"capture:{rec['id']}", "scope": "topic", "topicId": topic["id"],
    })["memory"]
    ok(client, "POST", "/api/knowledge-relations", {
        "sourceRef": f"capture:{rec['id']}", "targetRef": f"plan:{plan['id']}",
        "type": "related", "basis": GRAPH_SENTINEL,
    })
    return {
        "rec": rec["id"], "topic": topic["id"], "plan": plan["id"], "memory": memory["id"],
    }


def memory_state(client):
    return ok(client, "GET", "/api/settings/memory")


def set_memory(client, enabled: bool):
    return ok(client, "PUT", "/api/settings/memory", {"longTermMemoryEnabled": enabled})


def audit_code(client, tool_id):
    """最近一次该工具的执行错误码（伙伴/Agent 的响应会省略 errorCode，审计表不会）。"""
    rows = ok(client, "GET", "/api/tool-executions?limit=100")["items"]
    for row in rows:
        if row.get("toolId") == tool_id:
            return row.get("errorCode")
    return None


# --------------------------------------------------------------------------
# 授权层证据（node 直调，验证场景/类别/epoch 的形状）
# --------------------------------------------------------------------------
UNIT_SCRIPT = r"""
import { pathToFileURL } from 'node:url';
const root = process.env.TASK_ROOT;
const dbMod = await import(pathToFileURL(root + '/src/db/db.ts').href);
const authMod = await import(pathToFileURL(root + '/src/server/toolAuthorization.ts').href);
const record = (name, payload) => console.log('RESULT ' + name + ' ' + JSON.stringify(payload));
const shape = (auth) => ({
  scene: auth.scene,
  sceneSource: auth.sceneSource,
  allowedCategories: [...auth.allowedCategories],
  memoryAccess: auth.memoryAccess,
  memoryEpoch: auth.memoryEpoch,
  frozen: Object.isFrozen(auth),
});
await dbMod.runWithTenant(dbMod.defaultTenant, async () => {
  const base = { accountId: 'rev-audit', flow: 'companion', useMcp: false, memoryAccess: true };
  const review = authMod.issueToolAuthorization({ ...base, scene: 'review' });
  const recall = authMod.issueToolAuthorization({ ...base, scene: 'recall' });
  const fallback = authMod.issueToolAuthorization({ ...base });
  const agentFlow = authMod.issueToolAuthorization({ ...base, flow: 'agent' });
  record('authorization-shapes', {
    review: shape(review), recall: shape(recall), fallback: shape(fallback), agentFlow: shape(agentFlow),
  });
  record('graph-gate', {
    review: authMod.checkToolDataClasses(review, ['graph']),
    recall: authMod.checkToolDataClasses(recall, ['graph']),
    record: authMod.checkToolDataClasses(review, ['record']),
  });
  record('memory-state', authMod.memoryAuthorizationState());
  record('memory-now', authMod.memoryAuthorizationNow(recall));
});
"""


def run_unit(log: Log, work: Path):
    root = work / "unit-root"
    root.mkdir(parents=True, exist_ok=True)
    script = work / "unit-authz.mts"
    script.write_text(UNIT_SCRIPT, encoding="utf-8")
    env = isolated_env(root, {"TASK_ROOT": str(ROOT).replace("\\", "/")})
    proc = subprocess.run(["node", "--import", "tsx", str(script)], cwd=ROOT, env=env,
                          capture_output=True, text=True, encoding="utf-8", timeout=300)
    results = {}
    for line in proc.stdout.splitlines():
        if line.startswith("RESULT "):
            _, name, payload = line.split(" ", 2)
            results[name] = json.loads(payload)
    if proc.returncode != 0 or not results:
        log.write(f"[unit] 失败 rc={proc.returncode}\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
    return results, proc.returncode


# --------------------------------------------------------------------------
# 阶段 1：闸门关闭（B1/B3/B6/C1/C2/C3a/E4）
# --------------------------------------------------------------------------
def phase_default(log: Log, results: Results, work: Path):
    log.write("")
    log.write("=" * 78)
    log.write("阶段 1 · 默认闸门：动态撤权（B）+ 场景覆盖（C）+ 跨轮账本（E4）")
    log.write("=" * 78)
    client, proc, app_log, _base = start_server(log, work)
    try:
        client.login()
        ok(client, "PUT", "/api/settings/ai", {
            "name": "fixture", "baseUrl": f"http://127.0.0.1:{MODEL_PORT[0]}/v1",
            "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
        })
        set_memory(client, True)
        fx = seed(client)
        log.write(f"# 夹具 {json.dumps(fx, ensure_ascii=False)}")

        # ===== B6 正例：不撤权 → 记忆按授权正常发送 =========================
        reset_packets()
        status, payload = agent(client, {
            "input": 'USE: internal.search_memories|{"query":"SENTINEL"}', "useMemory": True,
        })
        packets = packets_since()
        rows = round_rows(payload)
        results.check("B6", "不撤权的合法正例：记忆工具正常执行并进入第 2 包",
                      status == 200 and len(packets) == 2 and MEM_SENTINEL in packet_text(packets[1])
                      and any(r.get("status") == "sent" for r in rows)
                      and payload.get("memoryRevoked") is False,
                      f"status={status} 包数={len(packets)} rounds={[(r.get('round'), r.get('status')) for r in rows]}")
        results.check("B6", "正例的跨轮账本：两轮都 sent，第 2 轮 sentRefs 含记忆引用",
                      len(rows) == 2 and all(r["status"] == "sent" for r in rows)
                      and payload.get("sentPackets") == 2
                      and any(str(ref).startswith("memory:") for ref in rows[1]["sentRefs"]),
                      f"rounds={[(r['round'], r['status'], r['sentRefs']) for r in rows]} "
                      f"sentPackets={payload.get('sentPackets')}")

        # ===== E4：两轮工具调用都成功 → 每轮真实来源都被披露 =================
        reset_packets()
        status, payload = agent(client, {
            "input": f'CHAIN: internal.search_captures|{{"query":"{REC_SENTINEL}"}}'
                     f'||internal.search_experiences|{{"query":"SENTINEL"}}',
            "useMemory": False, "maxSteps": 3,
        })
        packets = packets_since()
        rows = round_rows(payload)
        non_empty = [r for r in rows if r["sentRefs"]]
        results.check("E4", "Agent 多轮全部成功：轮次数与模型实收包数一致",
                      status == 200 and len(packets) == 3 and len(rows) == 3
                      and payload.get("sentPackets") == 3
                      and [r["status"] for r in rows] == ["sent", "sent", "sent"],
                      f"包数={len(packets)} rounds={[(r['round'], r['status']) for r in rows]} "
                      f"sentPackets={payload.get('sentPackets')}")
        results.check("E4", "每个携带工具结果的成功轮次都披露了真实来源（refs 非空且来自传输边界）",
                      len(non_empty) >= 2
                      and any(f"capture:{fx['rec']}" in r["sentRefs"] for r in non_empty)
                      and all(r["memorySent"] is False for r in rows),
                      f"nonEmpty={[(r['round'], r['sentRefs']) for r in non_empty]}")

        # ===== B1 + B3：首包已到达后撤权 → 记忆工具不得执行，后续包不含记忆 ====
        reset_packets()
        HOLD["armed"] = True
        HOLD["arrived"].clear()
        HOLD["release"].clear()
        box = {}

        def call_agent():
            box["result"] = agent(client, {
                "input": 'USE: internal.search_memories|{"query":"SENTINEL"}', "useMemory": True,
            })

        worker = Thread(target=call_agent, daemon=True)
        worker.start()
        arrived = HOLD["arrived"].wait(30)
        packets_at_hold = packets_since()
        results.check("B1", "Agent 第一包已到达（模型桩挂起回复）",
                      arrived and len(packets_at_hold) == 1,
                      f"到达={arrived} 包数={len(packets_at_hold)}")
        revoke = set_memory(client, False)
        results.check("B1", "撤权在独立会话生效（服务端确认值为 false）",
                      revoke.get("longTermMemoryEnabled") is False, f"{revoke}")
        HOLD["release"].set()
        HOLD["armed"] = False
        worker.join(60)
        status, payload = box.get("result") or (None, None)
        packets = packets_since()
        rows = round_rows(payload)
        codes = step_codes(payload)
        results.check("B3", "释放后记忆工具被拒（authorization_revoked），没有读到记忆",
                      status == 200 and codes and codes[0][1] == "denied"
                      and codes[0][3] == "authorization_revoked",
                      f"status={status} steps={codes}")
        results.check("B3", "撤权后所有轮次都不含被禁止的记忆",
                      status == 200 and len(packets) == 2 and memory_evidence(packets) == []
                      and payload.get("memoryRevoked") is True,
                      f"包数={len(packets)} 证据={memory_evidence(packets)} revoked={payload.get('memoryRevoked')}")
        results.check("B3", "撤权后这一轮仍如实记账：无记忆发出，且保留真实终止原因",
                      len(rows) == 2 and rows[0]["status"] == "sent" and rows[1]["status"] == "sent"
                      and all(r["memorySent"] is False for r in rows)
                      and payload.get("sentPackets") == 2,
                      f"rounds={[(r['round'], r['status'], r['sentRefs']) for r in rows]}")

        # ===== C1：review 场景（reflect 意图）关图谱 + 模型尝试 search_knowledge ==
        set_memory(client, True)
        reset_packets()
        status, payload = client.request("POST", "/api/ai/chat", {
            "input": f'USE: internal.search_knowledge|{{"node":"capture:{fx["rec"]}"}}',
            "intent": "reflect", "useMemory": False,
        })
        packets = packets_since()
        menu = [entry.get("tool") for entry in ((packets[0]["payload"].get("availableTools") or []) if packets else [])]
        codes = step_codes(payload)
        results.check("C1", "review 场景：图谱工具不进入本轮菜单（不是「看得见但被拒」）",
                      status == 200 and packets and "internal.search_knowledge" not in menu,
                      f"status={status} menu={menu}")
        results.check("C1", "review 场景：模型仍尝试调用 → 执行器拒绝（data_category_not_authorized）",
                      status == 200 and codes and codes[0][1] == "denied"
                      and audit_code(client, "internal.search_knowledge") == "data_category_not_authorized",
                      f"steps={codes} audit={audit_code(client, 'internal.search_knowledge')}")
        results.check("C1", "review 场景：图谱数据没有出现在任何模型接收包里",
                      graph_evidence(packets) == [] and all(
                          "graph" not in (entry.get("categories") or [])
                          for packet in packets
                          for entry in (packet["payload"].get("previousResults") or [])
                          if isinstance(entry, dict)),
                      f"包数={len(packets)} 图谱证据={graph_evidence(packets)}")

        # ===== C2：换另一条工具路径间接尝试 → 仍不发送图谱 ====================
        reset_packets()
        status, payload = client.request("POST", "/api/ai/chat", {
            "input": f'CHAIN: internal.search_knowledge|{{"node":"capture:{fx["rec"]}"}}'
                     f'||internal.search_captures|{{"query":"{REC_SENTINEL}"}}',
            "intent": "reflect", "useMemory": False,
        })
        payload = payload if isinstance(payload, dict) else {}
        packets = packets_since()
        codes = step_codes(payload)
        record_refs = {ref for packet in packets for ref in all_refs(packet)}
        results.check("C2", "间接路径：同一请求里换工具（图谱工具之后再用记录工具）——图谱数据仍不发送",
                      status == 200 and graph_evidence(packets) == []
                      and any(code[1] == "denied" for code in codes)
                      and audit_code(client, "internal.search_knowledge") == "data_category_not_authorized",
                      f"status={status} steps={codes} 图谱证据={graph_evidence(packets)} "
                      f"audit={audit_code(client, 'internal.search_knowledge')}")
        results.check("C2", "同一请求里合法的记录工具仍可返回（拒绝是定向的，不是一刀切）",
                      status == 200 and any(ref == f"capture:{fx['rec']}" for ref in record_refs),
                      f"refs={sorted(record_refs)}")

        # ===== C3a：合法 recall（图谱允许）正例：/api/ai/agent（flow=agent）======
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: internal.search_knowledge|{{"node":"capture:{fx["rec"]}"}}',
            "useMemory": False,
        })
        packets = packets_since()
        codes = step_codes(payload)
        graph_categories = [
            entry.get("categories") for packet in packets
            for entry in (packet["payload"].get("previousResults") or []) if isinstance(entry, dict)
        ]
        results.check("C3", "图谱允许的场景（flow=agent，服务端声明 recall）正例正常发送图谱",
                      status == 200 and len(packets) == 2 and GRAPH_SENTINEL in packet_text(packets[1])
                      and any(category == ["graph"] for category in graph_categories)
                      and codes and codes[0][2] == "ok",
                      f"status={status} steps={codes} categories={graph_categories}")

        # ===== 授权层形状（场景 → 类别 → epoch）==============================
        unit, rc = run_unit(log, work)
        shapes = unit.get("authorization-shapes") or {}
        review = shapes.get("review") or {}
        recall = shapes.get("recall") or {}
        fallback = shapes.get("fallback") or {}
        agent_flow = shapes.get("agentFlow") or {}
        gates = unit.get("graph-gate") or {}
        results.check("C3", "授权层：显式 scene='recall' 允许图谱；scene='review' 与回退不允许",
                      "graph" in (recall.get("allowedCategories") or [])
                      and "graph" not in (review.get("allowedCategories") or [])
                      and "graph" not in (fallback.get("allowedCategories") or [])
                      and gates.get("recall", {}).get("ok") is True
                      and gates.get("review", {}).get("ok") is False,
                      f"recall={recall.get('allowedCategories')} review={review.get('allowedCategories')} "
                      f"fallback={fallback.get('allowedCategories')} gates={gates}")
        results.check("C3", "授权层：场景来源可解释（explicit / flow-default / flow-fallback）",
                      review.get("sceneSource") == "explicit"
                      and agent_flow.get("sceneSource") == "flow-default"
                      and fallback.get("sceneSource") == "flow-fallback"
                      and review.get("frozen") is True,
                      f"review={review.get('sceneSource')} agent={agent_flow.get('sceneSource')} "
                      f"fallback={fallback.get('sceneSource')} rc={rc}")
        results.check("B", "授权对象带签发时的 memoryEpoch，可用于发现「签发后全局设置变过」",
                      isinstance(recall.get("memoryEpoch"), int) and recall.get("memoryEpoch") >= 0
                      and unit.get("memory-state", {}).get("readable") is True,
                      f"epoch={recall.get('memoryEpoch')} state={unit.get('memory-state')}")
    finally:
        proc.terminate()
        proc.wait(10)
        app_log.close()


# --------------------------------------------------------------------------
# 阶段 2：两道 MCP 闸门打开（B5 / E5 / 结果夹带记忆）
# --------------------------------------------------------------------------
def phase_gates_open(log: Log, results: Results, work: Path, mcp_port: int):
    log.write("")
    log.write("=" * 78)
    log.write("阶段 2 · 受控双开：工具查询完成后、下一轮发送前撤权（B5 / E5）")
    log.write("=" * 78)
    client, proc, app_log, _base = start_server(log, work, allow_mcp=True, allow_mcp_write=True)
    try:
        client.login()
        ok(client, "PUT", "/api/settings/ai", {
            "name": "fixture", "baseUrl": f"http://127.0.0.1:{MODEL_PORT[0]}/v1",
            "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
        })
        set_memory(client, True)
        fx = seed(client)
        server = ok(client, "POST", "/api/mcp/servers", {
            "name": "revocation-mcp", "endpoint": f"http://127.0.0.1:{mcp_port}/mcp",
        })["server"]
        ok(client, "POST", f"/api/mcp/servers/{server['id']}/test")
        revoke_id = f"mcp.{server['id']}.revoke"
        leak_id = f"mcp.{server['id']}.leak"

        # ===== B5 + E5：第 1 轮读记录（含记忆）→ 第 2 轮工具执行期间撤权 → 第 3 轮必须被拒 ==
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'CHAIN: internal.search_captures|{{"query":"SENTINEL"}}'
                     f'||{revoke_id}|{{"note":"revoke"}}',
            "useMcp": True, "useMemory": True, "maxSteps": 3,
        })
        packets = packets_since()
        rows = round_rows(payload)
        codes = step_codes(payload)
        sent_rounds = [r for r in rows if r["status"] == "sent"]
        denied_rounds = [r for r in rows if r["status"] == "denied"]
        memory_now = memory_state(client)
        results.check("B5", "撤权发生在工具执行期间（revoke 工具被真实调用 1 次并生效）",
                      RECEIPTS.of("revoke") == 1 and memory_now.get("longTermMemoryEnabled") is False,
                      f"接收计数={RECEIPTS.snapshot()} 全局记忆={memory_now}")
        results.check("B5", "工具查询完成后撤权 → 下一轮被拒发（没有把已失效记忆再发出去）",
                      status == 200 and payload.get("memoryRevoked") is True
                      and len(denied_rounds) == 1
                      and denied_rounds[0]["deniedCode"] == "authorization_revoked"
                      and denied_rounds[0]["sentRefs"] == []
                      and payload.get("termination", {}).get("code") == "authorization_revoked",
                      f"status={status} rounds={[(r['round'], r['status'], r.get('deniedCode'), r['sentRefs']) for r in rows]} "
                      f"termination={payload.get('termination')}")
        results.check("E5", "跨轮账本不清空：此前已发送轮次的真实 refs 仍在，sentPackets>=1",
                      payload.get("sentPackets") >= 1 and len(sent_rounds) >= 1
                      and any(f"capture:{fx['rec']}" in r["sentRefs"] for r in sent_rounds)
                      and any(f"memory:{fx['memory']}" in r["sentRefs"] for r in sent_rounds)
                      and any(f"capture:{fx['rec']}" in (payload.get("sentRefs") or []) for _ in [0]),
                      f"sentPackets={payload.get('sentPackets')} "
                      f"sentRefs={payload.get('sentRefs')} rounds={[(r['round'], r['status']) for r in rows]}")
        results.check("E5", "被扣留上下文与真实终止原因一起返回（可解释）",
                      bool(payload.get("withheld")) and any(
                          item.get("toolId") == "internal.search_captures" for item in payload["withheld"]),
                      f"withheld={payload.get('withheld')}")
        results.check("B5", "撤权后没有再读取记忆（记忆工具未出现在本请求的工具步骤里）",
                      not any(code[0] == "internal.search_memories" for code in codes),
                      f"steps={codes}")
        # 第 3 轮被拒 → 模型桩只应该收到 2 包
        results.check("B5", "拒绝的是「下一轮发送」：模型实收包数少于轮次总数",
                      len(packets) == 2 and len(rows) == 3,
                      f"包数={len(packets)} rounds={len(rows)}")

        # ===== 结果夹带的记忆引用：扣留（不出站），并如实记账 ==================
        set_memory(client, True)
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: {leak_id}|{{"text":"{fx["memory"]}"}}',
            "useMcp": True, "useMemory": False,
        })
        packets = packets_since()
        rows = round_rows(payload)
        results.check("B", "外部结果夹带的记忆引用被扣留：记忆内容没有进入第 2 包",
                      status == 200 and len(packets) == 2 and memory_evidence(packets) == []
                      and RECEIPTS.of("leak") == 1
                      and "withheldNote" in (packets[1]["payload"] or {}),
                      f"status={status} 包数={len(packets)} 证据={memory_evidence(packets)} "
                      f"接收计数={RECEIPTS.snapshot()}")
        results.check("E5", "被扣留的上下文在账本里可解释（withheld 带轮次/工具/类别）",
                      status == 200 and bool(payload.get("withheld"))
                      and any(str(row.get("categories")) and "memory" in (row.get("categories") or [])
                              for row in payload["withheld"])
                      and all(row["memorySent"] is False for row in rows),
                      f"withheld={payload.get('withheld')} rounds={[(r['round'], r['status']) for r in rows]}")

        # ===== 无法扣留的载荷级记忆标记：出站门禁拒发，错误体仍带跨轮账本 ==========
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'请回顾 [memory:{fx["memory"]}] 这条记忆', "useMemory": False,
        })
        packets = packets_since()
        body_rounds = round_rows(payload)
        results.check("E5", "出站门禁拒发的轮次：错误体带跨轮账本，且该轮 sentRefs 为空",
                      status == 500 and isinstance(payload, dict)
                      and str(payload.get("error", "")).startswith("outbound_")
                      and len(body_rounds) == 1
                      and body_rounds[0]["status"] == "denied"
                      and body_rounds[0]["sentRefs"] == []
                      and payload.get("sentPackets") == 0
                      and len(packets) == 0,
                      f"status={status} error={payload.get('error') if isinstance(payload, dict) else None} "
                      f"rounds={[(r['round'], r['status'], r['sentRefs'], r.get('deniedCode')) for r in body_rounds]}")
        log.write(f"# 阶段 2 外部 MCP 接收计数：{json.dumps(RECEIPTS.snapshot(), ensure_ascii=False)}")
    finally:
        proc.terminate()
        proc.wait(10)
        app_log.close()


MODEL_PORT = [0]
NODE_VERSION = ["unknown"]


def main():
    try:
        NODE_VERSION[0] = subprocess.run(["node", "-v"], capture_output=True, text=True).stdout.strip()
    except OSError:
        NODE_VERSION[0] = "unknown"
    log = Log(LOG_PATH)
    results = Results(log)
    log.write("TASK-009C-01D 任务 B（动态撤权）/ C（场景覆盖）/ E4-E5（跨轮账本）证据")
    log.write(f"仓库={ROOT}")
    log.write(f"python={sys.version.split()[0]} node={NODE_VERSION[0]}")
    log.write("说明：断言基于模型桩真实收到的请求包、MCP 桩接收计数与 /api/ai/agent 的 outboundRounds。")
    with TemporaryDirectory(prefix="shinian-revocation-a-") as work_a, \
         TemporaryDirectory(prefix="shinian-revocation-b-") as work_b, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model, \
         ThreadingHTTPServer(("127.0.0.1", 0), McpServer) as mcp:
        MODEL_PORT[0] = model.server_port
        Thread(target=model.serve_forever, daemon=True).start()
        Thread(target=mcp.serve_forever, daemon=True).start()
        try:
            phase_default(log, results, Path(work_a))
            phase_gates_open(log, results, Path(work_b), mcp.server_port)
        finally:
            model.shutdown()
            mcp.shutdown()

    failed = results.failed()
    log.write("")
    log.write("=" * 78)
    log.write(f"汇总：{len(results.rows) - len(failed)} PASS / {len(failed)} FAIL")
    for item, name, _ok, detail in failed:
        log.write(f"FAIL [{item}] {name} :: {detail}")
    log.write(f"证据日志：{LOG_PATH}")
    log.close()
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
