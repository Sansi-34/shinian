"""P0-01 统一出站授权验收（TASK-009C-01）。

全部使用：隔离实例（临时业务库 / 控制库 / 主密钥）+ 本地模型协议捕获桩 + 真实 HTTP。

三层证据，缺一不可：
 1. **HTTP 层**：`/api/ai/respond`、`/api/ai/chat`、`/api/ai/assist-capture/stream`、
    `/api/ai/plan-drafts`、`/api/ask/*`、`/api/ai/agent` 真实跑一遍。断言的是**捕获桩收到的
    完整请求体**里没有受禁止的合成标记，而不是任何中间变量。
 2. **传输层**：用真实 `ContextEngine` 组装载荷，再经真实 `callModel` 打到本地桩；
    覆盖「缺授权 / 封条不符 / 账本撒谎 / 声明撒谎 / 显式记忆 / 图谱 / 规划 / 停用 / 删除」。
 3. **研究链路形状**：`researchEngine` 把上下文压成 `- [memory] 标题` 这种自然语言摘要，
    JSON 结构扫描看不到它；这里用同样的载荷形状证明它同样被拦截。

合成标记（`ZXQ-MEM-7731`）**只**写入记忆与记忆派生数据，绝不写进用户输入、念头原文、
尝试步骤或计划内容。因此它一旦出现在出站请求体里，就只可能来自记忆。

运行：
  $env:NO_PROXY='127.0.0.1,localhost'; $env:no_proxy='127.0.0.1,localhost'
  python -u scripts/test_outbound_authorization.py
"""
import json
import os
import re
import socket
import subprocess
import sys
import urllib.request
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.error import HTTPError
from urllib.request import ProxyHandler

from common import Checker, Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]
MARK = "ZXQ-MEM-7731"
# 第二条合成标记：只写进「长期记忆里的知识条目」，用来单独证明检索路径也被授权控制。
MARK_KNOW = "ZXQ-MEM-7732"
FORBIDDEN_MARKS = (MARK, MARK_KNOW)

# ---- 本地模型协议捕获桩：记录每一个真实出站请求体 ------------------------------
CAPTURED = []


def flatten(content):
    """OpenAI 兼容端点里 content 可能是字符串，也可能是 parts 数组。"""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(part.get("text") or "")
            else:
                parts.append(str(part))
        return "".join(parts)
    return json.dumps(content, ensure_ascii=False)


def stub_reply(user_text):
    """按协议形状返回桩回答；只认结构，不认内容。"""
    if "制定可编辑规划草案" in user_text:
        return json.dumps({"title": "桩草案", "goal": "桩目标",
                           "steps": [{"id": "hse", "title": "桩步骤"}]}, ensure_ascii=False)
    if "请回答用户关于他自己过去经历的问题" in user_text:
        return json.dumps({"summary": "桩摘要", "points": [], "contradictions": [],
                           "missing": ["桩：没有足够依据"], "insufficientEvidence": True},
                          ensure_ascii=False)
    return json.dumps({"answer": "桩回答", "sourceRefs": []}, ensure_ascii=False)


class StubServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # 客户端提前断开（流式/取消）属正常现象，不打印噪声栈。
        pass


class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {}
        messages = body.get("messages") or []
        user = "\n".join(flatten(m.get("content")) for m in messages if m.get("role") == "user")
        system = "\n".join(flatten(m.get("content")) for m in messages if m.get("role") == "system")
        CAPTURED.append({
            "path": self.path,
            "bytes": len(raw.encode()),
            "raw": raw,
            "user": user,
            "system": system,
            "stream": bool(body.get("stream")),
        })

        reply = stub_reply(user + "\n" + system)
        if body.get("stream"):
            chunks = [
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]},
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {"content": reply}, "finish_reason": None}]},
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}},
            ]
            payload = "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks)
            payload += "data: [DONE]\n\n"
            raw_out = payload.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(raw_out)))
            self.end_headers()
            self.wfile.write(raw_out)
            return

        raw_out = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": reply},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw_out)))
        self.end_headers()
        self.wfile.write(raw_out)


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def server_env(work, port):
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(Path(work) / "outbound.sqlite"),
           "SHINIAN_CONTROL_DB": str(Path(work) / "outbound-control.sqlite"),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


class Server:
    """可启停的隔离实例（同一套临时库，用于「停用/删除后仍不回来」的验证）。"""

    def __init__(self, work):
        self.work = work
        self.proc = None
        self.log = None
        self.base = None
        self.client = None

    def start(self):
        port = free_port()
        self.log = (Path(self.work) / f"app-{port}.log").open("w+", encoding="utf-8")
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
            env=server_env(self.work, port), stdout=self.log, stderr=subprocess.STDOUT,
        )
        self.base = f"http://127.0.0.1:{port}"
        self.client = Client(self.base)
        self.client.opener.add_handler(ProxyHandler({}))
        for _ in range(400):
            try:
                if self.client.get("/api/session/check")[0] == 401:
                    self.client.login()
                    return self
            except OSError:
                pass
            if self.proc.poll() is not None:
                self.log.seek(0)
                raise AssertionError("服务未就绪：\n" + self.log.read())
            sleep(0.05)
        raise AssertionError("服务未就绪")

    def stop(self):
        if self.proc is not None:
            self.proc.terminate()
            self.proc.wait(30)
            self.proc = None
        if self.log is not None:
            self.log.close()
            self.log = None

    def log_text(self):
        if self.log is not None:
            self.log.flush()
            return Path(self.log.name).read_text(encoding="utf-8", errors="replace")
        return ""


def ok(client, method, path, body=None, expected=(200, 201)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {json.dumps(payload, ensure_ascii=False)[:400]}"
    return payload


def raw_post(client, path, body, timeout=60):
    """发原始请求并返回 (status, text)：流式端点不能按 JSON 解析。"""
    req = urllib.request.Request(
        client.base + path, data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        with client.opener.open(req, timeout=timeout) as res:
            return res.status, res.read().decode("utf-8", "replace")
    except HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


# ---- 传输层驱动器（临时生成，绝对路径 import 仓库源码） -----------------------
DRIVER = r'''
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.SHINIAN_ROOT;
const spec = (rel) => pathToFileURL(path.join(root, rel)).href;

const db = await import(spec('src/db/db.ts'));
const engine = await import(spec('src/server/contextEngine.ts'));
const guard = await import(spec('src/server/outboundGuard.ts'));
const provider = await import(spec('src/server/aiProvider.ts'));

const scenario = JSON.parse(process.argv[2]);
const mark = process.env.PROBE_MARK;
const result = { kind: scenario.kind };

let system = 'probe-system';
let prompt = '';
let attestation = null;

if (scenario.kind === 'context') {
  const bundle = db.runWithTenant(db.defaultTenant, () => engine.buildContext({
    query: scenario.query,
    mode: scenario.mode,
    scene: scenario.scene,
    topicId: scenario.topicId ?? null,
    planId: null,
    explicitRefs: scenario.explicitRefs,
    useMemory: scenario.useMemory,
    requestId: 'probe-' + Date.now().toString(36),
  }));
  prompt = JSON.stringify({ context: engine.contextPayload(bundle), request: scenario.query });
  result.scene = bundle.policy.scene;
  result.allowMemory = bundle.grant.allowMemory;
  result.sentRefs = bundle.ledger.sentRefs;
  result.withheld = bundle.ledger.withheld;
  result.memorySent = bundle.ledger.memorySent;
  result.items = bundle.items.map((item) => ({ ref: item.ref, section: item.section, memoryDerived: item.memoryDerived === true }));
  result.topicState = bundle.topicState === null ? null : {
    memoryDerived: bundle.topicState.memoryDerived,
    decisions: bundle.topicState.confirmedDecisions.length,
    plan: bundle.topicState.latestPlan === null ? null : bundle.topicState.latestPlan.id,
    attempts: bundle.topicState.recentAttempts.length,
    openQuestions: bundle.topicState.openQuestions.length,
  };
  result.disclosure = (() => {
    const d = engine.contextDisclosure(bundle, ['memory:not-sent', ...bundle.ledger.sentRefs.slice(0, 1)]);
    return { sent: d.sent.length, cited: d.cited, rejected: d.rejectedCitations,
             candidates: d.candidates.length,
             withheld: d.candidates.filter((c) => c.status === 'withheld').map((c) => c.ref) };
  })();
  const declaration = engine.contextDeclaration(bundle, 'probe.context');
  if (scenario.attest === 'context') {
    attestation = engine.attestContext({ bundle, system, prompt, channel: 'probe.context' });
  } else if (scenario.attest === 'none') {
    attestation = null;
  } else if (scenario.attest === 'ledger-empty') {
    attestation = guard.declareOutbound({
      system, prompt, declaration, grant: bundle.grant,
      ledger: { ...bundle.ledger, sentRefs: [], memorySent: false },
    });
  } else if (scenario.attest === 'memory-bluff') {
    // 声明里主动写「含记忆」但没有 ContextEngine 授权 -> 必须被记忆闸门拒绝
    attestation = guard.declareOutbound({
      system, prompt, grant: null, ledger: null,
      declaration: { channel: 'probe.bluff', sources: ['user_input', 'memory'], refs: [], memoryDerived: true },
    });
  } else if (scenario.attest === 'seal-mismatch') {
    attestation = engine.attestContext({ bundle, system, prompt: prompt + ' ', channel: 'probe.context' });
  } else if (scenario.attest === 'declaration-short') {
    attestation = guard.declareOutbound({
      system, prompt, grant: bundle.grant, ledger: bundle.ledger,
      declaration: { channel: 'probe.short', sources: ['user_input'], refs: [], memoryDerived: false },
    });
  }
} else if (scenario.kind === 'research-shape') {
  // 复刻 researchEngine 的外发形状：上下文被压成自然语言摘要（JSON 结构扫描看不到）。
  prompt = JSON.stringify({
    question: scenario.query,
    mode: 'personalized',
    sources: [{ key: 'ext-1', title: '外部来源', excerpt: '公开资料摘要' }],
    personalContext: `- [memory] ${mark} 时钟源决定\n- [record] 定时器预分频`,
    note: 'personalContext 仅用于判断相关性',
  });
  result.promptIsJson = true;
  if (scenario.attest === 'declare-no-memory') {
    // 调用点撒谎：声明里说「不含记忆」，但载荷其实是记忆派生摘要。
    attestation = guard.declareOutbound({
      system, prompt, grant: null, ledger: null,
      declaration: { channel: 'probe.lie', sources: ['user_input', 'record'], refs: [], memoryDerived: false },
    });
  }
} else if (scenario.kind === 'renamed-memory') {
  // 「把记忆改个名字」的绕过尝试：去掉 memory 字样，但内容仍是记忆。
  prompt = JSON.stringify({
    question: scenario.query,
    topicDecisions: [{ id: 'dec-1', content: `${mark} 已确认决定：时钟源固定使用 HSE` }],
    previousSummary: `${mark} 历史摘要`,
  });
  result.promptIsJson = true;
}

const evidence = guard.inspectOutboundPayload(prompt);
result.markers = evidence.markers;
result.evidencePersonal = evidence.personal;
result.evidenceMemoryDerived = evidence.memoryDerived;
result.promptHasMark = prompt.includes(mark);

try {
  const response = await provider.callModel({
    apiKey: 'probe-key', baseUrl: process.env.PROBE_MODEL_BASE + '/v1',
    modelId: 'fixture', allowLocal: true,
  }, {
    system, prompt,
    maxOutputTokens: 32, temperature: 0, timeoutMs: 20000,
    ...(attestation ? { outbound: attestation } : {}),
  });
  result.sent = true;
  result.reply = response.text.slice(0, 40);
  result.returnedOutbound = response.outbound;
} catch (error) {
  result.sent = false;
  result.denied = error?.error ?? error?.name ?? String(error);
  result.deniedStatus = error?.status ?? null;
  result.deniedDetails = error?.details ?? null;
}

console.log('PROBE_RESULT ' + JSON.stringify(result));
'''


def run_driver(work, stub_base, scenario):
    script = Path(work) / "probe.mts"
    script.write_text(DRIVER, encoding="utf-8")
    env = {**os.environ, "SHINIAN_ROOT": str(ROOT), "PROBE_MODEL_BASE": stub_base,
           "PROBE_MARK": MARK,
           "DATABASE_URL": str(Path(work) / "outbound.sqlite"),
           "SHINIAN_CONTROL_DB": str(Path(work) / "outbound-control.sqlite"),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key"),
           "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost"}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    proc = subprocess.run(["node", "--import", "tsx", str(script), json.dumps(scenario)],
                          cwd=ROOT, env=env, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=240)
    for line in proc.stdout.splitlines():
        if line.startswith("PROBE_RESULT "):
            result = json.loads(line[len("PROBE_RESULT "):])
            # 附带 driver 的 stderr，便于断言「出站拒绝确实写入了日志」。
            result["_stderr"] = proc.stderr or ""
            return result
    raise AssertionError(
        f"驱动器未返回结果：\nstdout={proc.stdout[-2000:]}\nstderr={proc.stderr[-4000:]}"
    )


REF_RE = re.compile(
    r'"(?:ref|sourceRef)"\s*:\s*"((?:memory|attempt|plan|topic|capture|experience|resource):[A-Za-z0-9_-]{1,200})"'
)


def refs_in_payload(text):
    """从真实出站请求体（或其中的 user 内容）解析结构化引用。

    抓到的是 HTTP 请求体时，先取出 user 消息的文本——那才是模型真正看到的载荷；
    直接对请求体做正则会被 JSON 转义（`\\"ref\\"`）挡住。
    """
    try:
        envelope = json.loads(text)
    except json.JSONDecodeError:
        envelope = None
    if isinstance(envelope, dict) and isinstance(envelope.get("messages"), list):
        text = "\n".join(
            flatten(m.get("content")) for m in envelope["messages"]
            if isinstance(m, dict) and m.get("role") == "user"
        )
    refs = set(REF_RE.findall(text))
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return refs
    context = (data.get("context") or {}) if isinstance(data, dict) else {}
    state = (context.get("topicState") or {}) if isinstance(context, dict) else {}
    for decision in state.get("confirmedDecisions") or []:
        if isinstance(decision, dict) and isinstance(decision.get("id"), str):
            refs.add(f"memory:{decision['id']}")
    return refs


def leaked(entries):
    """出站请求体里出现了受禁止的合成标记（记忆侧的两条标记都不允许）。"""
    return [entry for entry in entries if any(mark in entry["raw"] for mark in FORBIDDEN_MARKS)]


def brief(entries, limit=2):
    """脱敏截断：只留出站请求的路径/字节数与用户正文片段，不打印个人内容。"""
    out = []
    for entry in entries[:limit]:
        out.append({
            "path": entry["path"], "bytes": entry["bytes"],
            "hasMark": MARK in entry["raw"],
            "memoryRefs": sorted(r for r in refs_in_payload(entry["raw"]) if r.startswith("memory:")),
            "sectionMemory": '"section":"memory"' in entry["raw"],
            "userHead": entry["user"][:120].replace(MARK, "<REDACTED>"),
        })
    return json.dumps(out, ensure_ascii=False)[:900]


def main():
    checker = Checker()
    with TemporaryDirectory(prefix="shinian-outbound-test-") as work, \
            StubServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        stub_base = f"http://127.0.0.1:{model.server_port}"
        server = Server(work)
        try:
            server.start()
            client = server.client
            ok(client, "PUT", "/api/settings/ai", {
                "name": "fixture", "baseUrl": stub_base + "/v1", "apiKey": "fixture-model-key",
                "modelId": "fixture", "allowLocal": True,
            })
            # 合成标记只写进记忆（与记忆派生数据），不写进任何业务记录文本。
            cap = ok(client, "POST", "/api/captures", {
                "rawText": "记录：STM32 项目决定只用 HSE 外部晶振",
            })["capture"]
            ref = f"capture:{cap['id']}"
            topic = ok(client, "POST", "/api/topics", {
                "title": "STM32 时钟", "operationId": "ob-t1", "captureIds": [cap["id"]],
            })["topic"]
            plan = ok(client, "POST", "/api/plans", {
                "content": {"title": "时钟配置", "goal": "跑通 HSE",
                            "steps": [{"id": "hse", "title": "改晶振配置"}]},
                "topicId": topic["id"], "operationId": "ob-p1",
            })["plan"]
            decision = ok(client, "POST", "/api/memories", {
                "kind": "decision",
                "content": f"{MARK} 已确认决定：时钟源固定使用 HSE，不用 HSI",
                "sourceRef": ref, "title": "时钟源决定",
            })["memory"]
            knowledge = ok(client, "POST", "/api/memories", {
                "kind": "knowledge", "content": f"{MARK_KNOW} 我使用 STM32F103C8T6 开发板",
                "sourceRef": ref,
            })["memory"]
            ok(client, "POST", "/api/attempts", {
                "step": "改晶振配置", "captureId": cap["id"], "topicId": topic["id"],
                "planStep": {"planId": plan["id"], "stepId": "hse", "revision": plan["revision"]},
                "resultText": "串口无输出", "outcome": "failure",
                "openQuestions": "PLL 倍频参数怎么算", "operationId": "ob-a1",
            })
            # 图谱种子：A 词面命中、B 无词面重合，先用确认关系连起来（业务实体，非记忆）。
            near = ok(client, "POST", "/api/captures", {
                "rawText": "定时器预分频设为 71 时 PWM 频率约 1kHz",
            })["capture"]
            far = ok(client, "POST", "/api/captures", {
                "rawText": "MOS 管击穿后的排查记录：栅极电阻 10 欧",
            })["capture"]
            ok(client, "POST", "/api/knowledge-relations", {
                "sourceRef": f"capture:{near['id']}", "targetRef": f"capture:{far['id']}",
                "type": "related", "basis": "同一次电机驱动调试里人工核对的关系",
            })

            # ================= A · HTTP 层：真实请求体里不能有受禁止标记 =================
            # 这条查询同时命中业务记录（attempt「改晶振配置」）与长期记忆（开发板知识），
            # 所以「记忆被扣留、业务来源照发」可以在同一个请求里对照。
            ASK_LIKE = "开发板 晶振怎么配置？"
            CAPTURED.clear()
            status_respond_off, respond_off = client.post("/api/ai/respond", {
                "mode": "discuss", "input": ASK_LIKE, "useMemory": False,
            })
            checker.check(
                "A1 /api/ai/respond（关闭记忆）真实出站请求体里没有合成标记",
                status_respond_off == 200 and len(CAPTURED) == 1 and not leaked(CAPTURED),
                f"status={status_respond_off} captured={len(CAPTURED)} resp={json.dumps(respond_off, ensure_ascii=False)[:300]} {brief(CAPTURED)}",
            )
            body_off = CAPTURED[0]["user"] if CAPTURED else ""
            checker.check(
                "A2 关闭记忆时业务来源仍然发送（记录进入请求体），记忆引用为零",
                len(refs_in_payload(body_off)) > 0
                and not any(r.startswith("memory:") for r in refs_in_payload(body_off)),
                brief(CAPTURED),
            )
            disclosure = (respond_off or {}).get("sources") or {}
            withheld = [c for c in disclosure.get("candidates", []) if c.get("status") == "withheld"]
            checker.check(
                "A3 /api/ai/respond 返回来源三态：候选 / 实际发送 / 模型引用，并如实标注被扣留的记忆来源",
                isinstance(disclosure.get("candidates"), list)
                and isinstance(disclosure.get("sent"), list)
                and isinstance(disclosure.get("cited"), list)
                and "rejectedCitations" in disclosure
                and any(c.get("section") == "memory" and c.get("memoryDerived") is True
                        for c in withheld)
                and all(not str(ref).startswith("memory:") for ref in disclosure.get("sent") or [])
                and (respond_off or {}).get("outbound", {}).get("allowMemory") is False,
                json.dumps({"sent": disclosure.get("sent"), "withheld": withheld,
                            "outbound": (respond_off or {}).get("outbound")}, ensure_ascii=False)[:520],
            )

            CAPTURED.clear()
            status_respond_on, respond_on = client.post("/api/ai/respond", {
                "mode": "discuss", "input": ASK_LIKE, "useMemory": True,
            })
            body_on = CAPTURED[0]["user"] if CAPTURED else ""
            checker.check(
                "A4 开启记忆：记忆派生来源可以发送（同一请求体里出现标记与 memory 引用）",
                status_respond_on == 200 and len(CAPTURED) == 1 and MARK_KNOW in body_on
                and any(r.startswith("memory:") for r in refs_in_payload(body_on))
                and '"section":"memory"' in body_on
                and (respond_on or {}).get("outbound", {}).get("allowMemory") is True,
                brief(CAPTURED),
            )

            # 统一伙伴入口（companion）：P0-01 的最终边界在传输层，因此即使入口还没接线也不会泄露；
            # 接线后同一个断言依然成立，只是这一次真的发出了请求。
            CAPTURED.clear()
            status_chat, chat = client.post("/api/ai/chat", {
                "input": "这个主题接下来该怎么走？", "intent": "discuss",
                "topicId": topic["id"], "useMemory": False,
            })
            checker.check(
                "A5 /api/ai/chat（关闭记忆）没有发出任何含合成标记的请求",
                not leaked(CAPTURED) and (status_chat in (200, 500)),
                f"status={status_chat} captured={len(CAPTURED)} {brief(CAPTURED)}  {json.dumps(chat, ensure_ascii=False)[:200]}",
            )
            chat_wired = len(CAPTURED) == 1 and not leaked(CAPTURED)

            # 流式辅助记录：这是第二条出站通道，同样必须过门禁。
            CAPTURED.clear()
            status_stream, stream_text = raw_post(client, "/api/ai/assist-capture/stream", {
                "message": "帮我把刚才的调试过程整理成念头草案",
                "history": [{"role": "user", "text": "我在调 STM32 的时钟"},
                            {"role": "assistant", "text": "好的，继续说"}],
            })
            checker.check(
                "A6 /api/ai/assist-capture/stream 真实出站请求体里没有合成标记，且完成了一次流式回答",
                status_stream == 200 and "event: done" in stream_text
                and len(CAPTURED) == 1 and not leaked(CAPTURED)
                and "整理成念头草案" in CAPTURED[0]["user"],
                f"status={status_stream} captured={len(CAPTURED)} sse={stream_text[:160]} {brief(CAPTURED)}",
            )

            # 规划草案（plan-drafts）
            CAPTURED.clear()
            status_draft, draft = client.post("/api/ai/plan-drafts", {
                "prompt": "在这个主题下给出下一步计划", "topicId": topic["id"],
                "operationId": "ob-draft-1",
            })
            draft_body = CAPTURED[0]["user"] if CAPTURED else ""
            checker.check(
                "A7 /api/ai/plan-drafts 请求体里没有合成标记，业务主题/计划来源仍在",
                status_draft in (200, 201) and len(CAPTURED) == 1 and not leaked(CAPTURED)
                and f"topic:{topic['id']}" in refs_in_payload(draft_body)
                and not any(r.startswith("memory:") for r in refs_in_payload(draft_body)),
                f"status={status_draft} captured={len(CAPTURED)} refs={sorted(refs_in_payload(draft_body))} {json.dumps(draft, ensure_ascii=False)[:120]}",
            )

            # 问记录（/api/ask/*）：整条链路只发用户点选的记录，不读记忆。
            CAPTURED.clear()
            candidates = ok(client, "GET",
                            f"/api/ask/candidates?question=%E6%94%B9%E6%99%B6%E6%8C%AF%E9%85%8D%E7%BD%AE"
                            f"&limit=5")
            keys = [c["sourceKey"] for c in candidates["candidates"]][:3]
            preview = ok(client, "POST", "/api/ask/preview", {
                "question": "改晶振配置那次试得怎么样？", "sourceKeys": keys,
            })
            query = ok(client, "POST", "/api/ask/queries", {
                "question": "改晶振配置那次试得怎么样？", "sourceKeys": keys,
                "contextToken": preview["contextToken"], "operationId": "ob-ask-1",
            }, expected=(200, 201, 202))
            ask_id = (query.get("query") or {}).get("id")
            ask_status = None
            for _ in range(200):
                detail = ok(client, "GET", f"/api/ask/queries/{ask_id}")
                ask_status = (detail.get("query") or {}).get("status")
                if ask_status in ("succeeded", "failed", "cancelled", "interrupted"):
                    break
                sleep(0.1)
            ask_body = CAPTURED[0]["user"] if CAPTURED else ""
            checker.check(
                "A8 /api/ask/* 请求体里没有合成标记，用户点选的记录正常发送",
                len(CAPTURED) == 1 and not leaked(CAPTURED)
                and any(key in ask_body for key in keys),
                f"captured={len(CAPTURED)} askStatus={ask_status} keys={keys} {brief(CAPTURED)}",
            )

            # 工具路径（agentLoop）：关闭记忆时工具授权本身也不许读记忆。
            CAPTURED.clear()
            status_agent, agent = client.post("/api/ai/agent", {
                "input": "帮我找一下以前关于晶振配置的记录", "useMemory": False, "maxSteps": 2,
            })
            checker.check(
                "A9 /api/ai/agent（关闭记忆）请求体里没有合成标记",
                status_agent in (200, 400, 500) and not leaked(CAPTURED),
                f"status={status_agent} captured={len(CAPTURED)} {brief(CAPTURED)}",
            )

            # 固定连接测试：没有任何个人来源，未声明也必须能发（证明「默认拒绝」不是一刀切）
            CAPTURED.clear()
            status_test, _conn = client.post("/api/settings/ai/test", {})
            checker.check(
                "A9b /api/settings/ai/test 只发固定测试提示词时正常出站（不含任何合成标记）",
                status_test == 200 and len(CAPTURED) == 1 and not leaked(CAPTURED)
                and "连接测试" in CAPTURED[0]["system"],
                f"status={status_test} captured={len(CAPTURED)} {brief(CAPTURED)}",
            )

            # 预览接口与实际发送一致（来源透明化的服务端事实来源）
            preview_off = ok(client, "POST", "/api/ai/context", {
                "query": "这个主题接下来该怎么走？", "topicId": topic["id"], "useMemory": False,
            })
            state_off = preview_off.get("topicState") or {}
            preview_on = ok(client, "POST", "/api/ai/context", {
                "query": "这个主题接下来该怎么走？", "topicId": topic["id"], "useMemory": True,
            })
            state_on = preview_on.get("topicState") or {}
            decisions_off = state_off.get("confirmedDecisions") or []
            decisions_on = state_on.get("confirmedDecisions") or []
            checker.check(
                "A10 预览与实际一致：关闭记忆时 confirmedDecisions 为空并说明理由，开启时才出现",
                decisions_off == []
                and not any(MARK in d.get("content", "") for d in decisions_off)
                and any(MARK in d.get("content", "") for d in decisions_on)
                and any("授权未发送" in note or "已关闭长期记忆" in note for note in preview_off["notes"]),
                json.dumps({"off": decisions_off, "notes": preview_off["notes"]}, ensure_ascii=False)[:400],
            )
            checker.check(
                "A11 关闭记忆仍保留主题真实业务状态（计划/实践/开放问题），只是不读记忆",
                state_off.get("memoryDerived") is False
                and (state_off.get("latestPlan") or {}).get("id") == plan["id"]
                and len(state_off.get("recentAttempts") or []) >= 1
                and len(state_off.get("openQuestions") or []) >= 1,
                json.dumps({k: state_off.get(k) for k in ("memoryDerived", "latestPlan", "openQuestions")},
                           ensure_ascii=False)[:400],
            )
            # §09：A12 必须按 requestId 绑定到目标业务入口（companion.chat），
            # 不能在整段日志里搜通用关键词——否则单独关掉该通道的成功日志，
            # 会被其它通道（respond/assist/ask…）的日志掩盖，故障注入即可蒙混过关。
            chat_request_id = (
                ((chat.get("disclosure") or {}).get("requestId"))
                or ((chat.get("outbound") or {}).get("requestId"))
            )
            scoped_lines = [
                line for line in server.log_text().splitlines()
                if chat_request_id and str(chat_request_id) in line and "companion.chat" in line
            ]
            chat_sent = ((chat.get("disclosure") or {}).get("sent") or [])
            chat_memory_sent = (chat.get("disclosure") or {}).get("memorySent")
            checker.check(
                "A12 合法 chat 的成功出站记账按 requestId 绑定 companion.chat，且日志不含个人内容"
                "（拒绝记账见 B9）",
                bool(chat_request_id)
                and len(scoped_lines) >= 1
                and all(MARK not in line for line in scoped_lines)
                # 关闭记忆时业务来源照常发送是正确行为；不允许出现的是记忆引用。
                and not any(str(ref).startswith("memory:") for ref in chat_sent)
                and chat_memory_sent is False,
                f"requestId={chat_request_id} scoped={len(scoped_lines)} sent={len(chat_sent)} "
                f"memorySent={chat_memory_sent} tail={server.log_text()[-300:]}",
            )

            server.stop()

            # ================= B · 传输层：真实载荷 + 真实桩 =================
            base_scenario = {
                "kind": "context", "query": "我用的是什么开发板？", "mode": "discuss",
                "scene": "topic_continue", "topicId": topic["id"],
            }

            CAPTURED.clear()
            allowed = run_driver(work, stub_base, {**base_scenario, "useMemory": True, "attest": "context"})
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            b1_body = body
            checker.check(
                "B1 开启记忆：合法来源真的进入出站请求体（带 ref 与 section）",
                allowed["sent"] and len(CAPTURED) == 1 and MARK in body
                and f"memory:{decision['id']}" in refs_in_payload(body)
                and '"section":"memory"' in body
                and any(item["memoryDerived"] for item in allowed["items"]),
                json.dumps({"items": allowed["items"], "refs": sorted(refs_in_payload(body))},
                           ensure_ascii=False)[:500],
            )
            checker.check(
                "B2 ledger.sentRefs 与实际出站请求体完全一致（抓包能对得上账本）",
                refs_in_payload(body) == set(allowed["sentRefs"])
                and set(allowed["sentRefs"]) == set((allowed.get("returnedOutbound") or {}).get("sentRefs") or []),
                json.dumps({"payload": sorted(refs_in_payload(body)), "ledger": allowed["sentRefs"]},
                           ensure_ascii=False)[:500],
            )
            checker.check(
                "B3 来源三态：候选多于实际发送且覆盖模型引用，未发送的引用不会被当成引用",
                allowed["disclosure"]["sent"] == len(allowed["sentRefs"])
                and all(ref in allowed["sentRefs"] for ref in allowed["disclosure"]["cited"])
                and allowed["disclosure"]["rejected"] == ["memory:not-sent"],
                json.dumps(allowed["disclosure"], ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            blocked = run_driver(work, stub_base, {**base_scenario, "useMemory": False, "attest": "context"})
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            b4_body = body
            checker.check(
                "B4 关闭记忆：合成标记不出现在最终出站请求体",
                blocked["sent"] and len(CAPTURED) == 1 and MARK not in body
                and not any(r.startswith("memory:") for r in refs_in_payload(body)),
                brief(CAPTURED),
            )
            checker.check(
                "B5 主题继续不绕过：主题状态仍在，但记忆派生部分被扣留并记账",
                blocked["sent"] and (blocked["topicState"] or {}).get("plan") == plan["id"]
                and (blocked["topicState"] or {}).get("decisions") == 0
                and (blocked["topicState"] or {}).get("memoryDerived") is False
                and any(w["section"] == "memory" for w in blocked["withheld"])
                and any("topic_state.confirmedDecisions" == w["ref"] for w in blocked["withheld"])
                and all(w.get("reason") for w in blocked["withheld"])
                and blocked["memorySent"] is False
                and blocked["allowMemory"] is False,
                json.dumps({"topicState": blocked["topicState"], "withheld": blocked["withheld"]},
                           ensure_ascii=False)[:500],
            )

            CAPTURED.clear()
            planning = run_driver(work, stub_base, {
                **base_scenario, "mode": "plan", "scene": "planning", "useMemory": False, "attest": "context",
            })
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            checker.check(
                "B6 规划链路不绕过：planning 场景出站无记忆标记，业务计划仍可用",
                planning["sent"] and len(CAPTURED) == 1 and MARK not in body
                and f"plan:{plan['id']}" in refs_in_payload(body)
                and planning["scene"] == "planning",
                json.dumps({"refs": sorted(refs_in_payload(body)), "scene": planning["scene"]},
                           ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            graph = run_driver(work, stub_base, {
                "kind": "context", "query": "定时器预分频", "mode": "discuss", "scene": "discussion",
                "useMemory": False, "attest": "context",
            })
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            graph_refs = refs_in_payload(body)
            checker.check(
                "B7 图谱扩展不绕过：graph 来源只含业务实体，无 memory 引用",
                graph["sent"] and len(CAPTURED) == 1 and MARK not in body
                and not any(r.startswith("memory:") for r in graph_refs)
                and '"section":"graph"' in body
                and f"capture:{far['id']}" in graph_refs,
                json.dumps({"refs": sorted(graph_refs)}, ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            explicit = run_driver(work, stub_base, {
                **base_scenario, "useMemory": False, "attest": "context",
                "explicitRefs": [f"memory:{decision['id']}"],
            })
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            checker.check(
                "B8 显式引用 memory:* 在关闭记忆时被拒（显式≠记忆授权）",
                explicit["sent"] and len(CAPTURED) == 1 and MARK not in body
                and not any(r.startswith("memory:") for r in refs_in_payload(body))
                and any(w["ref"] == f"memory:{decision['id']}" for w in explicit["withheld"]),
                json.dumps({"withheld": explicit["withheld"]}, ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            unattested = run_driver(work, stub_base, {**base_scenario, "useMemory": True, "attest": "none"})
            checker.check(
                "B9 缺出站声明 + 结构化个人上下文 → 拒发（0 出站，reason=outbound_grant_missing，且拒绝落日志）",
                (not unattested["sent"]) and unattested["denied"] == "outbound_grant_missing"
                and unattested["deniedStatus"] == 500 and len(CAPTURED) == 0
                and f"memory:{decision['id']}" in (unattested["deniedDetails"] or {}).get("refs", [])
                and "outbound_grant_missing" in unattested.get("_stderr", ""),
                json.dumps({"denied": unattested.get("denied"), "captured": len(CAPTURED),
                            "details": unattested.get("deniedDetails")}, ensure_ascii=False)[:500],
            )

            CAPTURED.clear()
            lie = run_driver(work, stub_base, {**base_scenario, "useMemory": True, "attest": "ledger-empty"})
            checker.check(
                "B10 账本撒谎（sentRefs 清空但载荷有引用）→ 拒发",
                (not lie["sent"]) and lie["denied"] == "outbound_grant_violation" and len(CAPTURED) == 0,
                json.dumps(lie.get("deniedDetails"), ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            short = run_driver(work, stub_base, {**base_scenario, "useMemory": True, "attest": "declaration-short"})
            checker.check(
                "B11 声明漏项（载荷有引用但声明 refs 为空）→ 拒发",
                (not short["sent"]) and short["denied"] == "outbound_grant_violation" and len(CAPTURED) == 0,
                json.dumps(short.get("deniedDetails"), ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            seal = run_driver(work, stub_base, {**base_scenario, "useMemory": False, "attest": "seal-mismatch"})
            checker.check(
                "B12 封条不符（授权校验的字符串 ≠ 实际发送的字符串）→ 拒发",
                (not seal["sent"]) and seal["denied"] == "outbound_grant_violation" and len(CAPTURED) == 0,
                json.dumps(seal.get("deniedDetails"), ensure_ascii=False)[:400],
            )

            CAPTURED.clear()
            bluff = run_driver(work, stub_base, {**base_scenario, "useMemory": False, "attest": "memory-bluff"})
            checker.check(
                "B13 关闭记忆却声明含记忆 → 拒发（outbound_memory_denied，无 ContextEngine 授权）",
                (not bluff["sent"]) and bluff["denied"] == "outbound_memory_denied" and len(CAPTURED) == 0,
                json.dumps(bluff.get("deniedDetails"), ensure_ascii=False)[:400],
            )

            # ---- 研究链路形状（自然语言摘要，JSON 扫描看不到）----
            CAPTURED.clear()
            research = run_driver(work, stub_base, {
                "kind": "research-shape", "query": "我的时钟方案该怎么做", "attest": "none",
            })
            checker.check(
                "B14 research 形状的 `- [memory] 标题` 摘要也会被识别并拒发（不因为换成自然语言而放行）",
                (not research["sent"]) and research["denied"] == "outbound_grant_missing"
                and research["evidenceMemoryDerived"] is True and len(CAPTURED) == 0,
                json.dumps({"markers": research["markers"], "denied": research.get("denied")},
                           ensure_ascii=False)[:400],
            )

            # ---- 改名 + 调用点撒谎：仍然过不去（结构标记与记忆闸门双重把关）----
            CAPTURED.clear()
            renamed = run_driver(work, stub_base, {
                "kind": "research-shape", "query": "时钟方案", "attest": "declare-no-memory",
            })
            checker.check(
                "B15 调用点把「含记忆」的载荷声明成不含记忆 → 仍被记忆闸门拒发（改名字/改声明都不放行）",
                (not renamed["sent"]) and renamed["denied"] == "outbound_memory_denied"
                and len(CAPTURED) == 0,
                json.dumps({"denied": renamed.get("denied"), "markers": renamed["markers"]},
                           ensure_ascii=False)[:500],
            )

            # ---- 已知残留风险（不作为 PASS/FAIL，只如实披露）----
            CAPTURED.clear()
            residual = run_driver(work, stub_base, {
                "kind": "renamed-memory", "query": "时钟方案", "attest": "none",
            })
            residual_blocked = not residual.get("sent")
            CAPTURED.clear()
            print(
                "（已知残留风险）纯自由文本改名且不携带 ref / section / memoryDerived 的载荷："
                f"结构化扫描{'已拦截' if residual_blocked else '无法识别'}。"
                "兜底防线是「记忆只能经 ContextEngine 授权进入」+ 调用点声明契约，需代码评审。"
            )

            # ---- 停用 / 删除后不能从派生路径回来 ----
            server.start()
            client = server.client
            ok(client, "POST", f"/api/memories/{decision['id']}/disable", {"revision": decision["revision"]})
            server.stop()

            CAPTURED.clear()
            disabled = run_driver(work, stub_base, {**base_scenario, "useMemory": True, "attest": "context"})
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            checker.check(
                "B16 停用的记忆不会从主题派生路径回来（仍开启记忆，该条标记不出现）",
                disabled["sent"] and len(CAPTURED) == 1 and MARK not in body
                and f"memory:{decision['id']}" not in refs_in_payload(body),
                brief(CAPTURED),
            )

            server.start()
            client = server.client
            listing = ok(client, "GET", "/api/memories?limit=50")
            current = next(m for m in listing["items"] if m["id"] == knowledge["id"])
            ok(client, "DELETE", f"/api/memories/{knowledge['id']}", {"revision": current["revision"]})
            server.stop()

            CAPTURED.clear()
            deleted = run_driver(work, stub_base, {
                "kind": "context", "query": "我用什么开发板？", "mode": "discuss",
                "scene": "discussion", "topicId": None, "useMemory": True, "attest": "context",
            })
            body = CAPTURED[-1]["user"] if CAPTURED else ""
            checker.check(
                "B17 删除的记忆不会从检索派生路径回来",
                deleted["sent"] and len(CAPTURED) == 1
                and MARK_KNOW not in body
                and f"memory:{knowledge['id']}" not in refs_in_payload(body),
                json.dumps({"refs": sorted(refs_in_payload(body))}, ensure_ascii=False)[:400],
            )

            print(f"\n（信息）/api/ai/chat 入口当前是否已接线出站授权：{'已接线' if chat_wired else '未接线（fail-closed，A5 仍无泄露）'}")

            # ---- 证据输出：同一份载荷，只在记忆开关不同时对照（脱敏）----
            def redact(text):
                out = text
                for mark in FORBIDDEN_MARKS:
                    out = out.replace(mark, "<REDACTED-MARK>")
                return out.replace("\n", " ")[:360]

            print("\n===== 出站请求体证据（来源：本地捕获桩收到的完整请求体，已脱敏）=====")
            print(f"[关闭记忆] hasMark={MARK in b4_body} sectionMemory={'\"section\":\"memory\"' in b4_body} "
                  f"memoryRefs={sorted(r for r in refs_in_payload(b4_body) if r.startswith('memory:'))} "
                  f"refs={sorted(refs_in_payload(b4_body))}")
            print(f"           片段：{redact(b4_body)}")
            print(f"[开启记忆] hasMark={MARK in b1_body} sectionMemory={'\"section\":\"memory\"' in b1_body} "
                  f"memoryRefs={sorted(r for r in refs_in_payload(b1_body) if r.startswith('memory:'))}")
            print(f"           片段：{redact(b1_body)}")
        finally:
            server.stop()
            model.shutdown()

    print()
    okall = checker.report("P0-01 统一出站授权验收")
    return 0 if okall else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
