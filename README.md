# 巡展体验舱离线网关

现场电脑保存门磁、人数和虚拟播放控制器的上报，值班员可以开场、停场、办理维护及查看交班记录。示例是合成的巡展场地。虚拟控制器用于软件联调，真实设备接入需要各自的本地保护和经过验证的驱动。

## 运行

运行时为 Node.js 24.22.2、npm 11.19.1，使用内置 HTTP、SQLite 和测试运行器。

```sh
npm test
npm run build
npm run acceptance
```

验收命令在临时目录建立网关库、设备队列和本地 HTTP 服务，实际执行配对、开场、门磁变化、重开数据库、停场确认和交班查询。正常服务启动方式如下。

```sh
npm start -- --layout samples/layout.json --credentials /path/to/local-credentials.json --database var/venue.sqlite
```

服务监听 127.0.0.1，默认端口 9400。凭据文件由场地管理方保管，包含 `operators` 数组和 `devices` 对象。每个工作人员提供 `id`、`role` 和独立的 `token`，每台设备的令牌以设备 ID 为键，覆盖布局内的全部设备。令牌应随机生成，使用 24–128 个 URL 安全字符。运行中修改布局前应先保存旧场馆的交班记录，新布局使用独立数据库。

## 日常操作

所有业务接口使用 `Authorization: Bearer <token>`。POST 请求体使用 JSON，工作人员的写请求另带 `Idempotency-Key`。一次成功写入可以用原身份、原请求键和相同内容重试，返回当时确认的结果，客户端另用 GET 查询当前状态。

| 使用者 | 方法和路径 | 请求或读取内容 |
| --- | --- | --- |
| 主管 | POST /v1/devices/{device}/pair | 提供 `expectedGeneration`、本次启动的 `boot` |
| 设备 | GET /v1/devices/{device} | 查看本设备的绑定、下一序号和观测 |
| 设备 | POST /v1/devices/{device}/frames | 上报单帧 |
| 设备 | POST /v1/devices/{device}/batch | 提供最多 64 帧的 `frames` |
| 控制器 | POST /v1/devices/{device}/poll | 提供 `generation`、`boot`，空闲时返回空指令 |
| 值班员 | POST /v1/zones/{zone}/sessions | 提供 `program`、`guests`、`durationMs` |
| 值班员 | POST /v1/sessions/{session}/stop | 提供现场 `reason` |
| 主管 | POST /v1/sessions/{session}/handover | 指定备用控制器 `target` 发起场次内交接 |
| 主管 | POST /v1/sessions/{session}/handover/commit | 备机预备确认后提交，主机暂停让出 |
| 主管 | POST /v1/sessions/{session}/handover/takeover | 围栏过后依据 `reason` 强制接续结果不明的旧机 |
| 主管 | POST /v1/sessions/{session}/handover/abort | 提供 `reason` 取消尚未切换输出权的交接 |
| 值班员 | POST /v1/sessions/{session}/choices | 观众现场分支选择 `branch` |
| 主管 | POST /v1/zones/{zone}/maintenance | 提供 `enabled` 和 `reason` |
| 值班员 | POST /v1/zones/{zone}/holds/{hold}/ack | 提供 `reason`，登记接手处理 |
| 主管 | POST /v1/zones/{zone}/holds/{hold}/clear | 提供 `reason`，检查恢复条件 |
| 工作人员 | GET /v1/zones 和 GET /v1/zones/{zone} | 查看当前场次、阻断原因和设备证据 |
| 工作人员 | GET /v1/sessions/{session} | 追踪场次、指令和结束结果 |
| 工作人员 | GET /v1/events | 可按 `zone`、`device`、`session`、`kind` 过滤，以 `after` 和 `limit` 翻页 |
| 工作人员 | GET /v1/handoff | 必填毫秒参数 `from`、`to`，可选 `zone` |

主管可办理值班员操作。观察员有工作人员查询权限。设备凭据只能用于本设备，控制器单独具有取令能力。API 细节和节点端启动方式见 [现场设备协议](docs/protocol.md)。

## 场次内控制器交接

每个舱位可配置一台或两台控制器；第二台是备用播放器，拥有独立设备身份和令牌。未配对备用槽位的舱位继续按单控制器方式办理，备机未启用只在舱况 `notices` 中提示，不阻断开场。主管可以在一个已经交给观众、正在运行的场次内发起交接，全程保留同一场次身份、已确认进度和原定结束时刻，不会拆成两场，已播放时长、现场观众和交班统计仍归入这一场。

交接分四个阶段，全部落在同一 SQLite 事务里推进：

1. **preparing（备机预备）**：主管对备用控制器发起 `handover`，网关下发 `prepare` 指令，携带节目、最后确认位置 `positionMs`、已生效分支和场次快照。主机仍持有唯一输出权，观众看不到中断。此阶段互动不封停，观众分支选择仍可送达主机。
2. **releasing（主机让出）**：备机确认预备后主管 `commit`，主机收到 `release` 并把画面冻结在最后确认位置（`paused`）。任一时刻最多只有一台播放器获准输出。
3. **resuming（备机接续）**：系统确认旧机让出后向备机下发 `resume`，从最后确认位置、按剩余时长接续；已生效分支随指令带走，已展示的分支开头不会重播。
4. **completed（完成）**：备机运行确认后输出权切换到备机。

让出输出权的确认依据有三种，且都以持久化样本和绑定为准，网关重启后结论一致：

- 旧机应用 `release` 后报出与该指令绑定的 `paused` 或 `idle` 样本（`paused_confirmed` / `idle_confirmed`）；
- 主管为旧机配对换代，旧绑定立即失效（`binding_replaced`）；
- `release` 超时且围栏期内没有任何来自旧绑定的新鲜运行证据时，主管在 `takeover` 登记依据后强制接续（`supervisor_override`），同时开安全留置记录旧机仍可能输出的不确定性。围栏未过或仍有新鲜运行证据时强制接续会被拒绝。

等待旧机回报期间，场次视图的 `handover` 对象给出可操作处置状态：`actionable` 列出当前能做什么，`sourceOutput.classification` 区分旧机是“仍可能输出（may_still_output）”还是“可确认已停下”，并附最后可确认节目位置和尚待确认的分支选项。旧机恢复网络后的迟到回报只能按重放或迟到归档，退役控制器取不到任何新指令，无法重新掌握该场；若退役机仍上报运行，会登记 `retired_controller_output` 安全留置。门磁打开、值班员停场、维护或原定结束时刻在交接各阶段都照常生效，停机指令发给当前或即将持有输出权的控制器。


交班窗口按网关记录时间采用左闭右开区间，最长 12 小时。请求、运行、结束分别归入发生转换的窗口。已确认运行时长取运行确认到最早的停场请求或计划结束时刻；未确认场次另计。报告中的当前舱况取查询当时的同一数据库读快照，`eventThrough` 对应该次读快照的事件上界。
