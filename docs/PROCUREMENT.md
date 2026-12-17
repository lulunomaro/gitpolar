# 采购与库存

入口为 /procurement/，与主站及 NAS 管理后台共用飞书会话和品牌导航。页面沿用 GitHub 的标签、表格、状态标识与操作记录风格。既有 rmuc-machining-hub 的分类、STEP/DWG 配对和包络尺寸工作流作为业务参考；没有拷贝供应商的账号、私有接口或报价算法。

## 日常操作（五步闭环总流程）

采购全流程涵盖：**① 组员提交采购 → ② 组长审批 → ③ 采购审批 → ④ 订单与菜鸟驿站物流（已下单 → 待发货 → 已发货 → 运输中 → 到货显取件码） → ⑤ 待入库 & 拍照入库**（无出库环节）。顶部导航精简为「发起采购」「我的待办」「入库管理」「采购工作台」「负责人设置」五个入口，并内置 `tools/cainiao-mcp`（基于 MIT 协议的 `parcel-pilot-mcp` 增强）对接个人菜鸟/淘宝/京东账号包裹与驿站取件码：

1. **发起采购（按兵种专业定制，同屏即填即提）**：
   - **机械采购**：支持**定制加工件（STEP 3D 预览 + 自动孔检测 + 螺纹/光孔面标注 + DWG 工程图）**、**机械标准件/型材**及**批量导入 BOM/压缩包自动配对**，内置加工厂商（铨洲、嘉立创 CNC/3D 打印/钣金等）、材质、工艺细分、表面处理及公差粗糙度选项。
   - **硬件采购**：分为**PCB 打样 / SMT**（板厂、层数、板材板厚、铜厚、阻焊颜色、表面工艺、SMT/钢网，并支持上传 **Gerber `.zip` 压缩包**）与**电子元器件**（封装如 `0402`/`LQFP-64`、立创商城编号 `Cxxxxxx`、品牌型号，并支持导入立创商城 / EDA BOM 表格）。
   - **电控采购**：精简快捷表单，覆盖开发板/核心板、电机/电调配件、传感器/通信模块、硅胶线/电源线、端子接插件及电池电源。
   - **算法 / 通用**：极简四项表单（名称、规格/型号、数量/单位、链接/单价），十秒即可加入右侧「本次采购单」并直接提交组长审批，无需跳转独立购物车。
2. **组长审批（初审）**：同组组长在「我的待办」初审，退回时填写原因；申请人修改退回单后可重提，通过后明细冻结并自动流转至采购审批。若涉及铨洲批量询价或按单件打回换图，组长/采购负责人仍可在工作台生成修订重提单。
3. **采购审批（二审）**：全队采购总负责人在「我的待办」审批通过后，整单标记为已进入待入库，所有明细自动出现在「入库管理 → 待入库」（不再需要手动点“确认到货”）。
4. **待入库 & 拍照入库**：任何已登录成员打开「入库管理」，点击待入库物料，用手机摄像头拍照或选择实物照片，选填库位后确认入库；整单收齐后自动标记为已全部入库（`stocked`），在「已入库」可查看凭证照片、经手人与时间。

螺纹标注保存的是原始文件中的 meshIndex、BRep faceIndex、点坐标、螺纹规格、深度与通孔标记，文件保存 SHA-256。它是人工加工要求，不是自动孔识别或供应商加工可行性判定；STEP 文件更换时需要重新标注。每个 STEP/STP/DWG/Gerber(`.zip`) 附件最大 64 MiB。

## 职责

Git 的 admin/writer/reader 与采购职责分别管理。Git 只读成员也能发起采购申请。

| 角色 | 作用 |
| --- | --- |
| 超级管理员 | 管理全站、增删超级管理员和负责人，查看和代办所有车组采购 |
| member | 使用本人所属组提交申请、查看进度和拍照入库 |
| 车组组长 | 查看本组申请及附件，编辑本组草稿或退回单，代办提交与到货，初审其他成员的申请，导出本组采购表 |
| 采购总负责人 | 审批组长审核通过的申请，筛选所有车组已提交的申请并导出 Excel 或 Word |
| storekeeper | 查看后续申请、同步飞书凭证 |

网站长期维护人始终拥有超级管理员权限。在「管理后台 → 超级管理员」可以查看长期维护账号，按姓名、部门或账号编号添加其他超级管理员，或移除已有任命。已预建工作台的成员可在首次登录前获任。飞书通讯录用于识别账号和成员归属，网站独立保存任命。

在「采购 → 负责人设置」选择车组和成员，点「添加」任命组长。每组可有多位组长，全队采购总负责人同样支持添加多位，名单右侧均可以变更或删除。改派后，在途待办交给新负责人。

每次有新的采购单正式提交（含新建提交、修改重提与退回零件修订单提交）时，后端会在同一事务内向该申请所属车组的全部审核组长及全队采购负责人写入飞书通知队列（同一人兼任组长与采购负责人时自动合并为一条消息），并在事务提交后异步通过飞书机器人发送交互卡片（含单名、车组、申请人、预算、物料摘要及站内详情直达按钮）。通知优先使用跨应用一致的飞书 `union_id`（支持已预建但尚未首次网页登录的负责人），回退使用 `open_id`。默认复用 `FEISHU_NOTIFY_APP_ID`、`FEISHU_APP_ID`、`FEISHU_LOGIN_APP_ID` 或显式配置的 CLI 应用凭据；对应飞书应用需开启「机器人」能力并开通 `im:message:send_as_bot` 权限。网络波动或权限未就绪时自动保留于 `pc_feishu_notifications` 退避重试，也可在「负责人设置」点击「立即补发通知」手动触发。

设置 `FEISHU_PROCUREMENT_GROUP_SOURCE=cli` 使用同步至 NAS 的飞书 CLI 通讯录。运行 `python scripts/read-feishu-directory.py` 可在有权限的工作站输出完整名单，送入以站点环境运行的 `node scripts/provision-feishu-workbenches.mjs -` 后生效。同步按同租户成员身份关联账号，完整快照会撤回已离开可见通讯录的分组。只有一个所属组时自动路由，多个所属组可从中选择。暂无归属时可以存草稿，补全后提交。使用人员表的部署可设置 `FEISHU_PROCUREMENT_GROUP_SOURCE=table` 并配置人员字段和车组字段。手动维护的部署需要先给成员分配本人所属组。

组长通过后申请为 approved，待采购总负责人审批。总负责人通过后标记为 ordered 并逐项进入待入库。旧申请中已下单或已确认到货（received）的未入库明细也出现在待入库列表。每条明细独立收货，整单收齐后申请为 stocked。历史凭证保留原经手人和时间。库存按类别、类型、名称、规格、单位和库位合并。

## 飞书仓库连接

登录使用的飞书用户授权，与 NAS 持续运行所需的应用仓库权限是两个场景。同步以自建应用身份获取 tenant_access_token；必须把真实 Base 授权给应用，并在开发者后台开通相应记录读取/创建权限。

配置两张现有表：

- FEISHU_WAREHOUSE_BASE_TOKEN：Base 的 app_token。
- FEISHU_WAREHOUSE_TABLE_ID：接收入库流水的 table_id。
- FEISHU_INVENTORY_TABLE_ID：可选的现有库存余额表，页面只读查询，不覆盖其数量。

入库流水字段默认映射：

| 映射键 | 默认字段名 | 字段类型 |
| --- | --- | --- |
| receiptId | gitpolar入库ID | 文本；稳定凭证标识 |
| name | 物料名称 | 文本 |
| spec | 规格型号 | 文本 |
| quantity | 数量 | 数字 |
| unit | 单位 | 文本 |
| location | 库位 | 文本 |
| requestId | 采购单 | 文本 |
| createdAt | 入库时间 | 日期；API 传毫秒时间戳 |
| actor | 入库人 | 文本 |

实际字段不同则在 FEISHU_WAREHOUSE_FIELDS 填写 JSON 映射，例如 {"name":"零件名称","location":"货架位置"}，其他字段沿用默认值。现有库存余额查询默认读取物料名称、规格型号、单位、库存数量、库位；FEISHU_INVENTORY_FIELDS 可用 name/spec/unit/quantity/location 覆盖字段名。

凭证初始 pending；项管或库管点击同步后更新为 synced/failed。先按稳定入库 ID 查询已有飞书记录，再用同一个 UUID client_token 创建，恢复网络响应丢失后的未确认写入。失败保留错误，重试不重复增加本地库存。每次最多处理 20 条；FEISHU_WAREHOUSE_AUTO_SYNC=true 时每分钟处理一批，默认关闭。外部表字段需先配置好，再开启。

飞书现有库存和本地库存分开呈现，避免把同一批物料加两次。未提供仓库地址/表 ID、应用权限或字段映射时，页面显示待配置，不会声称已连接。当前尚未对用户的正式飞书仓库执行读写。

## 数据、分层存储与 API

采购和库存业务表使用 `pc_` 前缀。系统采用固态/机械盘冷热分层：随机读写的 SQLite 关系表与索引保存在固态盘 `DATA_DIR/gitpolar.sqlite`（临时索引与转换沙箱位于 `DATA_DIR/tmp`），而所有顺序读写的大文件统一落盘在机械盘 `BULK_DATA_DIR`（包括 `procurement/files/` 下的 STEP/STP/DWG/Gerber `.zip`、`procurement/receipt-photos/` 下的 JPEG 入库凭证照片、`avatars/` 下的头像，以及相册预览、文档预览、固件包缓存和 Git/LFS 对象）。历史 SQLite 表中的残余二进制照片和头像会在服务启动时自动迁移至机械盘并释放数据库页。每条入库明细有唯一凭证，`pc_stock_receipts` 同时充当待同步队列，操作记录和凭证业务字段不可篡改。

| 方法与路径 | 用途 |
| --- | --- |
| GET /api/procurement/meta | 团队、本人职责、项管可分配成员 |
| POST /api/procurement/teams | 手动分组模式下由管理员创建团队 |
| GET、PUT、DELETE /api/admin/super-admins | 管理后台读取名单，按站点账号 userId 添加或移除其他超级管理员。长期维护账号受保护 |
| PUT /api/procurement/assignments | 项管分配用户团队职责 |
| PATCH /api/procurement/assignments | 管理员按 previousTeamId、previousUserId 定位原任命，在同一事务内变更为 teamId、userId 指定的负责人 |
| DELETE /api/procurement/assignments | 管理员按 userId、teamId、role 删除一项审核组长或库管职责 |
| PUT /api/procurement/chief | 项管设置全队采购总负责人，userId 为站点账号 ID，null 表示清空 |
| GET /api/procurement/inbox | 本组待审核及采购总负责人待处理的申请 |
| GET /api/procurement/reports | 组长汇总自己负责的车组，采购总负责人和超级管理员汇总全队已提交的申请 |
| GET /api/procurement/reports/export | 按当前所属组、物料类别、状态和日期筛选导出，format 支持 xlsx、docx |
| GET/POST /api/procurement/requests | 可见申请清单 / 创建草稿 |
| GET/PATCH /api/procurement/requests/ID | 明细、审计 / 编辑草稿或退回单 |
| POST /api/procurement/requests/ID/actions | 提交、组长审核或退回、采购总负责人审批通过（chiefApprove）或退回（chiefReject） |
| GET /api/warehouse | 所有已登录成员的待入库物料及已入库凭证列表 |
| POST /api/warehouse/pending/ITEM/receive | 原始照片通过解码后逐项入库，可提供 location 查询参数 |
| GET /api/warehouse/receipts/ID/photo | 已登录成员查看入库凭证照片 |
| POST /api/procurement/files?name=... | 原始字节流上传附件 |
| GET /api/procurement/files/ID | 经过归属/可见性校验的原文件下载 |
| GET /api/procurement/inventory?q=...&kind=standard | 本地库存及入库流水 |
| GET /api/procurement/feishu/status | 实际配置状态及待同步/成功/失败数量 |
| POST /api/procurement/feishu/sync | 项管或库管同步入库凭证 |
| GET /api/procurement/feishu/inventory?q=...&pageToken=... | 只读查询飞书现有库存余额 |

采购明细使用 category 指定类别。kind 支持 standard（通用物料）和 machining（附图加工）。省略 kind 时按通用物料保存。单位价格为整数分，数量为正整数。动作必须在正确前置状态执行；不通过开放 PATCH 接口直接设置状态。

官方协议参考：

- https://open.feishu.cn/document/authentication-management/access-token/obtain-oauth-code.md
- https://open.feishu.cn/document/authentication-management/access-token/get-user-access-token.md
- https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/tenant_access_token.md
- https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/create.md
- https://open.feishu.cn/document/docs/bitable-v1/app-table-record/search.md
