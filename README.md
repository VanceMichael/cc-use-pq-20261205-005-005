# 湾岸借还服务

柜机可以代表异地运营方接收共享充电宝。服务将用户的租赁费用、柜机保管和运营方之间的接收费分别登记，以同一份入柜凭证衔接。样例采用合成记录，不连接真实柜机、支付服务或外汇服务。

## 启动

运行环境为 Node.js 22.16 至 22.x。开发机初次准备使用仓库锁定的 npm 依赖。依赖已准备时，直接执行：

```sh
npm run build
npm test
npm run acceptance
```

验收启动一个本地 HTTP 服务和临时 SQLite 数据库，验证异地入柜、原计费版本、汇率暂缺及补录、跨日出单、申诉部分退款、跨区接收费用争议的两方核对与差额修正和重启恢复。数据库在验收结束后清理。

正式入口为 `npm start`。在服务运行目录外建立访问配置文件，内容是一个 JSON 数组，每项包含 `scope`、`id` 和 `token`。凭据由部署方生成，文件只允许服务账号读取。设置 `ACCESS_FILE` 指向它，`DB_PATH` 指向数据库，`PORT` 默认 8080，`HOST` 默认 127.0.0.1。读写 SQLite 的服务进程对数据库目录需有权限。SQLite 默认开启外键、WAL 与事务。首次启动初始化数据库，后续启动沿用同一个文件。对外监听时由部署方配置 TLS、客户端接入和访问限制。

## 业务口径

- 所有办理时间使用 Unix 毫秒，结算日以北京时间零时划分。操作接口接受受信任柜机和柜台提供的办理时间，不从服务接收时间推断何时入柜。
- 借出占用单个设备，同一客户同时只可持有一笔未还借单。开单时保留出借方计费版本及当时有效的互认协议。计费给出一次免费时间，从免费结束后按 24 小时切段，每段按计费间隔向上取整，然后应用单段和整单封顶。所有金额是相应币种的最小整数单位。
- 本方可接收的柜机与异地方分别判断。新借单只继承在借出时生效的互认协议。已签发的借单在其存量接收窗口内仍可归还到协议接收方。实际空槽及柜机停用状态在入柜动作里再次核对。窗口均采用起点含、终点不含。
- 异地或损坏设备进隔离槽。归属方可发起调回，原柜机交出后设备进入运输中，目标柜机复核收回后才重新占用槽位。异地柜机检验只能登记状态，不能放行他方设备。归属柜机经有效检验才能重新借出损坏设备。
- 正式入柜时停止用户计费。接收费按借出时承诺计算，若需换币则按实际入柜时间的汇率进行最小单位四舍五入。缺汇率不影响入柜和用户账单，只让该笔接收费等待补录。支付由柜台登记凭据，费用金额和接收服务费各自独立。
- 清算单只纳入该日尚未出单的同方向接收费，日结束前不能建立。出单后成员与金额冻结。迟录的同日归还可进入增补单，旧单继续有效。接收方确认时复核单据成员和总额。
- 用户可就已归还的借单发起申诉。同笔同类申诉一次只允许一条待处理，原出借方可以审核退款或驳回。退款受实际收款余额约束，保留收款及退费记录，接收费仍按原凭证。
- 跨区接收明细（一条 accrual，以借单为主键）可发起费用争议，争议固定其旧入柜凭证、出借方与接收方及清单归属。两方分别提交本方核对的对账币种绝对金额；达成一致前可反复改正或撤回本方意见。两方当前有效金额相等即议定，意见随即锁定，只能由财务确认。同一行同时只允许一张处于核对中或待确认的争议（部分唯一索引保证）；争议挂起期间，尚未出单的明细不会被纳入新清算单，`/clearing` 把未出单金额拆成 `issuableEntries`（可继续出单）与 `heldEntries`（等待结论），其余无争议金额照常出单。
- 议定结论由财务确认一次后开出修正行（`fee_corrections`）：修正行携带带符号差额 `delta = 议定金额 - 本轮基础金额`、方向（`reduce`/`increase`/`none`）和确认时间所属北京账期。确认是一次性状态转换，重复确认返回 `dispute_confirmed`，同一幂等标记重试仍回读原响应。修正绝不改写原清算单、原 accrual 或已签收金额：原清单继续按原金额对账；原清单已签收时，经确认的差额只在更正发生的账期通过运营日报的 `corrections` 独立体现。新修正行可经 `sourceStatementId`、`returnId`、`rentalId` 和 `disputeId` 追到旧清单、旧入柜凭证与两方同意的结论（含各自意见、版本依据和时间）。
- 对同一行再次提出更正时，新一轮 `baseFee` 取原口径加历次已确认差额（即最近一次议定金额），差额逐轮链式累计；在途争议互斥，防止两个尚未处理的意见重复冲减同一段费用。用户租赁账单、收款凭据与退款记录完全不参与运营方争议，消费者仍可凭自己的回执经 `/rental` 核对收款与退款明细。
- 运营日报将入柜、收款和退款各自按其实际办理日汇总。会计复核能区分待汇率、待出单与已出单，发现设备保管重复或缺失、账单退款合计和清算金额差异；更正账期的日报单列 `corrections` 与按币种汇总的 `correctionTotals`，原日仍只呈现原服务与原单口径。

## HTTP 接口

除 `GET /health` 外，提供 `Authorization: Bearer <凭据>`。所有 POST 接受 JSON 对象并需要 `Idempotency-Key`。同账号、接口和请求标记的相同内容只执行一次，重试回读原响应。相同标记下改变内容会返回 409。请求失败时状态和业务写入一并回滚。成功响应使用 `data`，写接口还返回 `replayed`。失败响应使用 `code`、`message` 和可选 `details`。

| 办理角色 | POST 路径（均以 `/v1` 开头） | 请求字段 |
|---|---|---|
| 联网管理员 `network` | `/operators` | `id,name,region,currency` |
| 联网管理员 | `/stations` | `id,name,operatorId,region,mode,slots` |
| 联网管理员 | `/agreements` | `id,origin,host,hostRegion,effectiveAt,endsAt,hostFee,honorUntil` |
| 归属运营方 `origin` | `/devices` | `id,ownerId,model,stationId,slot` |
| 归属运营方 | `/tariffs` | `id,operatorId,startsAt,endsAt,graceMinutes,stepMinutes,stepFee,dailyCap,totalCap` |
| 柜机 `station` | `/station-mode` | `stationId,mode`，模式为 `online`、`return_only` 或 `closed` |
| 出借柜机 | `/borrow` | `id,customerId,stationId,at` 和可选 `deviceId` |
| 归还柜机 | `/return` | `id,rentalId,deviceId,stationId,slot,receivedAt,damageReported` |
| 运营方 | `/collection` | `rentalId,receipt,amount,at` |
| 财务 `finance` | `/rates` | `id,from,to,startsAt,endsAt,numerator,denominator` |
| 财务 | `/convert-fee` | `rentalId` |
| 财务 | `/close-clearing` | `id,originId,hostId,periodStart,at` |
| 接收运营方 | `/ack-clearing` | `id,at` |
| 争议两方运营方（财务亦可代发起） | `/disputes` | `id,rentalId,at,reason`，可选 `versionRef,proposedFee,note`；`rentalId` 即接收明细（accrual）主键，带 `proposedFee` 时一并登记发起方首条核对意见 |
| 争议两方运营方 | `/dispute-opinion` | `disputeId,proposedFee,at`，可选 `versionRef,note`；本方已有有效意见时再次提交即改正（仅限未议定） |
| 争议两方运营方 | `/dispute-opinion-withdraw` | `disputeId,at`，可选 `note`；撤回本方尚未议定的有效意见，之后可重新提交 |
| 争议两方运营方 | `/disputes/cancel` | `id,at`，可选 `note`；仅 `open`（尚未一致）的整张争议可撤回 |
| 财务 | `/disputes/confirm` | `id`（争议单）、`at`，可选 `correctionId,note`；两方一致后确认一次并开出修正行，重复确认返回 `dispute_confirmed` |
| 用户 `customer` | `/claims` | `id,rentalId,customerId,category,at,description`，类别为 `charge`、`condition` 或 `recognition` |
| 出借运营方 | `/resolve-claim` | `id,decision,amount,at,resolution`，决定为 `declined` 或 `refund` |
| 设备归属方 | `/transfers` | `id,deviceId,fromStation,fromSlot,destination,at` |
| 原保管柜机 | `/handover` | `id,deviceId,at` |
| 接回柜机 | `/receive-transfer` | `id,deviceId,slot,conditionConfirmed,at` |
| 设备归属方 | `/cancel-transfer` | `id,note` |
| 柜机 | `/inspection` | `stationId,slot,passed,note` |

读取入口也在 `/v1` 下：

- `/estimate` 接受 `stationId,at` 和可选 `durationMinutes`。`/return-options` 接受 `rentalId,at`。`/rental` 按 `rentalId` 读取原借单、入柜凭证、账单及申诉。
- `/inventory` 按 `stationId` 读取空槽、隔离槽及可借数。`/transfer-inbox` 读取柜机当前待交出或待接回调回单。
- `/overdue` 接受 `operatorId,at` 和可选 `days`。`/claim-worklist` 读取出借方待复核申诉。待办支持 `after,limit` 游标。
- `/clearing` 按 `originId,hostId,periodStart` 查看接收费用，返回 `entries`、`totalOpen`，以及争议挂起拆分 `issuableEntries/totalIssuable`（可继续出单）与 `heldEntries/totalHeld`（等待结论，带 `dispute`）和该账期 `corrections` 独立差额。`/statement` 按 `id` 读取清单、复核结果及挂在该清单旧行上的 `corrections`。`/operation-day` 按 `periodStart` 查看当前运营方日报，原日含原归还行与原单口径，更正账期另含 `corrections` 与 `correctionTotals`。
- `/dispute` 按 `id` 读取争议单（两方意见、议定结论、修正行与旧明细快照）；`/disputes` 支持 `rentalId` 或 `originId,hostId,status` 列举并支持 `after,limit`；`/dispute-worklist` 读取本运营方在办（`open`/`agreed`）争议。`/correction` 按 `id` 读取修正行及其旧凭证、旧清单与两方结论；`/corrections` 支持 `originId,hostId,periodStart,rentalId` 与游标列举。争议与修正读取对财务开放，运营方仅限自己参与的两方。
- `/audit` 供管理及财务稽核，除设备、退款、清算单外还核对修正差额算术、争议与修正一一对应、在途争议唯一和修正链接一致，并返回 `openDisputes`、`corrections` 计数。`/activity` 供联网管理员按 `subject,after,limit` 顺序回查写入动作；争议全流程以争议单编号为 subject 留痕。

动作式别名 `/open-dispute`、`/submit-dispute-opinion`（或 `/v1/dispute-opinions`、`/v1/dispute-opinion`）、`/withdraw-dispute-opinion`、`/cancel-dispute`、`/confirm-dispute`、`/issue-correction` 与上述规范路径等价，便于按项目既有动作命名风格接入。

地区使用 `GD`、`HK`、`MO`，币种使用 `CNY`、`HKD`、`MOP`。柜机的凭据编号使用柜机编号，运营方凭据编号使用运营方编号，用户凭据编号使用借单账户编号。验收所用的凭据由测试临时生成。
