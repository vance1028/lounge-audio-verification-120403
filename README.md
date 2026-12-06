# 酒廊音频接线与分区交付台架（Node.js，仅标准库）

客舱酒廊的公共讲解与分区服务提示共用一套音频设备。更换一台扬声器控制盒之后，
工程上不能只判断“有没有声”，而要在本地台架上分辨：

- **左右输出接反**（相关峰交叉、映射与标签相反）；
- **网络延迟 / 局部重排 / 链路挤占**（RTP 序号与时间戳、clock-map 区间、链路损伤）；
- **某一段播报实未送达**（传输回执存在，但回采音频无完整匹配 / 帧缺口）；
- 以及 **双路串音**、**只有单侧可核实**、**多匹配/叠加歧义**、**时钟参考不一致** 等
  “不能给出唯一合格结果”的情形。

本项目用**互相独立的模拟发送端、链路损伤代理、候选控制盒、回采端、时钟映射收集器**
在本机 `127.0.0.1` 上以真实 UDP 环回完成全链路；设备与音频全部为合成数据，
**只用于台架，不接真实客舱设备，也不含真实客语或广播线路**。

运行环境固定 Node.js `>=22.14.0 <23`（资料基于 22.14.0），运行依赖为零（仅 Node 标准库）。

---

## 快速开始

```bash
npm ci --offline --ignore-scripts --no-audit   # 核对锁文件（无第三方依赖）
npm run build                                   # 对 src/scripts/test 全部 .mjs 做 node --check
npm test                                        # node --test：48 个用例，全链路/判定/服务/进程
npm run baseline                                # （重新）生成西区换盒前基线原始记录
npm run demo                                    # 以真实时间倍率跑全部 13 个场景剖面并打印判定表
npm run demo:fast                               # 压缩时间倍率（0.05）快速跑全部剖面
npm start                                       # 启动值班台 HTTP 服务（默认 http://127.0.0.1:8787/）
```

CLI 也可直接使用：

```bash
node src/cli.mjs seed                 # 分析 data/inputs.json + assets 的种子原始记录事实
node src/cli.mjs profiles             # 列出场景剖面
node src/cli.mjs demo --profile east-normal --timeScale 0.05 --root /tmp/bench
node src/cli.mjs query --zone east    # 下一次查询：通道/时钟范围/可复用片段/待重采
node src/cli.mjs ingest <roundId> --zone east   # 迟到回采落盘后补做判定
node src/cli.mjs serve --port 8787    # 值班台服务
node src/cli.mjs agent box --job job.json       # 以独立进程运行某个 Agent 角色
node scripts/catalog.mjs [inputs.json]          # 原始资料来件清点（原有脚本）
```

所有运行产物默认写入 `var/bench/`（已 gitignore）：每轮一个目录，含
`report.json`、回采 WAV、`capture-<zone>.json`、`clock-maps.jsonl`、
`rtp-<zone>.jsonl`、`legacy-samples-<zone>.jsonl`。可用 `--root` 或
`EvidenceStore(root)` 改到临时目录（测试即如此）。

Docker（固定版本环境，`--network none` 下仍可用 loopback）：

```bash
docker build -t lounge-audio-verification .
docker run --rm --network none lounge-audio-verification   # CMD 为 npm test
```

---

## 系统架构

```
                         值班台 CLI / HTTP + SSE 看板 (src/server.mjs, src/web/index.html)
                                          │  编排 / 查询 / 证据库
                                          ▼
                       src/bench/runtime.mjs（一轮多区、顺序开放）
        ┌───────────────┬───────────────┬──────────────────┬────────────────────┐
        ▼               ▼               ▼                  ▼                    ▼
  SenderAgent      LinkAgent       BoxAgent（候选盒）   CaptureAgent        ClockCollector
  合成 PCM→RTP  →  UDP 损伤中继  →  RTP 重组/路由/渲染 →  声学混合+接线矩阵 →  clock-map JSON
  多 SSRC 同端口    延迟/抖动/丢包   新版 rtp-map：回报     mono / stereo-      （另一 UDP 端口，
  交错、seq/ts      重排/挤占       {boot,ssrc,sampleAt,  separated 回采       落 clock-maps.jsonl）
                   （真实定时器）    elapsedUsec,route}   WAV+frameAt
                                   老版 legacy-offset：
                                   仅采样日志本机起点
        └──────────── 全部为独立类、独立 UDP socket；也可经 `cli.mjs agent` 跑成独立进程 ────────┘
                                          │
                                          ▼
                     src/dsp（归一化互相关/多峰/分段覆盖/混合系数）
                     src/dsp/diagnose.mjs（接线/串音/单侧/缺口/时钟闸门综合判定）
                                          │
                                          ▼
                     EvidenceStore（轮次报告 + 见证索引 + sha256）→ buildNextQuery
```

- **发送端** `src/agents/sender.mjs`：把 `assets/*.wav` 与确定性合成片段
  （`src/core/synth.mjs`：每路独立标记音、类客语播报段）切成 4 样本/包的
  RTP（PT 96 = 8 kHz 单声道 L16 大端，12 字节头，与 `protocol.md` 一致），
  每事件一个 SSRC；同刻双路按包交错发送到同一目的端口。
- **链路** `src/agents/link.mjs`：真实 UDP 中继，施加固定延迟、抖动、种子丢包、
  确定性局部重排（`seq % 3 === 2` 额外保持，复现种子 v6 的 22,24,23 到达序）
  与拥塞窗口附加延迟；丢包键可精确指向某段播报的中间帧。
- **候选控制盒** `src/agents/box.mjs`：
  - 按 `(boot, ssrc)` 维护序号/时间戳解绕（16/32 位自然回绕、重启后序号重用）；
  - 每流独立重组泵与“每个缺失头独立等待窗口”，局部重排被吸收，**晚到帧计入 late
    并丢弃，绝不阻塞其他流（含已受理播报）的送出**；永久缺口以静音帧保持节拍并记录；
  - 新版 `rtp-map`（BX8，boot `b7/b8`）在**另一个本地 UDP 端口**发送公开约定的
    clock-map：`{kind:'clock-map', boot, ssrc, sampleAt, elapsedUsec:[lo,hi], outputRoute}`；
  - 老版 `legacy-offset`（BX5，boot `d2`）不发网络映射，只写采样日志
    `{type:'origin'|'sample'|'device-restart', boot, route, localSample, ...}`；
  - 盒→回采端使用内部 `LTAP` 抽头帧（`src/core/tap.mjs`，40 字节头 + PCM16LE，
    携带路由、boot、SSRC、RTP 时间戳与渲染偏移）。
- **回采端** `src/agents/capture.mjs`：按接收机能力建模——
  `stereo-separated`（东区 r4）为每个标签输出写一条同步 mono WAV，可同时隔离两个参考；
  `mono`（西区 c2）只写一条混合轨，邻区可听见、叠加信号不能直接签验。
  物理路径含每路由声学延迟/增益、接线矩阵
  （normal / swapped / crosstalk / single-dead）、可选邻区串音与确定性抖动。
  每条 WAV 配 `capture-<zone>.json`，其中 `frameAt` 是同一台架参考时钟上的不确定区间。
- **判定引擎** `src/dsp/diagnose.mjs`：互相关给出 lag/Peak/唯一峰与 LS 增益，
  `explainMix` 用已知源联合最小二乘恢复串音系数，`analyzeCoverage` 定位播报中的缺孔；
  再结合 RTP 连续性、clock-map/frameAt 区间与调度信息给出唯一结论。

---

## 场景剖面与判定类别

剖面位于 `data/profiles/*.json`（`npm run demo -- --all` 逐个运行）：

| 剖面 | 场景 | 期望判定 | 可交付 |
|---|---|---|---|
| `east-normal` | 新盒 BX8/b7、stereo r4、正常双路、轻度延迟+重排 | `pass` | ✅ |
| `east-swapped` | 物理接线 L/R 互换，相关峰交叉 | `swapped` | ❌（给整改动作） |
| `east-crosstalk` | 双路耦合，泄漏系数 ~0.42 | `crosstalk` | ❌ |
| `east-single` | eR 路径断开，仅 eL 唯一可核实 | `single-side`（missingRoute=eR） | ❌ |
| `east-gap` | 播报中段 10 帧被丢、盒端静音补洞 | `gap` | ❌ |
| `east-program-missing` | 已受理播报流整段被丢，回执仍在 | `gap`（PROGRAM_NOT_RECEIVED） | ❌ |
| `east-restart-congestion` | 58ms 重启 b7→b8（序号重用、区间 100µs），95–125ms 挤占；参考 72–78ms 独立机会，播报 112ms 保节拍 | `pass` | ✅ |
| `east-clock-untrusted` | clock-map 区间宽 600µs（>250µs 可信上限） | `clock-insufficient` | ❌ |
| `east-timing-skew` | eR 固定偏移 6 样本（750µs） | `timing-deviation`（区间 [730,770]µs） | ❌ |
| `west-legacy-pass` | 老盒 BX5/d2 + mono c2，逐路分时探针 + 复用换盒前基线 | `pass-reused` | ✅ |
| `west-mono-overlap` | mono 同快照叠加 chirp/ping（复现 combined.wav 条件） | `ambiguous` | ❌ |
| `dual-staged` | 一轮内先西（复用基线）后东（新盒双路） | west `pass-reused` + east `pass` | ✅ |
| `east-late-capture` | 回采迟到、轮次挂起；`ingest` 补析后 | `awaiting-capture → pass` | 补析后 ✅ |

判定类别：`pass | pass-reused | swapped | crosstalk | single-side | ambiguous |
gap | timing-deviation | clock-insufficient | inconclusive-receiver`。

**闸门规则（不可被回执绕过）**：

1. 传输回执（sender 已发、link 转发、box 收到、capture 落盘）只证明传输被受理；
2. 必须存在回采音频的强唯一匹配（默认 r≥0.78 且领先次峰 ≥0.12）与分段覆盖；
3. 帧缺口 / 整段播报未送达 → `gap`；多个有效竞争峰或 mono 叠加 → `ambiguous`；
4. 成对判定需要一致时间参考（新版 clock-map + capture `frameAt`，区间宽度 ≤250µs，
   共同时间偏差保守区间落在 ±500µs 内），否则 `clock-insufficient`；
5. 只有 `pass` / `pass-reused` 且证据真实时，`acceptance.deliverable=true`；
   **试验成功回执没有实收证据时一律不标可交付**（有测试专门锁定）。

---

## 调度策略：保哪个节拍、复用哪些见证、推迟哪个参考

`src/domain/schedule.mjs` 严格使用 `data/inputs.json` 的毫秒半开窗口：

- `programWindows` 是**已受理的真实播报节拍**，锚定窗口起点，任何参考/故障都不移动；
- `testWindows` 是仅有的参考安排时段，调度时避开播报占用与重启/拥塞中断（带 4ms 防护间隔）；
- `stereo-separated` 可把同组 L/R 参考放在同一时刻同时隔离；`mono` 默认把同组拆成
  **逐路、分时**探针（`allowMonoOverlay:true` 可刻意复现叠加歧义）；
- 窗口内放不下时输出 `deferredReferences` 与下一机会说明，而不是硬塞；
- 可由证据库中的合格原始见证覆盖的参考进入 `reusedWitnesses`，不再重复回采。

每轮报告的 `decision.lines` 与看板“本轮保节拍 / 复用 / 推迟”区域给出中文决策记录。

---

## 证据复用与“下一次查询”

- 种子记录在服务启动 / CLI 打开证据库时自动登记为见证：
  - `seed-rtp-b7-wrap`（seq 65535→0 回绕、ts+4、同 SSRC）；
  - `seed-rtp-b8-restart`（重启后 seq 重用为 0、ts=3 与 clockMap `sampleAt=3` 对齐）；
  - `seed-rtp-v6-reorder`（到达序 22,24,23、双 SSRC 同端口交错）；
  - `seed-clock-map-b7`（区间 4µs，trusted）/ `seed-clock-map-b8`（100µs，wide）；
  - `seed-audio-chirp-clean`（chirp→delayed-chirp：lag=17、r=0.999、唯一峰）；
  - `seed-audio-ping-overlay`（ping→combined：最佳 r=0.55 且多竞争峰，歧义样板）。
- `scripts/make-baseline.mjs` 生成 `data/records/west-baseline/`：西区 BX5/d2 + c2
  换盒前逐路接线原始 WAV 与 `baseline-manifest.json`（匹配事实由同一套 DSP 计算）。
  西区未随东区换盒变动，`west-legacy-pass`/`dual-staged` 凭
  `west-baseline-LR` 见证授予 `pass-reused`（校验区域、盒 boot、接线标签、文件存在）。
- `GET /api/query?zone=east[&channel=eL]`（CLI `query`）一次返回：
  - `channels[]`：每个确切通道的状态（verified / stale-receiver / mislabelled /
    crosstalk / no-evidence / ambiguous / gap / clock-limited / capture-late）；
  - `clockTrust`：按 boot/来源列出时钟区间、宽度与是否可做共同时间判定；
  - `reusableClips` / `reusableWitnesses`：可复用片段（含干净匹配的 lag/score）与见证；
  - `recaptureNeeded[]`：接收机更换、迟到未补析、单侧、叠加、缺口段、时钟 epoch 变更等
    **真正尚需重新回采**的精确清单与行动建议。

迟到回采：轮次可以 `lateCapture` 挂起为 `awaiting-capture`；回采 WAV/侧车落盘后
`node src/cli.mjs ingest <roundId>` 或 `POST /api/rounds/:id/ingest` 用同一判定引擎补析。

---

## 值班台 HTTP 服务

`npm start`（或 `node src/cli.mjs serve --port 8787 --host 127.0.0.1 --root var/bench`）
提供零依赖 HTTP 服务与中文单页看板（`src/web/index.html`，SSE 实时事件）：

| 方法/路径 | 说明 |
|---|---|
| `GET /` | 值班台看板 |
| `GET /api/health` | 健康检查 |
| `GET /api/topology` | 设备资料 + 当前连线状态 + 剖面 id |
| `GET/POST /api/state` | 读取/保存当前接线矩阵与接收机（下一轮按此连线生成即时剖面） |
| `GET /api/profiles` | 场景剖面清单 |
| `GET /api/seed` | 种子原始记录分析结果 |
| `GET /api/witnesses` | 证据见证 |
| `GET /api/rounds` / `GET /api/rounds/:id` | 轮次摘要 / 完整报告 |
| `POST /api/rounds` | 开轮：`{profileId, timeScale, lateCapture}` 或即时模式 `{zoneOrder, wiring, receivers, faults, timeScale}`；返回 `202 {roundId}`，事件走 `/api/events` |
| `POST /api/rounds/:id/ingest` | 迟到回采补析 |
| `GET /api/query?zone=&channel=` | 下一次查询定位 |
| `GET /api/events` | SSE：`round-start/zone-start/agents-ready/box-restart/diagnosis/zone-done/round-done/...` |

看板可：按当前连线（normal/swapped/crosstalk/single-dead）与接收机编号保存状态、
选择剖面或即时顺序（先西后东 / 先东后西 / 单区）、设置时间压缩与迟到模拟、
查看实时事件流、判定卡片（匹配矩阵/混合系数/偏差区间/发现与行动/调度决策/回执与产物）、
运行查询、浏览历史轮次与种子事实。

---

## 独立进程模式与测试

- `node src/cli.mjs agent <sender|link|box|capture|collector> --job job.json`
  让每个角色成为独立进程；`src/bench/process-runtime.mjs` 演示用五个子进程 +
  就绪文件/peers 文件两阶段交换端口跑完整链路（`test/process-e2e.test.mjs` 覆盖）。
- 测试（`node --test`，共 48 个用例）：
  - `test/rtp-clock.test.mjs`：RTP/TAP/WAV/时钟区间/种子十六进制事实；
  - `test/dsp.test.mjs`：种子相关峰、歧义多峰、缺孔覆盖、混合系数恢复；
  - `test/schedule.test.mjs`：窗口约束、mono 拆分/叠加、推迟、复用、中断避让；
  - `test/rounds-matrix.test.mjs`：13 剖面全链路判定矩阵 + 产物落盘；
  - `test/query.test.mjs`：查询定位、接收机 r4→r5 更换、迟到补析；
  - `test/server.test.mjs`：HTTP API、看板、SSE、后台轮次；
  - `test/box-isolation.test.mjs`：参考流缺帧/晚到不阻塞播报流；
  - `test/process-e2e.test.mjs`：五子进程链路 + 独立 `cli serve` 进程；
  - 原有 `test/fixtures.test.mjs`、`test/loopback.test.mjs` 保持通过。

## 边界

本项目是**台架/交付验证工具**：所有“设备”都是本地 UDP Agent，所有音频都是
确定性合成或随仓库提供的小型合成 WAV；不驱动真实声卡、不连接真实 RTP 设备、
不包含真实语音。时钟为台架参考时钟 + 不确定区间模型，数值用于判定逻辑与证据链，
不代表物理设备的真实计量精度。
