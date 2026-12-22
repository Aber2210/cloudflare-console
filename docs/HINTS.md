# 界面提示语与环境分级（HINTS）

本文件列出**界面上那些"只有部署者/开发者才需要知道"的提示语**，以及它们的开关。
目的很实际：同一份代码既要能在自建联调时把话说明白，也要能在生产环境里不把容器命令、
内部目录路径、环境变量名这类实现细节暴露给使用者。

## 一、开关

| 变量 | 取值 | 作用 |
|---|---|---|
| `APP_ENV` | `production`（默认） | 隐藏下表所有提示 |
| | `preview` / `local` | 显示下表所有提示 |
| `DEV_HINTS` | `on` / `off` | 显式覆盖 `APP_ENV` 的推断（`on` 强制显示、`off` 强制隐藏），留空则不覆盖 |

判定逻辑（`server/routes/http.js` 的 `APP_ENV` / `HINTS_ENABLED`，约 101–108 行）：

```js
hints = DEV_HINTS 非空 ? (DEV_HINTS ∈ {1,on,true,yes}) : (APP_ENV !== 'production')
```

前端通过**公开端点** `GET /api/public-config` 取得 `{ appEnv, hints }`（不含任何敏感信息，
登录页自己也要用，所以在鉴权之前）。前端默认值是 `hints = false`：**取不到配置就按生产处理**
——宁可少显示，也不要把实现细节漏出去。

## 二、提示语清单

| # | 位置 | 提示语（实现细节部分） | `production` 下 |
|---|---|---|---|
| H1 | 登录页底部 · `public/js/core.js` `renderLogin()`（`.login-hint`，:31-32） | 「首次启动的初始密码会打印在容器日志中（`docker logs`）」+「当前环境：`<APP_ENV>`」 | 整块不渲染 |
| H2 | 设置 → 备份与恢复 · `public/js/views/settings-backup.js`（恢复确认区 `.hint`，:56-60） | 「覆盖前会自动快照到 `data/pre-restore-*`」 | 改为「覆盖前会自动快照（保存在数据卷内）」 |
| H3 | 设置 → 定时自动备份 · `public/js/views/settings-backup.js`（口令输入框 `placeholder`，:326-329） | 「由 `AUTOBACKUP_PASSPHRASE` / `_FILE` / `_CMD` 提供，界面上不可修改」 | 改为「由部署环境提供，界面上不可修改」 |
| H4 | 设置 → 定时自动备份 · `public/js/views/settings-backup.js`（状态区文案，:340-342） | 「· 口令来自环境注入」 | 改为「· 口令由部署方提供」 |
| H5 | 设置 → 日志外发 · `public/js/views/settings-backup.js`（卡片底部配置项，:270-271） | 「`LOG_FORWARD_URL` · `LOG_FORWARD_SECRET` · `LOG_FORWARD_KINDS` · `LOG_FORWARD_QUEUE_MAX`（改完需重启容器）」 | 整行隐藏（投递计数与最近错误照常显示） |

### 分级原则

1. **功能语义始终保留**。H2 的"覆盖前会快照"、H3 的"界面上不可修改"都是用户必须知道的行为，
   不能因为隐藏实现细节就一起删掉——只是把**路径 / 变量名**换成中性表述。
2. **只藏"部署者视角"的东西**：容器命令、卷内目录名、环境变量名。
3. **不藏产品说明**：审计的"回溯窗口"、告警历史的"为什么没记录"、只读模式的解释等
   都是使用者需要理解的语义，不属于本开关范围。

## 三、新增一条提示的约定

1. 文案里出现下列任一内容，就必须按本开关分级：容器/进程命令（`docker logs`、`node`、`systemctl`）、
   数据卷内部路径（`data/*`、`/app/data`）、环境变量名（`AUTOBACKUP_*`、`R2_*` 等）、
   内部实现名（`.bak`、`.corrupt-*`、`pre-restore-*`）。
2. 写法：语义放外层，细节用 `state.hints ? … : …` 切换（参考 H2/H3）。
3. 新增后**同步更新本文件的清单**。`docs/HINTS.md` 是这份约定的唯一出处。

## 四、验证

- `npm test`：`/api/public-config` 在 `APP_ENV` 缺省/`production`/`preview`/`local` 与
  `DEV_HINTS=on|off` 下的取值（包含"显式覆盖优先于推断"）。
- `SEED_ACCOUNT=1 EXPECT_HINTS=on npm run ui`：断言登录页出现提示；`EXPECT_HINTS=off` 断言不出现。
- `npm run deploy:check`：`APP_ENV` / `DEV_HINTS` 在代码、README、compose、`.env.example` 四处一致。

## 五、本次一并修复的登录页布局问题

登录卡片此前**贴在左上角**（`.login-wrap` 实际只有 413 px 宽，`justify-content:center` 只在
这条窄带内居中，径向渐变背景也只铺了那一条）。原因是 `#app { display:flex }` 下
`.login-wrap` 没有 `flex` / `width`，退化成"宽度=内容宽度"的弹性项。
修复见 `public/style.css` 的 `.login-wrap`（`flex: 1 1 auto; width: 100%`），
并在 UI 检查里加了**居中断言**（卡片中心与视口中心偏差 < 2 px）防止回归。
