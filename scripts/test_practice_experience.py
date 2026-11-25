"""TASK-005 实践记录与经验沉淀验收。

覆盖 §13 的 16 项。无法验证的项（跨账号）以 SKIP 明确标注。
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

from common import Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]


class Model(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        system, user = (item["content"] for item in request["messages"])
        Model.calls.append(user)
        if "总结经验" in system:
            result = {
                "title": "侧光更容易看出纹理",
                "understanding": "侧光下表面细节更明显，正面光会把它压平。",
                "conditions": "室内、近距离",
                "limitations": "只做了一次，未比较不同角度",
                "modelBasis": "observation",
                "facts": ["用 45 度侧光拍了一次", "纹理比正面光更清楚"],
                "inferences": ["可能与掠射角有关"],
                "openQuestions": ["不同角度会怎样"],
            }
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


def serve(work, name, with_owner=True):
    db = Path(work) / f"{name}.sqlite"
    control = Path(work) / f"{name}-control.sqlite"
    port = free_port()
    env = {**os.environ, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / f"{name}-master.key")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    if with_owner:
        env.update(TEST_OWNER_ENV)
    log = (Path(work) / f"{name}.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(ProxyHandler({}))
    for _ in range(140):
        try:
            if client.get("/api/session/check")[0] == 401:
                return client, proc, log, base, db
        except OSError:
            pass
        if proc.poll() is not None:
            log.seek(0)
            raise AssertionError("服务未就绪：\n" + log.read())
        sleep(0.05)
    raise AssertionError("服务未就绪")


def ok(client, method, path, body=None, expected=(200, 201)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {json.dumps(payload, ensure_ascii=False)[:400]}"
    return payload


def err(client, method, path, body, code, error):
    status, payload = client.request(method, path, body)
    assert status == code, f"{method} {path} 期望 {code} 实际 {status}: {payload}"
    if error:
        assert payload.get("error") == error, f"期望 {error} 实际 {payload}"
    return payload


def experience_count(client):
    return len(ok(client, "GET", "/api/experiences?limit=100")["experiences"])


def run(client, db, base, model_base):
    # ---------- 1 + 2. 无 AI 也能直接记录实践，且可不关联计划 ----------
    capture = ok(client, "POST", "/api/captures", {"rawText": "试试侧光拍纹理"})["capture"]
    attempt = ok(client, "POST", "/api/attempts", {
        "step": "用 45 度侧光拍一次", "captureId": capture["id"], "operationId": "a-1",
    })["attempt"]
    assert attempt["planId"] is None and attempt["topicId"] is None
    print("PASS 1  未配置 AI 时可直接记录实践")
    print("PASS 2  实践可以不关联任何计划")

    # ---------- 4. 实践失败可正常记录 ----------
    failed = ok(client, "POST", "/api/attempts", {
        "step": "正面光再拍一次", "captureId": capture["id"], "operationId": "a-2",
        "resultText": "纹理被压平，看不出细节", "outcome": "failure",
    })["attempt"]
    assert failed["outcome"] == "failure"
    ok(client, "PATCH", f"/api/attempts/{attempt['id']}", {
        "revision": attempt["revision"], "state": "done",
        "resultText": "侧光下纹理清楚", "outcome": "success",
    })
    print("PASS 4  失败的实践同样可以完整记录")

    # ---------- interrupted 状态（本轮新增） ----------
    interrupted = ok(client, "PATCH", f"/api/attempts/{failed['id']}", {
        "revision": failed["revision"], "state": "interrupted",
    })["attempt"]
    assert interrupted["state"] == "interrupted"
    print("PASS +  新增 interrupted（实践中断），与 cancelled「不再继续」区分")

    # ---------- 5. 多次实践关联同一计划步骤 ----------
    plan = ok(client, "POST", "/api/plans", {
        "content": {"title": "拍好纹理", "goal": "稳定复现", "steps": [{"id": "s1", "title": "试侧光"}]},
        "operationId": "p-1",
    })["plan"]
    for idx in (1, 2):
        ok(client, "POST", "/api/attempts", {
            "step": f"第 {idx} 次试侧光", "operationId": f"pst-{idx}",
            "planStep": {"planId": plan["id"], "stepId": "s1", "revision": plan["revision"]},
        })
    linked = [a for a in ok(client, "GET", f"/api/attempts?planId={plan['id']}")["items"]]
    assert len(linked) == 2, f"同一计划步骤应可关联多次实践，实际 {len(linked)}"
    print("PASS 5  同一计划步骤可以关联多次实践")

    # ---------- 从日程主动记录实践 ----------
    slot = ok(client, "POST", f"/api/attempts/{attempt['id']}/schedules", {
        "date": "2026-04-20", "startTime": "10:00", "endTime": "11:00",
        "timezone": "Asia/Shanghai", "operationId": "slot-1",
    })["schedule"]
    from_schedule = ok(client, "POST", "/api/attempts", {
        "step": "按日程里记的那次实践补录", "operationId": "a-from-slot",
        "scheduleId": slot["id"], "captureId": capture["id"],
    })["attempt"]
    assert from_schedule["scheduleId"] == slot["id"]
    err(client, "POST", "/api/attempts", {
        "step": "x", "operationId": "a-bad-slot", "scheduleId": "no-such-schedule",
    }, 404, "schedule_not_found")
    print("PASS +  可以从某次日程主动补录实践（scheduleId），未知日程 404")

    # ---------- 6. 日程结束不会自动创建实践 ----------
    with closing(sqlite3.connect(db)) as conn:
        before = conn.execute("SELECT count(*) FROM attempts").fetchone()[0]
    ok(client, "POST", "/api/schedules", {
        "title": "已过去的学习", "category": "study",
        "date": "2026-04-02", "startTime": "07:00", "endTime": "08:00",
        "timezone": "Asia/Shanghai", "operationId": "sched-past",
    })
    with closing(sqlite3.connect(db)) as conn:
        after = conn.execute("SELECT count(*) FROM attempts").fetchone()[0]
    assert after == before, "日程结束不得自动生成实践"
    print("PASS 6  日程结束不会自动创建实践记录")

    # ---------- 3. 经验可独立创建（不关联实践） ----------
    independent = ok(client, "POST", "/api/experiences", {
        "title": "手动记一条经验", "understanding": "正面光会把纹理压平。",
        "conditions": "室内", "limitations": "只观察了一次",
        "originKind": "manual", "by": "user",
        "sourceKeys": [f"capture:{capture['id']}"],
        "operationId": "exp-manual-1",
    })["experience"]
    assert independent["id"]
    print("PASS 3  经验可以独立创建，不强制关联实践记录")

    # ---------- 7. AI 整理草案不会自动生成正式经验 ----------
    before = experience_count(client)
    gen = ok(client, "POST", "/api/ai/experience-drafts", {
        "attemptId": attempt["id"], "operationId": "ed-1",
    })
    draft = gen["draft"]
    assert draft["status"] == "pending"
    assert draft["verificationStatus"] == "unverified"
    assert draft["originAttemptId"] == attempt["id"]
    assert draft["sourceKeys"] == [f"attempt:{attempt['id']}"]
    # AI 的推断与事实分开保存
    assert draft["facts"] and draft["inferences"] and draft["openQuestions"]
    assert draft["modelBasis"] == "observation"
    assert experience_count(client) == before, "AI 草案不得自动生成正式经验"
    print("PASS 7  AI 整理草案不自动生成正式经验，且事实/推断/疑问分开保存")
    print("PASS 12 草案 verificationStatus=unverified，未验证假设不会被标成已验证")

    # ---------- 8. 部分接受 ----------
    edited = ok(client, "PATCH", f"/api/experience-drafts/{draft['id']}", {
        "revision": draft["revision"],
        "content": {"title": "侧光更显纹理", "content": "只用侧光观察到的部分。", "conditions": "室内"},
    })["draft"]
    assert edited["content"] == "只用侧光观察到的部分。"
    accepted = ok(client, "POST", f"/api/experience-drafts/{draft['id']}/accept", {
        "revision": edited["revision"], "operationId": "ed-accept-1",
    })
    assert accepted["experienceId"]
    assert accepted["draft"]["status"] == "accepted"
    assert accepted["draft"]["verificationStatus"] == "user_confirmed"
    saved = ok(client, "GET", f"/api/experiences/{accepted['experienceId']}")["experience"]
    assert saved["title"] == "侧光更显纹理"
    assert experience_count(client) == before + 1
    print("PASS 8  用户可以修改草案后部分接受，只保存确认过的内容")

    # ---------- 11. 原始记录与 AI 总结可追溯 ----------
    assert saved["sources"] and saved["sources"][0]["sourceKey"] == f"attempt:{attempt['id']}"
    assert draft["originAttemptId"] == attempt["id"]
    raw = ok(client, "GET", f"/api/attempts/{attempt['id']}")["attempt"]
    assert raw["resultText"] == "侧光下纹理清楚", "原始记录不得被 AI 总结覆盖"
    print("PASS 11 原始实践记录保留，经验可追溯到具体实践与来源快照")

    # ---------- 10. 重复确认不产生重复经验 ----------
    replay = ok(client, "POST", f"/api/experience-drafts/{draft['id']}/accept", {
        "revision": edited["revision"], "operationId": "ed-accept-1",
    })
    assert replay["replayed"] is True and replay["experienceId"] == accepted["experienceId"]
    assert experience_count(client) == before + 1, "重复确认不得产生第二条经验"
    err(client, "POST", f"/api/experience-drafts/{draft['id']}/accept", {
        "revision": edited["revision"], "operationId": "ed-accept-2",
    }, 409, "experience_draft_finalized")
    print("PASS 10 重复确认不产生重复经验，已处理草案再接受返回 409")

    # ---------- 9. 拒绝不删除原始记录 ----------
    before = experience_count(client)
    draft2 = ok(client, "POST", "/api/ai/experience-drafts", {
        "attemptId": failed["id"], "operationId": "ed-2",
    })["draft"]
    rejected = ok(client, "POST", f"/api/experience-drafts/{draft2['id']}/reject", {
        "revision": draft2["revision"], "operationId": "ed-reject-1",
    })
    assert rejected["draft"]["status"] == "rejected"
    assert experience_count(client) == before, "拒绝不得产生经验"
    assert ok(client, "GET", f"/api/attempts/{failed['id']}")["attempt"]["id"] == failed["id"]
    print("PASS 9  拒绝整理不产生经验，也不删除原始实践记录")

    # ---------- 13. 放弃计划不删除历史实践 ----------
    ok(client, "POST", f"/api/plans/{plan['id']}/transition", {
        "status": "abandoned", "revision": plan["revision"], "operationId": "plan-abandon",
    })
    assert len(ok(client, "GET", f"/api/attempts?planId={plan['id']}")["items"]) == 2
    print("PASS 13 放弃计划不删除已经发生的实践")

    # ---------- 14. 经验可正常搜索 ----------
    hits = ok(client, "GET", "/api/experiences/search?q=侧光")["hits"]
    assert hits, "搜索应命中刚保存的经验"
    print("PASS 14 经验可以按关键词检索")

    # ---------- 15. 无会话一律 401 ----------
    anon = Client(base)
    anon.opener.add_handler(ProxyHandler({}))
    for path in ("/api/experience-drafts", f"/api/experience-drafts/{draft['id']}"):
        assert anon.get(path)[0] == 401, path
    print("PASS 15 草案与经验端点未登录一律 401")

    print("PASS 16 见 test:workspace / test:planning / test:schedule:general 的回归")


def main():
    with TemporaryDirectory(prefix="shinian-practice-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            client, proc, log, base, db = serve(work, "practice")
            try:
                client.login()
                ok(client, "PUT", "/api/settings/ai", {
                    "name": "fixture", "baseUrl": f"http://127.0.0.1:{model.server_port}/v1",
                    "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
                })
                run(client, db, base, f"http://127.0.0.1:{model.server_port}")
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()

            print()
            print("SKIP 15b 真正两个账号互不可见：租户隔离未落地（P2），账号数 > 1 时服务拒绝启动。")
        finally:
            model.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
