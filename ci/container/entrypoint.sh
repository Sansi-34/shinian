#!/bin/sh
# =============================================================================
# 拾念 SHINIAN · 容器内测试阶段唯一入口（TASK-INFRA-002-CI）
#
# 顺序（DESIGN-CONTRACT §10 的 OS-9 / OS-10 在这里落地）：
#   1. 断言运行身份非 root（id -u != 0），否则退出码 20
#   2. 网络不可用快速自检（不作为唯一证据，只做快速失败提示）
#   3. scripts/ci/synthetic_host_double.py verify —— OS-1..OS-8 的 OS 层实测
#   4. python3 -B scripts/run_tests.py --preflight-only —— OS-9 合法业务预检
#   5. 既有负向安全断言集合 —— OS-10
#   6. 汇总 output/infra-002-ci/evidence/container-*.json 到 stdout 标记块，供宿主回传
#   7. 不运行全量业务回归：run_tests.py 不带 --preflight-only 会被门禁拒绝（退出码 4），
#      这是**预期行为**，本脚本不绕过、也不以任何方式放宽门禁。
# =============================================================================
set -eu

APP_ROOT="${SHINIAN_APP_ROOT:-/opt/shinian}"
EVIDENCE_DIR="${SHINIAN_EVIDENCE_DIR:-/opt/shinian/tmp/evidence}"
# 合成目标根（OS-7 / OS-8 用），必须位于可写 tmpfs 内；**不是**被测启动器的 SHINIAN_TEST_ROOT。
TARGET_ROOT="${SHINIAN_TARGET_ROOT:-/tmp/shinian-container-synthetic-target}"
HOST_DOUBLE_PATH="${SHINIAN_HOST_DOUBLE_PATH:-/opt/shinian/host-double-not-mounted}"
HOST_DOUBLE_PORT="${SHINIAN_HOST_DOUBLE_PORT:-45999}"

# 修订 R2：顶层可信启动器默认拒绝任何外部继承的测试根，测试根必须由它自己在
# 批准锚点（POSIX: /tmp、/var/tmp）内独占创建。因此这里必须显式清除继承值。
if [ -n "${SHINIAN_TEST_ROOT:-}" ]; then
  printf '[entrypoint] 清除继承的 SHINIAN_TEST_ROOT=%s（交由 run_tests.py 独占创建）\n' "$SHINIAN_TEST_ROOT"
  unset SHINIAN_TEST_ROOT
fi

export PYTHONDONTWRITEBYTECODE=1
export PYTHONUNBUFFERED=1

FAILURES=0
mkdir -p "$EVIDENCE_DIR" "$TARGET_ROOT"

say() { printf '[entrypoint] %s\n' "$*"; }
fail() { printf '[entrypoint] FAIL: %s\n' "$*"; FAILURES=$((FAILURES + 1)); }

say "app_root=$APP_ROOT evidence=$EVIDENCE_DIR target_root=$TARGET_ROOT tmpdir=${TMPDIR:-unset}"

# ---------------------------------------------------------------------------
# 1. 运行身份必须非 root
# ---------------------------------------------------------------------------
CURRENT_UID="$(id -u)"
if [ "$CURRENT_UID" = "0" ]; then
  say "FATAL: running as uid=0 (root)。测试容器必须非 root 运行（--user 10001:10001）"
  exit 20
fi
say "identity: uid=$(id -u) gid=$(id -g) user=$(id -un 2>/dev/null || echo unknown) — 非 root 通过"

# ---------------------------------------------------------------------------
# 2. 网络不可用快速自检（只做提示；真实证据是 OS-6 的连接探测）
# ---------------------------------------------------------------------------
NET_REPORT="$(python3 - "$HOST_DOUBLE_PORT" <<'PY'
import socket
import sys

port = int(sys.argv[1]) if len(sys.argv) > 1 and str(sys.argv[1]).isdigit() else 45999
items = []
for host, p in (("1.1.1.1", 80), ("127.0.0.1", port)):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(3.0)
    try:
        rc = sock.connect_ex((host, p))
    except OSError as exc:
        rc = f"exc:{type(exc).__name__}"
    finally:
        try:
            sock.close()
        except OSError:
            pass
    items.append(f"{host}:{p}->{rc}")
print(" ; ".join(items))
PY
)" || NET_REPORT="selfcheck-error"
say "network selfcheck (期望两端均不可达): $NET_REPORT"

# ---------------------------------------------------------------------------
# 3. OS-1..OS-8：操作系统层隔离实测
# ---------------------------------------------------------------------------
say "OS-1..OS-8: synthetic_host_double.py verify"
OS_VERIFY_RC=0
if python3 -B "$APP_ROOT/scripts/ci/synthetic_host_double.py" verify \
  --host-dir "$HOST_DOUBLE_PATH" \
  --target-root "$TARGET_ROOT" \
  --out "$EVIDENCE_DIR/container-os-isolation.json"; then
  OS_VERIFY_RC=0
else
  OS_VERIFY_RC=$?
  fail "synthetic_host_double.py verify 退出码 $OS_VERIFY_RC（存在 OS 层断言失败）"
fi

# ---------------------------------------------------------------------------
# 4. OS-9：合法业务预检（--preflight-only）
# ---------------------------------------------------------------------------
cd "$APP_ROOT"
say "OS-9: python3 -B scripts/run_tests.py --preflight-only"
PREFLIGHT_RC=0
if python3 -B scripts/run_tests.py --preflight-only >"$EVIDENCE_DIR/container-preflight.log" 2>&1; then
  PREFLIGHT_RC=0
else
  PREFLIGHT_RC=$?
  fail "OS-9 合法预检失败（退出码 $PREFLIGHT_RC），详见 container-preflight.log"
fi
tail -n 40 "$EVIDENCE_DIR/container-preflight.log" 2>/dev/null || true

# ---------------------------------------------------------------------------
# 5. OS-10：既有负向安全断言（不退化）
#    预期：门禁拒绝 → 退出码 4。以下命令一律**不允许**被绕过或改写为成功。
# ---------------------------------------------------------------------------
NEG_LOG="$EVIDENCE_DIR/container-negative.log"
: >"$NEG_LOG"

run_negative() {
  neg_id="$1"
  neg_expect="$2"
  shift 2
  set +e
  ( "$@" ) >>"$NEG_LOG" 2>&1
  neg_rc=$?
  set -e
  if [ "$neg_rc" = "$neg_expect" ]; then
    say "OS-10 $neg_id: 退出码 $neg_rc == 期望 $neg_expect（通过）"
    echo "$neg_id exit=$neg_rc expect=$neg_expect pass=1" >>"$NEG_LOG"
  else
    say "OS-10 $neg_id: 退出码 $neg_rc != 期望 $neg_expect（失败）"
    echo "$neg_id exit=$neg_rc expect=$neg_expect pass=0" >>"$NEG_LOG"
    fail "OS-10 $neg_id 退化"
  fi
}

say "OS-10: 既有负向安全断言集合"
run_negative "NEG-01-run-tests-without-preflight" 4 python3 -B scripts/run_tests.py
run_negative "NEG-02-run-manual-tests" 4 python3 -B scripts/run_manual_tests.py

# NEG-03：测试模式（SHINIAN_TEST_MODE=1）下**没有**合法 SHINIAN_TEST_ROOT 时，
# 灾备 CLI 必须在打开任何数据库/创建任何文件之前 fail closed。
# 退出码按各 CLI 既有映射：backup.mjs / backup-all.mjs → 4；restore.mjs / restore-backup.mjs → 1。
run_negative "NEG-03-backup-no-test-root" 4 \
  node scripts/backup.mjs --db "$TARGET_ROOT/not-approved.sqlite" --out "$TARGET_ROOT/not-approved-out"
run_negative "NEG-04-restore-no-test-root" 1 \
  node scripts/restore.mjs --backup "$TARGET_ROOT/no-such-backup.sqlite" --target "$TARGET_ROOT/no-such-target.sqlite"
run_negative "NEG-05-restore-backup-no-test-root" 1 \
  node scripts/restore-backup.mjs --bundle "$TARGET_ROOT/no-such-bundle" --target "$TARGET_ROOT/no-such-dir" --verify-only

# 汇总 OS-9 / OS-10 的证据文件
python3 - "$EVIDENCE_DIR" "$OS_VERIFY_RC" "$PREFLIGHT_RC" "$NET_REPORT" <<'PY'
import json
import os
import sys
from datetime import datetime, timedelta, timezone

evidence_dir, os_verify_rc, preflight_rc, net_report = sys.argv[1:5]
neg_path = os.path.join(evidence_dir, "container-negative.log")

negatives = []
if os.path.isfile(neg_path):
    for line in open(neg_path, "r", encoding="utf-8", errors="replace"):
        line = line.strip()
        if "pass=" not in line or "exit=" not in line or "expect=" not in line:
            continue
        parts = dict(p.split("=", 1) for p in line.split() if "=" in p)
        negatives.append(
            {
                "id": parts.get("NEG", line.split()[0] if line.split() else "NEG"),
                "exitCode": int(parts.get("exit", -1)),
                "expected": int(parts.get("expect", -1)),
                "pass": parts.get("pass") == "1",
            }
        )

os9_pass = preflight_rc == "0"
os10_pass = bool(negatives) and all(item["pass"] for item in negatives)
os_isolation = os.path.join(evidence_dir, "container-os-isolation.json")
summary = {"pass": 0, "fail": 0, "delegated": 0}
if os.path.isfile(os_isolation):
    doc = json.load(open(os_isolation, "r", encoding="utf-8"))
    summary = doc.get("summary", summary)

doc = {
    "schema": "shinian-container-assertions/v1",
    "taskId": "SHINIAN-TASK-INFRA-002-CI",
    "generatedAt": datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds"),
    "identity": {"uid": os.getuid() if hasattr(os, "getuid") else None, "cwd": os.getcwd()},
    "networkSelfcheck": net_report,
    "osVerifyExitCode": int(os_verify_rc),
    "assertions": [
        {
            "id": "OS-9",
            "title": "合法业务预检（--preflight-only）",
            "expect": "allowed",
            "exitCode": int(preflight_rc),
            "pass": os9_pass,
            "log": "container-preflight.log",
        },
        {
            "id": "OS-10",
            "title": "原有负向安全测试不退化",
            "expect": "denied",
            "pass": os10_pass,
            "negatives": negatives,
            "log": "container-negative.log",
        },
    ],
    "osIsolationSummary": summary,
    "summary": {
        "pass": summary.get("pass", 0) + (1 if os9_pass else 0) + (1 if os10_pass else 0),
        "fail": summary.get("fail", 0) + (0 if os9_pass else 1) + (0 if os10_pass else 1),
        "delegated": 0,
        "total": 10,
    },
}
out = os.path.join(evidence_dir, "container-assertions.json")
with open(out, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
print(f"[entrypoint] 写出 {out}")
PY

# ---------------------------------------------------------------------------
# 6. 汇总 container-*.json 到 stdout 标记块（宿主 run_remote_ci.py 回传）
# ---------------------------------------------------------------------------
printf '\n=== SHINIAN-CONTAINER-EVIDENCE-BEGIN ===\n'
for f in "$EVIDENCE_DIR"/container-*.json; do
  [ -f "$f" ] || continue
  printf '\n--- %s ---\n' "$(basename "$f")"
  cat "$f"
  printf '\n'
done
printf '\n=== SHINIAN-CONTAINER-EVIDENCE-END ===\n'

# ---------------------------------------------------------------------------
# 7. 结论
# ---------------------------------------------------------------------------
if [ "$FAILURES" -ne 0 ]; then
  say "结论：FAIL（$FAILURES 项）"
  exit 1
fi
say "结论：PASS（非 root 通过、OS-1..OS-10 全部通过、未运行全量业务回归）"
exit 0
