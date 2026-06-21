# GasReport

![License](https://img.shields.io/badge/license-CC%20BY--NC%204.0-blue.svg)
![JavaScript](https://img.shields.io/badge/JavaScript-ES6+-F7DF1E?logo=javascript&logoColor=white)
![ECharts](https://img.shields.io/badge/ECharts-5-AA344D?logo=apacheecharts&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2.0-FFC131?logo=tauri&logoColor=white)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)

<p align="center">
  <img src="UI 设计参考.png" alt="GasReport 界面预览" width="80%" />
</p>

特气运行监控仪表盘 — 专为半导体工厂设计，覆盖特气用量分析、气瓶状态追踪、库存保质期管理和气体百科知识库。

> 纯前端单页应用，零构建步骤，浏览器直接打开 `index.html` 即可使用。同时支持 Tauri 桌面应用和本地后端两种增强模式。

---

## 📑 目录

- [功能特点](#-功能特点)
- [快速开始](#-快速开始)
- [数据来源](#-数据来源)
- [技术栈](#%EF%B8%8F-技术栈)
- [项目结构](#-项目结构)
- [许可证](#-许可证)

---

## 🌟 功能特点

### 📊 核心功能

| 能力 | 说明 |
| --- | --- |
| **特气运行一览** | 每日运行状态总览，优先级队列展示最紧急事项（换瓶风险、保质期预警、读数异常） |
| **用量分析** | 按日/月/年粒度分析气体消耗，含趋势折线图、活动热力图、详细数据表 |
| **气瓶状态** | 所有气柜的当前读数、满量程、换瓶阈值、可用百分比，按风险等级排序 |
| **库存保质期** | 气瓶库存到期日追踪，按剩余天数排序（已过期 / 30天内 / 90天内 / 正常） |
| **气体百科** | ~35种特气知识库，含分子结构 SVG、风险标签、PubChem/Wikipedia 外部链接 |

### 🔧 智能特性

- **用量计算**：精确复刻 Excel 公式，包括换瓶修正和液态气体的充装公式
- **推断换瓶**：当没有显式换瓶记录时，自动检测"低→满"的重置模式
- **读数异常检测**：对比前后天读数，识别可能的抄录错误并标记
- **化学式渲染**：自动将 `SIH4` 转为 SiH₄（下标处理），支持 35+ 种气体
- **分子结构图**：为百科页面手动生成线性、四面体、环状等分子结构 SVG

### 🎨 界面设计

- 📱 响应式布局，4 个断点适配不同屏幕尺寸
- 🎛️ 分段控件切换单位（psi / kg / t）、时间粒度（日 / 月 / 年）
- 📈 ECharts 趋势折线图 + 活动热力图
- 🔍 全局搜索，按气体名称、气柜编号、单位过滤
- 🎨 状态色码：红色（危急）、琥珀色（预警）、绿色（正常）

---

## 🚀 快速开始

### 方式一：浏览器直接打开（最简单）

1. 克隆或下载本仓库
2. 双击打开 `index.html` 即可使用

> 已内置 `data.js` 预加载数据快照，打开即可展示，无需额外导入。

### 方式二：导入自己的 Excel 数据

1. 点击顶栏的 **「导入 Excel」** 按钮
2. 选择特气每日用量记录表（`.xlsx` / `.xls` / `.xlsm`）
3. 应用自动解析 4 个工作表并刷新所有视图

### 方式三：选择数据来源目录

1. 点击顶栏的 **「选择来源」** 按钮
2. 选择包含特气表格的文件夹
3. 点击 **刷新** 按钮读取目录中最新的工作簿

### 方式四：Tauri 桌面应用（开发者）

```bash
# 安装依赖
npm install

# 开发模式
npm run tauri:dev

# 构建安装包
npm run tauri:build
```

---

## 📂 数据来源

应用从 Excel 工作簿中解析以下 4 个工作表：

| 工作表 | 用途 |
| --- | --- |
| **Reading Taken** | 每日读数记录，用于计算日用量和趋势分析 |
| **Gas Change** | 换瓶 / 充装记录，用于修正用量计算 |
| **S.G-FAB** | 气柜基础信息（满量程、换瓶阈值、监控模式） |
| **Cylinder Inventory** | 库存气瓶清单（规格、数量、保质期） |

---

## 🛠️ 技术栈

| 技术 | 用途 |
| --- | --- |
| **HTML / CSS / JavaScript** | 纯原生实现，无框架依赖，零构建步骤 |
| **SheetJS (XLSX)** | Excel 文件解析 |
| **ECharts** | 趋势折线图和数据可视化 |
| **Tauri 2.0** | 可选桌面应用封装，支持原生文件系统访问 |

---

## 📁 项目结构

```
GasReport/
├── index.html                  # 入口页面
├── src/
│   ├── app.js                  # 应用逻辑（3200+ 行）
│   ├── styles.css              # 全部样式（2400 行）
│   ├── data.js                 # 预加载数据快照
│   ├── encyclopedia-data.js    # 气体百科知识库
│   └── vendor/
│       ├── xlsx.full.min.js    # SheetJS
│       └── echarts.min.js      # ECharts
├── src-tauri/                  # Tauri 桌面应用配置
├── scripts/                    # 构建脚本
├── dist/                       # Tauri 构建产物
└── package.json
```

---

## 📋 许可证

本项目采用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/deed.zh-hans)（知识共享-署名-非商业性使用 4.0 国际协议）。

**你可以：**
- ✅ 复制、分享本项目代码
- ✅ 修改、演绎本项目

**条件：**
- 📝 必须注明原作者和来源
- 🚫 **不得将本项目用于商业目的**
