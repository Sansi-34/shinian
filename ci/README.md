# ci/ · 拾念 SHINIAN INFRA-002-CI 远程隔离工件（CANDIDATE ONLY）

> **候选工件，未经产品负责人授权不得推送、不得启用、不得触发任何远程运行。**
> 本目录只描述“应该怎么跑”；本机（Windows 开发机）**不允许**执行 docker build / docker run。

## 目录

| 文件 | 作用 |
| --- | --- |
| `ci/Dockerfile.test` | 两阶段测试镜像（builder 联网 `npm ci` / test 阶段不联网、非 root 10001、只读根） |
| `ci/container/entrypoint.sh` | 容器内唯一入口：非 root 断言 → 网络自检 → OS-1..OS-8 → OS-9 预检 → OS-10 负向断言 → 证据汇总 |
| `ci/source-snapshot-whitelist.json` | 候选源码快照白名单（include 规则 + 显式 denyGlobs） |
| `../scripts/ci/candidate_manifest.py` | 候选清单与摘要（`--write` / `--verify`，D7） |
| `../scripts/ci/make_source_snapshot.py` | 生成快照并逐文件核对 |
| `../scripts/ci/synthetic_host_double.py` | 宿主合成替身 + OS 层实测（OS-1..OS-8） |
| `../scripts/ci/run_remote_ci.py` | 宿主侧构造并运行容器（静态自检 + 证据回传） |
| `../scripts/ci/collect_evidence.py` | 证据索引（index.json + EVIDENCE-INDEX.md） |
| `../.github/workflows/infra-002-isolation.yml` | 候选工作流（仅 workflow_dispatch + 人工开关） |

## 构建与运行（在具备 Docker 的 Linux/远程环境执行）

```bash
# 1) 生成候选快照（工作区语义，含未提交/未跟踪文件）
python -B scripts/ci/make_source_snapshot.py --root . --out output/infra-002-ci/snapshot

# 2) 生成并校验候选清单（D7）
python -B scripts/ci/candidate_manifest.py --root . --write output/infra-002-ci/evidence/candidate-manifest.json
python -B scripts/ci/candidate_manifest.py --root . --verify  output/infra-002-ci/evidence/candidate-manifest.json

# 3) 构造并运行隔离测试容器（构建阶段可联网，测试阶段 --network none）
python -B scripts/ci/run_remote_ci.py --root .

# 4) 汇总证据
python -B scripts/ci/collect_evidence.py --root .
```

等价的裸 docker 命令（`run_remote_ci.py` 会自动生成完全一致的形态）：

```bash
docker build -f ci/Dockerfile.test -t shinian-infra-002-test:<manifestSha256前12位> output/infra-002-ci/snapshot

docker run --rm \
  --network none \
  --user 10001:10001 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --pids-limit 512 \
  --memory 2g \
  --read-only \
  --tmpfs /tmp:rw,size=512m,exec \
  --tmpfs /opt/shinian/tmp:rw,size=512m,exec \
  --env-file output/infra-002-ci/scratch/ci-synthetic-<runId>.env \
  --env SHINIAN_HOST_DOUBLE_PORT=<宿主合成监听端口> \
  shinian-infra-002-test:<manifestSha256前12位>

docker cp shinian-infra002-<tag>:/opt/shinian/tmp/evidence/. output/infra-002-ci/evidence/
```

**禁止**出现的参数（`run_remote_ci.py` 会做静态自检并拒绝运行）：
`-v` / `--volume` / `--mount` / `--privileged` / `--cap-add` / `--device` /
`--network host` / `--pid host` / `/var/run/docker.sock`。

## 本机（Windows 开发机）不可运行的声明

本机**没有** Docker / Podman / nerdctl，且任务纪律禁止在此安装任何系统组件、
禁止触碰正式服务。因此：

* 本机**未执行** `docker build`、**未执行** `docker run`，**未回传**任何容器证据；
* `scripts/ci/run_remote_ci.py` 在本机如实返回 `BLOCKED: docker unavailable on this host`（退出码 30）；
* 本机唯一如实记录的负向事实是：以**宿主 Windows 身份**运行
  `synthetic_host_double.py verify` 时，OS-1..OS-6 全部**可达**（`pass:false`），
  这恰好证明“应用层守卫不等于 OS 隔离”，也证明 Linux 容器的隔离结论**不能外推**到 Windows；
* OS-7（合成库迁移/读写/WAL）与 OS-8（边界内合成模型服务）在本机**可以**如实通过，
  因为它们不依赖隔离边界。

## OS-1..OS-10 归属

| ID | 执行者 | 说明 |
| --- | --- | --- |
| OS-1..OS-6 | `synthetic_host_double.py verify`（容器内） | 直接使用 `open/unlink/sqlite3.connect/socket.connect_ex`，记录 OS 层异常 |
| OS-7 | `synthetic_host_double.py verify`（容器内） | 边界内建库 + `drizzle/migrations` 迁移 + 读写 + WAL |
| OS-8 | `synthetic_host_double.py verify`（容器内） | 边界内合成模型 HTTP 服务；同时再次尝试宿主模拟服务（必须失败） |
| OS-9 | `entrypoint.sh` | `python3 -B scripts/run_tests.py --preflight-only` |
| OS-10 | `entrypoint.sh` | 既有负向安全断言（`run_tests.py` 无预检、`run_manual_tests.py`、`restore.mjs` 非白名单参数），期望退出码 4 |

`entrypoint.sh` **不运行**全量业务回归；`run_tests.py` 不带 `--preflight-only` 被门禁拒绝（退出码 4）
是预期行为，入口脚本不会绕过。

## 诚实性约定

* `candidate_manifest.py` 的 `manifestFileSha256` 采用**自引用掩码**语义：
  落盘时该字段先渲染为 64 个 `0`，对该字节串取 SHA-256 后再写回（长度不变）。
  因此把落盘字节里这 64 个字符还原成 `0` 即可逐字节复算。
  文件字节的**真实** SHA-256 由同目录 `*.json.sha256` 边车给出，交付报告只引用该值。
* 任何“连接被拒”只有在宿主监听器确实在服务（`SHINIAN_HOST_DOUBLE_SERVING=1`）时才算 OS-6 通过。
