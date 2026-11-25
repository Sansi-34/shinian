"""TASK-003 AI 协同规划验收。

覆盖 TASK-003 §10 的 18 项要求，外加本轮新增能力：
  步骤完成/跳过/重开（用户确认，AI 无写入路径）、草案来源快照、「先反问」模式。

第 16 项（真正两个账号互不可见）在租户隔离（P2）落地前无法构造，
本文件以 SKIP 明确标注，只验证“归属来自会话、客户端传的 accountId 无效”。
"""
import json
import os
import socket
import sqlite3
import subprocess
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.request import ProxyHandler

from common import Client, TEST_OWNER_ENV, TEST_PASSWORD, TEST_USERNAME

ROOT = Path(__file__).resolve().parents[1]

PROPOSAL = {
    "title": "STM32 入门",
    "goal": "能独立跑通一个外设驱动",
    "steps": [
        {"id": "env", "title": "搭好工具链", "estimatedMinutes": 60},
        {"id": "gpio", "title": "点亮一颗 LED", "dependsOn": ["env"], "estimatedMinutes": 90},
    ],
    "rationale": "依据已选记录：每周可投入时间有限，先做最小可验证的一步。",
    "uncertainty": "课程周次尚未确认。",
}
SINGLE_STEP = {
    "title": "只做第一步",
    "goal": "先验证环境可用",
    "steps": [{"id": "env", "title": "搭好工具链（改过）"}],
}


class Model(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        system, user = (item["content"] for item in request["messages"])
        data = json.loads(user)
        self.calls.append(data)
        clarify_capable = "先反问" in system
        if "规划草案" in system:
            if data.get("request") == "invalid":
                result = {"title": "缺少 goal 与 steps"}
            elif clarify_capable and data.get("request") == "clarify-me":
                result = {"kind": "clarify", "questions": ["每周实际能投入几小时？", "手上有开发板吗？"]}
            elif clarify_capable:
                result = {"kind": "plan", "plan": PROPOSAL}
            else:
                result = PROPOSAL
        else:
            result = {"answer": "ok", "sourceRefs": []}
        raw = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(result)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def spawn(work, db, control, port, with_owner=True):
    env = {**os.environ, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    if with_owner:
        env.update(TEST_OWNER_ENV)
    log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    return proc, log


def serve(work, name):
    """启一个隔离服务并返回 (client, proc, log, base)。"""
    db = Path(work) / f"{name}.sqlite"
    control = Path(work) / f"{name}-control.sqlite"
    port = free_port()
    proc, log = spawn(work, db, control, port)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(ProxyHandler({}))
    for _ in range(120):
        try:
            if client.get("/api/session/check")[0] == 401:
                break
        except OSError:
            pass
        if proc.poll() is not None:
            log.seek(0)
            raise AssertionError("服务未就绪：\n" + log.read())
        sleep(0.05)
    return client, proc, log, base, db


def ok(client, method, path, body=None, expected=(200, 201)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {payload}"
    return payload


def expect_error(client, method, path, body, code, error):
    status, payload = client.request(method, path, body)
    assert status == code, f"{method} {path} 期望 {code} 实际 {status}: {payload}"
    assert payload.get("error") == error, f"{method} {path} 期望 error={error} 实际 {payload}"
    return payload


def plan_count(client):
    return len(client.request("GET", "/api/plans?limit=100")[1]["items"])


def schedule_count(db):
    with closing(sqlite3.connect(db)) as conn:
        return conn.execute("SELECT count(*) FROM schedule_blocks").fetchone()[0]


def draft_count(client):
    return len(client.request("GET", "/api/plan-drafts?limit=100")[1]["items"])


def run(client, base, db, model_base):
    # ---------- 1. 独立记录念头，不产生计划 ----------
    capture = ok(client, "POST", "/api/captures", {"rawText": "想学 STM32，但每周只有几个小时"})["capture"]
    assert plan_count(client) == 0
    print("PASS 1  可以独立记录念头而不创建计划")

    # ---------- 2. 可以有完全没有计划的主题 ----------
    topic = ok(client, "POST", "/api/topics", {
        "title": "STM32 入门", "operationId": "topic-1", "captureIds": [capture["id"]],
    })["topic"]
    assert len(client.request("GET", f"/api/plans?topicId={topic['id']}")[1]["items"]) == 0
    print("PASS 2  主题可以没有任何计划")

    ok(client, "PUT", "/api/settings/ai", {
        "name": "fixture", "baseUrl": model_base + "/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
    })

    # ---------- 4. AI 生成草案不等于创建正式计划 ----------
    gen = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "我想学 STM32，每周只有几个小时", "topicId": topic["id"], "operationId": "gen-1",
    })
    draft = gen["draft"]
    assert draft is not None and draft["status"] == "pending"
    assert plan_count(client) == 0, "AI 生成草案后不应存在正式计划"
    # 来源快照：建议必须能追溯依据
    assert [s["ref"] for s in draft["sources"]] == [f"topic:{topic['id']}"], draft["sources"]
    print("PASS 4  AI 生成草案不创建正式计划，且草案带来源快照")

    # ---------- 5. 接受全部步骤 ----------
    accepted = ok(client, "POST", f"/api/plan-drafts/{draft['id']}/accept", {
        "revision": draft["revision"], "content": PROPOSAL, "operationId": "accept-1",
    })
    plan = accepted["plan"]
    assert len(plan["content"]["steps"]) == 2
    assert plan["status"] == "active"
    assert plan_count(client) == 1
    assert accepted["draft"]["status"] == "accepted"
    print("PASS 5  接受全部步骤成功，草案转 accepted")

    # ---------- 15. 接受计划不自动创建日程 ----------
    assert schedule_count(db) == 0, "接受计划后不应出现日程"
    print("PASS 15 接受计划不会自动创建日程")

    # ---------- 10. 重复确认为幂等 ----------
    replay = ok(client, "POST", f"/api/plan-drafts/{draft['id']}/accept", {
        "revision": draft["revision"], "content": PROPOSAL, "operationId": "accept-1",
    })
    assert replay["replayed"] is True and replay["plan"]["id"] == plan["id"]
    assert plan_count(client) == 1, "重复确认不应产生第二个计划"
    print("PASS 10 重复确认幂等，不产生重复计划")

    # ---------- 6 + 7. 修改后部分接受 ----------
    draft2 = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "只要第一步", "topicId": topic["id"], "operationId": "gen-2",
    })["draft"]
    edited = ok(client, "PATCH", f"/api/plan-drafts/{draft2['id']}", {
        "revision": draft2["revision"], "content": SINGLE_STEP,
    })["draft"]
    assert edited["content"]["steps"] == SINGLE_STEP["steps"]
    partial = ok(client, "POST", f"/api/plan-drafts/{draft2['id']}/accept", {
        "revision": edited["revision"], "content": SINGLE_STEP, "operationId": "accept-2",
    })
    assert [s["id"] for s in partial["plan"]["content"]["steps"]] == ["env"]
    assert plan_count(client) == 2
    print("PASS 6  部分接受只创建用户所选步骤")
    print("PASS 7  用户修改草案后接受成功")

    # ---------- 8. 暂存草案不生成计划 ----------
    before = plan_count(client)
    draft3 = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "先存着", "topicId": topic["id"], "operationId": "gen-3",
    })["draft"]
    defer = ok(client, "POST", f"/api/plan-drafts/{draft3['id']}/defer", {
        "revision": draft3["revision"], "operationId": "defer-1",
    })
    assert defer["draft"]["status"] == "deferred" and defer["plan"] is None
    draft3b = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "也存着", "topicId": topic["id"], "operationId": "gen-3b",
    })["draft"]
    saved = ok(client, "POST", f"/api/plan-drafts/{draft3b['id']}/save", {
        "revision": draft3b["revision"], "operationId": "save-1",
    })
    assert saved["draft"]["status"] == "deferred"
    assert plan_count(client) == before
    print("PASS 8  暂存（defer / save）不生成正式计划")

    # ---------- 9. 拒绝草案不生成计划 ----------
    draft4 = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "不要了", "topicId": topic["id"], "operationId": "gen-4",
    })["draft"]
    rejected = ok(client, "POST", f"/api/plan-drafts/{draft4['id']}/reject", {
        "revision": draft4["revision"], "operationId": "reject-1",
    })
    assert rejected["draft"]["status"] == "rejected" and rejected["plan"] is None
    assert plan_count(client) == before
    print("PASS 9  拒绝草案不生成正式计划")

    # ---------- 11. 版本冲突 ----------
    # 先正常改一次把修订推进到 2，再用旧修订 1 提交，才构成真正的过期写入。
    plan = ok(client, "PATCH", f"/api/plans/{plan['id']}", {
        "revision": plan["revision"], "content": PROPOSAL, "operationId": "bump-1",
    })["plan"]
    expect_error(client, "PATCH", f"/api/plans/{plan['id']}",
                 {"revision": 1, "content": PROPOSAL, "operationId": "stale-1"},
                 409, "revision_conflict")
    expect_error(client, "PATCH", f"/api/plan-drafts/{draft3['id']}",
                 {"revision": 1, "content": PROPOSAL}, 409, "revision_conflict")
    print("PASS 11 并发修改返回 409 revision_conflict")

    # ---------- 13. 暂停 / 恢复 ----------
    paused = ok(client, "POST", f"/api/plans/{plan['id']}/transition",
                {"status": "paused", "revision": plan["revision"], "operationId": "pause-1"})["plan"]
    assert paused["status"] == "paused"
    resumed = ok(client, "POST", f"/api/plans/{plan['id']}/transition",
                 {"status": "active", "revision": paused["revision"], "operationId": "resume-1"})["plan"]
    assert resumed["status"] == "active"
    print("PASS 13 可以暂停与恢复计划")

    # ---------- 12. 非法状态转换 ----------
    done = ok(client, "POST", f"/api/plans/{plan['id']}/transition",
              {"status": "completed", "revision": resumed["revision"], "operationId": "complete-1"})["plan"]
    assert done["status"] == "completed"
    expect_error(client, "POST", f"/api/plans/{plan['id']}/transition",
                 {"status": "paused", "revision": done["revision"], "operationId": "illegal-1"},
                 409, "invalid_plan_transition")
    back = ok(client, "POST", f"/api/plans/{plan['id']}/transition",
              {"status": "active", "revision": done["revision"], "operationId": "reopen-1"})["plan"]
    print("PASS 12 非法状态转换被拒绝")

    # ---------- 步骤决定（本轮新增） ----------
    steps = ok(client, "GET", f"/api/plans/{plan['id']}/steps")
    assert [s["status"] for s in steps["steps"]] == ["open", "open"]
    assert [s["position"] for s in steps["steps"]] == [1, 2]

    attempt = ok(client, "POST", "/api/attempts", {
        "step": "装好 arm-none-eabi-gcc", "captureId": capture["id"], "topicId": topic["id"],
        "planStep": {"planId": plan["id"], "stepId": "env", "revision": back["revision"]},
        "operationId": "attempt-step-1",
    })["attempt"]

    decided = ok(client, "POST", f"/api/plans/{plan['id']}/steps/env/decision", {
        "decision": "done", "revision": back["revision"], "operationId": "step-done-1",
        "attemptId": attempt["id"], "note": "工具链可用",
    })["step"]
    assert decided["status"] == "done" and decided["linkedAttemptId"] == attempt["id"]
    assert len(decided["attempts"]) == 1

    idem = ok(client, "POST", f"/api/plans/{plan['id']}/steps/env/decision", {
        "decision": "done", "revision": back["revision"], "operationId": "step-done-1",
        "attemptId": attempt["id"], "note": "工具链可用",
    })
    assert idem["replayed"] is True

    skipped = ok(client, "POST", f"/api/plans/{plan['id']}/steps/gpio/decision", {
        "decision": "skipped", "revision": back["revision"], "operationId": "step-skip-1",
    })["step"]
    assert skipped["status"] == "skipped"

    reopened = ok(client, "POST", f"/api/plans/{plan['id']}/steps/env/decision", {
        "decision": "reopened", "revision": back["revision"], "operationId": "step-reopen-1",
    })["step"]
    assert reopened["status"] == "open"

    expect_error(client, "POST", f"/api/plans/{plan['id']}/steps/ghost/decision",
                 {"decision": "done", "revision": back["revision"], "operationId": "step-ghost-1"},
                 404, "plan_step_not_found")
    print("PASS +  步骤可标记完成/跳过/重开，重复提交幂等，未知步骤 404")

    # ---------- 14. 放弃计划保留实践记录 ----------
    abandoned = ok(client, "POST", f"/api/plans/{plan['id']}/transition",
                   {"status": "abandoned", "revision": back["revision"], "operationId": "abandon-1"})["plan"]
    assert abandoned["status"] == "abandoned"
    kept = ok(client, "GET", f"/api/attempts/{attempt['id']}")["attempt"]
    assert kept["id"] == attempt["id"] and kept["planId"] == plan["id"]
    print("PASS 14 放弃计划不删除历史实践记录")

    # ---------- 17. AI 输出格式错误时安全失败 ----------
    before = draft_count(client)
    expect_error(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "invalid", "topicId": topic["id"], "operationId": "gen-invalid",
    }, 502, "invalid_response")
    assert draft_count(client) == before, "校验失败时不应落库草案"
    print("PASS 17 AI 输出格式错误安全失败，不产生草案")

    # ---------- 先反问（新增，显式开启） ----------
    before = draft_count(client)
    clarify = ok(client, "POST", "/api/ai/plan-drafts", {
        "prompt": "clarify-me", "topicId": topic["id"], "allowClarify": True, "operationId": "gen-clarify",
    })
    assert clarify["draft"] is None
    assert clarify["questions"] and len(clarify["questions"]) >= 1
    assert draft_count(client) == before, "只反问时不应落库草案"
    print("PASS +  allowClarify：信息不足时先反问，不生成草案")

    # ---------- 16. 归属来自会话，客户端 accountId 无效 ----------
    forged = Client(base)
    forged.opener.add_handler(ProxyHandler({}))
    status, _ = forged.request("GET", "/api/plans", None)
    assert status == 401, "无会话必须 401"
    # 客户端塞进来的 accountId / ownerId 要么被 strict 校验拒绝，要么被完全忽略；
    # 两种情况都不会改变返回的数据范围。
    status, payload = client.request("GET", f"/api/plans?accountId=someone-else&ownerId=someone-else")
    assert status in (200, 400), (status, payload)
    if status == 200:
        assert len(payload["items"]) == plan_count(client)
    print("PASS 16 归属取自会话：伪造查询参数无授权效力，无会话一律 401")

    # ---------- 18. 原有功能无回退 ----------
    for path in ("/api/captures", "/api/topics", "/api/graph?limit=20", "/api/search?q=STM32",
                 "/api/activity", "/api/experiences", "/api/memories", "/api/knowledge-relations"):
        assert client.request("GET", path)[0] == 200, path
    edited_capture = ok(client, "PATCH", f"/api/captures/{capture['id']}",
                        {"rawText": "改过的念头", "revision": capture["revision"]})["capture"]
    archived = ok(client, "POST", f"/api/captures/{capture['id']}/archive",
                  {"revision": edited_capture["revision"]})["capture"]
    ok(client, "POST", f"/api/captures/{capture['id']}/restore", {"revision": archived["revision"]})
    print("PASS 18 念头/主题/经验/搜索/图谱等原有功能无回退")


def check_manual_without_ai(work):
    """3. 未配置 AI 时可以手动创建计划。"""
    client, proc, log, base, db = serve(work, "noai")
    try:
        client.login()
        expect_error(client, "POST", "/api/ai/plan-drafts",
                     {"prompt": "帮我规划", "operationId": "noai-1"}, 409, "ai_not_configured")
        plan = ok(client, "POST", "/api/plans", {
            "content": {"title": "手写计划", "goal": "没有模型也能规划",
                        "steps": [{"id": "s1", "title": "第一步"}]},
            "operationId": "manual-1",
        })["plan"]
        assert plan["status"] == "active" and len(plan["content"]["steps"]) == 1
        steps = ok(client, "GET", f"/api/plans/{plan['id']}/steps")
        assert steps["steps"][0]["status"] == "open"
        print("PASS 3  未配置 AI 时仍可手动创建与管理计划")
    finally:
        proc.terminate()
        proc.wait(10)
        log.close()


def main():
    with TemporaryDirectory(prefix="shinian-planning-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            client, proc, log, base, db = serve(work, "planning")
            try:
                client.login()
                run(client, base, db, f"http://127.0.0.1:{model.server_port}")
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()

            check_manual_without_ai(work)

            print()
            print("SKIP 16b 真正两个账号互相读不到/改不到/导不出：租户隔离未落地（P2），"
                  "账号数 > 1 时服务直接拒绝启动，无法构造两个可登录账号。")
        finally:
            model.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as err:
        print(f"FAIL {err}")
        sys.exit(1)
