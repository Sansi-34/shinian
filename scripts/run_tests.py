"""拾念 SHINIAN - 可信测试启动器与回归编排（TASK-009C-01D-A2）

安全隔离契约：
  1. 导入本模块严格零副作用（不建目录、不改环境变量、不删文件、不写日志）。
  2. 每次顶层运行在系统临时目录下创建全新、独占的可信临时根，包含：
     - 独立控制库（control/control.sqlite）
     - 独立业务库（tenant/tenant.sqlite，同时绑定 SHINIAN_TENANT_DB 与 DATABASE_URL）
     - 独立主密钥（keys/master.key）
     - 独立资源目录（resources/）
     - 独立备份目录（backups/）
     - 独立恢复目录（restore/）
     - 独立日志目录（logs/server.log）
  3. 默认拒绝外部环境变量 SHINIAN_TEST_ROOT 覆盖或指向任意已有目录/目录联接。
  4. 不在源码目录下创建 db/，不按未知路径删除已有数据库/密钥/日志。
  5. Node 服务子进程与所有业务测试子进程基于最小 OS 白名单构建纯净环境，
     接收完全一致的已校验隔离配置，不继承真实模型密钥或生产部署变量。
  6. 结束后的清理严格限制在本次由启动器亲手创建的独占临时目录内。
  7. 入口处先执行 scripts/test_whitelist.json 的运行时门禁（SHINIAN-INFRA-002-CI 契约 §5）：
     仅已批准的隔离诊断（--preflight-only）可通过；主回归编排器在独立验收 PASS 前锁定，
     未获批准的命令一律以退出码 4 拒绝并输出结构化 test_command_not_approved，且零副作用。
"""
from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

# 统一 UTF-8 输出（与 scripts/test_ai.py 等套件一致），保证结构化门禁错误在 Windows 控制台/管道中可读。
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from common import TEST_OWNER_ENV
from test_command_gate import (
    KIND_APPROVED,
    enforce_entry_gate,
)
from test_isolation import (
    ALL_ISOLATION_ENV_KEYS,
    REPO_ROOT,
    TestIsolationError,
    TrustedTestContext,
    assert_no_inherited_production_env,
    build_isolated_env,
    cleanup_trusted_context,
    create_trusted_test_context,
    evaluate_temp_base_candidates,
    generate_instance_id,
    is_port_in_use,
    last_temp_base_decision,
    resolve_requested_port,
    terminate_owned_process_tree,
    validate_isolated_env,
    verify_test_server_ready,
)

ROOT = REPO_ROOT

# 本入口在白名单中的规范化标识（契约 §5.3 / scripts/test_whitelist.json）
ENTRY_FILE = "scripts/run_tests.py"

proc = None
log_handle = None


def _resolve_server_port() -> int:
    """未指定 SHINIAN_TEST_PORT 时由系统分配空闲端口；显式指定且被占用时立即安全失败。"""
    return resolve_requested_port("SHINIAN_TEST_PORT", host="127.0.0.1")


def _resolve_github_fake_port(server_port: int) -> int:
    return resolve_requested_port(
        "SHINIAN_FAKE_GITHUB_PORT",
        host="127.0.0.1",
        forbidden_ports={server_port},
    )


def _read_positive_int(name: str, default: str) -> str:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    if raw.isdigit() and int(raw) > 0:
        return raw
    return default


def _shared_test_runtime_vars(github_port: int) -> dict[str, str]:
    """仅透传明确白名单内的测试超时与本地桩配置，不继承任何真实模型密钥或私有部署配置。"""
    return {
        "SHINIAN_AI_TEST_TIMEOUT_MS": _read_positive_int("SHINIAN_AI_TEST_TIMEOUT_MS", "800"),
        "SHINIAN_AI_TIMEOUT_MS": _read_positive_int("SHINIAN_AI_TIMEOUT_MS", "1200"),
        "SHINIAN_GITHUB_API_BASE": f"http://127.0.0.1:{github_port}",
        "SHINIAN_FAKE_GITHUB_PORT": str(github_port),
        "SHINIAN_RESEARCH_GITHUB_TIMEOUT_MS": _read_positive_int("SHINIAN_RESEARCH_GITHUB_TIMEOUT_MS", "600"),
        "SHINIAN_RESEARCH_MODEL_TIMEOUT_MS": _read_positive_int("SHINIAN_RESEARCH_MODEL_TIMEOUT_MS", "1200"),
    }


def bootstrap_context() -> TrustedTestContext:
    """在任何文件写入、日志打开或进程启动之前建立并验证本次独占可信测试根。"""
    return create_trusted_test_context(
        prefix="shinian-runtests-",
        reject_inherited_test_root=True,
        repo_root=ROOT,
    )


def build_server_env(
    ctx: TrustedTestContext,
    port: int,
    instance_id: str,
    github_port: int,
) -> dict[str, str]:
    extra = {
        **TEST_OWNER_ENV,
        **_shared_test_runtime_vars(github_port),
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "SHINIAN_TEST_INSTANCE_ID": instance_id,
    }
    return build_isolated_env(ctx, extra=extra, repo_root=ROOT)


def build_suite_env(ctx: TrustedTestContext, base_url: str, github_port: int) -> dict[str, str]:
    extra = {
        **TEST_OWNER_ENV,
        **_shared_test_runtime_vars(github_port),
        "SHINIAN_BASE": base_url,
    }
    return build_isolated_env(ctx, extra=extra, repo_root=ROOT)


def start_server(
    ctx: TrustedTestContext,
    port: int,
    github_port: int,
) -> tuple[dict[str, str], dict]:
    global proc, log_handle
    if is_port_in_use("127.0.0.1", port):
        raise TestIsolationError(
            f"[test-isolation] 拒绝启动：目标端口 {port} 已被占用，禁止连接、复用或终止未知监听进程。"
        )
    instance_id = generate_instance_id()
    env = build_server_env(ctx, port, instance_id, github_port)
    # 在打开日志文件与启动 Node 之前做最终隔离复核
    validate_isolated_env(env, expected_root=ctx.root, repo_root=ROOT)

    node = "node"
    tsx = os.path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs")
    log_handle = open(ctx.server_log, "ab")
    try:
        proc = subprocess.Popen(
            [node, tsx, os.path.join(ROOT, "src", "server", "index.ts")],
            cwd=ROOT,
            env=env,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
        )
        identity = verify_test_server_ready(
            proc,
            host="127.0.0.1",
            port=port,
            expected_instance_id=instance_id,
            expected_test_root=ctx.root,
            timeout=30.0,
        )
        return env, identity
    except Exception:
        stop_server()
        raise


def stop_server() -> None:
    global proc, log_handle
    if proc is not None:
        terminate_owned_process_tree(proc, timeout=8.0)
        proc = None
    if log_handle is not None:
        try:
            log_handle.close()
        except OSError:
            pass
        log_handle = None


def run(script: str, ctx: TrustedTestContext, base_url: str, github_port: int) -> bool:
    env = build_suite_env(ctx, base_url, github_port)
    validate_isolated_env(env, expected_root=ctx.root, repo_root=ROOT)
    print(f"\n### 运行 {script}")
    r = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", script)], cwd=ROOT, env=env)
    return r.returncode == 0


def insert_pending_generation(ctx: TrustedTestContext):
    """在重启前直接插入一条 pending 生成，用于验证启动时中断恢复。"""
    try:
        with sqlite3.connect(ctx.tenant_db, timeout=15) as conn:
            row = conn.execute(
                "SELECT id, revision, raw_text FROM captures ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            if not row:
                print("WARN 重启前没有可用念头，跳过 pending 插入")
                return None
            capture_id, revision, raw_text = row
            now_ms = int(time.time() * 1000)
            gen_id = f"gen-restart-pending-{now_ms}"
            conn.execute(
                """
                INSERT INTO ai_generations (
                    id, capture_id, capture_revision, capture_text, constraint_text,
                    config_id, config_version, config_name, base_url, model_id,
                    status, kind, suggestion_json, error_code, error_detail,
                    usage_json, duration_ms, adopted_attempt_id, adopted_at,
                    dismissed_at, operation_id, operation_fingerprint,
                    created_at, updated_at, finished_at
                ) VALUES (?, ?, ?, ?, NULL, 'default', 1, '重启测试',
                          'http://127.0.0.1:3501/v1', 'fake-success',
                          'pending', NULL, NULL, NULL, NULL,
                          NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, NULL)
                """,
                (gen_id, capture_id, revision, raw_text, gen_id, now_ms, now_ms),
            )
            conn.commit()
            print(f"已插入重启前 pending 生成：{gen_id}（capture={capture_id}）")
            return gen_id
    except Exception as exc:  # noqa: BLE001 - 失败要作为测试结果上报
        print(f"WARN 插入 pending 生成失败：{exc!r}")
        return None


def insert_pending_research(ctx: TrustedTestContext):
    """重启前插入一条 generating 研究，重启后应变为 interrupted。"""
    try:
        with sqlite3.connect(ctx.tenant_db, timeout=15) as conn:
            row = conn.execute(
                "SELECT id, revision, raw_text FROM captures ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            if not row:
                print("WARN 重启前没有可用念头，跳过研究中断插入")
                return None
            capture_id, revision, raw_text = row
            now_ms = int(time.time() * 1000)
            research_id = f"res-restart-{now_ms}"
            conn.execute(
                """
                INSERT INTO research_runs (
                    id, capture_id, capture_revision, capture_text, question,
                    constraints_json, search_mode, search_query, repo_inputs_json,
                    status, limits_json, candidates_json, selected_candidate_ids_json,
                    sent_source_ids_json, result_json, config_id, config_version,
                    config_name, model_id, usage_json, duration_ms, stats_json,
                    error_code, error_detail, failed_json, operation_id,
                    operation_fingerprint, context_token, revision, saved_at,
                    created_at, updated_at, finished_at
                ) VALUES (?, ?, ?, ?, '重启研究中断检查', NULL,
                          'keyword', 'restart-check', NULL, 'generating', '{}', NULL,
                          '[]', '[]', NULL, 'default', 1, '重启测试', 'fake-research-success',
                          NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, NULL, 1, NULL,
                          ?, ?, NULL)
                """,
                (research_id, capture_id, revision, raw_text, research_id, now_ms, now_ms),
            )
            conn.commit()
            print(f"已插入重启前 generating 研究：{research_id}（capture={capture_id}）")
            return research_id
    except Exception as exc:  # noqa: BLE001
        print(f"WARN 插入 pending 研究失败：{exc!r}")
        return None


def insert_restart_schedule(base_url: str):
    """重启前通过 API 建一条唯一日程，重启后核对仍在（日程表持久化）。"""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(jar),
    )

    def req(method, path, data=None):
        body = json.dumps(data).encode() if data is not None else None
        r = urllib.request.Request(
            base_url + path,
            data=body,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        with opener.open(r, timeout=15) as res:
            return json.loads(res.read().decode())

    try:
        req(
            "POST",
            "/api/session/create",
            {
                "username": TEST_OWNER_ENV["SHINIAN_OWNER_USERNAME"],
                "password": TEST_OWNER_ENV["SHINIAN_OWNER_PASSWORD"],
            },
        )
        caps = req("GET", "/api/captures")["captures"]
        attempt_id = None
        for cap in caps:
            attempts = req("GET", f"/api/captures/{cap['id']}/attempts")["attempts"]
            if attempts:
                attempt_id = attempts[0]["id"]
                break
        if attempt_id is None:
            cap = req("POST", "/api/captures", {"rawText": "重启日程持久化检查念头"})["capture"]
            attempt_id = req(
                "POST",
                f"/api/captures/{cap['id']}/attempts",
                {
                    "step": "重启日程持久化检查尝试",
                    "state": "todo",
                    "operationId": f"op-restart-schedule-attempt-{int(time.time() * 1000)}",
                },
            )["attempt"]["id"]
        note = f"重启持久化检查-{int(time.time() * 1000)}"
        schedule = req(
            "POST",
            f"/api/attempts/{attempt_id}/schedules",
            {
                "date": "2030-01-05",
                "startTime": "10:00",
                "endTime": "11:00",
                "timezone": "Asia/Shanghai",
                "note": note,
                "operationId": f"op-restart-schedule-{int(time.time() * 1000)}",
            },
        )["schedule"]
        print(
            f"已创建重启前日程：{schedule['id']}（attempt={attempt_id}, "
            f"startsAt={schedule['startsAt']}, note={note}）"
        )
        return {
            "attemptId": attempt_id,
            "scheduleId": schedule["id"],
            "startsAt": schedule["startsAt"],
            "endsAt": schedule["endsAt"],
            "note": note,
        }
    except Exception as exc:  # noqa: BLE001 - 失败要作为测试结果上报
        print(f"WARN 创建重启前日程失败：{exc!r}")
        return None


def find_restart_next_action(base_url: str, manual_only: bool):
    """重启前定位一条带来源引用 + active 日程的下一步行动，重启后核对。"""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(jar),
    )

    def req(method, path, data=None):
        body = json.dumps(data).encode() if data is not None else None
        r = urllib.request.Request(
            base_url + path,
            data=body,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        with opener.open(r, timeout=15) as res:
            return json.loads(res.read().decode())

    try:
        req(
            "POST",
            "/api/session/create",
            {
                "username": TEST_OWNER_ENV["SHINIAN_OWNER_USERNAME"],
                "password": TEST_OWNER_ENV["SHINIAN_OWNER_PASSWORD"],
            },
        )
        reviews = (req("GET", "/api/reviews?limit=50") or {}).get("reviews") or []
        for review in reviews:
            review_id = review.get("id")
            if not review_id:
                continue
            try:
                actions = (req("GET", f"/api/reviews/{review_id}/next-actions") or {}).get("actions") or []
            except Exception:
                continue
            for action in actions:
                action_id = action.get("id")
                if not action_id or not action.get("sourceAttemptId"):
                    continue
                schedules = (req("GET", f"/api/attempts/{action_id}/schedules") or {}).get("schedules") or []
                active = [x for x in schedules if x.get("status") == "active"]
                refs = (req("GET", f"/api/attempts/{action_id}/references") or {}).get("fromRefs") or []
                if active and refs:
                    return {
                        "actionId": action_id,
                        "title": action.get("title"),
                        "sourceReviewId": review_id,
                        "sourceAttemptId": action.get("sourceAttemptId"),
                        "scheduleId": active[0].get("id"),
                        "startsAt": active[0].get("startsAt"),
                        "endsAt": active[0].get("endsAt"),
                    }
        if manual_only:
            return None
        print("WARN 未找到可复用的下一步行动，尝试从已保存回顾创建一条")
        for review in reviews:
            review_id = review.get("id")
            if not review_id:
                continue
            try:
                preview = req("GET", f"/api/reviews/{review_id}/next-action-preview?experienceIndex=0")
                defaults = preview.get("defaults") or {}
                capture = next(
                    (x for x in preview.get("captures") or [] if x.get("id") == defaults.get("captureId")),
                    None,
                )
                if not capture:
                    continue
                created = req(
                    "POST",
                    f"/api/reviews/{review_id}/next-actions",
                    {
                        "captureId": defaults.get("captureId"),
                        "captureRevision": capture.get("revision"),
                        "experienceIndex": 0,
                        "title": "重启持久化检查下一步行动",
                        "description": "重启后核对来源引用与日程。",
                        "estimatedMinutes": 15,
                        "contextToken": preview.get("contextToken"),
                        "operationId": f"op-restart-na-{int(time.time() * 1000)}",
                        "schedule": {
                            "date": "2031-01-10",
                            "endDate": "2031-01-10",
                            "startTime": "09:00",
                            "endTime": "09:30",
                            "timezone": "Asia/Shanghai",
                            "note": "重启持久化检查下一步日程",
                        },
                    },
                )
                action = created.get("nextAction") or {}
                schedule = (action.get("schedules") or [{}])[0]
                return {
                    "actionId": action.get("id"),
                    "title": action.get("title"),
                    "sourceReviewId": review_id,
                    "sourceAttemptId": action.get("sourceAttemptId"),
                    "scheduleId": schedule.get("id"),
                    "startsAt": schedule.get("startsAt"),
                    "endsAt": schedule.get("endsAt"),
                }
            except Exception:
                continue
        return None
    except Exception as exc:  # noqa: BLE001 - 失败要作为测试结果上报
        print(f"WARN 准备重启前下一步行动失败：{exc!r}")
        return None


def persistence_check(
    base_url: str,
    manual_only: bool,
    pending_gen_id=None,
    restart_schedule=None,
    restart_next_action=None,
    pending_research_id=None,
):
    """重启后核对：登录、列表、引用关系仍在；如提供 pending 生成，再核对中断恢复。"""
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(jar),
    )

    def req(method, path, data=None):
        body = json.dumps(data).encode() if data is not None else None
        r = urllib.request.Request(
            base_url + path,
            data=body,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        with opener.open(r, timeout=10) as res:
            return json.loads(res.read().decode())

    req(
        "POST",
        "/api/session/create",
        {
            "username": TEST_OWNER_ENV["SHINIAN_OWNER_USERNAME"],
            "password": TEST_OWNER_ENV["SHINIAN_OWNER_PASSWORD"],
        },
    )
    caps = req("GET", "/api/captures")
    ok = len(caps["captures"]) >= 20
    found_ref = False
    for c in caps["captures"]:
        atts = req("GET", f"/api/captures/{c['id']}/attempts")
        for a in atts["attempts"]:
            refs = req("GET", f"/api/attempts/{a['id']}/references")
            if len(refs["fromRefs"]) > 0 or len(refs["toRefs"]) > 0:
                found_ref = True
    print(
        f"PASS  重启后记录仍在（{len(caps['captures'])} 条念头）"
        if ok
        else f"FAIL  重启后记录缺失（{len(caps['captures'])}）"
    )
    print("PASS  重启后引用关系仍在" if found_ref else "FAIL  重启后引用关系缺失")

    schedule_ok = False
    if restart_schedule:
        try:
            data = req("GET", f"/api/attempts/{restart_schedule['attemptId']}/schedules")
            rows = data.get("schedules") or []
            row = next((x for x in rows if x.get("id") == restart_schedule["scheduleId"]), None)
            schedule_ok = (
                row is not None
                and row.get("startsAt") == restart_schedule["startsAt"]
                and row.get("endsAt") == restart_schedule["endsAt"]
                and row.get("note") == restart_schedule["note"]
                and row.get("status") == "active"
                and row.get("timezone") == "Asia/Shanghai"
            )
            detail = str(row)[:300] if row else f"missing in {len(rows)} rows"
        except Exception as exc:  # noqa: BLE001
            detail = repr(exc)
        print(
            f"PASS  重启后日程仍在（{restart_schedule['scheduleId']}）"
            if schedule_ok
            else f"FAIL  重启后日程缺失或不一致（{detail}）"
        )
    else:
        print("FAIL  重启前未创建日程，无法验证日程持久化")

    next_action_ok = False
    if restart_next_action:
        action_id = restart_next_action["actionId"]
        detail = ""
        try:
            action = (req("GET", f"/api/next-actions/{action_id}") or {}).get("action") or {}
            action_ok = (
                action.get("id") == action_id
                and action.get("title") == restart_next_action["title"]
                and action.get("origin") == "review_next_action"
                and action.get("sourceReviewId") == restart_next_action["sourceReviewId"]
                and action.get("sourceAttemptId") == restart_next_action["sourceAttemptId"]
            )
            refs = (req("GET", f"/api/attempts/{action_id}/references") or {}).get("fromRefs") or []
            ref_ok = any(x.get("toAttemptId") == restart_next_action["sourceAttemptId"] for x in refs)
            schedules = (req("GET", f"/api/attempts/{action_id}/schedules") or {}).get("schedules") or []
            schedule = next((x for x in schedules if x.get("id") == restart_next_action["scheduleId"]), None)
            schedule_ok_next = (
                schedule is not None
                and schedule.get("startsAt") == restart_next_action["startsAt"]
                and schedule.get("endsAt") == restart_next_action["endsAt"]
                and schedule.get("status") == "active"
            )
            next_action_ok = action_ok and ref_ok and schedule_ok_next
            detail = (
                f"action={action_ok} ref={ref_ok} schedule={schedule_ok_next} "
                f"status={action.get('state')} title={action.get('title')!r}"
            )
        except Exception as exc:  # noqa: BLE001
            detail = repr(exc)
        print(
            f"PASS  重启后下一步行动/引用/日程仍在（{action_id}）"
            if next_action_ok
            else f"FAIL  重启后下一步行动/引用/日程缺失或不一致（{detail}）"
        )
    elif manual_only:
        print("SKIP  手动模式未验证下一步行动持久化")
    else:
        print("FAIL  重启前未准备下一步行动，无法验证其持久化")

    research_ok = False
    if pending_research_id:
        try:
            data = req("GET", f"/api/research/{pending_research_id}")
            research = data.get("research") or {}
            research_ok = (
                research.get("status") == "interrupted"
                and research.get("errorCode") == "interrupted"
                and isinstance(research.get("finishedAt"), int)
            )
            detail = f"{research.get('status')}/{research.get('errorCode')}"
        except Exception as exc:  # noqa: BLE001
            detail = repr(exc)
        print(
            f"PASS  重启后未完成研究变为 interrupted（{detail}）"
            if research_ok
            else f"FAIL  重启后研究未正确中断（{detail}）"
        )
    elif manual_only:
        print("SKIP  手动模式未验证研究中断恢复")
    else:
        print("FAIL  重启前未插入 pending 研究，无法验证中断恢复")

    if manual_only:
        return ok and found_ref and schedule_ok

    interrupted_ok = False
    if pending_gen_id:
        try:
            data = req("GET", f"/api/generations/{pending_gen_id}")
            gen = data.get("generation") or {}
            interrupted_ok = (
                gen.get("status") == "interrupted"
                and gen.get("errorCode") == "interrupted"
                and isinstance(gen.get("finishedAt"), int)
                and "服务重启" in str(gen.get("errorMessage") or "")
            )
            detail = f"{gen.get('status')}/{gen.get('errorCode')}/{gen.get('errorMessage')}"
        except Exception as exc:  # noqa: BLE001
            detail = repr(exc)
        print(
            f"PASS  重启后 pending 生成变为 interrupted（{detail}）"
            if interrupted_ok
            else f"FAIL  重启后 pending 生成未正确中断（{detail}）"
        )
    else:
        print("FAIL  重启前未插入 pending 生成，无法验证中断恢复")
    return ok and found_ref and schedule_ok and next_action_ok and interrupted_ok and research_ok


def parse_cli(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="拾念 SHINIAN 可信测试启动器与回归编排")
    parser.add_argument(
        "--preflight-only",
        action="store_true",
        help="只执行可信根建立、隔离环境校验与服务最小启动，不运行任何业务测试套件",
    )
    parser.add_argument(
        "--keep-artifacts",
        action="store_true",
        help="测试结束后保留本次临时目录供检查",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_cli(argv)
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    # ---------------------------------------------------------------- 测试命令白名单运行时门禁（契约 §5.3）
    # 必须早于 bootstrap_context / 端口分配 / 目录创建：不通过时立刻以退出码 4 拒绝，且零副作用。
    gate_result = enforce_entry_gate(raw_argv, entryFile=ENTRY_FILE)
    command_gate = gate_result["verdict"]
    if gate_result["exitCode"] != 0:
        return gate_result["exitCode"]
    if command_gate["kind"] != KIND_APPROVED:  # 防御：门禁实现异常时仍然 fail closed
        print(
            "[test-command-gate] test_command_not_approved " + json.dumps(command_gate, ensure_ascii=False),
            file=sys.stderr,
        )
        return 4
    try:
        port = _resolve_server_port()
        github_port = _resolve_github_fake_port(port)
        base_url = f"http://127.0.0.1:{port}"
        manual_only = os.environ.get("SHINIAN_TEST_MANUAL_ONLY") == "1"
        keep_artifacts = args.keep_artifacts or os.environ.get("SHINIAN_KEEP_TEST_ARTIFACTS") == "1"
        ctx = bootstrap_context()
    except TestIsolationError as exc:
        print(str(exc), file=sys.stderr)
        return 3

    all_ok = True
    completed_ok = False
    try:
        print(f"可信测试根（独占）：{ctx.root}")
        print(f"启动测试服务 {base_url}（业务库 {ctx.tenant_db}）")
        print(f"测试控制库：{ctx.control_db}")
        print(f"测试主密钥：{ctx.master_key}")
        print(f"测试资源目录：{ctx.resource_dir}")
        print(f"测试备份目录：{ctx.backup_dir}")
        print(f"测试恢复目录：{ctx.restore_dir}")
        print(f"测试服务日志：{ctx.server_log}")

        server_env, server_identity = start_server(ctx, port, github_port)
        suite_env = build_suite_env(ctx, base_url, github_port)

        if args.preflight_only:
            temp_decision = last_temp_base_decision() or evaluate_temp_base_candidates(repo_root=ROOT)
            summary = {
                "mode": "preflight-only",
                "port": port,
                "githubFakePort": github_port,
                "serverIdentity": server_identity,
                "testRoot": ctx.root,
                "controlDb": ctx.control_db,
                "tenantDb": ctx.tenant_db,
                "masterKeyFile": ctx.master_key,
                "resourceDir": ctx.resource_dir,
                "backupDir": ctx.backup_dir,
                "restoreDir": ctx.restore_dir,
                "logDir": ctx.log_dir,
                "serverLog": ctx.server_log,
                "serverEnvIsolationKeys": {k: server_env[k] for k in ALL_ISOLATION_ENV_KEYS},
                "suiteEnvIsolationKeys": {k: suite_env[k] for k in ALL_ISOLATION_ENV_KEYS},
                # SHINIAN-INFRA-002-CI 新增证据（D1/D2/§3/§5/§7）
                "approvedTempBase": temp_decision.get("base"),
                "tempCandidates": temp_decision.get("candidates", []),
                "tempAnchors": temp_decision.get("approvedAnchors", []),
                "childTempDir": ctx.tmp_dir,
                "childTempEnvKeys": {
                    key: suite_env.get(key) for key in ("TEMP", "TMP", "TMPDIR")
                },
                "envIsolationReport": assert_no_inherited_production_env(
                    os.environ,
                    child_env=suite_env,
                    test_root=ctx.root,
                ),
                "commandGate": {
                    "kind": command_gate.get("kind"),
                    "entryId": command_gate.get("entryId"),
                    "reason": command_gate.get("reason"),
                },
            }
            print("PREFLIGHT_OK " + json.dumps(summary, ensure_ascii=False))
            completed_ok = True
            return 0

        all_ok &= run("test_api.py", ctx, base_url, github_port)
        all_ok &= run("test_search.py", ctx, base_url, github_port)
        all_ok &= run("test_consistency.py", ctx, base_url, github_port)
        if manual_only:
            print("\n### 跳过后续迭代的 AI 套件（SHINIAN_TEST_MANUAL_ONLY=1）")
        else:
            all_ok &= run("test_ai.py", ctx, base_url, github_port)
            all_ok &= run("test_experience.py", ctx, base_url, github_port)
            all_ok &= run("test_review.py", ctx, base_url, github_port)
        all_ok &= run("test_next_action.py", ctx, base_url, github_port)
        all_ok &= run("test_schedule.py", ctx, base_url, github_port)
        all_ok &= run("test_activity.py", ctx, base_url, github_port)
        all_ok &= run("test_research.py", ctx, base_url, github_port)
        all_ok &= run("test_ask.py", ctx, base_url, github_port)
        all_ok &= run("test_experience_note.py", ctx, base_url, github_port)
        all_ok &= run("test_keyword_expansion.py", ctx, base_url, github_port)

        print("\n### 重启服务，验证持久化")
        pending_gen_id = None if manual_only else insert_pending_generation(ctx)
        restart_schedule = insert_restart_schedule(base_url)
        restart_next_action = find_restart_next_action(base_url, manual_only)
        pending_research_id = insert_pending_research(ctx)
        stop_server()
        for _ in range(50):
            if not is_port_in_use("127.0.0.1", port):
                break
            time.sleep(0.1)
        start_server(ctx, port, github_port)
        all_ok &= persistence_check(
            base_url,
            manual_only,
            pending_gen_id,
            restart_schedule,
            restart_next_action,
            pending_research_id,
        )
        completed_ok = bool(all_ok)
    except TestIsolationError as exc:
        completed_ok = False
        print(str(exc), file=sys.stderr)
        return 3
    except Exception as exc:  # noqa: BLE001 - 启动失败或异常必须标记失败并保留本次日志
        completed_ok = False
        print(f"ERROR {exc}", file=sys.stderr)
        return 1
    finally:
        stop_server()
        if completed_ok and not keep_artifacts:
            cleanup_trusted_context(ctx, repo_root=ROOT)
            print(f"\n已安全清理本次独占测试目录：{ctx.root}")
        else:
            print(f"\n测试服务日志保留于：{ctx.server_log}")

    print("\n" + "=" * 60)
    print("全部测试通过 (OK)" if completed_ok else "存在失败项 (FAILED)")
    print("=" * 60)
    return 0 if completed_ok else 1


if __name__ == "__main__":
    sys.exit(main())
