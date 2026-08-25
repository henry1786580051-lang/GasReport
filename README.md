# GasReport

[![License](https://img.shields.io/badge/license-CC%20BY--NC%204.0-blue.svg)](LICENSE)
![JavaScript](https://img.shields.io/badge/JavaScript-ES6+-F7DF1E?logo=javascript&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey)

特气运行监控与用量分析工具。面向半导体厂务场景，将每日 23:00 抄表数据、气柜切换阈值与库存保质期集中到一个可审阅的本地工作台。

![GasReport 气体百科展示](assets/gasreport-encyclopedia.png)

## 适用场景

- 导入特气每日用量工作簿，按日、月、年审阅各气体消耗
- 识别换瓶、充装、接近切换值与异常抄表风险
- 跟踪库存气瓶的保质期和现场可用状态
- 按气体房查看气体性质、风险标签、工艺用途与结构示意

## 主要功能

| 模块 | 用途 |
| --- | --- |
| **一览** | 选择任意日期，集中查看待确认事项、换瓶与充装、切换风险、保质期和抄表复核。 |
| **用量分析** | 在日、月、年粒度间切换；按 `psi`、`kg`、`t` 分开统计，并可筛选单一气体类型。 |
| **气瓶状态** | 展示当前读数、切换值、满瓶值和现场状态；压力读数与质量容量不一致的系统会按监控方式单独处理。 |
| **库存保质期** | 以所选业务日期计算库存剩余有效期，对 30 天内到期且有库存的气体预警。 |
| **气体百科** | 依气体房分类，提供物质概览、风险标签、存放位置、关联运行系统和纯气体结构示意。 |

### 数据处理规则

- `Reading Taken` 是每日 23:00 的读数基准。
- 换瓶后的日用量按满瓶值、切换值与读数变化修正；液态供应系统按充装变化处理。
- `Gas Change` 会与读数重置相互校验；没有读数证据的换瓶记录不会直接改变用量。
- 每个仪表会根据历史可逆波动形成独立噪声带；无换瓶证据的回升不会抬高库存基线。
- 噪声带内的小幅下降会结转，累计超过波动范围后再确认完整用量，避免永久漏算。
- 应用从原始抄表、容量和换瓶记录独立重算，不依赖 `Daily Consumtion` 中可能失效或错位的缓存公式。
- 不同计量单位不混合比较或求和。
- 异常跳变、超过合理满量程和已确认修正会在一览中标记，供人工复核。

## 快速开始

### 直接打开

本项目是静态前端应用。双击 `index.html`，然后点击 **导入 Excel** 选择工作簿即可使用。

Safari 等浏览器对本地目录读取有限制。需要从下载目录自动选择最新文件时，请使用桌面应用或本地服务模式。

### 导入工作簿

1. 点击顶栏 **导入 Excel**，选择 `.xlsx`、`.xls` 或 `.xlsm` 文件。
2. 或点击 **选择来源**，指定包含工作簿的文件夹，再点击刷新读取文件名匹配的最新表格。
3. 导入成功后，应用自动跳转到最新业务日期。桌面应用会持久化到应用数据目录；直接打开 HTML 时，刷新页面前请保留原 Excel 文件以便再次导入。

### 桌面应用

```bash
npm install
npm run tauri:dev
```

生成本机安装包：

```bash
npm run tauri:build
```

macOS Apple Silicon 的 DMG 位于 `src-tauri/target/release/bundle/dmg/`。Windows 安装包由 GitHub Release 提供。

## Excel 工作表要求

| 工作表 | 读取内容 |
| --- | --- |
| `Reading Taken` | 每日读数、单位和用量计算的基础数据。 |
| `S.G-FAB` | 气柜编号、满瓶值、切换值、单位与监控模式。 |
| `Cylinder Inventory` | 库存数量、气瓶规格和保质期。 |
| `Gas Change` | 与读数重置交叉校验，用于确认换瓶数量、液氮充装量及相邻日期偏移。 |

应用会尽量兼容新增日期与常见表头变动；导入失败时会显示可操作的错误信息，而不会覆盖现有本地数据。

## 数据与隐私

- 仓库中的 `src/data.js` 是**空数据模板**，不包含生产读数、库存或 Excel 原文件。
- 生产工作簿、导入后的本地数据和打包产物均不提交到 Git；桌面构建也不会复制工作区中的本地数据。
- `.gitignore` 会忽略 Excel 和本地数据文件；`npm run check:release-safety` 还会检查 Git 暂存区和构建目录。
- 钉钉或其他企业文档链接、账号凭据与访问令牌应仅通过环境变量或本地配置提供，不应写入源码。

## 技术实现

| 技术 | 作用 |
| --- | --- |
| HTML / CSS / JavaScript | 无框架单页界面与本地数据处理。 |
| SheetJS | 在浏览器和桌面端解析 Excel。 |
| ECharts / Tabulator | 用量趋势、强度热力图和可筛选明细表。 |
| Tauri 2 | 原生文件选择、目录读取和 macOS / Windows 打包。 |

## 项目结构

```text
GasReport/
├── assets/                    # README 与项目展示资源
├── src/
│   ├── app.js                 # 视图、分析与导入逻辑
│   ├── data.js                # Git 中为空模板，运行时数据仅保存在本机
│   ├── encyclopedia-data.js   # 气体百科资料
│   └── vendor/                # 本地化前端依赖
├── src-tauri/                 # Tauri 桌面端与打包配置
├── scripts/                   # 数据生成与构建脚本
├── index.html
└── package.json
```

发布前检查：

```bash
npm run check:release-safety
npm run build:tauri:dist
npm run check:release-safety
```

## 许可证

本项目采用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/deed.zh-hans)。允许非商业用途下的复制、分享和修改，须保留署名与来源。
