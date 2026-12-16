# 导出性能优化实施计划

> 范围：LightCut 浏览器内导出（`src/engine/exporter.ts`、`src/workers/export.worker.ts`、`src/core/audio.ts`、`src/core/render.ts` 及相关模块）
> 目标：在保证导出画面/音频与预览一致、输出可被现有 e2e 校验通过的前提下，显著缩短导出耗时，尤其是包含视频片段的时间线。

## 1. 背景与问题诊断

当前导出链路：

1. 主线程校验编码能力 → 读取素材文件 → `renderAudioMix` 在主线程完成整条时间线的音频混合 → 创建 Worker 并把项目、素材、音频 PCM transfer 给 worker。
2. Worker 内先编码 AAC 音轨，再逐帧 `renderComposition` 合成画面并写入 `CanvasSource`（H.264）。
3. 完成后 `finalize()` 生成 MP4 buffer，主线程写 OPFS，随后触发下载。

已确认的主要瓶颈（按收益排序）：

### P0 — 逐帧随机 seek 解码（主因）

- `src/workers/export.worker.ts:155-164` 的 `source.getVideoFrame` 每帧调用 `entry.sink.getCanvas(timeSec)`。
- Mediabunny 的 `CanvasSink.getCanvas(timestamp)` 内部走 `getSample()` → `mediaSamplesAtTimestamps([timestamp])`：**每次调用新建一个 `VideoDecoder`、从目标时间所在关键帧解码到目标帧、flush 并关闭解码器**。
- 结果：每输出 1 帧平均重复解码大半个 GOP。以 2 秒 GOP @30fps 为例，解码量放大 30–60 倍，并且每帧都有解码器初始化/销毁开销。
- 附带问题：
  - `CanvasSink` 未设置 `poolSize`（`export.worker.ts:129-134`），每次 `getCanvas` 新建一个 `OffscreenCanvas`，产生大量大对象分配/GC；
  - `alpha: true` 对普通无透明通道视频是不必要的开销。
- 预览路径 `src/core/runtime.ts:150-168` 也存在同样的逐帧 `getCanvas` 模式，导致预览卡顿（本次不作为主目标，但方案应可复用）。

### P1 — 每帧多余的整帧拷贝与重复计算

- `src/workers/export.worker.ts:208-218`：`renderComposition` 画到 `scratch.frame` 后，又 `fillRect + drawImage(scratch.frame)` 整帧拷贝到另一张 `OffscreenCanvas` 供 `CanvasSource` 取帧，每帧多一次 1080p 全画幅 blit。
- `src/core/render.ts:286-295`：`drawClipLayer` 总是 `save/translate/rotate/scale/drawImage/restore` 且 `imageSmoothingQuality = 'high'`；素材帧在 `CanvasSink` 中已经缩放到输出尺寸，这里又重采样一次。若 clip 带有非默认 `brightness/contrast/saturation`，`ctx.filter` 在 Canvas 2D 上开销明显。
- `src/core/render.ts:389`：`renderComposition` 每帧都 `buildTransitionIndex(project)`；`visualTrackOrder(project)` 每帧复制/过滤数组；`getTrackVisualState` 每帧遍历轨道全部 clip。clip/转场较多时是纯浪费。

### P1 — 准备阶段与保存阶段的串行等待

- `src/engine/exporter.ts:264-275`：音频混合全部完成后才启动 worker，期间进度停在 4%。
  - `decodeAudioData` 在主线程解码整段源音频（视频素材音轨也整段解码并缓存于 `runtime`，`src/core/runtime.ts:204-220`）。
  - 变速 + 保持音调时在主线程执行纯 JS WSOLA（`src/core/wsola.ts`），长音频首次导出可能阻塞 1 秒到数秒。
  - `OfflineAudioContext` 渲染完整时间线后再整段复制左右声道 `Float32Array`（`src/core/audio.ts:254-260`）。
- `src/engine/exporter.ts:298-304`：`await saveExportToOpfs(...)` 完成后才 `createObjectURL` 并触发下载，大文件会额外等待整文件写盘。
- `src/engine/exporter.ts:250-261`：素材文件逐个 `for + await` 读取，多素材时串行。
- Worker 使用 `BufferTarget` 持有整个 MP4，大文件时内存占用和 `finalize()` 的 in-memory fastStart 排版成本线性增长。

### P2 — 编码/封装/逐帧簿记

- `export.worker.ts:181-201`：音频在视频渲染前按 1 秒块逐块 `await audioSource.add()`，与视频严格串行。
- `export.worker.ts:208-225`：`await videoSource.add(...)` 顺序执行；Mediabunny 内部有 4 帧编码队列，渲染与编码可部分重叠，但不是完整流水线。
- 编码参数：`latencyMode: 'quality'`、较高码率档位（1080p60 超清约 27 Mbps），在软件编码或低端硬件编码器上可能成为瓶颈，需用计时数据判断，不在未验证前盲调。

## 2. 目标与验收指标

### 功能正确性（硬约束）

- 视频输出与预览一致：沿用唯一渲染器 `renderComposition`，不 fork 合成逻辑；画面/音频与优化前导出逐帧/逐段对比一致（或仅允许符合预期的编码差异）。
- 导出内容确定性：`renderComposition` 内不得引入 `Date.now()` / `Math.random()`。
- 所有项目模型修改仍通过 `src/core/project.ts`；本次优化原则上不改 `Project` 数据模型与持久化格式。
- Worker 保持 DOM-free（仅 `OffscreenCanvas` 等 worker-safe API）。
- `npm run typecheck`、`npm run build`、`npm test` 全部通过；`scripts/e2e-editing.mjs`、`scripts/test-export-rich.mjs` 通过（dev server 5174、headed Chrome）。

### 性能指标（目标值，以基准测试实测为准）

| 场景 | 指标 | 目标 |
| --- | --- | --- |
| 1080p30 单视频轨道，1 分钟时间线 | 解码帧数 / 源帧数 | ≈ 1:1（消除 GOP 级重复解码） |
| 同上 | 导出耗时 | 相比基线至少 3–5× 提升，接近硬件编码实时速度的 1–3× 时间线时长 |
| 长 GOP / 4K 源 | 导出耗时 | 相对基线提升更明显（解码放大倍数更高） |
| 音频 + 变速片段 | 准备阶段进度可见性 | 不再长时间停在 4%，各子阶段有明确 stage 文案 |
| 大文件保存 | 下载触发延迟 | 不再等待 OPFS 整文件写盘 |
| 渲染合成 | 单帧合成/编码等待耗时 | 阶段计时可量化，主要开销有明确归属 |

## 3. 实施步骤

### 阶段 0：基线测量与埋点（前置）

目的：用数据确认热点占比，并为优化前后对比提供依据。

任务：

1. 在主线程导出器与 worker 中加入轻量阶段计时（开发期可用 `console.debug` 或通过 progress 消息附带 timing 字段，不改变 UI 主流程）：
   - 主线程：素材读取耗时、音频解码/变速/离线混音耗时、worker 启动耗时。
   - Worker：音频编码耗时、每帧 `getVideoFrame` 等待耗时（按 clip/asset 汇总）、`renderComposition` 合成耗时、`videoSource.add` 等待耗时、`finalize` 封装耗时。
   - 主线程保存：OPFS 写盘耗时、下载触发耗时。
2. 新增一个最小基准脚本（建议 `scripts/bench-export.mjs`，或扩展现有 e2e 脚本输出耗时表）：
   - 使用 `sample-media/bunny.mp4`、`flower.mp4`、`gradient.png`、`horse.mp3` 构造固定时长/配置的时间线（如 30s/60s 1080p30）；
   - 输出各阶段耗时、导出总耗时、文件大小；
   - 对比优化前后的检查点画面（`ffprobe`/现有分析函数或逐帧哈希）。
3. 记录基线数据到本文档或 `artifacts/`（不提交二进制产物）。

验收：能清晰看到 `getVideoFrame` 等待与总耗时的占比；同一测试脚本可重复运行。

### 阶段 1：P0 顺序解码读取器（核心收益）

目标：把每个片段的视频取帧从“逐帧随机 seek”改为“每源帧最多解码一次”的顺序流。

实现设计：

1. **扩展渲染源接口**（保持向后兼容）：
   - `src/core/render.ts` 中 `RenderSource.getVideoFrame(assetId, sourceTimeUs, clipId?)`，`resolveClipSource` 调用处传入 `clip.id`。
   - 预览引擎忽略额外参数即可继续工作。
2. **新增顺序视频读取器**（建议放 `src/workers/export.worker.ts` 内部或抽到 worker-safe 的小模块）：
   - 以 `clipId` 为 key 持有独立读取器（同一素材出现在多个片段/画中画轨道时互不干扰，不来回 seek）。
   - 使用 `CanvasSink.canvases(startSec)` 顺序迭代（内部复用解码器并预解码后续帧）；`CanvasSink` 配置 `poolSize: 2~3`、按需 `alpha`（默认 `false`；确认项目是否支持透明视频源，若支持则根据素材/场景决定）。
   - 维护当前帧 `WrappedCanvas` 与下一帧（lookahead）的时间戳：
     - 请求时间单调递增时，继续 `next()` 直到下一帧时间戳大于请求时间；
     - **请求时间仍落在当前源帧区间内时复用当前帧**（慢放、60fps 输出 30fps 源等场景避免重复拉帧）；
     - 请求时间倒退、源时间被 clamp 到末尾、或迭代器结束时重置/回退到最后一帧；若素材不支持顺序迭代等异常，降级回 `getCanvas()` 随机访问。
     - 与现有语义对齐：首帧为“最后一个 `timestamp ≤ startSec` 的源帧”；末尾越界返回最后一帧；`sourceTimeUs` 仍按 `asset.durationUs - 1000` 做上限 clamp。
   - 资源释放：
     - 渲染完一帧后关闭本帧未使用的读取器（调用异步迭代器 `return()` 终止解码并释放队列），避免切走的片段长期占用解码器；
     - 导出结束/失败时统一关闭所有迭代器、dispose `Input`、关闭 `ImageBitmap`。
3. **帧循环**：每帧渲染前标记本帧使用到的 clip，渲染后调用读取器集合的 `releaseUnused(usedIds)`。
4. 更新进度文案/粒度保持现有百分比区间，不破坏 UI。
5. 验证 `npm run typecheck` 与预览功能不受影响。

验收：

- 基准脚本中 1 分钟 1080p30 视频项目导出耗时显著下降（目标至少 3–5×，实测为准）。
- 导出画面与基线逐检查点对比一致；`scripts/test-export-rich.mjs` 的 rich timeline（含转场、变速、文字、音频）全部通过。
- 播放/切片段/画中画/同一素材多片段/末尾越界/变速等边界用例不黑帧、不错帧、不 OOM。

### 阶段 2：P1 渲染路径瘦身

目标：减少每帧固定开销，让解码提速后不被合成/拷贝吃掉。

任务：

1. **去掉重复整帧 blit**：
   - Worker 直接用 `scratch.frame`（或直接将 `createRenderScratch` 的 frame 画布）作为 `CanvasSource` 的 canvas，删除 `canvas` 与 `fillRect + drawImage(scratch.frame)` 的一次全帧拷贝。
   - 注意检查 `renderComposition` 的初始清屏/状态重置逻辑足以保证每帧完整覆盖；若为原子 blit 语义需要，可保留一层但仅限预览。
2. **消除每帧重复簿记**：
   - `renderComposition` 的 `TransitionIndex` 预计算：可在 `src/core/render.ts` 用 `WeakMap<Project, TransitionIndex>` 缓存（Project 不可变替换，预览和导出都受益），或给 `renderComposition` 增加可选 `index` 参数由 worker 传一次；同步检查 `visualTrackOrder` 结果可一并缓存。
   - 保持纯函数/确定性，不引入跨项目可变状态泄漏（WeakMap 依赖 project 引用天然隔离）。
3. **绘制快路径**：
   - `drawClipLayer` 在 clip 变换/滤镜为默认值且不透明度为 1（或简单 alpha 分支）时直接 `drawImage(image, 0, 0, W, H)`，跳过 `save/translate/rotate/scale/restore` 与 filter 字符串构造；
   - 仅在实际缩放时设置 `imageSmoothingQuality`（评估 `'high'` vs `'medium'` 对画质/耗时的影响，保持预览/导出一致，不降低可见画质预期）；
   - 颜色滤镜仅在非默认时设置。
4. 评估图片素材缓存容量与透明通道处理，避免不必要的 `alpha: true` 解码/画布配置。

验收：

- 阶段计时中合成耗时下降；整体导出进一步提速（目标在阶段 1 基础上再降 15–40%，以实测为准）。
- 导出与预览画面一致，转场/滤镜/文字测试通过。

### 阶段 3：并行化准备阶段与保存阶段

任务：

1. **下载与 OPFS 解耦**（`src/engine/exporter.ts`）：
   - `done` 后立即 `createObjectURL` 并触发下载，状态可先置为完成/或保持“写入文件”但不再阻塞下载；
   - `saveExportToOpfs` 放到后台任务执行（失败静默，下载仍可用）；注意保持 `result.url` 生命周期与 `openDialog` 里的 `revokeObjectURL` 逻辑正确。
   - 可选增强（独立小项）：用 Mediabunny `StreamTarget` 分块写入 OPFS 文件，减少整文件内存占用和二次写盘；若实现，需处理完成后生成可下载 Blob 的路径与取消时清理半成品文件。
2. **素材并行读取**：`referenced` 素材使用 `Promise.all` 并行 `runtime.getFile`，保留缺失文件的错误提示与取消检查。
3. **音频准备移出感知关键路径**：
   - 进度阶段拆细：`读取素材文件…` / `解码音频…` / `混合音频轨道…`，让用户知道在做什么；
   - 复用/扩展 `runtime` 的音频缓存（`audioPromise`、`stretched`），项目未变时重复导出直接命中；导出中同一帧源的变速缓存建议按 `assetId + speed` 保留合理 LRU；
   - 评估将 WSOLA 计算移入 worker（或增加取消令牌/分块让出主线程），避免主线程长阻塞；
   - 评估音频混音与 worker 初始化/视频解码并行：若保持 `Output.addAudioTrack` 必须 `start()` 前调用，可先创建 worker 并让音频混音与 worker 初始化/首帧解码重叠，再通过二次消息把音频发过去（需确认 Mediabunny muxer 对音轨样本到达时序的兼容性，必要时保留先编码后视频的简单实现，仅做并行准备与进度优化）。
4. Worker 内音频编码保持独立阶段；评估按更大块（如 2–4 秒）或与视频帧交错提交减少串行空档，但需先验证 muxer 行为。

验收：

- 有音频的长项目准备阶段耗时可观下降或被清晰展示；下载触发不再等待 OPFS 写入。
- 取消导出时后台写盘/未完成文件不泄漏，重复导出缓存结果正确（项目改动后缓存失效）。

### 阶段 4：编码与封装调优（数据驱动，可选）

在阶段 0–3 的计时基础上再决定是否执行：

1. 若编码耗时占主导：
   - 确认实际选择的编码器配置与硬件加速情况，必要时显式指定 `hardwareAcceleration: 'prefer-hardware'`（保持编码失败时的错误提示与 `canEncodeVideo` 检查一致）；
   - 对比 `latencyMode: 'quality'` 与 `'realtime'` 的速度/画质/体积，谨慎决定默认值；
   - 评估默认码率档位 `bppf`（`src/engine/exportConfig.ts`）与 60fps 默认选项对导出耗时的影响，任何默认值调整需同步单测 `tests/exportConfig.test.ts` 与 UI 预估大小。
2. 若 `finalize()`/封装占主导：
   - 评估 `StreamTarget` 流式写 OPFS，避免 `BufferTarget` 大内存与二次拷贝；
   - 关注 `fastStart: 'in-memory'` 在大文件下的耗时。
3. 若 worker 内 Canvas 2D 合成仍是瓶颈（多轨道 + 滤镜 + 大量叠加）：
   - 单独评估 WebGL/WebGPU 合成或 OffscreenCanvas 加速路径；该改动大、风险高，须确保与预览渲染器保持一致或通过共享模块实现，非必要不启动。
4. 分片并行编码 + 拼接：仅当上述优化后仍无法满足长视频需求时再立项，复杂度高，单列设计文档。

## 4. 测试与验证计划

### 自动化

- 单元测试（`npm test`，node 环境，不触碰 DOM/WebCodecs）：保持现有测试通过；若抽出纯函数（如帧时间映射/读取器状态机的时间判定逻辑、索引缓存辅助）则补充纯逻辑单测，避免在单测里引入浏览器 API。
- `npm run typecheck`、`npm run build`。
- E2E（本地 dev server 5174 + headed Chrome）：
  - `node scripts/test-export-rich.mjs`：覆盖多轨道、变速、转场、文字、音频、纯文字导出、分片导出等。
  - `node scripts/e2e-editing.mjs`：确保编辑与预览无回归。
  - 新增/扩展 `scripts/bench-export.mjs`：输出阶段耗时表与导出耗时对比。

### 手工/边界用例清单

- 单视频片段、多个连续视频片段、同一素材重复使用/不同入点。
- 画中画（同一素材同时出现在不同轨道不同时间点）。
- 转场（叠化/闪黑/闪白/划像/推移）跨片段边界。
- 变速（0.5x、2x、保持音调关闭/开启）、慢放 + 高于源帧率的导出。
- 视频末尾越界/极短片段（接近 `MIN_CLIP_US`）/空素材。
- 纯图片/纯文字/纯音频时间线（无视频解码场景）。
- 含音频的长项目（音频解码、WSOLA、离线混音、OPFS 延迟写盘）。
- 取消导出（各阶段取消）、重复导出同一项目、导出中关闭再打开弹窗。
- 大文件导出后的内存占用、下载与“再次下载”可用性。

## 5. 风险与回滚

| 风险 | 应对 |
| --- | --- |
| 顺序读取器在非单调/多片段复用素材时取错帧 | 按 `clipId` 隔离读取器；倒退/异常时重置并降级 `getCanvas`；基准脚本增加逐检查点/逐帧对比 |
| 迭代器未及时关闭导致解码器/大画布泄漏 | 每帧 `releaseUnused`，导出结束/错误统一 dispose，长项目测试观察内存 |
| 去掉整帧 blit 后画面与旧逻辑不一致 | 确保 `renderComposition` 清屏与状态重置完整；逐检查点对比 + e2e 分析 |
| 缓存（WeakMap / 音频/变速缓存）造成陈旧结果 | 以不可变 `Project` 引用为 key；项目更新产生新引用；音频缓存仍按素材/速度 key，必要时提供清理入口 |
| 下载与 OPFS 写盘解耦后生命周期问题 | 保持 `result.url` revoke 时机；后台写盘失败静默；取消时清理临时文件 |
| 编码参数调整影响体积/画质/兼容性 | 先用计时数据验证瓶颈；改默认值同步更新单测和 UI 预估；保留现有 `canEncodeVideo/Audio` 能力检查 |

所有改动按阶段独立提交/验证，任一步骤出现回归可单独回退，不影响其他阶段。

## 6. 交付顺序与检查点

1. **阶段 0**：埋点 + 基准脚本 + 基线数据记录。
2. **阶段 1**：顺序解码读取器 → 跑基准 + 全量 e2e，对比耗时与输出正确性。
3. **阶段 2**：渲染瘦身 → 基准 + 画面一致性验证。
4. **阶段 3**：并行准备/保存 → 音频项目与大文件场景验证。
5. **阶段 4**：根据计时数据决定是否实施，逐项评估收益后合入。

## 7. 实施记录与实测数据

实施状态：阶段 0–3 已完成；阶段 4 已用数据评估，未改动默认编码参数（`latencyMode: 'quality'`、码率档位、`hardwareAcceleration` 保持浏览器默认），避免在无硬件编码器的环境下强制 `prefer-hardware` 导致兼容性回退。

主要改动：

- 新增 `src/core/videoFrameReader.ts`（`SequentialVideoFrameReader`）：按 `clipId` 隔离、基于 `CanvasSink.canvases()` 的顺序读取器，复用源帧、非单调请求重置、大跨度前进 seek、异常降级 `getCanvas()`，并暴露解码帧数/重启/降级统计。
- `renderComposition` 调用 `getVideoFrame(assetId, time, clipId)`；Worker 每帧后释放未使用读取器，结束/失败时统一关闭迭代器、dispose `Input`、关闭 `ImageBitmap`。
- Worker 直接使用 `scratch.frame` 作为 `CanvasSource` 画布，去掉逐帧整帧 blit；`drawClipLayer` 增加无变换/无滤镜/不透明快路径；`renderComposition` 使用 `WeakMap<Project>` 缓存转场索引与视觉轨道顺序。
- 主线程素材读取改为 `Promise.all` 并行；音频准备阶段显示「读取素材文件… / 解码音频… / 混合音频轨道…」；完成后立即触发下载并把 OPFS 写入放到后台；继续复用 runtime 的音频/变速缓存。
- 新增 `src/engine/exportTiming.ts` 与 `scripts/bench-export.mjs`；Worker 进度与完成消息携带轻度计时字段，主线程通过 `ExportStore.lastTiming` 与 `console.debug('[export timing] ...')` 暴露。

基准测试（headed Chromium 1255，Windows，`sample-media/bunny.mp4` 拼接 3 段共 30s 1080p30，`standard` 档，30s 时间线；`node scripts/bench-export.mjs --duration=30 --fps=30 --resolution=1080p --quality=standard`）：

| 指标 | 优化前（基线） | 优化后 |
| --- | --- | --- |
| 墙钟总耗时 | 39.03 s | 6.35 s（≈6.1×） |
| Worker 总耗时 | 38.51 s | 5.55 s |
| `getVideoFrame` 等待（含解码） | 15.46 s | 0.20 s |
| `renderComposition` 耗时 | 15.52 s | 0.24 s |
| 视频编码等待 `videoSource.add` | 22.30 s | 4.99 s |
| 音频编码耗时 | 0.38 s | 0.23 s |
| `finalize()` 封装耗时 | 0.27 s | 0.08 s |
| 输出帧数 / 顺序读取器解码帧数 | 900 / 900（逐帧随机 seek） | 900 / 749（≈1:1 源帧，源 25fps） |
| 顺序读取器重启 / 随机降级次数 | — | 0 / 0 |
| 文件大小 | 13,326,478 B | 13,326,478 B |
| 检查点帧哈希（0.2s / 15s / 29.5s） | `a00fb6bc2c31ab42` / `767b37fcc8110ef0` / `2644ea35c38cfb73` | 与基线完全一致 |

补充验证：

- `npm run typecheck`、`npm run build`、`npm test` 通过（116 tests）。
- `scripts/test-export-rich.mjs`（多轨道、转场、变速音频、文字、纯文字导出、取消）全部通过。
- `scripts/e2e-editing.mjs` 通过。
- 额外边界验证：2x 视频变速 + 叠化转场 + 同一素材在主轨与画中画轨道同时出现，导出 0 次读取器重启/降级、无黑帧（`blackdetect` 无检出），预览播放/跳转正常。
- 大文件下载延迟：`done` 后立即 `createObjectURL` 并触发下载，OPFS 写入在后台执行并单独输出 `opfsSaveMs` 日志。
