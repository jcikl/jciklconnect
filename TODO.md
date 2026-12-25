# TODO

本文件记录当前开发目标、已确认的后续任务，以及 agent 在执行过程中发现但不属于当前范围的问题。

## 使用规则

- 每次开始任务时，先读取 `CLAUDE.md`，再读取本文件和任务相关的代码、schema 与权限规则。
- 当前任务只处理"进行中"或用户明确指定的事项。
- 发现范围外问题时，先登记到"待确认"或"后续任务"，不得自动扩大当前任务。
- 每项任务必须写明来源和完成标准；涉及架构、数据迁移、删除字段或权限变化时，标记为"需要确认"。
- 完成代码后，同时检查是否需要更新 `SCHEMA.md`、`SCHEMA-PERMISSIONS.md` 或本文件。
- 任务完成后，将项目移到"已完成"，保留一句验证结果。

---

## 当前目标

- **目标：完整拆解全系统，将所有 Firestore 集合的字段结构与权限规则记录到 SCHEMA.md 和 SCHEMA-PERMISSIONS.md，供系统复制使用。**
- 范围：全部 Firestore 集合（含 constants.ts + firestore.rules 中的全部集合）的字段路径、类型、枚举值、来/往流向、权限矩阵。
- 不包含：业务逻辑重写、数据迁移、新功能开发、服务代码修改。
- 完成标准：
  - [x] SCHEMA.md 覆盖全部集合，每集合有完整字段表（字段路径、类型、必填、枚举、来、往）。（2026-09-19：新增 finance/nonMemberLeads/userRolePermissions/membershipTypePermissions/positionPermissions 5个集合节，总覆盖率 100%）
  - [x] SCHEMA-PERMISSIONS.md 汇总表覆盖全部集合，每行有 get/list/create/update/delete 五列。（2026-09-19：新增 finance/nonMemberLeads/userRolePermissions/membershipTypePermissions/positionPermissions 行；修正 RegistrationHistory P0 备注）
  - [x] 每批次分析完成后在本文件标记完成并记录验证结果。（2026-09-16 全部11批次已标记）
  - [x] RADAR_CONTRIBUTIONS 常量问题已修复（2026-09-19：`COLLECTIONS.RADAR_CONTRIBUTIONS` → `COLLECTIONS.REGISTRATION_HISTORY`，依据代码注释 L2435 "from RegistrationHistory"）

---

## 进行中

- [x] 会费状态一致性与旧数据清理工具（2026-12-24）：会费同步仅计 `Cleared` / `Reconciled` / `Partially Reconciled` 的已确认金额；部分对账使用 `matchedBankAmount`；孤儿 split 不再计入；ToyyibPay 回调同步规范 `jciCareer.membershipDuesHistory`；撤销后才重新计算会员会费；前端不再直接写受保护的会员账单字段。新增 `scripts/cleanupPre2026MembershipData.mjs`，删除 2026 年以前资料前默认 dry-run，并要求双重确认参数。待执行生产清理并保存 `financeCleanupRuns` 审计结果。

- [ ] What I have / What I need 替代旧引荐字段：已更新会员编辑、目录、公开投影及 WhatsApp `/profile`，两个字段独立于 Products & Services；旧数据不转换。生产库旧引荐字段已按用户确认清理：members 21 条、memberCards 1 条、publicBusinessListings 1 条；随后按用户要求删除 interestedIndustries：members 7 条、publicBusinessListings 1 条。再次扫描指定字段均为零。Firestore rules 已发布至 `jci-lo-management-app`；应用和服务端的 Netlify 部署状态尚需确认，Meta Flow JSON 尚需验证／发布并验收。旧客户端和旧迁移脚本仍可能重新写入旧字段，部署后需复查并停用相关旧入口。
  - 本地验证：WhatsApp 相关 Node 测试 11 项通过；全量测试 492 项通过、254 项跳过，`pointsRule.properties.test.ts` 因 Firebase 空路径失败；Flow JSON 可解析，尚未通过 Meta 验证或端到端验收。Firestore rules 移除两个未使用的辅助函数后编译无警告，完整规则模拟器测试 253 项通过，已发布至目标项目。
- [ ] Zoom 历史会议同步与 `meeting.created` 自动建档（2026-11-29，用户确认）：Board 可执行一次 Zoom 历史同步，新增或更新仍在 Zoom 的排程会议；后续 webhook 自动建档。待用户部署 Netlify functions，并在 Zoom 应用订阅 `meeting.created` 后，用非生产会议验收成员匹配、未匹配回退、重复 webhook 去重与历史同步。不会自动将 Zoom 不存在的旧系统记录标记取消，避免误删历史。
- [x] WhatsApp × Whapi × YCloud 指令自动化代码（2026-12-01，用户要求实施）：已新增 Whapi 指令 webhook、YCloud Flow data / response endpoint、受签名 Flow token、同一 Flow nonce/action 的服务端幂等保护；`/zoom` 只管理 `createdByMemberId` 为本人的会议（取消仅更新状态）、`/profile` 资料 RU allow-list，以及 `/event` Roadmap 外链文字/Carousel 返回。系统内新建 Zoom 会议也开始写入创建者。验证：6 项 Node 单元测试、语法检查、`npm run typecheck`、`npm run build` 与 `git diff --check` 通过。
- [ ] WhatsApp × Whapi × YCloud 指令自动化上线验收（2026-12-01）：还需在 YCloud 创建 / 发布实际 Flow，配置 Netlify 服务端变量、配置 Whapi/YCloud webhook 并以测试会员完成端到端验收。未部署、未写入生产数据。注意当前以会员电话投影作唯一匹配；会员量显著上升前应确认是否新增规范化电话号码字段与迁移方案。

---

## 分析批次（按业务域）

> 执行方式：`/start jciklconnect` → agent 读取本文件 → 选第一个未完成批次 → 分析代码并写入 SCHEMA.md + SCHEMA-PERMISSIONS.md → 标记完成

| # | 批次 | 集合 | 状态 |
|---|------|------|------|
| 1 | 成员与身份 | `members`（补完来/往）、`memberEmails`、`boardMembers`、`boardTransitions`、`boardTermSettings`、`promotionHistory`、`manualPromotionRequests`、`guestRegistrations` | ✅ 完成（2026-09-16：SCHEMA.md 已覆盖全部集合含来/往；已清理已删除功能残留；SCHEMA-PERMISSIONS.md 同步更新；commit 41f65f7） |
| 2 | 活动与项目 | `events`、`eventBudgets`、`eventRegistrations`、`eventFeedback`、`projects`、`flagship_projects`、`activityPlans`、`projectReports`、`projectTrx` | ✅ 完成（2026-09-16：7/9 已完整；补写 `projects` 18行来/往、`projectReports` 36行子字段来/往） |
| 3 | 财务核心 | `transactions`、`transactionSplits`、`bankAccounts`、`reconciliations`、`paymentRequests`、`toyyibBills`、`toyyibCategories`、`toyyibpay_webhooks` | ✅ 完成（2026-09-16：8/8 已完整，无需补写） |
| 4 | 财务延伸 | `contracts`、`pointEscrow`、`sponsorships`、`inventoryItems`、`stock_movements`、`maintenance_schedules`、`inventory_alerts`、`finance_alerts` | ✅ 完成（2026-09-16：8/8 已完整，无需补写） |
| 5 | 积分与游戏化 | `points`、`pointsRules`、`pointsRuleExecutions`、`badges`、`badgeAwards`、`achievements`、`achievementAwards`、`achievementProgress`、`incentivePrograms`、`incentiveStandards`、`incentiveSubmissions`、`loStarProgress` | ✅ 完成（2026-09-16：10/12 已完整；补写 pointsRules 7行、badgeAwards 3行来/往） |
| 6 | 知识与成长 | `learningPaths`、`learningProgress`、`trainingModules`、`documents`、`documentVersions`、`surveys`、`surveyResponses` | ✅ 完成（2026-09-16：6/7 已完整；补写 surveys 9行、learningPaths 1行来/往） |
| 7 | 社群与互动 | `hobbyClubs`、`communication`、`mentorMatches`、`mentorshipFeedback`、`zoomBookings`、`guestPageStats`、`memberBenefits`、`benefitUsage` | ✅ 完成（2026-09-16：8/8 已完整，无需补写） |
| 8 | 商业与网络 | `businessProfiles`、`publicBusinessListings`、`advertisements`、`promotionPackages`、`publications`、`partnerships`、`sisterChapters`、`inquiries` | ✅ 完成（2026-09-16：补写 advertisements 1行来/往；其余7集合已完整） |
| 9 | 自动化与治理 | `automationRules`、`workflows`、`workflow_executions`、`tasks`、`notifications`、`templates` | ✅ 完成（2026-09-16：补写 workflows 3行、automationRules 3行、workflow_executions 21行、notifications 2行、templates 1行；tasks 已完整） |
| 10 | 会员旅程 | `socialPosts`、`socialPersonas`、`RegistrationHistory`、`postcodes`、`guestRegistrations` | ✅ 完成（2026-09-16：补写 socialPosts 1行；新增 postcodes 集合节；其余3集合已完整） |
| 11 | 系统与审计 | `auditLog`、`errorLogs`、`emailLogs`、`systemLogs`、`webhooks`、`webhook_logs`、`counters`、`system`、`system_config`、`systemSettings`、`permissionCatalog`、`birthdayNotificationsSent` | ✅ 完成（2026-09-16：补写 auditLog 2行、errorLogs 4行、emailLogs 1行、systemLogs 1行；新增 webhooks 和 webhook_logs 集合节；其余已完整） |

---

## 待确认

- [ ] **需核实是否已部署**（规则部分已核实，见下方 2026-10-18 结论；函数部分仍待核实）：v6 P0 专项修复（commit `1c9bba2`）涉及的 `firestore.rules` 与 Cloud Functions 改动。来源：原 `CLAUDE.md` 记录"待执行 `firebase deploy --only firestore:rules && firebase deploy --only functions`"（现见 `docs/ANALYSIS-HISTORY.md`）。影响：未部署则这些 P0 修复在生产环境不生效。完成标准：用户确认已部署，或对比线上 rules 与本地 `firestore.rules` 一致。部署须用户亲自批准。
  - 2026-10-18 进展：本机 Firebase CLI 当前账号对 `jci-lo-management-app` 无读取权限（403），无法自动比对。需要用户在 Firebase 控制台复制当前规则，或换一个有权限的账号登录 CLI。另一个判断方法：线上对账配对、新用户自助注册如果都正常，说明线上规则和仓库版本不同（见 R-028）。
  - 2026-10-18 结论（规则）：用户从控制台提供线上规则，比对确认是 commit `d8282b0`（2026-09-10）版，已包含 `1c9bba2` 的规则修复。未部署：`b83d671`（代他人提交付款申请，线上会被拒绝）、`65599ca`（删除已废弃集合的规则，无功能影响）。Cloud Functions：2026-10-18 用 noreply@jcikl.cc 账号查询，线上一个函数都没有部署（项目未开启计费），所以 `1c9bba2` 的函数修复也不存在于线上，见 R-038。
- [ ] **另一会话产生的未提交文件，待用户决定去留**（2026-10-12 登记）：`CAPABILITIES.md`、`scripts/gen-capabilities.py`、`docs/development/{CLAUDE_MD_MIGRATION,CRUD_CHECKLIST,DECISION_PROTOCOLS,LAYER_RULES}.md`、`docs/collections/{ANALYSIS_FRAMEWORK,ANALYSIS_LOG}.md`，以及 `RISK_REGISTER(.zh-CN).md` 新增的 R-018～R-024。来源：2026-10-12 00:17 另一 AI 会话改写 CLAUDE.md 时生成。用户已决定保留 2026-10-11 版 CLAUDE.md，该会话的版本另存为 `docs/CLAUDE.md.bak-2026-10-12-other-session`（不入库）。影响：`ANALYSIS_LOG.md` 与 `docs/ANALYSIS-HISTORY.md` 内容重复；`CAPABILITIES.md` 能力地图可能有参考价值。完成标准：用户逐项决定提交、合并进现有文档或删除。

---

## 后续任务

- [x] 2026-11-29：Zoom Booking 参考首页视觉更新。保留 `useZoomBookings` 与创建、编辑、取消的既有写入路径；新增真实预约驱动的下一场会议、预约数量与总时长概览，重做列表卡片、日历头部及预约弹窗的深蓝／青蓝视觉，并在窄屏改为紧凑日期卡片。局部 CSS 含克制入场／圆环动效与 `prefers-reduced-motion` 回退。`npm run typecheck`、`npm run build` 与 `git diff --check` 通过；当前浏览器会话的 Zoom Booking 侧栏点击未切换页面，未进行真实创建、编辑或取消操作，待下次已可导航会话作视觉联调。未提交、未部署。

- [x] Business Connect 补充电话与电邮（2026-11-25，用户要求）：会员卡底部按可视范围加载当前 `members.contact.phone` / `contact.email`，提供安全的 `tel:` / `mailto:` 链接；缺失项隐藏、无效电话仅显示文字。复用 `public-directory-photo` 的 `mode=contact`，沿用名片分享、角色、分会、删除状态及有效名片守卫，响应 no-store，不回写公开集合或会员资料。字段读取流向已同步 `SCHEMA.md`；16 项相关测试、typecheck、build、diff 校验通过（既有构建分块警告仍在）。本次尚未提交、推送或部署，也未完成真实浏览器联调；上线需页面与函数同时更新，不能只发布 HTML。
- [x] Business Connect 撤销 Partner Offer（2026-12-04，用户要求）：从 `public/business-connect.html` 移除 Gold / Silver / Bronze 展示区、offer 弹窗、`advertisements` 公开读取，以及 impression / click / CTR 的前端追踪；目录搜索、筛选、行业分组与会员卡保持不变。`git diff --check` 通过；生产构建已重新生成（保留既有依赖的 Rollup PURE 注释警告）。未提交、未推送、未部署。
- [x] Business Connect POS 式行业入口（2026-12-04，用户要求）：首次载入改为「All」与各行业分类目录；点击后才渲染全部或所选行业的会员资料，并可返回分类目录。分类目录状态隐藏 Industry selector；Clear filters 控件及其旧状态逻辑已移除，搜索与国际商业筛选仍先缩小可进入的分类；行业下拉可直接进入对应行业。资料页将筛选移入固定页头并隐藏完整 hero，移除 hero 的会员／行业统计及其无用更新逻辑；成员数量不再显示于资料页，返回分类按钮移至 Industry selector 左侧。进入资料页后取消主内容上方留白，并以页头实际高度作为滚动锚点，使资料紧接固定筛选栏；540px 以下的国际业务选项移除宽度限制并保持单行，Categories 按钮在固定栏对齐 selector 的 42px 高度。未改公开目录读取、成员资料或权限。静态脚本解析、`npm run typecheck`、`npm run build` 与 `git diff --check` 通过；未提交、未推送、未部署。
- [x] WhatsApp `/zoom` 更新／取消会议选项修复（2026-12-04，用户要求）：Zoom webhook 与历史同步在 host email 匹配会员时，写入 `createdByMemberId`，使外部创建的会议满足 `/zoom` 的所有权筛选；Flow 同时以 `memberId` 回退识别旧同步记录，合并去重后仅返回该会员仍为 `confirmed` 的最多 25 场会议。更新／取消提交仍在服务器以相同所有权逻辑复核；未匹配外部 host 不会被列出或操作。待完成自动化验证后再提交、推送或部署。
- [x] JCI Malaysia Roadmap 项目同步进度与失败恢复（2026-12-06，用户要求实施）：每日 00:00 MYT 与手动同步均持久写入 `jciMalaysiaProjectSyncRuns`；只处理 Asia/Kuala_Lumpur 当天及未来活动，避免过去活动占用后台执行配额或覆盖本地资料。Board/Admin 可订阅父运行摘要，刷新后继续看到阶段、进度与结果，并可终止指定 queued/running run；运行期间再次点击同步会先确认 Restart，成功停止当前 run 后才启动新 run，且不显示 Recent runs。服务端立即持久化 `cancelled`，后台在更多外部请求与每批写入前协作式停止。服务端对批次写入重试三次，单项读取／媒体／写入失败记录于仅服务端可读的 `failures` 子集合，并可由界面精准重试；20 分钟无进度的运行会先标记失败。项目覆盖前备份仍保留于 `before`，自动回滚刻意不在 UI 暴露。同步规则、schema、能力地图及风险记录已同步；typecheck、构建、服务端语法与 diff 检查通过。全量既有测试仍有 3 个不相关文件失败（ideal referrals 7 断言、points rule Firestore 空路径），未由本任务修改；未提交、未推送、未部署。
- [x] 全员关闭 Share My Card（2026-12-06，用户确认生产写入）：新增可重复执行的 `scripts/disableAllMemberCardSharing.mjs`，先只读统计后将 347 位会员的 `privacy.shareCardInternationally` 统一设为 `false`，并重建 347 张有效 `memberCards` 为非公开投影，移除名片上的电话、社交帐号与完整优惠资料。第一阶段生产执行 693 次写入（400 + 293）。随后确认 Business Connect 直接读取 `publicBusinessListings`，按用户确认删除 284 条遗留公开资料；最终只读复查为 0 位待更新、0 张待刷新／锁定卡片、0 条待删除公开目录。并修复 `MembersService.batchUpdateMembers`：批量更新 `privacy` 时也会调用 `BusinessDirectoryService.syncPublicListing`，避免后续关闭分享遗留公开副本。未提交、未推送、未部署（数据变更已直接生效）。

- [x] WhatsApp × YCloud Flow 业务草稿（2026-12-01）：新增 `docs/integrations/whatsapp-ycloud-flow-drafts.md`，定义已验证会员的 `/zoom`（仅自建会议建立、查看、更新、取消）、`/profile`（个人 / 商业资料 RU）及 `/event`（活动筛选 + Roadmap 外链 Carousel）流程、字段 allow-list、动态数据与服务端授权边界。此为本地审核草稿，未发布 Flow、未配置 token、未写入 Firestore 或 Zoom；待确认语言、YCloud Flow API 版本、上传机制、号码身份字段与取消语义后再实施。

- [x] 全量公开名片头像 / WhatsApp 二维码只读核查（2026-11-25，用户要求）：查询全部 286 位 `privacy.shareCardInternationally=true` 会员，逐位请求线上两个接口，共 572 次；285 位满足当前公开条件，另 1 位同时属于其他分会、角色不在公开范围，两个接口均按预期 404。285 位中，2 位有 `general.avatarUrl`，均返回 200 且图片类型 / 文件签名正常；283 位缺少当前及旧版头像字段，接口预期 404。284 位号码可规范化，线上 SVG 均与按当前号码生成的 `https://wa.me/` 预期二维码完全一致（含 SVG 命名空间）；1 位号码格式缺少可识别的国家区号前缀，预期 404。头像合计 200×2 / 404×284；二维码合计 200×284 / 404×2，无网络失败或非预期响应。本次检查为接口、图片签名与编码核对，没有逐人执行浏览器图片解码、实体手机扫码或验证号码已注册 WhatsApp；不修改会员数据，不保存身份、联系方式或图片地址。
- [ ] 公开名片联系号码格式补充（2026-11-25，全量核查发现，资料问题）：1 位符合公开条件的会员号码缺少当前规范化规则可识别的国家区号前缀，二维码接口按预期 404。影响：该会员名片不显示 WhatsApp 二维码。涉及 `members.contact.phone`，建议 P2；完成标准：由会员 / 有权限管理员确认正确号码及国家区号并更新后，复查二维码加载与目标一致；当前仅获检查授权，未自动补区号或修改生产资料。

- [x] 线上 WhatsApp 二维码 SVG 修复部署验收（2026-11-25）：已复现 SSR 缺少 `xmlns` 导致独立 SVG 图片加载失败，并补充命名空间及回归断言。修复 `be0ffb5` 已推送，Netlify 显示 Published；14 项二维码 / 头像 / 手册测试、typecheck、build、diff 校验通过（构建仍有既有分块警告）。部署后两个抽查二维码均为 200 / SVG，浏览器 naturalWidth=96 且未隐藏；线上 SVG 与按当前联系号码生成的预期 WhatsApp 二维码逐字一致。未执行实体手机扫码，不保存号码。
- [x] 线上会员头像 404 原因核实（2026-11-25）：只读抽查 30 个已公开名片会员，均无 `general.avatarUrl` 或旧版 `avatarUrl` / `avatar`，包含先前两个 404 样本。另查两个确有当前头像且已公开名片的样本，线上接口分别返回 200 / JPEG（172175 字节）及 PNG（81229 字节）；部署后浏览器确认自动头像代理图片 naturalWidth=1024，缺资料样本显示姓名缩写。结论仅针对抽查：缺头像资料时回退缩写是预期行为；未改数据库、来源限制或公开授权。

- [ ] 转介测试字段与服务实现不一致（2026-11-25，行业选项更新时发现）：`tests/unit/idealReferrals.test.ts` 和 `idealReferralsParity.test.ts` 合计 7 项失败；测试以 `idealReferral` / `business.idealReferrals` 为输入，`MembersService.normalizeMemberData` 及 `mapMemberToBusinessProfile` 当前使用 `business.idealReferralTypes`。来源：行业更新相关测试；完成标准：确认字段契约并统一实现或测试。本次未修改服务层，不扩大到转介逻辑重构。

- [x] Business Connect WhatsApp 二维码浏览器验收（2026-11-25）：占位图已替换为当前 `members.contact.phone` 的 WhatsApp 二维码，复用公开名片授权；补充 SVG 命名空间后线上两个样本实际加载及目标编码比对通过，见上方验收。无授权 / 无效号码的拒绝由自动化测试覆盖；未修改生产会员授权进行破坏性验收，未执行实体手机扫码。

- [x] Business Connect 自动会员头像部署验收（2026-11-25，用户已授权）：沿用 `privacy.shareCardInternationally`，公开页面自动读取当前头像，不需单独发布；线上有头像样本的接口及浏览器加载通过，缺资料样本回退缩写，见上方调查。关闭分享后的 404 及抓取期间撤回授权由自动化测试覆盖，未修改生产会员授权；本次 14 项相关测试、typecheck、build 通过，不代表全量测试通过。

<!-- 批次分析发现的范围外问题登记于此 -->

- [ ] **重建蓝图第一轮核实的修复（需要确认）**（2026-10-18 登记）。来源：第一轮核实（权限与规则），详情见 `RISK_REGISTER.md` R-028～R-037。影响：数据外泄、记录可伪造、对账 / 注册 / 推送可能失效。涉及文件：`firestore.rules`、`storage.rules`、`hooks/useAuth.tsx`、`services/{financeService,toyyibService,notificationService,paymentRequestService}.ts`、`components/modules/AccessConfigView.tsx`。完成标准：先确认线上规则版本；每项先在模拟器复现，再按极高风险流程提计划、等用户批准后修复，并补规则测试。
- [ ] **把需要的后台任务从 Cloud Functions 搬到 Netlify（需要确认）**（2026-10-18 登记，用户已选定方向：搬到 Netlify，不开计费）。来源：R-038。盘点结论：21 个函数中只有 1 月 1 日会费提醒需要迁移，生日推送已在 Netlify，但要修令牌读取位置（R-033）；10 月自动续费、活动前一天提醒待用户决定；其余已有网页端替代或已废弃。顺带修签到积分（R-039）。步骤：P1 共享 helper（`netlify/lib/firebaseAdmin.mjs`）+ 修推送 → P2 迁移会费提醒 → P3 按用户决定 → P4 修签到积分 → P5 标记 `functions/` 停用并同步文档。完成标准：每步在 `netlify dev` + 模拟器验证，推送一律 dryRun，部署由用户执行。
  - 2026-10-18 用户决定：10 月自动续费 → 不做，继续手动；1 月 1 日会费提醒 → 迁移；签到积分 → 在网页端恢复；活动前一天提醒 → 先不做，等推送修好后再议。`functions/` 先标记停用，保留一个月。
  - 进度：P1 修推送 ✅（commit `09c3af2`）；P2 迁移 1 月会费提醒 ✅（`netlify/functions/annual-dues-reminders.mjs`，模拟器验证通过）；P4 签到积分 ✅（单元测试 4 个通过）；P5 收尾待做。均未部署。
- [ ] **修复失败的积分规则测试**（2026-10-18 登记）。来源：`npx vitest run` 时 `tests/property/pointsRule.properties.test.ts` 报 `doc() cannot be called with an empty path`；撤掉本次改动后同样失败，属既有问题。影响：测试套件不是全绿，无法作为 CI 关卡。完成标准：查明原因并修好，全套测试通过。
- [ ] **部署 R-028 规则（用户执行）**（2026-10-18 登记）：`firebase deploy --only firestore:rules`。部署后验证：财政能对账配对、新用户能注册、会员能改电话。回滚：重新部署 `047b450` 的 `firestore.rules`。
- [x] **导入会员时直接建 Firebase Auth 账号 + Super Admin「Fix Auth」补建按钮** ✅ 2026-10-18 Fix Auth 已执行，345/345 会员有登录账号（见 R-040）；代码随 PR #3 合并上线（2026-10-18 用户提出）：导入会员资料时，按电邮和电话在 Firebase Auth 建账号（uid = 会员文档 ID，首次登录不再需要复制资料）；已导入的会员由 Super Admin 在会员页面 batch import 抽屉里的新按钮「Fix Auth」补建。来源：R-028 调查发现被邀请的导入会员首次登录会被拒。
  - 2026-10-18 计划已确认：Auth 账号 uid = 会员文档 ID；新建 `netlify/lib/memberAuth.mjs` + `netlify/functions/member-auth.mjs`（create 模式 ADMIN+；fix 模式仅 SUPER_ADMIN，默认试跑，写 auditLog）。用户决定：建账号后不自动发设置密码邮件，Fix Auth 可勾选发送；导入权限收紧到 ADMIN 以上；从未登录过的孤儿账号必须手动勾选才删除重建；删除 `useAuth.tsx` 登录时复制资料的逻辑，改为提示联系管理员。步骤：0 电话格式化 → 1 服务端函数 → 2 导入时自动建 → 3 Fix Auth 界面 → 4 删除复制路径。
  - 进度：0–4 步代码完成（`b51d2d0` + 本次提交），未部署。线上只读试跑：345 人中 8 人就绪、335 人待建、2 人需人工处理（见 R-040）。待办：部署后由 SUPER_ADMIN 先试跑再执行 Fix Auth；处理 SHANE TEOH、SHIRLEY PANG；`docs/PERMISSION_MATRIX.zh-CN.md` 记录导入按钮已收紧到 ADMIN+；`send-invite` / `auto-invite` 改用 `memberAuth` 的 uid=会员编号逻辑（另开任务）。
  - 顺带发现、另行处理：`membersService.createMember` 写入的 `memberEmails` 占位记录 email 为空（L615）；`useAuth.tsx` 调用 `check-and-create-auth`（L345）和 `delete-auth-user`（L206）时没带 token，两条路一直无效。
- [x] **部署规则（用户执行）** ✅ 2026-10-18 已部署，SUPER_ADMIN 签到线上验证通过（2026-10-18 登记）：R-034 修复 + `b83d671`（用户已同意）+ `65599ca`。命令：`firebase deploy --only firestore:rules,storage`。部署后验证：noreply@jcikl.cc（SUPER_ADMIN）能给他人签到。回滚：重新部署 `d8282b0` 的 `firestore.rules`。
- [x] **确认 SHANE TEOH、SHIRLEY PANG 旧登录账号由谁删除** ✅ 2026-10-18 用户确认是本人在 Firebase 控制台删除。（2026-10-18 登记）来源：Fix Auth 试跑时两人邮箱下有登录过的账号，正式执行时已不存在。完成标准：用户确认是否在 Firebase 控制台删除；若不是，查 Firebase Auth 日志。
- [ ] **通知会员新的登录方式**（2026-10-18 登记）：Fix Auth 未发设置密码邮件，会员需用 Google 登录或「忘记密码」。完成标准：会员群发通知，或改为批量发送设置密码邮件（需用户决定）。
- [ ] **`ConfirmDialog` 深色模式下「Cancel」按钮几乎看不见**（2026-10-18 登记）。来源：Fix Auth 执行确认窗口截图。涉及：`components/ui/ConfirmDialog.tsx`（共用组件，影响所有确认窗口）。完成标准：浅色、深色两种主题下按钮文字都清晰可读。
- [ ] **`send-invite` / `auto-invite` 改用 uid = 会员编号**（2026-10-18 登记）。来源：R-040。这两个函数仍用随机 uid 建账号；全部会员已有账号后影响变小，但应统一用 `netlify/lib/memberAuth.mjs`。
- [ ] **确认 ToyyibPay 模式为 Production**（2026-10-18 登记，R-042）：System Config → ToyyibPay；缺少设置时代码默认沙盒。
- [ ] **付款跳回网址修复上线后实测**（2026-10-18 登记，R-041）：合并部署后，用最小金额实际付款一次，确认跳回 `/payment-return` 且系统记录为已付；已登录会员停留在结果页、按钮回到系统。
- [ ] **会员自助缴费写 `membership.{年份}.toyyibBillCode` 被规则拒绝**（2026-10-18 登记）。来源：`hooks/useToyyibPayment.ts:84` 写会员资料的 `membership` 字段，而会员自改资料规则锁定 `membership`；与 R-032 同属会员自助缴费流程。完成标准：改由服务端写入或调整写入位置，并补规则测试。
- [ ] **10 个 Netlify 函数的 CORS 白名单改用本站网址**（2026-10-18 登记，R-041）：`audit-log`、`auto-invite`、`cloudinary-delete`、`lark-sync`、`send-email`、`send-invite`、`toyyibpay-api`、`upload-to-drive`、`whapi-proxy`、`member-auth` 只列了 `app.jcikl.cc`；改用 `netlify/lib/siteUrl.mjs` 的 `siteOrigins()`。
- [ ] **ToyyibPay 付款通知没有入账**（2026-10-19 登记，P0，R-046）：通知其实已送达，但因读错字段（`transaction_id` 而非 `refno`）被静默拒收；核对时也固定查沙盒。修复在分支 `fix/toyyib-callback-refno`。完成标准：合并后沙盒再付一笔 RM1，日志出现 `Received billCode=…`，账单变已付、交易自动入账。
- [ ] **正式环境测试未完成：缺正式收款分类**（2026-10-19 登记）。模式开关已验证可切到 Production 并切回（`systemConfig/toyyibpay` 已写入，现为 Sandbox）。现有分类 `6x9mw99z` 仅存在于沙盒；「Create & Link」会把新分类绑定到会籍类型或项目，需用户决定绑定对象或提供在 toyyibpay.com 建好的分类编号（用 Import 导入）。
- [ ] **ToyyibPay 页顶部模式标签切换后不更新**（2026-10-19 登记）：设置面板已显示 Production，页顶仍显示 Sandbox，疑为另一个 `useToyyibMode` 实例。
- [x] **`toyyibBills` 未保存外部参考编号**（2026-10-19 登记）：建账单时已写入 `billExternalReferenceNo` 和 `isSandbox`（随 R-046 修复）。
- [ ] **测试数据**（2026-10-19）：沙盒账单 `4e9xc8va`、`lm6obyw3`（各 RM1，测试用）留在 `toyyibBills`，待用户决定是否删除。
- [ ] **重建蓝图第二轮核实：财务（P4）**。来源：重建蓝图 artifact 的验证顺序。完成标准：逐条核对 P4 验收标准和 2026-07-14 撤销审计的 9 个缺口，结果登记到风险清单。
- [ ] **重建蓝图第三轮核实：其余模块（P2、P3、P5–P7）**。完成标准同上。

---

## 文档创建记录

- `AGENTS.md`（2026-11-17）：基于当前 `CLAUDE.md` 建立 Codex 项目入口，引用共享规则并补充 Codex 任务恢复、验证和命令适配；入口为仓库根目录 `AGENTS.md`。独立文件用于提供 Codex 入口，避免复制整套长期规则。

<!-- 新建 Markdown 文档时记录：文档、创建原因、所属主题、入口链接 -->

- `docs/ANALYSIS-HISTORY.md`（2026-10-11）：存放历次集合扫描结果与修复记录。原内容在 `CLAUDE.md` 中占约 150 行，属于历史记录而非规则；`TODO.md` 只管当前任务，`RISK_REGISTER.md` 是另一种风险格式，都不适合承载。入口：`CLAUDE.md` 第 7 节文档分工表。

---

## 已完成

- [x] Finance Project Account 卡片按所选年份的项目交易、银行交易及其拆分关联筛选；保留原统计口径。验证：针对性单元测试 2 项、`npm run typecheck`、`npm run build` 和 `git diff --check` 通过；尚未使用生产财务数据验收。

- [x] 2026-11-29：跨分会注册弹窗复用注册品牌样式，调整 Logo 标题、圆环 / 入场动效、字段留白与固定底部按钮，明确所属分会管理员 → JCI KL 的审批顺序。桌面、平板、手机、最窄屏及短横屏几何检查通过；60 项相关测试、typecheck、build 通过，未提交真实申请。

- [x] 2026-11-29：登录及重设密码弹窗复用首页 / 注册弹窗字体、浅蓝品牌标题、圆环 / 入场动效与深蓝主按钮，新增 LoginModal.css。浏览器验证首页登录及重设密码入口、320 / 375 / 1024 宽度与短横屏布局、必填属性及无横向溢出；预览保留，typecheck / build 通过（既有构建警告仍在）。热更新失败经完整刷新恢复，未执行真实登录或发送密码重设邮件。

- [x] 2026-11-29：参考首页更新 RegisterModal，使用相同字体、浅蓝底、深蓝标题 / 操作按钮，品牌 Logo 与缓慢旋转圆环，四段步骤指示与步骤入场动效；新增局部 RegisterModal.css，适配窄屏单列、短横屏滚动、固定底部操作及 reduced motion。浏览器验证 320 / 375 / 1024 宽度和短横屏均无横向溢出、按钮可达、空表单阻止下一步。11 项注册数据测试通过，预览已保留，未创建账号。

- [x] 2026-11-26：GitHub 更新前补齐 Business Connect 滚动控件的测试环境，16 项目录 / 联系方式 / 头像 / 二维码测试通过；吸顶控件初始化随目录加载执行。提交范围包含 Documents、Business Connect、行业排序及图片尺寸提示，个人配置与本地辅助文件保留在工作区。

- [x] 2026-11-26：按页面批注移除 Documents 内重复标题及说明栏，清理对应局部样式，分类网格直接作为内容入口。5 项组件测试通过。

- [x] 2026-11-26：将 Documents 的 Add file link 移入分类网格，作为首个 POS 操作方块。浏览器核对方块对齐及打开、取消表单，5 项组件测试通过。

- [x] 2026-11-26：将 Documents 分类页的返回与管理操作移至同一行，浏览器核对原预览与手机宽度的对齐，分类管理抽屉正常打开。

- [x] 2026-11-26：Documents 改用 POS 分类方块作为入口，进入分类仅显示该类文件，返回时重置分类内搜索与文件选择。浏览器验证进入、搜索及返回，5 项组件测试、类型检查和构建通过。

- [x] 2026-11-26：按用户批注，将 Documents 改为 POS 式文件工作台：分类导航 + 可选文件方块 + 选中详情 / 操作区，保留搜索、打开、权限控制、独立编辑与分类管理。响应式按容器宽度收缩导航及网格，手机以底部抽屉显示选中文件详情；筛选后不展示已不在结果中的选中项。新增局部 `KnowledgeDocuments.css`，同步加载骨架与组件测试。验证：5 项测试、typecheck、build、diff 检查通过；桌面详情联动、分类筛选、无结果状态、手机点击详情、桌面 / 平板 / 手机无横向溢出均验证。未改真实数据、权限或服务写逻辑，未推送；预览已保留。

- [x] 2026-11-26：按用户批准方案，将 Documents 文件编辑与分类管理拆分：Edit 独立完整表单（名称 / 分类 / 链接、固定保存栏），分类管理保留文件列表及菜单、按需添加、清晰的 Open all files / Copy category file links、折叠危险区与原确认流程。桌面右侧 600px 抽屉，767px 以下底部面板；继续使用现有服务与权限，不改 schema / 服务写逻辑。编辑和分类添加补 HTTP(S) 校验，无存储版本旧记录明确限制为名称 / 分类编辑，避免静默丢弃链接。验证：5 项组件测试、typecheck、build、diff 检查通过；浏览器验证独立表单、单一抽屉、添加展开 / 收起、桌面 / 手机无溢出，未实际保存或删除数据。预览已保留，未推送。

- [x] 2026-11-26：按已批准第一阶段方案重新设计 Knowledge / Documents：默认全部文件列表、桌面分类导航 / 手机分类下拉、文件名称搜索、详情抽屉、管理员菜单及 Add file link；保留原分类管理 / 分享入口和 `isBoard || isAdmin` 权限，Learning Paths 不变。复用 `DocumentsService.getAllDocuments()` 关联版本链接，仅 HTTP(S) 链接可打开，无链接明确提示；添加链接表单补格式校验，数据结构和服务端写逻辑不变。更新能力地图及 schema 读取说明。验证：5 项组件测试、typecheck、build、diff 检查通过；浏览器验证桌面 / 平板 / 手机无横向溢出、搜索空状态、分类导航与手机下拉、详情抽屉，预览已打开。未实际新增 / 编辑 / 删除数据，未推送部署。既有构建分包及循环依赖警告仍在。

- [x] 2026-11-26：按用户批注，在福利页与会员资料页的 Special Offer 上传按钮下同步补充图片建议：Logo 512 × 512 px（1:1），Banner 1200 × 900 px（4:3），提示重要内容居中以适应裁切。依据现有 Cloudinary 长边压缩配置及福利列表 4:3 展示；仅提示，不增加上传限制。typecheck、build、diff 检查通过（既有构建警告保留），未推送。

- [x] 2026-11-26：按用户要求，Business Connect 滚过筛选区域后将同一组搜索 / 行业 / 国际商业控件移入页头，返回顶部恢复原位；占位保留布局，动态页头高度供行业吸顶避让。验证：桌面 / 手机吸顶无横向溢出、行业标题与页头底部对齐、仅一组控件；页头行业筛选显示 8 profiles / 1 industry，清除及返回顶部恢复 285 / 26。typecheck、build、diff 检查通过（既有构建警告保留）。

- [x] 2026-11-26：按用户要求，将 Business Connect 搜索、行业筛选和国际商业复选框在桌面端同排对齐；760px 以下换行，540px 以下单列，清除筛选独占操作行。浏览器验证同排坐标、无结果搜索与清除恢复、手机无横向溢出；typecheck、build、diff 检查通过（既有构建警告保留）。

- [x] 2026-11-26：按用户要求，将 Business Connect 目录标题、搜索筛选、结果统计整合为深蓝连接仪表盘，增加中心辐射表盘与流动发光线；保留目录数据及原筛选逻辑，手机端简化为背景表盘，支持 reduced motion。验证：本地桌面 / 平板 / 手机无横向溢出，285 会员 / 26 行业显示正常，无结果搜索归零及清除恢复正常；typecheck、build、diff 检查通过（既有构建警告保留）。仅本地修改，未推送。

- [x] 2026-11-26：按用户页面批注，将会员商业资料的 Industry 下拉选项按英文 A–Z 排序；保留首项提示、26 个选项及原值，仅排序展示副本。验证：选项完整性与排序检查、`npm run typecheck`、`npm run build`、`git diff --check` 通过；构建仍有既有分包 / 循环依赖警告。

- [x] 访客页面与三层 Skeleton 更新提交 GitHub（2026-11-25，用户授权）：提交五页统一展示、加载占位及静态启动层修正、Business Connect 回到顶部按钮和对应记录；20 项相关测试、typecheck、build、diff 校验已通过。排除联系方式接口 / 头像设置及本机配置；推送结果以交付说明为准。

- [x] 修复刷新时仍显示旧渐变 Skeleton（2026-11-25，用户截图反馈）：确认截图来自 `index.html` 的静态访客启动层，React 加载前显示，并由 `index.tsx` 的 `__appShellHtml` 在身份检查期间沿用；此前仅覆盖路由 / 数据加载层，漏掉此入口。现同步为浅色页头、左对齐占位及各公开路由的内容布局，导航骨架使用实际 1024px 折叠断点，支持减少动效；保留会员启动层及原有登录提示逻辑。浏览器验证无 React 的静态启动层已无渐变、刊物桌面三列 / 手机两列且无溢出，真实刊物页加载后 gsh 已移除。新增启动脚本的路由选择、尾斜线、存储不可用与登录提示回归检查，合计 20 项测试、最终 typecheck / build / diff 校验通过。临时启动层检查页已移除；未提交、未部署。

- [x] 访客页 Skeleton 专项检查与修正（2026-11-25）：活动卡片占位改为固定 120×150px 海报、贴合实际布局的内容区及 12px 网格间距；项目封面改为实际 192px 高并补相册缩略图 / 操作区占位；刊物 / 商家占位数量调整为 3 / 4。董事占位改为领导、执行职务与 VP 层级，About 路由占位改为首屏简介与照片，避免直接出现董事网格。活动 640px、项目 768px 的断点用连续区间，修复浏览器缩放的小数像素间隙。浏览器检查 390 / 639 / 640 / 767 / 768 / 1440px 无横向溢出，海报及封面尺寸正确；五页加载后 skeleton 均为 0 且无残留 aria-busy。11 项可访问性 / 路由测试、最终 typecheck / build / diff 校验通过。临时检查页已移除；未提交、未部署。

- [x] 五个访客页面统一首页风格与 Skeleton（2026-11-25，用户要求并继续）：`/events`、`/projects`、`/about`、`/enewsletters`、`/partnerships` 接入 `GuestPageFrame` / `GuestPages.css`，复用现有页头、页脚白色 Logo、Skeleton 与页面数据 / 操作；Plus Jakarta Sans、深色轻重标题、JCI 蓝 / 深蓝 / 白、左对齐阅读宽度、手机留白、变量字重、圆环、滚动入场、照片推近及窄屏菜单动效统一，支持减少动效偏好。刊物桌面三列 / 手机两列，商家桌面四列 / 平板三列 / 手机两列；刊物及商家卡片补键盘打开。路由懒加载与数据加载均使用对应活动卡片、项目、董事、刊物和商家占位，读屏仅单一加载提示。浏览器逐页检查 390 / 768 / 1440px 无横向溢出；实际验证活动报名、项目详情 / 相册入口、董事年份、刊物年份 / 阅读器与键盘打开、商家权益访客限制、手机菜单与报名弹窗，未提交表单或变更业务数据。10 项加载状态 / 导航测试、最终 typecheck、build 及 diff 校验通过（既有构建分块警告仍在）。临时 skeleton 检查页已移除，能力地图已生成；不改 schema / 权限规则，未提交、未推送、未部署。

- [x] 按公司研究表更新会员商业资料（2026-11-25，用户授权更新，后明确同意同步名片 / 公开目录，并确认 Other / Unclassified 也覆盖）：307 个来源行中 250 个公司行匹配 267 位 KL 会员，1 行相同资料重复、56 行未直接匹配；不模糊猜配。空白保留旧值，5 个含未核实标记的已匹配单元格跳过；网站写 business.companyWebsite，行业写 business.industry 并镜像既有 industry，产品按分号拆为 business.productsAndServices 数组，公司简介写 business.companyDescription / introduction。实际更新 267 位会员、266 张现有 memberCards、263 条已获授权现有 publicBusinessListings；3 个 writeBatch 含同会员衍生文档并发前置条件，3,257 个字段读回一致；5 项合成安全检查通过。回滚旧字段、逐批状态及逐行结果保存在本机临时任务目录，未进入仓库；未改角色、公开授权、姓名或联系方式。服务端写入无法主动清理其他浏览器已有内存缓存，已打开页面需刷新 / 等原缓存过期；本次无 schema / 权限规则变更。
- [x] Business Connect 回到顶部浮动按钮（2026-11-25）：滚动超过 400px 后在右下角显示，48px 点击区、手机安全区留白、打印隐藏；点击 / Enter 回到顶部并将焦点移回标题，遵守减少动效偏好。桌面 / 手机浏览器确认显示、回顶 scrollY=0、自动隐藏及焦点正确；typecheck、build、diff 校验通过。仅本地代码更新，未提交、未部署。

- [x] 首页更新提交 GitHub（2026-11-25，用户授权）：提交首页布局、响应式动效、白色页脚 Logo 与对应任务记录；保留其他工作区改动。此前 typecheck、build 及响应式浏览器验证通过；推送结果以本次交付说明为准。

- [x] 首页四处外层间距调整（2026-11-25）：首屏 / 近期活动上下各 30px，蓝色介绍各 40px，四大领域外层 padding 为 0；手机同值，保留四大领域 margin 与吸顶面板内部 padding，其他 home-section 不受影响。浏览器核对桌面 / 手机实际计算值及无溢出；typecheck、build、diff 校验通过。未提交、未部署。
- [x] 首屏标题同排与四大领域滚动修正（2026-11-25，用户连续批注）：移除标题强制换行，以文字容器宽度缩放字号；保留文字轻重动效。滚动联动从固定 650px 门槛改为按吸顶面板实际高度判断，照片加入透明度过渡。实测 618px 标题单行、390×600 手机联动及无溢出；电脑滚动 Business → Community 左右展开，手机 Community → International 上下展开，吸顶分别为 80 / 64px。typecheck、build、diff 校验通过；未提交、未部署。

- [x] 首页简介精简与组织介绍全宽（2026-11-25，按用户连续批注）：删除 Sources 文字与简介包装容器，正文直接放于 hero，保留数字配色及计数入场；文字层级高于照片 / 圆环，圆环允许溢出自身舞台并在页面边缘裁切，避免旋转产生横向滚动。蓝色组织介绍两段改为上下排列且占满内容区，不再使用字数限宽 / 桌面双栏。390 / 981 / 1440px 浏览器核对正文与内容区等宽、无横向溢出、来源 / 容器已移除；typecheck、最终样式 build、diff 校验通过。未提交、未部署。

- [x] 更正首页简介内容位置（2026-11-25，按用户批注）：将原 “Meet people who move ideas forward…” 替换为 Since 1954 历史与全球网络介绍，保留浅色背景、深蓝 / 亮蓝数字及入场计数动效；移除此前放在 hero 下方的重复统计区块，保留按钮、照片和其他首页区块。390 / 778 / 1440px 浏览器检查无横向溢出，确认内容仅出现一次且位于 hero 简介中；typecheck、build、diff 校验通过。未提交、未部署。

- [x] 首页 Business Connect 宣传区替换为组织介绍（2026-11-25，用户指定 jcikl.cc 参考区块）：采用 “Not just a network. A place to lead.” 原文、JCI 亮蓝背景与深色文字，加入 Learn / Lead / Connect / Impact 内容、标题字重渐变及阅读区域关键词高亮；复用现有入场逻辑，“Read our story” 接入原有 about 导航。浏览器检查 390 / 834 / 1440px 无横向溢出，确认手机单栏 / 桌面双栏、关键词字重高亮与关于页跳转；typecheck、build、git diff --check 通过，构建保留既有分块警告。未更改数据库、未提交、未部署；本地预览 http://localhost:3001/。

- [x] 首页简介采用官网数字段落（2026-11-25，用户提供 jcikl.cc 区块批注）：用 Since 1954 的连续大字简介替换原四列静态统计，沿用截图浅色背景、深色轻字重正文、深蓝 1954 / 100 / 5,000 与亮蓝年数；保留官网来源文字和 `https://jci.cc/about/` 链接。年数按当前年份减 1954 计算（2026 为 72）；首次进入视野时约 1.4 秒递增并轻微淡入，无重复计数；减少动效偏好 / 不支持观察器时显示最终值，动态切换偏好时取消计数。读屏使用静态完整段落，避免逐帧朗读。浏览器观察到递增中间值并确认最终 1954 / 72 / 100 / 5,000；390 / 834 / 1440px 无溢出，来源链接正确。typecheck、最终 build、diff 校验通过（既有分块警告仍在）。预览 `http://localhost:3001/`，未提交、未部署，不改数据库。

- [x] 四大领域按钮栏移除、全卡满铺与电脑 / 手机方向调整（2026-11-25，用户三项批注及补充要求）：移除顶部领域 tablist，改用卡片本身点击 / 键盘操作和原有滚动进度切换。768px 及以上横向排列，展开宽度由剩余空间决定，确保展开卡及其余三张竖向标题同在容器内；手机改为从上到下的纵向手风琴，收起项为横向标题行。图片改为展开卡全幅 object-fit:cover 背景，叠加遮罩和文字，不改原图片或说明。修正移动端伸缩期间高度变化引起的末项定位偏移：纵向轨道高度固定为展开项 + 三个收起项之和。浏览器验证 835×768 四卡全在容器内且高度均约 368.6px，390×678 / 511×768 为 column、单一展开、无横向溢出、卡片内容完整、图片铺满；手机末项 stickyTop=64px 且 stickyHeight=561px。typecheck、最终 build、diff 校验通过，既有分块警告仍在。预览 `http://localhost:3001/`，未提交、未部署；覆盖此前窄屏横向轨道设计。

- [x] 四大领域滚动手风琴与移除暂停按钮（2026-11-25，用户提供四张参考图并要求继续）：保留纵向进度驱动，切换时仅当前领域以深色展开、高亮并展示图片 / 原说明；其他领域收为白色窄卡和竖向标题，支持点击窄卡、顶部按钮、键盘及滚动切换。桌面全部四卡并排伸缩，手机 / 平板用横向轨道展示展开卡与相邻窄卡；补充完整领域名称，不改原有说明或数据源。移除首屏 Pause motion 按钮、暂停状态及样式，继续遵守系统减少动效偏好。浏览器验证 1208×768、768×1024、390×678 单一展开 / 其余说明隐藏、滚动切换、点击窄卡、无页面横向溢出、暂停按钮不存在；手机 sticky 高度 610px + 顶部 64px，可容纳于 678px 屏幕。typecheck、最终 build、diff 校验通过，既有构建分块警告仍在。预览 `http://localhost:3001/`，未提交、未部署；替代前次全部大卡横向展示方式。

- [x] 首页五项浏览器批注调整（2026-11-25）：移除新增董事横向展示及相关状态 / 读取流向说明，保留原主席主题；首屏和 Business Connect 主按钮均改为 Become a Member，打开现有注册表。四大领域改为纵向页面进度驱动横向原生轨道，支持反向滚动、按钮 / 键盘定位；减少动效或高度低于 650px 时使用普通横向浏览，不阻止滚轮 / 触摸默认行为。用户提供的白色 Logo 原样复制至 `public/jci-kl-white.png`，页脚可选参数仅在首页启用，contain 显示完整 Logo，其他页面保持原设置。浏览器验证两个注册入口、董事展示已移除、滚动前后 railLeft 变化且 stickyTop 固定、反向返回、390 / 768 / 1440px 无溢出、600px 短屏降级、Logo 正常加载及完整比例；typecheck、最终 build、diff 校验通过，已运行能力地图生成脚本（无内容差异）。预览 `http://localhost:3001/`，未提交、未部署；覆盖前次新增董事展示与伸缩面板的设计决定，未修改数据库。

- [x] 首页响应式动效与交互补齐（2026-11-25，用户要求）：桌面四大领域面板支持悬停 / 点击与 0.8 秒伸缩，1024px 以下为点击切换内容，支持左右键 / Home / End；窄屏导航按原菜单开关逐项淡入与位移，不修改共享页头逻辑。首屏使用合照与既有活动图片进行约 1.44 秒淡化，周期 18 秒，保留推近 / 标题 / 圆环并增加 3 秒节点脉冲、统一暂停和减少动效支持。复用已经取得的当届 active 董事资料（本次 13 条）新增横向吸附展示及前后按钮，不新增查询、写入或虚构故事；读取流向补充至 `SCHEMA.md`。现有四大领域图片内容相同，保留原素材，首屏避免重复轮播同图；没有地图，节点效果应用于现有圆环。浏览器验证 390 / 768 / 1440px 无横向溢出、领域切换 / 键盘操作 / 桌面最终 flex-grow=2.6、菜单错峰、人物滑动吸附、两张图片加载及统一暂停；最终 typecheck、build、diff 校验通过（既有构建分块警告仍在）。预览 `http://localhost:3001/`，未提交、未部署。

- [x] 首页应用 jcikl.cc 四类动效（2026-11-25，用户要求预览）：在现有首页扩充变量字体标题字重渐变（1.15 秒）、合照推近（9 秒，最多 5.5%）、两层 140 / 190 秒反向圆环及滚动入场（四大领域逐项错峰）；保留旧版主席主题效果、全部功能和数据。新增首屏暂停 / 继续控制，遵守减少动效偏好；修正旋转边界引起的横向溢出。浏览器验证暂停 / 恢复状态、图片缩放、圆环变换和活动区滚动触发，390 / 1440px 及默认宽度无横向溢出。typecheck、最终 build、diff 校验通过，既有构建分块警告仍在。预览 `http://localhost:3001/`，未提交、未部署。

- [x] 首页风格与动效第二轮调整（2026-11-25，用户反馈新版生硬且偏好旧版主席主题）：恢复原版主席区块的桌面 / 手机人像布局、深蓝金色、年度主题 Logo 呼吸与 4 秒条纹扫光；作用域隔离避免新版标题样式覆盖原版。其他区块加入柔和圆角、滚动首次渐入、卡片与箭头悬停反馈，保留减少动效设置及既有内容顺序、数据与操作。浏览器检查 390px 与 1440px 无横向溢出，并确认 stripe-wipe / pulse 动画启用；最终 typecheck、build、diff 校验通过，既有构建分块警告仍在。预览 `http://localhost:3001/`，未提交、未部署；覆盖上一条记录中“主席区循环动效移除”的设计决定。

- [x] Connect 访客首页重新设计（2026-11-25，用户要求本地预览）：`GuestLandingPage.tsx` 与独立作用域样式统一 Plus Jakarta Sans、JCI 蓝 / 深蓝 / 白色阅读布局；保留原有活动查询、KL 相关筛选与全部近期活动、报名路由、登录注册、主席 / 年度主题 / 合照数据、四大领域、现有统计及导航。新增既有 Business Connect 手册的直接入口；循环波纹 / 条纹 / 闪光改为一次性淡入，支持减少动效。浏览器检查 390 / 768 / 1440px 无横向溢出，实际打开活动报名表、注册窗口、登录窗口及会员手册，未提交表单。typecheck、build、diff 校验通过；活动性质测试 7 项通过、1 项原有跳过。构建仍有既有分块警告；统计数字沿用原有静态内容，未重新核实。预览 `http://localhost:3001/`，未提交、未部署；未改数据库或共享页头 / 页脚逻辑。

- [x] 线上手册页面验收（2026-11-25）：实际站点 `https://jciklconnect.netlify.app/business-connect.html` 已显示完整 285 位会员、20 个行业组，无折叠或加载更多，排序 / 打印按钮已移除；实测吸顶位置与导航底边一致，跨行业切换正常。线上 HTML 含 Netlify 注入的托管注释，与 Git 文件不是逐字相同。头像和二维码尚未通过验收，问题另行登记；本次未修改或部署业务代码。

- [x] 更新 26 项行业选项（2026-11-25）：`config/referralOptions.mjs` 按用户提供的顺序和名称更新；下拉只提供新选项，解析器保留旧标签读取兼容以避免逗号名称被拆散，不批量改写会员数据。schema 已同步；新选项识别及解析检查、typecheck、build、diff 校验通过；扩大验证的 7 项转介字段测试失败另行登记。未提交、未部署。

- [x] 手册控件精简与行业吸顶（2026-11-25）：按用户批注移除排序选择器和打印按钮及事件逻辑；固定组内姓名排序。当前行业标题在顶部导航下吸顶，并随下一行业进入替换；通过 ResizeObserver 同步实际导航高度，打印样式恢复静态定位。浏览器核对控件移除、桌面标题与导航对齐、行业切换、390px 吸顶偏移及无溢出；14 项测试、typecheck、build、diff 校验通过。未提交、未部署。

- [x] 会员手册按行业分组（2026-11-25）：行业标题与人数、行业字母排序、空行业归入末尾 Other；组内保留姓名 / 公司排序和完整简介，搜索 / 筛选联动更新分组，打印保留行业章节并分页。浏览器核对 285 位会员归入 20 组、行业筛选及手机无溢出；14 项测试、typecheck、build、diff 校验通过。未提交、未部署。

- [x] Business Connect 改为会员简介手册（2026-11-25，替代上一版折叠目录）：以会员姓名、头像、职位和公司为主，所有匹配会员及业务 / 合作 / 优惠资料完整展开，取消加载更多；保留搜索、筛选、排序、头像与 WhatsApp 二维码，加入 A4 打印样式及打印前图片准备。真实 285 位会员检查通过；390 / 768 / 1440px 无横向溢出；14 项相关测试、typecheck、build、diff 校验通过。打印样式已加入，尚未执行实际 PDF 导出验收。预览：`http://localhost:3001/business-connect.html`；未提交、未部署。

- [x] Business Connect 商业名录重新设计（2026-11-25）：沿用 JCI 蓝白与 Plus Jakarta Sans，改为公司优先的紧凑列表及完整资料展开；保留现有目录数据、搜索、分页、头像与 WhatsApp 二维码，增加行业 / 国际合作筛选及公司 / 姓名排序。13 项相关测试、typecheck、build、diff 校验通过；真实 285 条记录下检查筛选、空结果、排序、加载更多及展开，390 / 768 / 1440px 响应式检查完成。本地预览：`http://localhost:3001/business-connect.html`。未提交、未部署。

- [x] CLAUDE.md 重整（2026-10-11；约 680 行 → 194 行、全中文、9 章结构；历史表格迁至 `docs/ANALYSIS-HISTORY.md`；旧版六步分析模板删除，已由 `/analyze-collection` v3 取代；"来 / 往"规则补充至 `SCHEMA.md`；统一"新依赖须先问""顺手改进仅限同文件低风险"两处矛盾；`AGENT-EXECUTION.md` 补充部署须确认；旧版原文备份于 `docs/CLAUDE.md.bak-2026-10-11`，668 行，仅供对照，不作为规则读取）

- [x] P0 RADAR_CONTRIBUTIONS 修复（2026-09-19；`pointsService.ts:2438` 改用 `COLLECTIONS.REGISTRATION_HISTORY`；TypeScript 编译错误和运行时崩溃均消除）
- [x] SCHEMA.md 覆盖率验证与补全（2026-09-19；对比 constants.ts 全集合 + firestore.rules 全 match 块，发现并补写 5 个缺失集合节：finance、nonMemberLeads、userRolePermissions、membershipTypePermissions、positionPermissions）
- [x] SCHEMA-PERMISSIONS.md 覆盖率验证与补全（2026-09-19；新增 finance/nonMemberLeads/userRolePermissions/membershipTypePermissions/positionPermissions 行；修正 RegistrationHistory P0 备注；移除 nonMemberLeads 旧破损行）
- [x] P0 建立当前一致性基线（2026-09-16；扫描验证：4条P0已修（counters/auditLog/emailLogs/sponsorships），4条P0待确认，SCHEMA-PERMISSIONS.md P0速查表已同步更新）
- [x] 移除 nudges、certificates、conversations 全部相关代码（2026-09-16；commit 65599ca；13文件 -1268行）
- [x] 关闭待确认 nudges/conversations/certificates（代码已删除，对应 Firestore 规则无需单独修复）
- [x] SCHEMA.md + SCHEMA-PERMISSIONS.md 清理已删除功能残留（2026-09-16；commit 41f65f7；移除 certificates/nudges/nudgeRules/conversations 的集合节、权限行和 P0 条目）
- [x] 批次 1 成员与身份验证（2026-09-16；SCHEMA.md 已有完整来/往记录，无需补写）
- [x] 批次 2 活动与项目（2026-09-16；补写 projects 18行、projectReports 36行子字段来/往；其余7个集合已完整）
- [x] 批次 3 财务核心（2026-09-16；8/8 已完整，无需补写）
- [x] 批次 4 财务延伸（2026-09-16；8/8 已完整，无需补写）
- [x] 批次 5 积分与游戏化（2026-09-16；补写 pointsRules 7行、badgeAwards 3行；其余10集合已完整）
- [x] 批次 6 知识与成长（2026-09-16；补写 surveys 9行、learningPaths 1行；其余6集合已完整）
- [x] 批次 7 社群与互动（2026-09-16；8/8 已完整，无需补写）
- [x] 批次 8 商业与网络（2026-09-16；补写 advertisements 1行；其余7集合已完整）
- [x] 批次 9 自动化与治理（2026-09-16；补写 workflows 3行、automationRules 3行、workflow_executions 21行、notifications 2行、templates 1行）
- [x] 批次 10 会员旅程（2026-09-16；补写 socialPosts 1行；新增 postcodes 集合节）
- [x] 批次 11 系统与审计（2026-09-16；补写 auditLog 2行、errorLogs 4行、emailLogs 1行、systemLogs 1行；新增 webhooks 和 webhook_logs 集合节）

- [x] 2026-11-29：Dashboard 与应用导航参考首页统一视觉（AppShell.css、App.tsx、SidebarItem、Dashboard 展示组件）：深蓝/青蓝、响应式双列/单列、轻量入场及 reduced-motion、96px 折叠侧栏、手机安全区与底栏选中态；保留角色过滤、现有数据和导航处理器。验证：typecheck、build 通过（已有 chunk/循环依赖警告）；externalAccess 22 项通过；浏览器约 376/760/1422px 无页面横向溢出，侧栏折叠、手机菜单与底栏切换正常。本次未推送。

- [x] 2026-11-29：按首页视觉统一生日、资料完整度、合作伙伴和活动详情弹窗。复用现有 Modal/表单/标签页与数据处理器；新增局部 DashboardDialogs.css，采用蓝白界面、深蓝按钮、青蓝强调、圆环/封面推近动效和 reduced-motion；资料分组增加选中状态，手机表单 16px、44px 操作区、安全区。浏览器验证：生日长列表滚动、资料分组与保存栏（320px/1280px）、活动统计标签与手机报名栏、合作详情关闭与封面动效；未执行数据保存、报名或分享。profileCardSync/eventRegcode 共 23 项通过，最终 typecheck/build 通过（已有打包体积和循环引用警告）；git diff --check 通过。未推送 GitHub。

- [x] 2026-11-29：恢复合作伙伴、Membership Journey、资料完整度及活动详情的手势交互。新增共享 useSheetGestures（已扫描现有手势代码，无可复用 hook），以 Pointer Events 同时支持鼠标/触控：左右切换可见伙伴或权限允许的标签，上滑展开、下滑收起；长内容滚动、表单输入和点击保持独立。Modal 增加可选 panelProps，其他调用方保持原行为；移除活动弹窗与手势冲突的 scrollTop 自动展开/收起。浏览器实际拖动验证四个弹窗切换/展开/收起，资料长内容滚动、合成输入草稿取消未保存、320px 保存栏和 1280px 居中布局；typecheck/build 及现有 profileCardSync/eventRegcode 23 项通过，git diff --check 通过，CAPABILITIES.md 已生成。本次未推送 GitHub。

- [x] 2026-11-29：生日弹窗按附件改为日期时间轴，同日会员共用日期节点并按日升序排列；去除逐人日期框/大卡片，紧凑头像与状态行，保留今日高亮、WhatsApp 标记及逐人复制祝福。仅改 DashboardBirthdayDrawer.tsx 与局部 CSS；固定标题区不参与内部滚动，避免裁切。浏览器确认 39 位会员完整分成 19 个日期组（同日多会员合并）、行高约 57–61px、604px 视口约 8 行完整可见、288/320px 窄屏与 1152px 桌面无横向溢出，预览保留；typecheck/build/git diff --check 通过。未推送 GitHub。

- [x] 2026-11-29：移除会员 Basic/Contact 两个编辑入口的 WhatsApp Group Added 控件及 MemberDetail 编辑初值/保存 payload 中 whatsappGroup，保留只读 WhatsApp 群状态。SCHEMA.md 标注会员资料页只读、不随普通编辑提交；未修改群管理流程、服务或 Firestore 权限。typecheck/build/git diff --check 通过；源码核对两个只读展示均保留。浏览器当前为未登录首页，未执行页面内编辑/保存验证；未写生产资料、未推送 GitHub。

- [x] 2026-11-29：会员商业目录参考首页更新视觉与响应式布局。复用 DirectoryList/DirectoryFilterPanel/收藏和详情处理器，仅调整展示：Plus Jakarta Sans、深蓝/青蓝、轻量入场与圆环、reduced-motion、搜索吸顶、带文字的横向分类、清晰公司/行业层级与桌面商业名片。目录容器 <=900px 采用列表，>=1250px 采用三列名片，中间两列，避免应用侧栏挤压内容；保留数据、权限、搜索/筛选/收藏逻辑。typecheck/build、directoryFacets/directoryOfferParity 共 27 项、git diff --check 通过；浏览器 320px/约1022px/1600px 无横向溢出，搜索空结果/分类/筛选抽屉验证通过，未触发收藏写入。已保留预览，未推送 GitHub。

- [x] 2026-11-29：`/roadmap` Member Business Directory 参考 `business-connect.html` 重做会员卡片。保留 All / Bookmarked / Ideal 并新增 Global 分类（仅筛选既有姐妹会卡片，不绕过 reciprocal sharing 权限）；卡片采用手册式 masthead、直幅头像、姓名 / 职位 / 公司、行业 / 国际 / 优惠标签、简介、网站 / 章节和原详情操作。标题改为 “Local businesses. Global possibilities.”；搜索、筛选、收藏和详情逻辑不变。浏览器验证 580px、320px 四标签同排且无横向溢出，Global 结果均为 Global network；1600px 三列卡片无溢出。typecheck、build、directoryFacets/directoryOfferParity 共 27 项及 git diff --check 通过（既有 chunk / 循环依赖警告仍在）。已保留本地预览，未推送 GitHub。
