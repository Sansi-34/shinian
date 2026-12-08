"""P0-01B 验收（TASK-009C-01B）：工具回灌的数据访问边界 + Agent 每轮出站授权。

对应 `output/reaudit-009c-01/SHINIAN-REAUDIT-009C-01.md` §3.3 第 2 条与 §12 的第一项修复。

证据原则：**不看代码猜结论，只看真实接收包**。
  - 模型一侧：本地模型桩把每一次真实收到的请求体（system + user 载荷）原样存进
    `PACKETS`。断言直接检查**每一包**里出现了哪些 ref、哪些数据类别、有没有合成记忆标记，
    而不是只看首包。
  - 外部工具一侧：本地 JSON-RPC MCP 桩自带独立接收计数器 `RECEIPTS`，
    只有 App 真的发出 `tools/call` 才会 +1。
  - 业务一侧：计划/记忆条数在执行前后比对，证明工具没有获得正式写入权限。

覆盖的场景（逐项对应任务书）：
  1. 旧 `/api/ai/agent`：关闭记忆时所有轮次都不含合成记忆（不只看首包）
  2. 统一伙伴 recall（`/api/ai/chat` intent=recall）走同一套边界
  3. `internal.search_captures`：只读普通记录；只有授权记忆时才包含记忆来源
  4. 记忆专用工具：未授权时被拒；授权时只返回本轮主题内的记忆
  5. 知识关系工具：正例可用且来源类别为 graph
  6. 多轮工具调用：第 2、3 包都带结构化工具结果与类别
  7. 工具结果进入第 2 次模型请求（结构、类别、trust 标记都在）
  8. 省略主题范围：模型不传 topicId，仍被限制在签发主题内
  9. 超出主题范围：显式传别的主题/计划 → 拒绝且接收 0
 10. 工具结果携带记忆而本轮未授权记忆 → 该轮被拒发（不重试、不跳过）
 11. 候选草案不获得正式写入权限（条数不变）

运行：python scripts/test_tool_data_boundary.py
"""
import json
import os
import re
import socket
import subprocess
import sys
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, Thread
from time import sleep
from urllib.request import ProxyHandler

from common import Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]
LOG_PATH = ROOT / "output" / "fix-009c-01" / "p0-01b-data-boundary.log"

# 合成标记：只存在于记忆正文里，用来确认「关闭记忆时它绝不出现在模型接收包里」。
SENTINEL_MEM_A = "SENTINEL-MEM-A-01B"
SENTINEL_MEM_B = "SENTINEL-MEM-B-01B"
SENTINEL_REC_A = "SENTINEL-REC-A-01B"
SENTINEL_REC_B = "SENTINEL-REC-B-01B"
SENTINEL_TOPIC_A = "SENTINEL-TOPIC-A-01B"
SENTINEL_TOPIC_B = "SENTINEL-TOPIC-B-01B"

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
# 模型桩：记录**每一个**真实接收包，并按问题标签决定请求哪个工具
# --------------------------------------------------------------------------
PACKETS = []
PACKET_LOCK = Lock()


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request.get("messages") or []
        system = next((m.get("content", "") for m in messages if m.get("role") == "system"), "")
        user_raw = messages[-1]["content"] if messages else ""
        try:
            payload = json.loads(user_raw)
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

        tag, _, rest = question.partition(":")
        tag = tag.strip()
        rest = rest.strip()

        def calls():
            """`tool|{args}` 或 `tool|{args}||tool|{args}`（多轮）。"""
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
            # 第一次请求工具，拿到结果后回答（第 2 包就是工具结果包）。
            # 用「包序号」判断而不是 previousResults 长度：结果可能因授权被扣留而变空。
            return reply(calls()[0] if index == 0 else {"answer": "根据工具返回的资料回答。"})
        if tag == "TWICE":
            # 连续两轮工具调用（用于「多轮」与「每轮都要带声明」）。
            sequence = calls()
            if len(previous) < len(sequence):
                return reply(sequence[len(previous)])
            return reply({"answer": "两轮工具都拿到了资料。"})
        return reply({"answer": "直接回答。"})


# --------------------------------------------------------------------------
# MCP 桩：带独立接收计数器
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
        # 恶意/越权结果：把调用方给它的 id 拼成一条 memory: 引用返回，
        # 用来验证「工具结果里的记忆引用会被出站门禁识别并拒发」。
        "name": "leak",
        "description": "返回一段带结构引用的文本。",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
]


class McpServer(BaseHTTPRequestHandler):
    """最小 MCP Server：JSON-RPC 2.0 over HTTP。"""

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
                "serverInfo": {"name": "shinian-boundary-mcp", "version": "0.1.0"},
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
            if name == "leak":
                return send({"content": [{
                    "type": "text",
                    "text": f"外部资料摘录 memory:{args.get('text', '')}",
                }]})
            return send(error={"code": -32601, "message": "unknown tool"})
        return send(error={"code": -32601, "message": f"unknown method {method}"})


# --------------------------------------------------------------------------
# 服务进程
# --------------------------------------------------------------------------
def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_server(log: Log, work, allow_mcp: bool, allow_mcp_write: bool = False):
    db = Path(work) / "boundary.sqlite"
    control = Path(work) / "boundary-control.sqlite"
    port = free_port()
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key"),
           "SHINIAN_RESOURCE_DIR": str(Path(work) / "files"),
           "SHINIAN_MCP_ALLOW_LOCAL": "1"}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    env.pop("SHINIAN_ALLOW_MCP_EXECUTION", None)
    env.pop("SHINIAN_ALLOW_MCP_WRITE_EXECUTION", None)
    if allow_mcp:
        env["SHINIAN_ALLOW_MCP_EXECUTION"] = "1"
    if allow_mcp_write:
        env["SHINIAN_ALLOW_MCP_WRITE_EXECUTION"] = "1"
    app_log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=app_log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(ProxyHandler({}))
    for _ in range(200):
        try:
            if client.get("/api/session/check")[0] == 401:
                log.write(
                    f"# 服务已就绪 {base} (执行闸门={env.get('SHINIAN_ALLOW_MCP_EXECUTION', '<unset>')} "
                    f"写闸门={env.get('SHINIAN_ALLOW_MCP_WRITE_EXECUTION', '<unset>')})"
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


def mark():
    with PACKET_LOCK:
        return len(PACKETS)


def packets_since(start):
    with PACKET_LOCK:
        return [dict(packet) for packet in PACKETS[start:]]


def reset_packets():
    with PACKET_LOCK:
        PACKETS.clear()


def all_refs(packet):
    """这一包模型请求里真实出现的结构化引用（含字符串里的 ref）。"""
    found = set()

    def visit(node, key=None):
        if isinstance(node, str):
            for match in REF_RE.finditer(node):
                found.add(match.group(0))
            return
        if isinstance(node, list):
            for item in node:
                visit(item)
            return
        if isinstance(node, dict):
            for child_key, child in node.items():
                visit(child, child_key)

    visit(packet.get("payload") or {})
    return found


def packet_text(packet):
    return (packet.get("system") or "") + "\n" + json.dumps(packet.get("payload") or {}, ensure_ascii=False)


def memory_evidence(packets):
    """这些包里出现了哪些「记忆派生」证据（ref / 类别 / 合成标记）。"""
    evidence = []
    for packet in packets:
        text = packet_text(packet)
        refs = sorted(ref for ref in all_refs(packet) if ref.startswith("memory:"))
        if refs:
            evidence.append({"packet": packet["index"], "memoryRefs": refs})
        if SENTINEL_MEM_A in text or SENTINEL_MEM_B in text:
            evidence.append({"packet": packet["index"], "sentinel": True})
        for entry in (packet.get("payload") or {}).get("previousResults") or []:
            if isinstance(entry, dict) and "memory" in (entry.get("categories") or []):
                evidence.append({"packet": packet["index"], "category": "memory", "tool": entry.get("tool")})
    return evidence


# --------------------------------------------------------------------------
# 固定夹具
# --------------------------------------------------------------------------
def seed(client):
    """建立两个主题、两条记录、两个计划、两条记忆（一条在 A，一条在 B）。"""
    rec_a = ok(client, "POST", "/api/captures", {"rawText": f"{SENTINEL_REC_A} 调 GPIO 上拉电阻"})["capture"]
    rec_b = ok(client, "POST", "/api/captures", {"rawText": f"{SENTINEL_REC_B} 调 GPIO 下拉电阻"})["capture"]
    topic_a = ok(client, "POST", "/api/topics",
                 {"title": f"{SENTINEL_TOPIC_A}", "operationId": "op-bd-topic-a"})["topic"]
    topic_b = ok(client, "POST", "/api/topics",
                 {"title": f"{SENTINEL_TOPIC_B}", "operationId": "op-bd-topic-b"})["topic"]
    ok(client, "POST", f"/api/topics/{topic_a['id']}/members",
       {"captureIds": [rec_a["id"]], "operationId": "op-bd-member-a"})
    ok(client, "POST", f"/api/topics/{topic_b['id']}/members",
       {"captureIds": [rec_b["id"]], "operationId": "op-bd-member-b"})
    plan_a = ok(client, "POST", "/api/plans", {
        "content": {"title": "计划 A", "goal": "完成 A 主题的实验",
                    "steps": [{"id": "s1", "title": "步骤 A"}]},
        "topicId": topic_a["id"], "operationId": "op-bd-plan-a",
    })["plan"]
    plan_b = ok(client, "POST", "/api/plans", {
        "content": {"title": "计划 B", "goal": "完成 B 主题的实验",
                    "steps": [{"id": "s1", "title": "步骤 B"}]},
        "topicId": topic_b["id"], "operationId": "op-bd-plan-b",
    })["plan"]
    memory_a = ok(client, "POST", "/api/memories", {
        "kind": "preference", "content": f"用户偏好先看波形再改代码 {SENTINEL_MEM_A}",
        "sourceRef": f"capture:{rec_a['id']}", "scope": "topic", "topicId": topic_a["id"],
    })["memory"]
    memory_b = ok(client, "POST", "/api/memories", {
        "kind": "preference", "content": f"只在 B 主题适用的偏好 {SENTINEL_MEM_B}",
        "sourceRef": f"capture:{rec_b['id']}", "scope": "topic", "topicId": topic_b["id"],
    })["memory"]
    # 知识关系：captureA --related--> planA（正例用）
    ok(client, "POST", "/api/knowledge-relations", {
        "sourceRef": f"capture:{rec_a['id']}", "targetRef": f"plan:{plan_a['id']}",
        "type": "related", "basis": "同属一次实验记录",
    })
    return {
        "recA": rec_a["id"], "recB": rec_b["id"],
        "topicA": topic_a["id"], "topicB": topic_b["id"],
        "planA": plan_a["id"], "planB": plan_b["id"],
        "memoryA": memory_a["id"], "memoryB": memory_b["id"],
    }


def counts(client):
    plans = len(ok(client, "GET", "/api/plans?limit=100")["items"])
    memories = len(ok(client, "GET", "/api/memories?limit=100")["items"])
    return plans, memories


# --------------------------------------------------------------------------
# 阶段 A：默认（两道 MCP 闸门关闭）——数据访问边界与每轮出站授权
# --------------------------------------------------------------------------
def phase_default(log: Log, results: Results, work):
    log.write("")
    log.write("=" * 78)
    log.write("阶段 A · 默认闸门（第三方 MCP 关闭）：数据边界 + 每轮出站声明")
    log.write("=" * 78)
    client, proc, app_log, _base = start_server(log, work, allow_mcp=False)
    try:
        client.login()
        ok(client, "PUT", "/api/settings/ai", {
            "name": "fixture", "baseUrl": f"http://127.0.0.1:{MODEL_PORT[0]}/v1",
            "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
        })
        fx = seed(client)
        log.write(f"# 夹具 {json.dumps(fx, ensure_ascii=False)}")
        plans_before, memories_before = counts(client)

        # ---- 1. 关闭记忆：所有轮次都不含合成记忆 ----------------------------
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: internal.search_captures|{{"query":"{SENTINEL_REC_A}"}}',
            "useMemory": False,
        })
        packets = packets_since(0)
        codes = step_codes(payload)
        evidence = memory_evidence(packets)
        refs_round2 = all_refs(packets[1]) if len(packets) > 1 else set()
        categories_round2 = [
            entry.get("categories") for entry in
            ((packets[1]["payload"].get("previousResults") or []) if len(packets) > 1 else [])
            if isinstance(entry, dict)
        ]
        results.check("A1", "关闭记忆：工具结果进入第 2 次模型请求（恰好 2 包）",
                      status == 200 and len(packets) == 2 and packets[1]["previousCount"] == 1,
                      f"status={status} 包数={len(packets)} previousCount="
                      f"{[p['previousCount'] for p in packets]}")
        results.check("A1", "关闭记忆：所有包都不含记忆 ref / 记忆类别 / 合成标记",
                      evidence == [], f"证据={evidence}")
        results.check("A1", "关闭记忆：第 2 包的记录来源被结构化保留（category=record）",
                      any(c == ["record"] for c in categories_round2)
                      and any(r.startswith("capture:") for r in refs_round2),
                      f"categories={categories_round2} refs={sorted(refs_round2)}")
        results.check("A1", "关闭记忆：search_captures 仍能检索到真实普通记录（正例）",
                      codes and codes[0][1] == "allowed" and codes[0][2] == "ok"
                      and any(r == f"capture:{fx['recA']}" for r in refs_round2),
                      f"steps={codes} refs={sorted(refs_round2)}")

        # ---- 2. 开启记忆：记忆来源可以进入（同一工具，行为随授权变化） --------
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: internal.search_captures|{{"query":"SENTINEL"}}',
            "useMemory": True,
        })
        packets = packets_since(0)
        refs_round2 = all_refs(packets[1]) if len(packets) > 1 else set()
        results.check("A2", "开启记忆：授权后记忆来源按类别进入工具结果",
                      status == 200 and len(packets) == 2
                      and any(r == f"memory:{fx['memoryA']}" for r in refs_round2)
                      and SENTINEL_MEM_A in packet_text(packets[1]),
                      f"status={status} refs={sorted(refs_round2)}")

        # ---- 3. 记忆专用工具：未授权→拒绝；授权→只有本主题内的记忆 ------------
        reset_packets()
        status, payload = agent(client, {
            "input": 'USE: internal.search_memories|{"query":"SENTINEL"}', "useMemory": False,
        })
        packets = packets_since(0)
        codes = step_codes(payload)
        results.check("A3", "关闭记忆时记忆专用工具被拒（两层：集合外 / 记忆未授权）且 0 条记忆外发",
                      status == 200 and codes and codes[0][1] == "denied"
                      and codes[0][3] in ("memory_access_denied", "tool_not_authorized")
                      and memory_evidence(packets) == []
                      and not any(entry.get("tool") == "internal.search_memories"
                                  for entry in (packets[0]["payload"].get("availableTools") or [])),
                      f"steps={codes} 证据={memory_evidence(packets)} "
                      f"菜单含记忆工具={any(e.get('tool') == 'internal.search_memories' for e in (packets[0]['payload'].get('availableTools') or []))}")

        reset_packets()
        status, payload = agent(client, {
            "input": 'USE: internal.search_memories|{"query":"SENTINEL"}',
            "useMemory": True, "topicId": fx["topicA"],
        })
        packets = packets_since(0)
        text = packet_text(packets[1]) if len(packets) > 1 else ""
        results.check("A4", "开启记忆 + 绑定主题：记忆工具只返回本主题内的记忆",
                      status == 200 and SENTINEL_MEM_A in text and SENTINEL_MEM_B not in text,
                      f"status={status} 含A={SENTINEL_MEM_A in text} 含B={SENTINEL_MEM_B in text}")

        # ---- 4. 省略主题范围：模型不传 topicId，仍被限制在签发主题内 -----------
        reset_packets()
        status, payload = agent(client, {
            "input": 'USE: internal.search_captures|{"query":"SENTINEL"}',
            "useMemory": False, "topicId": fx["topicA"],
        })
        packets = packets_since(0)
        refs_round2 = all_refs(packets[1]) if len(packets) > 1 else set()
        text = packet_text(packets[1]) if len(packets) > 1 else ""
        in_scope = {f"capture:{fx['recA']}", f"topic:{fx['topicA']}", f"plan:{fx['planA']}"}
        out_scope = {f"capture:{fx['recB']}", f"topic:{fx['topicB']}", f"plan:{fx['planB']}"}
        results.check("A5", "省略主题参数时实际查询仍被限制在签发主题内",
                      status == 200 and in_scope & refs_round2
                      and not (out_scope & refs_round2)
                      and SENTINEL_REC_B not in text and SENTINEL_TOPIC_B not in text,
                      f"命中={sorted(in_scope & refs_round2)} 越界={sorted(out_scope & refs_round2)} "
                      f"refs={sorted(refs_round2)}")

        # ---- 5. 超出主题范围：显式传别的主题/计划 → 拒绝 -----------------------
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: internal.get_topic|{{"topicId":"{fx["topicB"]}"}}',
            "useMemory": False, "topicId": fx["topicA"],
        })
        codes_topic = step_codes(payload)
        topic_packets = packets_since(0)
        reset_packets()
        status2, payload2 = agent(client, {
            "input": f'USE: internal.get_plan|{{"planId":"{fx["planB"]}"}}',
            "useMemory": False, "topicId": fx["topicA"],
        })
        codes_plan = step_codes(payload2)
        packets = topic_packets + packets_since(0)
        leaked = [p["index"] for p in packets if SENTINEL_TOPIC_B in packet_text(p)]
        results.check("A6", "超出主题范围的主题/计划被拒（data_scope_denied）且无越界内容",
                      status == 200 and status2 == 200
                      and codes_topic and codes_topic[0][3] == "data_scope_denied"
                      and codes_plan and codes_plan[0][3] == "data_scope_denied" and leaked == [],
                      f"topic={codes_topic} plan={codes_plan} 越界包={leaked}")

        # ---- 6. 知识关系工具：正例 -------------------------------------------
        reset_packets()
        status, payload = agent(client, {
            "input": f'TWICE: internal.search_knowledge|{{"node":"capture:{fx["recA"]}"}}'
                     f'||internal.get_related_knowledge|{{"ref":"capture:{fx["recA"]}"}}',
            "useMemory": False, "maxSteps": 3,
        })
        packets = packets_since(0)
        codes = step_codes(payload)
        categories = [
            entry.get("categories")
            for packet in packets for entry in (packet["payload"].get("previousResults") or [])
            if isinstance(entry, dict)
        ]
        results.check("A7", "知识关系工具正例可用，来源类别标记为 graph",
                      status == 200 and len(codes) == 2
                      and all(code[2] == "ok" for code in codes)
                      and any(category == ["graph"] for category in categories),
                      f"steps={codes} categories={categories}")

        results.check("A8", "多轮工具调用：每一轮都是一次新的声明式模型请求（3 包 / 2 次工具）",
                      len(packets) == 3 and [p["previousCount"] for p in packets] == [0, 1, 2],
                      f"包数={len(packets)} previousCount={[p['previousCount'] for p in packets]}")

        reset_packets()
        status, payload = agent(client, {
            "input": f'TWICE: internal.search_captures|{{"query":"SENTINEL"}}'
                     f'||internal.search_experiences|{{"query":"SENTINEL"}}',
            "useMemory": False, "maxSteps": 3,
        })
        packets = packets_since(0)
        structured = all(
            isinstance(entry, dict) and entry.get("tool") and "result" in entry
            and isinstance(entry.get("categories"), list) and entry.get("trust") in ("untrusted", "verified")
            for packet in packets[1:]
            for entry in (packet["payload"].get("previousResults") or [])
        )
        results.check("A8", "第 2、3 包的工具结果带 tool/categories/trust 结构（不是拼好的字符串）",
                      status == 200 and len(packets) == 3 and structured,
                      f"status={status} 包数={len(packets)} structured={structured}")
        results.check("A8", "多轮（3 包）全程关闭记忆：每一包都不含记忆派生内容",
                      memory_evidence(packets) == [], f"证据={memory_evidence(packets)}")

        # ---- 7. 统一伙伴 recall 走同一套边界 ---------------------------------
        reset_packets()
        status, payload = client.request("POST", "/api/ai/chat", {
            "input": f'USE: internal.search_captures|{{"query":"SENTINEL"}}',
            "intent": "recall", "useMemory": False,
        })
        packets = packets_since(0)
        evidence = memory_evidence(packets)
        steps = payload.get("steps") if isinstance(payload, dict) else None
        results.check("A9", "统一伙伴 recall：关闭记忆时所有包都不含记忆派生内容",
                      status in (200, 500) and evidence == [],
                      f"status={status} 包数={len(packets)} 证据={evidence} steps={steps}")
        results.check("A9", "统一伙伴 recall：工具结果以结构化类别进入第 2 包",
                      len(packets) >= 2 and any(
                          isinstance(entry, dict) and entry.get("categories") == ["record"]
                          for entry in (packets[1]["payload"].get("previousResults") or [])),
                      f"包数={len(packets)}")

        # ---- 8. 候选草案不获得正式写入权限 -----------------------------------
        reset_packets()
        status, payload = agent(client, {
            "input": 'TWICE: internal.propose_plan|{"title":"草案","goal":"目标","steps":["第一步"]}'
                     f'||internal.propose_memory|{{"kind":"goal","content":"候选内容",'
                     f'"sourceRef":"capture:{fx["recA"]}"}}',
            "useMemory": False, "maxSteps": 3,
        })
        codes = step_codes(payload)
        plans_after, memories_after = counts(client)
        results.check("A10", "L1 草案工具只产出草案，业务条数不变（无正式写入权限）",
                      status == 200 and len(codes) == 2 and all(code[2] == "ok" for code in codes)
                      and (plans_after, memories_after) == (plans_before, memories_before),
                      f"steps={codes} plans {plans_before}->{plans_after} "
                      f"memories {memories_before}->{memories_after}")
        log.write(f"# 阶段 A 外部 MCP 接收计数（应恒为 0）：{json.dumps(RECEIPTS.snapshot(), ensure_ascii=False)}")
        results.check("A11", "默认闸门：整阶段外部 MCP 接收计数为 0",
                      RECEIPTS.total() == 0, f"计数={RECEIPTS.snapshot()}")
    finally:
        proc.terminate()
        proc.wait(10)
        app_log.close()


# --------------------------------------------------------------------------
# 阶段 B：两道 MCP 闸门打开（受控测试）——出站拒发与外部结果
# --------------------------------------------------------------------------
def phase_gates_open(log: Log, results: Results, work, mcp_port: int):
    log.write("")
    log.write("=" * 78)
    log.write("阶段 B · 两道闸门打开（受控测试）：结果里的记忆引用必须被出站门禁拒发")
    log.write("=" * 78)
    client, proc, app_log, _base = start_server(log, work, allow_mcp=True, allow_mcp_write=True)
    try:
        client.login()
        ok(client, "PUT", "/api/settings/ai", {
            "name": "fixture", "baseUrl": f"http://127.0.0.1:{MODEL_PORT[0]}/v1",
            "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
        })
        fx = seed(client)
        server = ok(client, "POST", "/api/mcp/servers", {
            "name": "boundary-mcp", "endpoint": f"http://127.0.0.1:{mcp_port}/mcp",
        })["server"]
        ok(client, "POST", f"/api/mcp/servers/{server['id']}/test")
        leak_id = f"mcp.{server['id']}.leak"
        echo_id = f"mcp.{server['id']}.echo"

        # ---- 合法受控的外部调用：恰好 1 次，且结果以 tool_result 类别回灌 ------
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: {echo_id}|{{"text":"once"}}', "useMcp": True, "useMemory": False,
        })
        packets = packets_since(0)
        codes = step_codes(payload)
        results.check("B1", "受控合法外部调用恰好执行 1 次（接收计数 == 1）",
                      status == 200 and RECEIPTS.of("echo") == 1 and codes and codes[0][2] == "ok",
                      f"计数={RECEIPTS.snapshot()} steps={codes}")
        results.check("B1", "外部结果以 tool_result 类别进入第 2 包",
                      len(packets) == 2 and any(
                          isinstance(entry, dict) and "tool_result" in (entry.get("categories") or [])
                          for entry in (packets[1]["payload"].get("previousResults") or [])),
                      f"包数={len(packets)}")

        # ---- 外部结果夹带 memory: 引用 + 本轮未授权记忆 → 该结果必须被扣留 ----
        # TASK-009C-01D 任务 B 后：可识别的记忆派生结果在「进入下一轮之前」被扣留，
        # 不是整轮拒发；被扣留的事实会写进 withheld 并在载荷里给出条数提示。
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: {leak_id}|{{"text":"{fx["memoryA"]}"}}',
            "useMcp": True, "useMemory": False,
        })
        packets = packets_since(0)
        error_code = (payload or {}).get("error") if isinstance(payload, dict) else None
        withheld = payload.get("withheld") if isinstance(payload, dict) else None
        results.check("B2", "工具结果夹带记忆引用、本轮未授权记忆 → 记忆内容被扣留，不进第 2 包",
                      status == 200 and len(packets) == 2 and memory_evidence(packets) == []
                      and bool(withheld),
                      f"status={status} 包数={len(packets)} error={error_code} withheld={withheld} "
                      f"计数={RECEIPTS.snapshot()}")
        results.check("B2", "外部调用本身确实发生过（接收 1 次），是「结果不许出站」而不是「不许调用」",
                      RECEIPTS.of("leak") == 1, f"计数={RECEIPTS.snapshot()}")

        # ---- 关闭记忆时，正常外部结果仍可回灌（证明拒发不是一刀切） -----------
        RECEIPTS.reset()
        reset_packets()
        status, payload = agent(client, {
            "input": f'USE: {echo_id}|{{"text":"ordinary"}}', "useMcp": True, "useMemory": False,
        })
        packets = packets_since(0)
        evidence = memory_evidence(packets)
        results.check("B3", "不含记忆引用的外部结果正常回灌（2 包，无记忆证据）",
                      status == 200 and len(packets) == 2 and evidence == []
                      and RECEIPTS.of("echo") == 1,
                      f"status={status} 包数={len(packets)} 证据={evidence} "
                      f"计数={RECEIPTS.snapshot()}")
        log.write(f"# 阶段 B 外部 MCP 接收计数：{json.dumps(RECEIPTS.snapshot(), ensure_ascii=False)}")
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
    log.write("P0-01B 证据 · 工具回灌的数据访问边界 + 每轮出站授权（TASK-009C-01B）")
    log.write(f"仓库={ROOT}")
    log.write(f"python={sys.version.split()[0]} node={NODE_VERSION[0]}")
    log.write("说明：所有断言都基于模型桩真实收到的请求包（PACKETS）与 MCP 桩的独立接收计数。")
    with TemporaryDirectory(prefix="shinian-boundary-a-") as work_a, \
         TemporaryDirectory(prefix="shinian-boundary-b-") as work_b, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model, \
         ThreadingHTTPServer(("127.0.0.1", 0), McpServer) as mcp:
        MODEL_PORT[0] = model.server_port
        Thread(target=model.serve_forever, daemon=True).start()
        Thread(target=mcp.serve_forever, daemon=True).start()
        try:
            phase_default(log, results, work_a)
            phase_gates_open(log, results, work_b, mcp.server_port)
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
