
# 供热量测驱动换版台

本地换版台先核对计量构件的 ELF GNU 符号版本，再实际运行同一批合成工况。操作员可据此分别判断旧站能否继续采集、新旧接口能否共存，以及错值来自接口没有兑现还是同版本读数发生偏差。数据使用人工整数。

## 环境与入口

冻结环境使用 Linux x86-64、Node.js 24.22.2、npm 11.19.1、Clang 14.0.6、GNU ld 2.40、glibc 2.36。Node.js 为工具主体。仓库内 C 源是良性原生夹具和动态调用探针，由构建命令在本地生成，不使用第三方 npm 包。

```sh
npm run build
npm test
npm run acceptance
```

`HEAT_BUILD` 可指定探针和合成库的输出目录，默认在系统临时目录使用按当前用户和仓库区分的目录，以便在只读或禁止执行的工作区构建。执行只选择由本项目构建的 `candidate`、`legacy` 和 `drift`。每次开启本地子进程，固定输出大小及等待预算。提高验收深度可在保持固定候选目录的前提下增加合成工况。正式台架使用同一冻结工具链，默认探针等待上限 900 毫秒。

```sh
node src/main.mjs image candidate
node src/main.mjs run candidate --plan fixtures/full.json --store .receipts
node src/main.mjs run legacy --plan fixtures/legacy.json --store .receipts
node src/main.mjs matrix candidate legacy drift --plan fixtures/full.json --store .receipts
```

工况文件是 schema 1 的 JSON 对象，含 `name`、`target` 和 `cases`。每个工况有短标识 `id`，以及 0–4500 的 `count`、0–50 的 `spread`、50–150 的 `gain`。同一清单最多 32 项，重复标识会被拒绝。目标 `legacy-only` 要求显式旧版，`coexist` 还要求默认查找到新版和显式新版两个入口。

试验通过 `dlvsym`、`dlsym`、`dladdr` 实际查到调用地址和所属构件。以减去运行时装载基址后的地址与原件版本及可执行段比对。旧版产生整数积和单位比例。新版采用百分标定、半数向上，计数大于 4000 时返回 9 且保持输出哨兵不变。设备给出实测读数、状态位和比例。正常返回以外的拒绝也能成为可核对的合格边界。两个范围都要覆盖零值和有效读值，新版还要覆盖上边界、明确拒绝及高档标定。只测温和工况会得到覆盖不足。

## 回查

`run` 返回完整回执编号。CLI 的其他入口如下，`ID` 由回执提供。

| 命令 | 用途 |
| --- | --- |
| `verify ID --store DIR` | 从留存构件和运行证物重算资格 |
| `inspect ID --store DIR --scenario CASE --request VERSION` | 查看单条实测、预期和位置 |
| `code ID --store DIR --scenario CASE --request VERSION` | 查对应指令字节、可执行区和函数摘要 |
| `compare LEFT RIGHT --store DIR` | 区分行为、接口和文件位置变化 |
| `locate LEFT RIGHT --store DIR` | 取首个可确认的输出或入口变动，查看两方的构件证据 |
| `coverage ID --store DIR` | 给出可以填补缺证点的下一组人工工况 |
| `next ID --store DIR` | 按接口汇总需要复核的实际失败及对应工况 |
| `replay ID --store DIR` | 用当前相同的候选和探针重跑固定工况，检查完整编号 |
| `list --store DIR` | 查看可读及受损的回执，支持 `--limit`、`--after` |
| `export ID [ID...] --store DIR --packet FILE` | 将最多 12 个回执和其精确原件交接到本地文件 |
| `import --store DIR --packet FILE` | 离线验证整个交换包，再登记独立的回执对象 |

档案用 SHA-256 固定回执及原件身份，同一 ELF 不重复写盘。回执只在原件可用后发布，读取时重算原始数据的结论。重新办理使用同样的二进制并验证本地探针指纹。交换包重用其内共享的原件，内容摘要用于核对一致性。导入先验证所有材料，再逐条原子登记，存储出错后可重送。此工具的原生样本及授权规则只用于合成工位演练。

## 两站互换交叉核验

两座热站准备互换一套采集配置时，`swap LEFT RIGHT --store DIR` 以两站的实际来件回执为固定的两站条件，组成 2×2 交叉核验：左站构件在左站条件（基准）、右站构件在左站条件（只改变构件）、左站构件在右站条件（只改变本站标定）、右站构件在右站条件（两者一起改变）。交叉格用档案中的原件暂存运行并落成独立回执，某一格的试验失败或缺报不影响另一格按其明确来源复核。

每个共同档位按版本比较四格读数，归因如下：

| 归因 | 含义 |
| --- | --- |
| `interchangeable` | 四格一致，构件在该档位可以互换 |
| `calibration` | 差异只来自各自输入与标定，共同条件下构件一致 |
| `component` | 共同条件下仍有实际偏差，差异来自构件 |
| `both` | 构件与标定效应同时存在且读数未抵消 |
| `cancelled` | 两站读数恰好相等，但共同条件下构件不一致——同值来自输入与标定抵消，不能当作可互换 |
| `indeterminate` | 至少一格缺证（未装载或该格不可用），缺证格在 `missing` 中指名 |

方向放行要求交叉回执结论为 `qualified`，且共同档位上 `default` 请求在两构件解析到同一版本；不满足的组合只保留台架诊断资格（`diagnostic-only`），可用于修理诊断，不计入可放行的共同覆盖。报告中的 `excluded` 逐格说明哪些组合没有取得现场放行资格及原因。两站各至多 6 笔合成输入；一次互换额外发起的交叉探针调用按合成输入笔数计入，上限 12，与某站在案构件和计划完全一致的交叉格直接复用该站回执，不占用调用。`swapcheck ID --store DIR` 从固定的两站条件和原件复算当时的归因，并与存档的互换记录核对。

| 命令 | 用途 |
| --- | --- |
| `swap LEFT RIGHT --store DIR` | 两站来件交叉核验，区分构件、标定或两者共同造成的差异 |
| `swapcheck ID --store DIR` | 从固定的两站条件和原件复算当时的互换归因 |


