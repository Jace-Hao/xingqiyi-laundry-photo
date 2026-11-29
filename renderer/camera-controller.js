'use strict';

/* ---------- 摄像头预览生命周期状态机 ----------
 * 纯逻辑模块：不引用 Vue、不直接引用 DOM。
 * DOM 通过注入的 videoGetter() / frameSampler() 获取，因此可以在 Node 下用假对象单测。
 *
 * 核心不变式（契约 §6.3）：
 *   I1 单一活跃流：任意时刻至多 1 条未被 stop() 的 MediaStream，releaseActive() 是唯一停止入口
 *   I2 谁创建谁停止：gUM 拿到的流若判定过期/组件已卸载，必须在同一调用链内 stop()
 *   I3 显示与状态一致：ERROR/SLEEPING 下 stream 必为 null，video.srcObject 同步清空
 *   I4 错误必可见：错误通过 error 对象暴露，由渲染层覆盖层呈现
 *   I5 拍照闸门：仅 LIVE 允许拍照
 *   I6 attach 必成功或必报错：videoEl 取不到不得静默跳过
 *   I7 卸载即释放：unmount() 返回后不存在任何 live track
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.CameraController = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null), function () {
  'use strict';

  var STATES = {
    UNINIT: 'UNINIT',
    STARTING: 'STARTING',
    LIVE: 'LIVE',
    DEGRADED: 'DEGRADED',
    SLEEPING: 'SLEEPING',
    ERROR: 'ERROR'
  };

  var DEFAULTS = {
    backoffMs: [400, 800, 1600, 3200],
    openTimeoutMs: 8000,
    degradedWatchMs: 5000,
    frameWaitMs: 5000,
    framePollMs: 60,
    maxAttempts: 5,
    sampleSize: 64,
    // 闪断风暴闸门：距上次出画不足 flapWindowMs 的断开才计一次「连续闪断」，
    // 累计超过 flapMax 次转 ERROR 等人工；稳定运行超过窗口期即视为不再闪断
    flapWindowMs: 30000,
    flapMax: 5,
    blackMean: 12,
    blackVariance: 4,
    // 黑帧复采：单次采样会把「对焦脉冲 / 自动曝光 / 分辨率重协商」造成的**瞬时**黑帧
    // 误判成镜头被遮挡而拒拍（现场表现：预览看着正常，却间歇性提示「画面全黑、拍不了」）。
    // 命中黑帧后在 blackRetryMs 总预算内按 blackSampleGapMs 复采，只有持续全黑才真的拒收。
    blackRetryMs: 900,
    blackSampleGapMs: 120,
    // 拍照闸门瞬时未通过时的复检间隔：track 短暂 mute 在对焦脉冲期间很常见，
    // 不该一次未通过就直接把拍照判死
    captureGateRetryMs: 260,
    // 悬挂兜底：play() / applyConstraints 部分 UVC 摄像头会永不 settle，
    // 若不加超时，控制器会卡在 STARTING 且无错误提示（与「黑屏只能重开」同族症状）
    attachTimeoutMs: 2000,
    applyConstraintMs: 1000,
    accessGateMs: 1000,
    // 分辨率锁定：逐档探测的总预算。部分 UVC 摄像头每档 applyConstraints 都要等满
    // applyConstraintMs 才超时，不加总预算会把「出画」拖成十几秒（现场表现为黑屏）
    resBudgetMs: 2500,
    // 阶梯最大档位数 / 最高档的帧率备选数（防止候选集无限膨胀）
    resMaxRungs: 16,
    resMaxFps: 3,

  };

  /* ---------- 纯计算辅助（可被单测直接调用） ---------- */

  // 灰度样本统计：mean 为均值，variance 为总体方差；black 为「纯黑帧」判定
  function analyzeGraySamples(samples, thresholds) {
    var th = thresholds || {};
    var meanMax = th.mean == null ? DEFAULTS.blackMean : th.mean;
    var varMax = th.variance == null ? DEFAULTS.blackVariance : th.variance;
    var n = samples && samples.length ? samples.length : 0;
    if (!n) return { mean: null, variance: null, black: false, samples: 0 };
    // 脏数据（NaN/非有限值）不得被 || 0 强转成 0 误判纯黑：只统计有限样本
    var finite = 0;
    var sum = 0;
    for (var i = 0; i < n; i++) {
      var v = Number(samples[i]);
      if (!isFinite(v)) continue;
      sum += v; finite++;
    }
    if (!finite) return { mean: null, variance: null, black: false, samples: 0 };
    var mean = sum / finite;
    var acc = 0;
    for (var j = 0; j < n; j++) {
      var vj = Number(samples[j]);
      if (!isFinite(vj)) continue;
      var d = vj - mean;
      acc += d * d;
    }
    var variance = acc / finite;
    return { mean: mean, variance: variance, black: mean < meanMax && variance < varMax, samples: finite };
  }

  // 从 ImageData 结构里取中心 size×size 的灰度样本（不触碰 DOM，纯数组运算）
  function sampleCenterGray(image, size) {
    var side = Math.max(1, Math.min(size || DEFAULTS.sampleSize, (image && image.width) || 0, (image && image.height) || 0));
    var data = image && image.data;
    if (!data || !image.width || !image.height) return null;
    var x0 = Math.floor((image.width - side) / 2);
    var y0 = Math.floor((image.height - side) / 2);
    var out = new Array(side * side);
    var k = 0;
    for (var y = 0; y < side; y++) {
      var row = (y0 + y) * image.width;
      for (var x = 0; x < side; x++) {
        var i = (row + x0 + x) * 4;
        out[k++] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
      }
    }
    return out;
  }

  /* ---------- 摄像头原生亮度（brightness）调节：纯计算（可单测，不碰 DOM / MediaStreamTrack） ----------
   * v1.2.19 起，用相机自身的 ISP 亮度参数（MediaTrackCapabilities.brightness）做「压暗/提亮」，
   * 取代原先的自动曝光辅助引擎。预览与成片天然同源（都在 ISP 层），不套任何后期滤镜
   *（v1.2.17 曾给 <video> 套 SVG 滤镜导致 Electron 白屏，已废弃）。
   * 能力探测 / 量程钳位 / 步进对齐 全部落在这里，渲染层只负责把滑块值喂进来、拿结果去发约束，
   * 这样无摄像头环境也能在 Node 下单测绝大部分逻辑。 */

  // 能力探测：设备不暴露 brightness 能力（或量程非法）时返回 { supported:false }。
  // 返回结构与 MediaTrackCapabilities.brightness 对齐（min/max/step）。
  function capabilityProbeBrightness(cap) {
    var b = cap && cap.brightness;
    if (!b || typeof b.min !== 'number' || typeof b.max !== 'number' || b.max <= b.min) {
      return { supported: false, min: 0, max: 0, step: 1 };
    }
    var step = typeof b.step === 'number' && b.step > 0 ? b.step : 0;
    return { supported: true, min: b.min, max: b.max, step: step };
  }

  // 把滑块值钳进设备量程，并在 step>0 时对齐到「以量程下界为锚」的步进网格。
  // step<=0 表示设备不提供离散步进，仅做量程钳位（连续亮度）。
  function clampBrightnessValue(value, cap) {
    var lo = cap.min, hi = cap.max;
    var v = Number(value);
    if (!isFinite(v)) v = lo;
    if (v < lo) v = lo;
    if (v > hi) v = hi;
    if (cap.step > 0) {
      var steps = Math.round((v - lo) / cap.step);
      v = lo + steps * cap.step;
      // 浮点误差兜底：钳回量程
      if (v < lo) v = lo;
      if (v > hi) v = hi;
    }
    return v;
  }

  // 设备「自身默认」亮度：优先取当前 settings.brightness（设备开机档位），
  // 缺失时回退量程中点（绝大多数设备默认 128/255 之类，落在中点附近是常态）。
  function defaultBrightnessValue(cap, settings) {
    if (settings && typeof settings.brightness === 'number' && isFinite(settings.brightness)) {
      return clampBrightnessValue(settings.brightness, cap);
    }
    return clampBrightnessValue(cap.min + (cap.max - cap.min) / 2, cap);
  }

  // 亮度校准（扫码成功钩子用）：根据当前预览帧平均亮度，按比例把相机 brightness 推近目标亮度。
  // 纯函数、不碰 DOM / track，可在 Node 下单测。设备不暴露 brightness 能力 / 帧均值不可用时 no-op。
  // meanLuma: 0-255 灰度均值；cap: capabilityProbeBrightness 的结果；currentValue: 当前 brightness 设定值；
  // opts: {
  //   target:   目标亮度占比(0-1，默认 0.5 中灰)
  //   gain:     阻尼系数(0-1，默认 0.5，越小越稳、越不易振荡)
  //   deadband: 死区占比(默认 0.12)，死区内不调整，避免与相机自动曝光互相拉扯
  //   minFrac/maxFrac: 场景亮度保护带(默认 0.2 / 0.8)。过暗/过亮的主体（黑/白衣物）本就该暗/亮，
  //            归一化到中灰反而会把主体洗灰、并与相机自动曝光打架 —— 因此直接跳过。
  // }
  function calibrateBrightness(meanLuma, cap, currentValue, opts) {
    if (!cap || !cap.supported) return currentValue; // 不支持亮度能力的设备直接 no-op
    var o = opts || {};
    var target = typeof o.target === 'number' ? o.target : 0.5;
    var gain = typeof o.gain === 'number' ? o.gain : 0.5;
    var deadband = typeof o.deadband === 'number' ? o.deadband : 0.12;
    var minFrac = typeof o.minFrac === 'number' ? o.minFrac : 0.2;
    var maxFrac = typeof o.maxFrac === 'number' ? o.maxFrac : 0.8;
    var luma = Number(meanLuma);
    if (!isFinite(luma)) return currentValue;                      // 帧均值不可信 -> 不动
    var lumaFrac = luma / 255;
    if (lumaFrac < minFrac || lumaFrac > maxFrac) return currentValue; // 场景本就很暗/很亮（黑/白衣物），不归一化
    var err = target - lumaFrac;                                  // 正=偏暗需提亮，负=偏亮需压暗
    if (Math.abs(err) <= deadband) return currentValue;           // 已在目标附近，不折腾
    var span = cap.max - cap.min;
    if (!(span > 0)) return currentValue;
    var curFrac = (Number(currentValue) - cap.min) / span;
    if (!isFinite(curFrac)) curFrac = 0.5;
    curFrac = Math.max(0, Math.min(1, curFrac));
    var step = err * gain;
    var newFrac = curFrac + step;
    newFrac = Math.max(0, Math.min(1, newFrac));
    var raw = cap.min + newFrac * span;
    return clampBrightnessValue(raw, cap);
  }

  // 网格降采样统计：整帧按 grid×grid 切格，每格算 { mean, sat, clip }
  // 为什么整帧统计而不是继续用中心 64×64：黑色衣物检测要回答的是
  // 「画面里暗主体占多大、有没有亮背景参照」，这是全局问题，中心采样回答不了
  function classifyError(e) {
    var name = (e && e.name) || 'Error';
    var message = (e && e.message) || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return { code: 'PERMISSION_DENIED', fatal: true, recoverable: false, message: '系统未授予摄像头权限，请在系统设置中允许本程序使用摄像头', err: { name: name, message: message } };
    }
    if (name === 'SecurityError') {
      return { code: 'SECURITY', fatal: true, recoverable: false, message: '当前环境不允许调用摄像头', err: { name: name, message: message } };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { code: 'NO_DEVICE', fatal: true, recoverable: false, message: '未检测到摄像头，请检查设备连接', err: { name: name, message: message } };
    }
    if (name === 'OverconstrainedError') {
      return { code: 'OVERCONSTRAINED', fatal: false, recoverable: true, message: '所选摄像头不支持当前参数，已尝试降级重试', err: { name: name, message: message } };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return { code: 'DEVICE_BUSY', fatal: false, recoverable: true, message: '摄像头被其他程序占用或未就绪', err: { name: name, message: message } };
    }
    return { code: 'UNKNOWN', fatal: false, recoverable: true, message: '无法打开摄像头：' + (message || name), err: { name: name, message: message } };
  }

  function shortDeviceId(id) {
    if (!id) return null;
    return String(id).slice(0, 8);
  }

  /* ---------- 分辨率：纯计算（可单测，不碰 DOM / navigator） ---------- */

  var RES_PREF_VERSION = 1;

  // 分辨率单边合法性上限：与 normalizeResolution 共用同一个常量。
  // 别在两处硬编码 —— 一旦失配，阶梯就会产出我们自己判非法的档位：
  // 那类档位会被 buildResolutionConstraints 静默丢掉（等于记忆失效），还白占一档探测预算。
  var MAX_RES_DIM = 7680;

  // 常见摄像头档位表（面积降序）。Chromium 的 getCapabilities() 只给 min/max 区间、
  // 不给离散档位，因此候选集 = 「标准档位表 ∩ 能力区间」+「双 max 组合」，
  // 而不是直接把 width.max 与 height.max 拼在一起 —— 后者经常拼出设备根本不支持的
  // 组合（例如 width.max=1920 只在 720 及以下高度可用），一 applyConstraints 就
  // OverconstrainedError，旧实现把它静默吞掉，于是「设置了更高分辨率但不生效」。
  var STANDARD_RATINGS = [
    [3840, 2160], [2560, 1440], [1920, 1080], [1600, 1200], [1600, 900],
    [1280, 1024], [1280, 960], [1280, 720], [1024, 768], [960, 540],
    [800, 600], [640, 480], [640, 360], [352, 288], [320, 240], [176, 144]
  ];

  function intOf(v) {
    var n = Number(v);
    return isFinite(n) ? Math.floor(n) : null;
  }

  /**
   * 取能力区间：max/min 缺一半时用另一半兜底，区间反了就换回来。
   * upper 为合法性上限（分辨率用 MAX_RES_DIM），超过即夹到上限，
   * 保证阶梯不会产出「我们自己也判非法」的档位。
   */
  function capRange(cap, key, upper) {
    var c = cap && cap[key];
    if (!c || typeof c !== 'object') return null;
    var max = typeof c.max === 'number' && isFinite(c.max) ? Math.floor(c.max) : null;
    var min = typeof c.min === 'number' && isFinite(c.min) ? Math.floor(c.min) : null;
    if (max == null && min == null) return null;
    // 退化能力（个别虚拟/驱动异常的摄像头会报 max:0）：整体判无效。
    // 不能靠「区间反了就交换」把它凑成 max=1 —— 那会向设备下发 width:{exact:1} 这种荒谬档位
    if (max != null && max < 1) return null;
    if (max == null) max = min;
    if (min == null) min = 1;
    if (max < min) {
      var t = min;
      min = max;
      max = t;
    }
    if (upper != null) {
      if (max > upper) max = upper;
      if (min > upper) min = upper;
    }
    return { min: min, max: max };
  }

  /**
   * 由 getCapabilities() 构造「分辨率候选阶梯」（纯函数）。
   * 排序：像素面积降序 → 帧率降序 → 宽度降序。
   * 帧率只对最高档展开多个备选：USB 摄像头常常是「分辨率够、带宽不够」，
   * 降帧率能保住分辨率，比直接掉到下一档分辨率更划算。
   *
   * @param {object} capabilities track.getCapabilities() 的返回值
   * @param {object} [options] { maxRungs, maxFps }
   * @returns {Array<{width:number,height:number,frameRate?:number}>}
   */
  function buildResolutionLadder(capabilities, options) {
    var opt = options || {};
    var maxRungs = opt.maxRungs == null ? DEFAULTS.resMaxRungs : Math.max(1, intOf(opt.maxRungs) || 1);
    var maxFps = opt.maxFps == null ? DEFAULTS.resMaxFps : Math.max(1, intOf(opt.maxFps) || 1);
    var w = capRange(capabilities, 'width', MAX_RES_DIM);
    var h = capRange(capabilities, 'height', MAX_RES_DIM);
    if (!w || !h || w.max < 1 || h.max < 1) return [];
    var wMin = Math.max(1, w.min);
    var hMin = Math.max(1, h.min);

    var pairs = [];
    function pushPair(pw, ph) {
      if (!(pw >= wMin && pw <= w.max && ph >= hMin && ph <= h.max)) return;
      for (var i = 0; i < pairs.length; i++) {
        if (pairs[i][0] === pw && pairs[i][1] === ph) return;
      }
      pairs.push([pw, ph]);
    }

    // ① 双 max 组合：绝大多数摄像头的最高档就是它，必须排在最前
    pushPair(w.max, h.max);
    // ② 最大宽 × 常用高（最多 3 档）：处理「最大宽度只与较低高度搭配」的摄像头
    var altH = [];
    for (var i = 0; i < STANDARD_RATINGS.length && altH.length < 3; i++) {
      var sh = STANDARD_RATINGS[i][1];
      if (sh <= h.max && altH.indexOf(sh) < 0) altH.push(sh);
    }
    for (var a = 0; a < altH.length; a++) pushPair(w.max, altH[a]);
    // ③ 标准档位表 ∩ 能力区间
    for (var j = 0; j < STANDARD_RATINGS.length; j++) {
      pushPair(STANDARD_RATINGS[j][0], STANDARD_RATINGS[j][1]);
    }
    // ④ 兜底：能力区间下界（下界小得离谱时不放，避免出现 1×1 这种不可能的档位）
    if (wMin >= 160 && hMin >= 120) pushPair(wMin, hMin);
    if (!pairs.length) return [];

    pairs.sort(function (p1, p2) {
      var d = p2[0] * p2[1] - p1[0] * p1[1];
      return d ? d : p2[0] - p1[0];
    });

    // 帧率备选：最高档展开 [max, 30, 15…]，其余档只取设备最高帧率
    var fps = capRange(capabilities, 'frameRate');
    var topFps = null;
    var fpsList = [null];
    if (fps) {
      topFps = Math.max(1, fps.max);
      fpsList = [topFps];
      var fpHint = [30, 20, 15, 10, 5];
      var fpMin = Math.max(1, Math.ceil(fps.min));
      for (var k = 0; k < fpHint.length && fpsList.length < maxFps; k++) {
        if (fpHint[k] >= topFps || fpHint[k] < fpMin) continue;
        fpsList.push(fpHint[k]);
      }
    }

    var out = [];
    for (var p = 0; p < pairs.length; p++) {
      var list = p === 0 ? fpsList : [topFps];
      for (var q = 0; q < list.length; q++) {
        var rung = { width: pairs[p][0], height: pairs[p][1] };
        if (list[q]) rung.frameRate = list[q];
        out.push(rung);
      }
    }
    return out.length > maxRungs ? out.slice(0, maxRungs) : out;
  }

  /**
   * 归一化一个分辨率值：接受 {width,height,frameRate} / {w,h,fps}，非法一律返回 null。
   * 用于校验 getSettings() 输出与持久化的记忆档位，脏数据不得污染状态机。
   */
  function normalizeResolution(value) {
    if (!value || typeof value !== 'object') return null;
    var w = intOf(value.width != null ? value.width : value.w);
    var h = intOf(value.height != null ? value.height : value.h);
    if (!w || !h || w < 1 || h < 1 || w > MAX_RES_DIM || h > MAX_RES_DIM) return null;
    var out = { width: w, height: h };
    var fps = intOf(value.frameRate != null ? value.frameRate : value.fps);
    if (fps && fps > 0 && fps <= 240) out.frameRate = fps;
    return out;
  }

  /**
   * 校验持久化的记忆档位：带版本号与时间戳，版本不认 / 字段非法一律当「没存过」，
   * 宁可走一次全量枚举，也不能拿脏存档把分辨率锁死在一个设备不支持的档位上。
   */
  function parseResolutionPref(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.v != null && Number(raw.v) !== RES_PREF_VERSION) return null;
    var r = normalizeResolution(raw);
    if (!r) return null;
    r.version = RES_PREF_VERSION;
    r.ts = intOf(raw.ts) || 0;
    if (typeof raw.dev === 'string' && raw.dev) r.dev = raw.dev;
    return r;
  }

  /**
   * 生成待持久化的存档（v=版本号，ts=时间戳，dev=这份档位来自哪台设备）。
   * dev 只用于「没指定设备」那份存档的防串档校验。
   */
  function makeResolutionPref(rung, ts, dev) {
    var r = normalizeResolution(rung);
    if (!r) return null;
    return {
      v: RES_PREF_VERSION,
      w: r.width,
      h: r.height,
      fps: r.frameRate || 0,
      ts: typeof ts === 'number' && isFinite(ts) ? Math.floor(ts) : 0,
      dev: typeof dev === 'string' ? dev : ''
    };
  }

  /**
   * 组装 gUM 的视频约束（纯函数）。分辨率用 exact 才是「锁定」；
   * frameRate 只用 ideal —— 带宽不够时降帧比整档失败更划算。
   * 没有档位可写时返回与旧实现完全一致的结构（video:true / deviceId exact），
   * 保证既有契约断言不被破坏。
   *
   * @param {string} deviceId 设备 id（空串 / 降级态下不写 deviceId）
   * @param {object} [rung] 记忆档位 {width,height,frameRate}
   * @returns {{video:(true|object),audio:boolean}}
   */
  function buildResolutionConstraints(deviceId, rung) {
    var video = null;
    if (deviceId) video = { deviceId: { exact: deviceId } };
    var r = normalizeResolution(rung);
    if (r) {
      video = video || {};
      video.width = { exact: r.width };
      video.height = { exact: r.height };
      if (r.frameRate) video.frameRate = { ideal: r.frameRate };
    }
    return { video: video === null ? true : video, audio: false };
  }

  // 默认日志：优先走 window.api.cameraLog（主进程落盘），不可用时降级到控制台，绝不抛错
  function defaultLog(level, event, fields) {
    try {
      var api = typeof window !== 'undefined' ? window.api : null;
      if (api && typeof api.cameraLog === 'function') {
        var p = api.cameraLog({ level: level, event: event, fields: fields || {} });
        if (p && typeof p.catch === 'function') p.catch(function () {});
        return;
      }
    } catch (e) {
      /* IPC 不可用时静默降级，绝不影响拍照主流程 */
    }
    try {
      console.log('[camera]', level, event, fields || {});
    } catch (e2) {
      /* 无控制台也不影响 */
    }
  }

  /* ---------- 控制器 ---------- */

  function createCameraController(options) {
    var opt = options || {};
    var cfg = Object.assign({}, DEFAULTS, opt.config || {});
    var md = opt.mediaDevices || (typeof navigator !== 'undefined' ? navigator.mediaDevices : null) || null;
    var now = opt.now || function () { return Date.now(); };
    var st = opt.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    var ct = opt.clearTimeout || function (id) { return clearTimeout(id); };
    var log = opt.log || defaultLog;
    var videoGetter = opt.videoGetter || function () { return null; };
    var frameSampler = opt.frameSampler || null;
    var blackFrameEnabled = opt.blackFrameEnabled || function () { return true; };
    // 系统级摄像头授权预检（R10）：由渲染层注入 window.api.cameraAccess，
    // 不支持时为 null，一律放行，绝不阻断正常取流
    var checkAccess = opt.checkAccess || null;
    var openPrivacy = opt.openPrivacy || null;
    // 分辨率记忆的注入点：controller 是纯逻辑模块，禁止直接碰 localStorage。
    // 未注入时（Node 单测 / 无痕模式）一律 no-op，退化为「每次全量枚举」
    var loadPref = typeof opt.loadResolutionPref === 'function' ? opt.loadResolutionPref : null;
    var savePref = typeof opt.saveResolutionPref === 'function' ? opt.saveResolutionPref : null;
    // 摄像头原生亮度（brightness）记忆的注入点：与分辨率记忆同一模式，
    // 控制器是纯逻辑模块，不碰 DOM、不读 localStorage。未注入时（Node 单测 / 无痕模式）
    // 一律 no-op，退化为「每次开流都用设备自身默认亮度」
    var loadBrightnessPref = typeof opt.loadBrightnessPref === 'function' ? opt.loadBrightnessPref : null;
    var saveBrightnessPref = typeof opt.saveBrightnessPref === 'function' ? opt.saveBrightnessPref : null;

    var alive = false;
    var state = STATES.UNINIT;
    var error = null; // { code, message, recoverable }
    var stream = null;
    var resolution = null; // 实际输出 { width, height[, frameRate] }
    var resolutionRequest = null; // 本次请求（并校验通过）的档位，与 resolution 对照用
    var resolutionSource = 'none'; // pref | already | ladder | none —— 当前分辨率是怎么来的
    var resPrefUsed = null; // 本次 gUM 约束里带上的记忆档位（命中失败时据此清空记忆）
    var resPrefMissed = false; // 本轮打开中记忆档位已被证明不可用，后续尝试不再带它
    var resDroppedTried = false; // 本轮已试过「保留设备、只去掉分辨率约束」，再失败才放开设备
    var seq = 0;
    var attempt = 0;
    var preferredId = '';
    var fallbackNoExact = false; // OverconstrainedError 后降级为 { video: true }
    var openPromise = null;
    var degradedTimer = null;
    // 闪断闸门状态：lastLiveAt = 上次成功出画的时刻；flapCount = 连续闪断计数
    var lastLiveAt = 0;
    var flapCount = 0;
    var timers = [];
    var waiters = [];
    var trackBinds = [];
    var deviceBound = false;
    // 摄像头原生亮度（brightness）状态：能力 / 当前生效值 / 来源（设备覆盖 | 全局默认 | 设备自身默认）
    var brightnessCap = { supported: false, min: 0, max: 0, step: 1 };
    var brightnessEffective = 0;
    var brightnessSource = 'native';

    var listeners = { state: [], error: [], devices: [] };

    function on(name, cb) {
      if (typeof cb !== 'function') return function () {};
      listeners[name].push(cb);
      return function () {
        var i = listeners[name].indexOf(cb);
        if (i >= 0) listeners[name].splice(i, 1);
      };
    }

    function emit(name, payload) {
      var arr = listeners[name].slice();
      for (var i = 0; i < arr.length; i++) {
        try {
          arr[i](payload);
        } catch (e) {
          /* 订阅者自身异常不得影响状态机推进 */
        }
      }
    }

    // 日志 res 字段恒为 { w, h }（或 null），与主进程 camera-log.js 的 resOf 对齐
    function resField() {
      return resolution && (resolution.width || resolution.height)
        ? { w: resolution.width || 0, h: resolution.height || 0 }
        : null;
    }

    // 任意档位对象 → 日志 res 字段（附加字段只收原始类型，不能把对象塞进日志）
    function resFieldOf(r) {
      return r && r.width && r.height ? { w: r.width, h: r.height } : null;
    }

    function setState(next, reason) {
      if (state === next) return;
      var prev = state;
      state = next;
      // 每次出画都记下时刻：闪断闸门靠「距上次出画多久」区分偶发闪断与高频闪断
      if (next === STATES.LIVE) lastLiveAt = now();
      emit('state', { state: state, prev: prev, reason: reason || null, resolution: resolution });
    }

    // 闪断闸门（拍板方案：成功即归零 + 时间窗闸门）：
    // 只有「距上次成功出画不足 flapWindowMs 就再次断开」才计一次连续闪断；
    // 稳定运行超过窗口后的断开视为偶发，计数归零重新计。
    // 注意：进入 LIVE 本身不清零，否则每次闪断都被自己的重连成功洗掉，闸门永远触发不了
    function noteFlap() {
      var within = lastLiveAt > 0 && (now() - lastLiveAt) < cfg.flapWindowMs;
      flapCount = within ? flapCount + 1 : 0;
      return flapCount;
    }

    function setError(next) {
      var same = (!error && !next) || (error && next && error.code === next.code && error.message === next.message);
      error = next || null;
      if (!same) emit('error', { error: error, state: state });
    }

    /* ---------- 定时器 ---------- */

    function waitMs(ms) {
      var w = { resolve: null, id: null, promise: null, cancelled: false };
      w.promise = new Promise(function (resolve) {
        w.resolve = resolve;
        w.id = st(function () {
          var i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          var t = timers.indexOf(w.id);
          if (t >= 0) timers.splice(t, 1);
          w.id = null;
          resolve(true);
        }, ms);
        timers.push(w.id);
        waiters.push(w);
      });
      // 取消：立即清除底层定时器并从 timers 摘掉，避免 Promise.race 落败一侧的
      // 计时器成为悬挂定时（实测会导致空闲期残留 2 个 pending 定时器）。
      w.cancel = function () {
        if (w.cancelled) return;
        w.cancelled = true;
        if (w.id != null) {
          try { ct(w.id); } catch (e) {}
          var t = timers.indexOf(w.id);
          if (t >= 0) timers.splice(t, 1);
          w.id = null;
        }
        try { w.resolve(false); } catch (e) {}
      };
      return w;
    }

    function clearTimers() {
      // 先放行等待中的 waiter，避免 unmount 后 async 流程永久挂起（泄漏闭包）
      var ws = waiters.slice();
      waiters.length = 0;
      for (var i = 0; i < ws.length; i++) {
        try { ws[i].resolve(false); } catch (e) {}
      }
      var ts = timers.slice();
      timers.length = 0;
      for (var j = 0; j < ts.length; j++) {
        try { ct(ts[j]); } catch (e2) {}
      }
      clearDegradedWatch();
    }

    function clearDegradedWatch() {
      if (degradedTimer != null) {
        try { ct(degradedTimer); } catch (e) {}
        var i = timers.indexOf(degradedTimer);
        if (i >= 0) timers.splice(i, 1);
        degradedTimer = null;
      }
    }

    /* ---------- 流的停止与回收 ---------- */

    function trackList(s) {
      if (!s) return [];
      return (typeof s.getTracks === 'function' ? s.getTracks() : []) || [];
    }

    function unbindTracks(s) {
      for (var i = trackBinds.length - 1; i >= 0; i--) {
        var b = trackBinds[i];
        if (b.s !== s) continue;
        try {
          if (b.type === 'prop') {
            b.t.onended = null;
            b.t.onmute = null;
            b.t.onunmute = null;
          } else if (b.t && typeof b.t.removeEventListener === 'function') {
            b.t.removeEventListener(b.type, b.fn);
          }
        } catch (e) {}
        trackBinds.splice(i, 1);
      }
    }

    // 只停轨道不做日志（供上层自行决定事件名）
    function stopTracks(s) {
      var tracks = trackList(s);
      unbindTracks(s);
      for (var i = 0; i < tracks.length; i++) {
        try { tracks[i].stop(); } catch (e) {}
      }
      return tracks.length;
    }

    // 停止一条「不该继续存在」的流（漏 guard 用），默认打 CAM_LEAK_GUARD
    function stopStream(s, reason, event) {
      var tracks = stopTracks(s);
      if (tracks.length || event) {
        log(event && event !== 'CAM_LEAK_GUARD' ? 'error' : 'warn', event || 'CAM_LEAK_GUARD', {
          seq: seq,
          reason: reason || null,
          tracks: tracks.length
        });
      }
      return tracks.length;
    }

    // I1：唯一的「停止当前活跃流」入口
    function releaseActive(reason) {
      var s = stream;
      stream = null;
      openPromise = null;
      clearDegradedWatch();
      var el = safeVideo();
      if (el) {
        try {
          if (!s || el.srcObject === s || el.srcObject == null) el.srcObject = null;
        } catch (e) {}
      }
      if (!s) return 0;
      unbindTracks(s);
      var tracks = trackList(s);
      for (var i = 0; i < tracks.length; i++) {
        try { tracks[i].stop(); } catch (e2) {}
      }
      return tracks.length;
    }

    function safeVideo() {
      try { return videoGetter(); } catch (e) { return null; }
    }

    function activeTrack() {
      if (!stream || typeof stream.getVideoTracks !== 'function') return null;
      var t = stream.getVideoTracks();
      return t && t.length ? t[0] : null;
    }

    /* ---------- 设备监听 ---------- */

    function handleDeviceChange() {
      if (!alive) return;
      log('info', 'CAM_DEVICE_CHANGE', { seq: seq, state: state, device: shortDeviceId(preferredId) });
      emit('devices', { state: state });
      // 因「无设备/参数不匹配/占用」而停在 ERROR 时，插拔设备是唯一的自动恢复入口
      if (state === STATES.ERROR && error && (error.code === 'NO_DEVICE' || error.code === 'OVERCONSTRAINED' || error.code === 'DEVICE_BUSY' || error.code === 'RETRY_EXHAUSTED' || error.code === 'OPEN_TIMEOUT')) {
        attempt = 0;
        fallbackNoExact = false;
        open(preferredId);
      }
    }

    function bindDeviceChange() {
      if (!md || typeof md.addEventListener !== 'function' || deviceBound) return;
      try {
        md.addEventListener('devicechange', handleDeviceChange);
        deviceBound = true;
      } catch (e) {}
    }

    function unbindDeviceChange() {
      if (!md || typeof md.removeEventListener !== 'function' || !deviceBound) return;
      try { md.removeEventListener('devicechange', handleDeviceChange); } catch (e) {}
      deviceBound = false;
    }

    /* ---------- track 生命周期（RC-2） ---------- */

    function bindTracks(s, mySeq) {
      var tracks = trackList(s);
      for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        var onEnded = function () { handleTrackEnded(mySeq); };
        var onMute = function () { handleTrackMuted(mySeq); };
        var onUnmute = function () { handleTrackUnmuted(mySeq); };
        if (t && typeof t.addEventListener === 'function') {
          t.addEventListener('ended', onEnded);
          t.addEventListener('mute', onMute);
          t.addEventListener('unmute', onUnmute);
          trackBinds.push({ s: s, t: t, type: 'ended', fn: onEnded });
          trackBinds.push({ s: s, t: t, type: 'mute', fn: onMute });
          trackBinds.push({ s: s, t: t, type: 'unmute', fn: onUnmute });
        } else if (t) {
          t.onended = onEnded;
          t.onmute = onMute;
          t.onunmute = onUnmute;
          trackBinds.push({ s: s, t: t, type: 'prop', fn: null });
        }
      }
    }

    function handleTrackEnded(mySeq) {
      if (mySeq !== seq || !alive) return;
      log('warn', 'CAM_TRACK_ENDED', { seq: seq, device: shortDeviceId(preferredId), attempt: attempt, flap: flapCount });
      releaseActive('ended');
      clearTimers();
      setState(STATES.STARTING, 'ended');
      reconnect('ended');
    }

    function handleTrackMuted(mySeq) {
      if (mySeq !== seq || !alive) return;
      log('warn', 'CAM_TRACK_MUTED', { seq: seq, device: shortDeviceId(preferredId) });
      if (state === STATES.LIVE || state === STATES.STARTING) setState(STATES.DEGRADED, 'muted');
      startDegradedWatch(mySeq);
    }

    function handleTrackUnmuted(mySeq) {
      if (mySeq !== seq || !alive) return;
      var el = safeVideo();
      if (frameReady(el)) {
        clearDegradedWatch();
        setState(STATES.LIVE, 'unmuted');
        log('info', 'CAM_LIVE', { seq: seq, device: shortDeviceId(preferredId), res: resField(), reason: 'unmuted', flap: flapCount });
      } else {
        startDegradedWatch(mySeq);
      }
    }

    function startDegradedWatch(mySeq) {
      clearDegradedWatch();
      degradedTimer = st(function () {
        var firedId = degradedTimer;
        degradedTimer = null;
        // 回调触发时把自身 id 从 timers 数组摘掉，避免数组随闪断次数单调增长（D2 泄漏）
        if (firedId != null) {
          var ti = timers.indexOf(firedId);
          if (ti >= 0) timers.splice(ti, 1);
        }
        if (mySeq !== seq || !alive) return;
        if (state !== STATES.DEGRADED) return;
        log('warn', 'CAM_DEGRADED', { seq: seq, reason: 'watch-timeout', attempt: attempt });
        releaseActive('degraded-timeout');
        setState(STATES.STARTING, 'degraded-timeout');
        reconnect('muted');
      }, cfg.degradedWatchMs);
      timers.push(degradedTimer);
    }

    function frameReady(el) {
      if (!el) return false;
      return el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0;
    }

    /* ---------- 打开流程 ---------- */

    /* ---------- 分辨率：候选阶梯 → 逐档锁定 → 持久化 ----------
     * 为什么必须这么绕：Chromium 必须在 track 已 live（gUM 成功）之后才能读到
     * getCapabilities()，开流前无法真正枚举格式。旧实现是「开流后用 ideal 提一次」：
     *   ① ideal 只是倾向，Chromium 可以自行降档 → 设了不生效；
     *   ② width.max × height.max 常被分别取到，拼出的组合设备并不支持 →
     *      OverconstrainedError 被 catch 静默吞掉 → 静默失败；
     *   ③ 不校验实际输出，掉到低分辨率无人知晓；
     *   ④ 不持久化，重启 / 换设备只能重新走「默认档 → 事后提档」→ 回落。
     * 三段式修复：
     *   ① 开流前：命中该设备的记忆档位 → 直接以 exact 写进 gUM 约束，一次到位；
     *   ② 开流后、attach 之前：按 buildResolutionLadder() 的阶梯逐档 applyConstraints
     *      ({exact}) 并用 getSettings() 校验实际输出，成功即锁定并持久化；
     *   ③ 全档失败：保留当前流正常出画，只写日志（绝不置 ERROR，绝不影响拍照）。
     */

    // 读取 track 报告的真实输出；getSettings 抛异常时返回 null，绝不影响出画
    function readRawSettings(track) {
      if (!track || typeof track.getSettings !== 'function') return null;
      try { return track.getSettings() || null; } catch (e) { return null; }
    }

    function readSettings(track) {
      return normalizeResolution(readRawSettings(track));
    }

    function sameRung(a, b) {
      if (!a || !b) return false;
      return a.width === b.width && a.height === b.height;
    }

    function toResolution(r) {
      var n = normalizeResolution(r);
      if (!n) return null;
      return { width: n.width, height: n.height };
    }

    // 存档键：指定了设备就严格按设备 id 存（切换摄像头绝不串档）；
    // 没指定设备（开系统默认摄像头，典型场景是刚启动、还没枚举出 deviceId）用默认键 ''。
    // 默认键的存档里记了它来自哪台设备（dev），一旦实际出流的设备对不上就立即作废，
    // 因此「换过默认摄像头 / 换过 USB 口」也不会沿用旧档位。
    function prefKeyOf(deviceId) {
      return deviceId ? deviceId : '';
    }

    function buildConstraints(deviceId) {
      resPrefUsed = null;
      var rung = null;
      // deviceId 为空 = 开系统默认摄像头（刚启动还没枚举出 deviceId 的典型场景）：
      // 这时用默认键 '' 的存档，让重启后也能一次到位；指定设备时严格按设备 id 取，绝不串档
      if (!fallbackNoExact && !resPrefMissed && loadPref) {
        try {
          rung = parseResolutionPref(loadPref(deviceId));
        } catch (e) {
          rung = null; // 存档损坏 / localStorage 不可用 → 当作没有记忆
        }
        log('info', 'CAM_RES_PREF', {
          seq: seq,
          device: shortDeviceId(deviceId),
          res: resFieldOf(rung),
          reason: rung ? 'hit' : 'miss'
        });
        if (rung) resPrefUsed = rung;
      }
      // 降级态（Overconstrained 后）不带 deviceId，也不带分辨率约束
      return buildResolutionConstraints(deviceId && !fallbackNoExact ? deviceId : '', rung);
    }

    /**
     * 逐档探测并锁定最高可用分辨率。
     * @returns {object|null} 实际输出 { width, height }（永远反映真实输出，不撒谎）
     */
    async function applyMaxResolution(track, deviceId, mySeq) {
      resolution = null;
      resolutionRequest = null;
      resolutionSource = 'none';
      var cur = readSettings(track);
      var raw = readRawSettings(track);
      var actualDev = raw && raw.deviceId ? raw.deviceId : '';
      // 防串档：默认键的存档记着它来自哪台设备，实际出流的设备对不上就作废并重新枚举
      // （换过摄像头 / 换过 USB 口时设备 id 会变，沿用旧档位会被 Overconstrained 打回）
      if (resPrefUsed && !deviceId && resPrefUsed.dev && actualDev && resPrefUsed.dev !== actualDev) {
        log('warn', 'CAM_RES_PREF', {
          seq: mySeq,
          device: shortDeviceId(actualDev),
          res: resFieldOf(resPrefUsed),
          reason: 'device-changed'
        });
        clearResolutionPref('', mySeq, 'device-changed');
      }
      var cap = null;
      try {
        cap = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : null;
      } catch (e) {
        cap = null;
      }
      var ladder = buildResolutionLadder(cap, { maxRungs: cfg.resMaxRungs, maxFps: cfg.resMaxFps });
      var top = ladder.length ? ladder[0] : null;
      log('info', 'CAM_RES_ENUM', {
        seq: mySeq,
        device: shortDeviceId(deviceId),
        res: resFieldOf(top),
        rungs: ladder.length,
        capW: cap && cap.width ? cap.width.max : null,
        capH: cap && cap.height ? cap.height.max : null,
        capFps: cap && cap.frameRate ? cap.frameRate.max : null
      });

      var chosen = null;
      var budgetHit = false;
      var deadline = now() + cfg.resBudgetMs; // 总预算：不让逐档探测把出画拖成十几秒
      for (var i = 0; i < ladder.length; i++) {
        if (!alive || mySeq !== seq) return toResolution(cur);
        // 总预算闸门只放在这一个地方（循环头部）：每轮复查一次。
        // 只在某个分支里查会让闸门形同虚设 —— 恒挂设备（部分 UVC 摄像头的真实行为）会
        // 一路 applyConstraints 超时，resMaxRungs(16) × applyConstraintMs(1000) ≈ 16s 才出画，
        // 那正是本次要消灭的现场症状。
        // 取舍说明：预算生效后最坏只探测 2~3 档是可接受的 —— 正常失败（Overconstrained）
        // 是秒回的、不吃满 applyConstraintMs，只有真悬挂才吃满，而真悬挂的设备本来也锁不上更高档。
        // 因此不要为了「多试几档」去调小 applyConstraintMs（1000ms 是 UVC 永不 settle 的生产安全兜底）。
        if (budgetHit || now() >= deadline) { budgetHit = true; break; }
        var rung = ladder[i];
        // 当前输出已经是这一档 → 不必调 applyConstraints。很多摄像头默认就开在最高档，
        // 而部分 UVC 设备一调 applyConstraints 就卡住，少调一次就少一次风险
        if (sameRung(cur, rung)) {
          chosen = rung;
          resolutionSource = resPrefUsed && sameRung(resPrefUsed, rung) ? 'pref' : 'already';
          break;
        }
        var applied = await tryApplyRung(track, rung, deviceId, mySeq);
        if (applied === 'stale') return toResolution(cur);
        if (!applied) continue;
        var got = readSettings(track);
        if (sameRung(got, rung)) {
          chosen = rung;
          // 「记忆命中但要 applyConstraints 复现」（重启后摄像头开在默认档的最常见路径）
          // 也算命中，不能标成 ladder —— 现场要靠这个字段判断记忆机制有没有起作用
          resolutionSource = resPrefUsed && sameRung(resPrefUsed, rung) ? 'pref' : 'ladder';
          cur = got;
          break;
        }
        // 设备「接受」了约束却没给到对应输出 —— 旧实现完全看不见这种情况
        log('warn', 'CAM_RES_FALLBACK', {
          seq: mySeq,
          device: shortDeviceId(deviceId),
          res: resFieldOf(rung),
          reason: 'verify-mismatch',
          gotW: got ? got.width : null,
          gotH: got ? got.height : null
        });
        cur = got;
      }

      resolution = toResolution(cur);
      if (chosen) {
        var req = toResolution(chosen);
        if (chosen.frameRate) req.frameRate = chosen.frameRate;
        resolutionRequest = req;
        log('info', 'CAM_RES_APPLY', {
          seq: mySeq,
          device: shortDeviceId(deviceId),
          res: resField(),
          reason: resolutionSource
        });
        persistResolution(deviceId, chosen, mySeq);
      } else if (ladder.length) {
        // 全档失败 / 预算耗尽：都保留当前流正常出画，只留证据（不置 ERROR、不影响拍照）。
        // reason 区分两者：'ladder-exhausted' = 阶梯里每一档都被设备拒绝了；
        //                 'budget-exhausted' = 还有档没试但总预算用完（通常意味着设备在悬挂）
        log('warn', 'CAM_RES_FALLBACK', {
          seq: mySeq,
          device: shortDeviceId(deviceId),
          res: resField(),
          reason: budgetHit ? 'budget-exhausted' : 'ladder-exhausted',
          budgetMs: cfg.resBudgetMs,
          rungs: ladder.length
        });
        if (resPrefUsed) clearResolutionPref(deviceId, mySeq, 'pref-unusable');
      }
      return resolution;
    }

    // 单档尝试：exact 锁定 + 超时兜底 + 显式失败原因。
    // 返回 'stale'（会话已作废）/ true（已应用）/ false（被拒或超时）
    // 把约束下发到 track，并用 cfg.applyConstraintMs 做超时竞速兜底：
    // 部分 UVC 摄像头 applyConstraints 永不 settle，必须 race 超时否则整条开流链路卡死。
    // 返回 { result: 'ok' | 'stale' | 'fail', timedOut, err }，调用方各自决定日志与回落。
    async function raceApplyConstraints(track, cst, mySeq) {
      var acw = waitMs(cfg.applyConstraintMs);
      var timedOut = false;
      var err = null;
      try {
        await Promise.race([
          track.applyConstraints(cst).then(function () { return 'ok'; }, function (e) { err = e; return 'err'; }),
          acw.promise.then(function (v) { if (v !== false) timedOut = true; return 'timeout'; })
        ]);
      } catch (e2) { err = err || e2; }
      // 无论胜负都回收定时器：落败一侧的计时器若留下就是悬挂定时（QA 探测项 A/D1）
      acw.cancel();
      if (!alive || mySeq !== seq) return { result: 'stale', timedOut: timedOut, err: err };
      if (timedOut || err) return { result: 'fail', timedOut: timedOut, err: err };
      return { result: 'ok', timedOut: timedOut, err: err };
    }

    async function tryApplyRung(track, rung, deviceId, mySeq) {
      if (!track || typeof track.applyConstraints !== 'function') return false;
      var cst = { width: { exact: rung.width }, height: { exact: rung.height } };
      // frameRate 只用 ideal：带宽不够时降帧比整档失败更划算
      if (rung.frameRate) cst.frameRate = { ideal: rung.frameRate };
      var r = await raceApplyConstraints(track, cst, mySeq);
      if (r.result === 'stale') return 'stale';
      if (r.result === 'fail') {
        log('warn', 'CAM_RES_FALLBACK', {
          seq: mySeq,
          device: shortDeviceId(deviceId),
          res: resFieldOf(rung),
          reason: r.timedOut ? 'apply-timeout' : ((r.err && r.err.name) === 'OverconstrainedError' ? 'overconstrained' : 'apply-error'),
          err: r.err ? { name: (r.err && r.err.name) || 'Error', message: (r.err && r.err.message) || '' } : null
        });
        return false;
      }
      return true;
    }

    // 锁定成功 → 持久化「设备 → 档位」，下次开流前直接写进 gUM 约束（重启 / 换设备不再回落）
    function persistResolution(deviceId, rung, mySeq) {
      if (!savePref) return;
      var keys = [prefKeyOf(deviceId)];
      // 开的是默认设备时额外按「实际出流的设备 id」存一份：
      // 下次明确指定这台设备（下拉里选它）时也能直接命中，不必再枚举一遍
      var raw = readRawSettings(activeTrack());
      var devId = raw && raw.deviceId ? raw.deviceId : '';
      if (!deviceId && devId) keys.push(devId);
      var payload = makeResolutionPref(rung, now(), devId);
      for (var i = 0; i < keys.length; i++) {
        try {
          savePref(keys[i], payload);
          log('info', 'CAM_RES_PERSIST', {
            seq: mySeq,
            device: shortDeviceId(keys[i]),
            res: resFieldOf(rung),
            reason: 'saved'
          });
        } catch (e) {
          /* 持久化失败不得影响拍照，仅此而已 */
        }
      }
    }

    // 记忆档位被设备拒绝 / 无法复现 → 立刻清空，避免每次开流都先撞一次失败
    function clearResolutionPref(deviceId, mySeq, reason) {
      var key = prefKeyOf(deviceId);
      resPrefUsed = null;
      resPrefMissed = true;
      if (!savePref) return;
      try {
        savePref(key, null);
        log('warn', 'CAM_RES_PERSIST', {
          seq: mySeq,
          device: shortDeviceId(key),
          reason: reason || 'cleared'
        });
      } catch (e) {
        /* 同上：清理失败不影响主流程 */
      }
    }

    // 出画后交叉校验：track.getSettings() 与 video.videoWidth/Height 必须一致。
    // 不一致 = 驱动没真正切档，这是现场「设了更高分辨率但不生效」唯一可观测的证据。
    // 以画面真实尺寸为准 —— 拍照出图用的是 video 尺寸，状态显示不能撒谎。
    function verifyOutputResolution(el, deviceId, mySeq) {
      if (!el) return;
      var vw = intOf(el.videoWidth) || 0;
      var vh = intOf(el.videoHeight) || 0;
      if (!vw || !vh) return; // 尚未出画：拿不到尺寸就不下结论
      if (resolution && resolution.width === vw && resolution.height === vh) {
        log('info', 'CAM_RES_VERIFY', {
          seq: mySeq,
          device: shortDeviceId(deviceId),
          res: resField(),
          reason: 'ok'
        });
        return;
      }
      log('warn', 'CAM_RES_VERIFY', {
        seq: mySeq,
        device: shortDeviceId(deviceId),
        res: resField(),
        reason: 'video-mismatch',
        gotW: vw,
        gotH: vh
      });
      resolution = { width: vw, height: vh };
    }

    async function waitForFrame(el, mySeq) {
      var deadline = now() + cfg.frameWaitMs;
      while (true) {
        if (!alive || mySeq !== seq) return 'stale';
        if (frameReady(el)) return 'ok';
        if (now() >= deadline) return 'timeout';
        await waitMs(cfg.framePollMs).promise;
      }
    }

    // I6：attach 单一入口，失败即回收流并置 ERROR，绝不静默跳过
    async function attachStream(el, s, mySeq) {
      if (mySeq == null) mySeq = seq;
      if (!el) {
        abandon(s, 'ATTACH_FAIL', '取景区未就绪，无法挂载画面', 'CAM_ATTACH_FAIL', 'no-video-el', mySeq);
        return false;
      }
      try {
        el.srcObject = s;
      } catch (e) {
        abandon(s, 'ATTACH_FAIL', '取景区挂载失败：' + (e.message || e.name), 'CAM_ATTACH_FAIL', 'srcObject', mySeq);
        return false;
      }
      try {
        if (typeof el.play === 'function') {
          // P1-1：play() 永不 settle 时必须超时兜底，否则永久 STARTING 且无错误提示
          var atw = waitMs(cfg.attachTimeoutMs);
          await Promise.race([
            el.play(),
            atw.promise.then(function () { return Promise.reject(new Error('attach-timeout')); })
          ]);
          atw.cancel();
        }
      } catch (e2) {
        try { el.srcObject = null; } catch (e3) {}
        var isTimeout = e2 && e2.message === 'attach-timeout';
        abandon(s, isTimeout ? 'PLAY_TIMEOUT' : 'PLAY_FAIL', isTimeout ? '画面播放超时，摄像头可能未就绪或被占用' : '画面播放失败，摄像头可能已被其他程序占用', isTimeout ? 'CAM_PLAY_TIMEOUT' : 'CAM_PLAY_FAIL', isTimeout ? 'play-timeout' : 'play', mySeq);
        return false;
      }
      var r = await waitForFrame(el, mySeq);
      if (r !== 'ok') {
        try { el.srcObject = null; } catch (e4) {}
        abandon(s, 'NO_FRAME', r === 'stale' ? '画面已失效，正在重新打开摄像头' : '摄像头未输出画面，请检查设备连接', 'CAM_ATTACH_FAIL', r, mySeq);
        return false;
      }
      return true;
    }

    // 回收一条流并置 ERROR；若本次调用已被更新的取流取代（或组件已卸载），
    // 只回收流、不再覆盖状态，避免把刚发起的重连打回 ERROR
    function abandon(s, code, message, event, reason, mySeq) {
      if (stream === s) stream = null;
      var tracks = stopTracks(s);
      var stale = (mySeq != null && mySeq !== seq) || !alive;
      if (stale) {
        log('warn', event, { seq: seq, attempt: attempt, reason: reason, code: code, tracks: tracks, stale: true });
        return;
      }
      setState(STATES.ERROR, code);
      setError({ code: code, message: message, recoverable: true });
      log('error', event, { seq: seq, attempt: attempt, reason: reason, code: code, tracks: tracks });
    }

    function failOpen(res, mySeq) {
      setState(STATES.ERROR, res.code);
      setError({ code: res.code, message: res.message, recoverable: !!res.recoverable });
      log('error', 'CAM_GUM_FAIL', { seq: mySeq, attempt: attempt, code: res.code, err: res.err, fatal: true });
    }

    async function attemptOnce(mySeq, deviceId, att) {
      if (!md || typeof md.getUserMedia !== 'function') {
        return { code: 'UNSUPPORTED', fatal: true, recoverable: false, message: '当前环境不支持摄像头调用', err: { name: 'UnsupportedError', message: 'getUserMedia unavailable' } };
      }
      var constraints = buildConstraints(deviceId);
      var gum;
      try {
        gum = md.getUserMedia(constraints);
      } catch (e) {
        return classifyError(e);
      }
      // 泄漏兜底：本次调用被作废（卸载/休眠/换设备/超时）后到达的流，一律立即 stop
      var timedOut = false;
      gum.then(function (s) {
        if (timedOut || !alive || mySeq !== seq) stopStream(s, timedOut ? 'open-timeout' : 'stale', 'CAM_LEAK_GUARD');
      }, function () {});

      var guarded = gum.then(
        function (s) { return { ok: true, stream: s }; },
        function (e) { return { ok: false, err: e }; }
      );

      var timerId = null;
      var timeoutP = new Promise(function (resolve) {
        timerId = st(function () { resolve({ timeout: true }); }, cfg.openTimeoutMs);
        timers.push(timerId);
      });

      var raced = await Promise.race([guarded, timeoutP]);
      if (timerId != null) {
        try { ct(timerId); } catch (e) {}
        var ti = timers.indexOf(timerId);
        if (ti >= 0) timers.splice(ti, 1);
      }

      if (raced && raced.timeout) {
        timedOut = true;
        var to = { code: 'OPEN_TIMEOUT', fatal: false, recoverable: true, message: '摄像头打开超时，请检查是否被其他程序占用', err: { name: 'TimeoutError', message: 'getUserMedia timeout ' + cfg.openTimeoutMs + 'ms' } };
        log('error', 'CAM_GUM_FAIL', { seq: mySeq, attempt: att, code: to.code, err: to.err, reason: 'timeout' });
        return to;
      }

      if (!raced.ok) {
        var res = classifyError(raced.err);
        // 记忆档位被这台设备拒绝：立刻清空它，否则每次开流都要先撞一次 OverconstrainedError。
        // 非 Overconstrained 的可恢复错误（占用 / 未就绪）同样停用记忆档位：分辨率约束会
        // 让部分摄像头直接开不出流，宁可本轮退回「开流后再逐档提」，也不能打不开摄像头。
        if (resPrefUsed && !res.fatal && res.code !== 'NO_TRACK') {
          clearResolutionPref(deviceId, mySeq, res.code === 'OVERCONSTRAINED' ? 'overconstrained' : 'pref-blocked');
        }
        log('error', 'CAM_GUM_FAIL', { seq: mySeq, attempt: att, code: res.code, err: res.err, reason: 'gum' });
        return res;
      }

      var s = raced.stream;
      // RC-1a / RC-1b：gUM resolve 后第一件事就是校验「组件还活着」且「本次调用仍有效」
      if (!alive || mySeq !== seq) {
        stopStream(s, 'stale', 'CAM_LEAK_GUARD');
        return { cancelled: true };
      }
      if (!s || typeof s.getTracks !== 'function' || !trackList(s).length) {
        stopStream(s, 'no-track', 'CAM_GUM_FAIL');
        return { code: 'NO_TRACK', fatal: false, recoverable: true, message: '摄像头未返回视频轨道', err: { name: 'NoTrackError', message: 'no track' } };
      }

      stream = s;
      bindTracks(s, mySeq);
      log('info', 'CAM_GUM_OK', { seq: mySeq, device: shortDeviceId(deviceId), attempt: att, tracks: trackList(s).length });
      var track = activeTrack();
      // 提分辨率必须在 attachStream() 之前：video.play() 之后再由驱动改分辨率会被底层覆盖
      await applyMaxResolution(track, deviceId, mySeq);

      var el = safeVideo();
      var attached = await attachStream(el, s, mySeq);
      if (!attached) return { handled: true };

      if (!alive || mySeq !== seq) {
        releaseActive('late');
        return { cancelled: true };
      }
      // 出画后用 video 真实尺寸复核一遍，不一致即留证据并以画面尺寸为准
      verifyOutputResolution(el, deviceId, mySeq);
      setState(STATES.LIVE, 'attached');
      log('info', 'CAM_LIVE', { seq: mySeq, device: shortDeviceId(deviceId), res: resField(), attempt: att, flap: flapCount });
      return true;
    }

    // 系统授权预检放在 STARTING 会话内部执行（而不是在 open() 前 await）：
    // 预检期间状态已是 STARTING，卸载 / 休眠 / 再开都能按令牌正常裁决，
    // 不会出现「预检返回后无视用户已休眠又把摄像头打开」这类倒灌
    async function attemptLoop(mySeq, deviceId) {
      try {
        if (attempt === 0) {
          var gate = await checkPermissionGate();
          if (!alive || mySeq !== seq) return false; // 预检期间已被卸载 / 取代 / 休眠
          if (gate) {
            setState(STATES.ERROR, gate.code);
            setError(gate);
            log('error', 'CAM_PERMISSION_CHECK', { seq: mySeq, reason: 'blocked', code: gate.code, fatal: true });
            return false;
          }
        }
      while (true) {
        if (!alive || mySeq !== seq) return false;
        attempt += 1;
        var r = await attemptOnce(mySeq, deviceId, attempt);
        if (r === true) {
          attempt = 0;
          fallbackNoExact = false;
          return true;
        }
        if (!r || r.cancelled || r.handled) return false;
        if (!alive || mySeq !== seq) return false;
        if (r.code === 'OVERCONSTRAINED' && !fallbackNoExact) {
          // 若这次失败是「记忆档位」带来的（已清空并停用记忆），只去掉分辨率约束、
          // 保留 deviceId 约束 —— 否则会连设备一起放开，打开的就不是用户选的那台摄像头了。
          // 再去一次仍然 Overconstrained，才回退到 { video: true }
          if (resPrefMissed && !resDroppedTried) {
            resDroppedTried = true;
            log('warn', 'CAM_RETRY', { seq: mySeq, attempt: attempt, reason: 'overconstrained-drop-res', delayMs: 0 });
          } else {
            fallbackNoExact = true;
            log('warn', 'CAM_RETRY', { seq: mySeq, attempt: attempt, reason: 'overconstrained-fallback', delayMs: 0 });
          }
          continue;
        }
        if (r.fatal || attempt >= cfg.maxAttempts) {
          failOpen(r, mySeq);
          return false;
        }
        var delay = cfg.backoffMs[Math.min(attempt - 1, cfg.backoffMs.length - 1)];
        log('warn', 'CAM_RETRY', { seq: mySeq, attempt: attempt, reason: r.code, delayMs: delay });
        await waitMs(delay).promise;
        if (!alive || mySeq !== seq) return false;
      }
      } catch (e) {
        // P3-4：意外异常不得变成 unhandled rejection 并卡在 STARTING
        if (alive && mySeq === seq) {
          setState(STATES.ERROR, 'UNKNOWN');
          setError({ code: 'UNKNOWN', message: '打开摄像头时发生意外错误：' + ((e && e.message) || e), recoverable: true });
        }
        log('error', 'CAM_GUM_FAIL', { seq: mySeq, attempt: attempt, code: 'UNKNOWN', err: { name: (e && e.name) || 'Error', message: (e && e.message) || String(e) }, reason: 'unexpected' });
        return false;
      }
    }

    function runOpen(deviceId) {
      seq += 1;
      var mySeq = seq;
      // 新会话开始前，先回收任何残留的活跃流（保证 I1）
      releaseActive('supersede');
      clearTimers();
      setError(null);
      setState(STATES.STARTING, 'open');
      log('info', 'CAM_START_BEGIN', { seq: mySeq, device: shortDeviceId(deviceId), attempt: attempt + 1 });
      var p = attemptLoop(mySeq, deviceId).then(function (ok) {
        if (openPromise === p) openPromise = null;
        return ok;
      });
      openPromise = p;
      return p;
    }

    // ---------- R10：系统级授权预检 ----------
    // 仅 denied / restricted 直接判 ERROR 并给出「去系统设置开启」引导；
    // granted / not-determined / unknown / 接口失败 / ok:false 一律放行正常取流
    var ACCESS_BLOCK = { denied: 1, restricted: 1 };

    function statusOf(res) {
      if (typeof res === 'string') return res;
      if (!res || typeof res !== 'object') return null;
      if (res.data && res.data.status) return res.data.status;
      if (res.status) return res.status;
      return null;
    }

    async function checkPermissionGate() {
      if (!checkAccess) return null;
      var res = null;
      try {
        // P2-1：预检 IPC 挂起时超时放行，不得让界面永久停在「准备中」
        var agw = waitMs(cfg.accessGateMs);
        res = await Promise.race([checkAccess(), agw.promise]);
        agw.cancel();
      } catch (e) {
        return null; // 接口异常不得阻断取流
      }
      if (res === false) return null; // 超时放行（waitMs 返回 false 表示被 clearTimers 打断）
      var status = statusOf(res);
      log('info', 'CAM_PERMISSION_CHECK', { seq: seq, reason: status || 'unknown' });
      if (!status) return null;
      if (!ACCESS_BLOCK[String(status).toLowerCase()]) return null;
      return {
        code: 'PERMISSION_DENIED',
        message: '系统未授予摄像头权限，请到系统设置中开启后重试',
        recoverable: true,
        privacy: true // 渲染层据此显示「去系统设置开启摄像头」按钮
      };
    }

    // 打开系统摄像头隐私设置；平台不支持 / 接口缺失时返回 false，由渲染层降级为文案引导
    function openPrivacySettings() {
      var fn = openPrivacy;
      if (!fn && typeof window !== 'undefined' && window.api && typeof window.api.openCameraPrivacy === 'function') {
        fn = function () { return window.api.openCameraPrivacy(); };
      }
      if (!fn) return Promise.resolve(false);
      return Promise.resolve()
        .then(function () { return fn(); })
        .then(function (r) { return !!(r && r.ok); })
        .catch(function () { return false; });
    }

    function open(deviceId) {
      if (!alive) return Promise.resolve(false);
      var nextId = typeof deviceId === 'string' ? deviceId : preferredId;
      var sameId = nextId === preferredId;
      // 幂等：STARTING 中重复调用（同一设备）直接复用同一次取流
      if (state === STATES.STARTING && openPromise && sameId) return openPromise;
      preferredId = nextId;
      if (!sameId) fallbackNoExact = false;
      attempt = 0;
      fallbackNoExact = false;
      // 换设备 / 人工重开 = 新的一轮：上一轮被证明不可用的记忆档位重新纳入考虑
      resPrefMissed = false;
      resDroppedTried = false;
      // 人工发起的打开（挂载 / 重试 / 换设备 / 唤醒）视为新一轮，闪断计数归零
      flapCount = 0;
      lastLiveAt = 0;
      return runOpen(nextId);
    }

    function reconnect(reason) {
      if (!alive) return Promise.resolve(false);
      // 判定「是否已有在途取流」只看 openPromise：releaseActive() 会把它清空，
      // 若改用 state === STARTING 判断，重连会被自己刚设置的 STARTING 挡掉，永久卡住
      if (openPromise) return openPromise;
      // 闪断闸门：先按「距上次出画多久」累计连续闪断次数，再决定要不要继续自动重连
      var flaps = noteFlap();
      log('warn', 'CAM_RETRY', { seq: seq, attempt: attempt, reason: reason, flap: flaps });
      if (flaps > cfg.flapMax) {
        // 反复闪断：停止自动重连，转 ERROR 并提示人工点「重试」，避免重连风暴
        setState(STATES.ERROR, 'FLAP_STORM');
        setError({
          code: 'FLAP_STORM',
          message: '摄像头反复中断（' + flaps + ' 次），已停止自动重连，请检查连接后点「重试」',
          recoverable: true
        });
        log('error', 'CAM_GUM_FAIL', { seq: seq, attempt: attempt, reason: reason, code: 'FLAP_STORM', flap: flaps, fatal: true });
        return Promise.resolve(false);
      }
      if (attempt >= cfg.maxAttempts) {
        setState(STATES.ERROR, 'RETRY_EXHAUSTED');
        setError({ code: 'RETRY_EXHAUSTED', message: '摄像头信号中断且自动重连未成功，请检查连接后点「重试」', recoverable: true });
        log('error', 'CAM_GUM_FAIL', { seq: seq, attempt: attempt, reason: reason, code: 'RETRY_EXHAUSTED', fatal: true });
        return Promise.resolve(false);
      }
      return runOpen(preferredId);
    }

    /* ---------- 对外 API ---------- */

    function mount(getter) {
      if (typeof getter === 'function') videoGetter = getter;
      alive = true;
      attempt = 0;
      fallbackNoExact = false;
      resPrefMissed = false;
      resDroppedTried = false;
      setError(null);
      setState(STATES.UNINIT, 'mount');
      bindDeviceChange();
      log('info', 'CAM_MOUNT', { seq: seq, device: shortDeviceId(preferredId) });
      // P3-4：mount 发起的打开流程必须被 catch，意外异常不能变 unhandled rejection
      return open(preferredId).catch(function (e) {
        if (alive) {
          setState(STATES.ERROR, 'UNKNOWN');
          setError({ code: 'UNKNOWN', message: '打开摄像头时发生意外错误：' + ((e && e.message) || e), recoverable: true });
        }
        log('error', 'CAM_GUM_FAIL', { seq: seq, attempt: attempt, code: 'UNKNOWN', err: { name: (e && e.name) || 'Error', message: (e && e.message) || String(e) }, reason: 'mount-unexpected' });
        return false;
      });
    }

    // I7：返回后不存在任何 live track，也不存在在途待认领的流（迟到的 gUM 结果会被 stop）
    function unmount() {
      var before = state;
      log('info', 'CAM_UNMOUNT', { seq: seq, state: before, attempt: attempt });
      alive = false;
      seq += 1; // 作废所有在途 gUM
      clearTimers();
      unbindDeviceChange();
      releaseActive('unmount');
      openPromise = null;
      setState(STATES.UNINIT, 'unmount');
      setError(null);
      // 注意：不在 unmount 清空 listeners —— 订阅者（渲染层）自行通过 on() 返回的
      // 反订阅函数管理生命周期；控制器清空会导致「复用同一 controller 做
      // mount/unmount/mount」时界面状态永久停在旧值（G 类缺陷）。
      return true;
    }

    function sleep(reason) {
      if (!alive) return false;
      if (state === STATES.SLEEPING) return true;
      if (state === STATES.UNINIT) return false;
      var why = reason || 'manual';
      seq += 1; // 作废在途 gUM：休眠期间到达的流必须被 CAM_LEAK_GUARD stop
      clearTimers();
      releaseActive('sleep:' + why);
      setState(STATES.SLEEPING, why);
      log('info', 'CAM_SLEEP', { seq: seq, reason: why, attempt: attempt });
      return true;
    }

    function wake() {
      if (!alive) return Promise.resolve(false);
      if (state === STATES.STARTING) return openPromise || Promise.resolve(false);
      if (state === STATES.LIVE) return Promise.resolve(true);
      attempt = 0;
      fallbackNoExact = false;
      log('info', 'CAM_WAKE', { seq: seq, state: state, device: shortDeviceId(preferredId) });
      return open(preferredId);
    }

    function degrade(reason) {
      if (state !== STATES.LIVE) return false;
      setState(STATES.DEGRADED, reason);
      log('warn', 'CAM_DEGRADED', { seq: seq, reason: reason });
      startDegradedWatch(seq);
      return true;
    }

    // I5：仅 LIVE 允许拍照；LIVE 下还要复核 track 与画面，否则降级
    function canCapture() {
      if (!alive || state !== STATES.LIVE) return false;
      var el = safeVideo();
      if (!frameReady(el)) {
        degrade('frame-not-ready');
        return false;
      }
      var t = activeTrack();
      if (!t || t.readyState !== 'live' || t.muted) {
        degrade('track-not-live');
        return false;
      }
      return true;
    }

    // silent=true：只取判定结果、不写「拒收」日志。供 confirmBlackFrame 复采使用，
    // 避免留下「先记拒收、复采后却又放行」这种误导现场排查的日志。
    // 对外行为（默认调用）与改造前完全一致，既有契约测试不受影响。
    function isBlackFrame(el, silent) {
      var enabled = true;
      try { enabled = blackFrameEnabled() !== false; } catch (e) { enabled = true; }
      if (!enabled || !frameSampler) return false;
      var target = el || safeVideo();
      if (!target) return false;
      var samples = null;
      try { samples = frameSampler(target, cfg.sampleSize); } catch (e) { samples = null; }
      if (!samples || !samples.length) return false;
      var r = analyzeGraySamples(samples, { mean: cfg.blackMean, variance: cfg.blackVariance });
      if (r.black && !silent) {
        log('warn', 'CAM_CAPTURE_REJECT', { seq: seq, reason: 'black-frame', mean: Math.round(r.mean * 100) / 100, variance: Math.round(r.variance * 100) / 100 });
      }
      return r.black;
    }

    // 拍照前的黑帧复采（异步）：只有「持续全黑」才拒拍。
    // 背景：部分 UVC 摄像头在 single-shot 对焦脉冲、自动曝光调整或分辨率重协商期间会
    // 短暂停输出，那一瞬画面确实是黑的，但预览上看只是一闪。单次采样会把这种瞬时黑帧
    // 当成「镜头被遮挡」拒收 —— 正是「预览正常却间歇性提示全黑、无法拍摄」的来源。
    // 设计取舍：只放宽「时间维度」（复采到持续黑才拒），**不动阈值**，
    // 因此不会削弱「真挡镜头 / 真黑照片入库」的拦截能力。
    async function confirmBlackFrame(el) {
      if (!isBlackFrame(el, true)) return false;
      var deadline = now() + cfg.blackRetryMs;
      var attempts = 1;
      while (now() < deadline) {
        await waitMs(cfg.blackSampleGapMs).promise;
        // 复采期间被卸载 / 休眠：不拦拍，交由上层状态闸门裁决
        if (!alive) return false;
        attempts += 1;
        if (!isBlackFrame(el, true)) {
          log('warn', 'CAM_BLACK_RETRY', { seq: seq, reason: 'transient-recovered', attempts: attempts });
          return false;
        }
      }
      log('warn', 'CAM_CAPTURE_REJECT', { seq: seq, reason: 'black-frame-persistent', attempts: attempts, waitMs: cfg.blackRetryMs });
      return true;
    }

    function snapshot() {
      return {
        state: state,
        error: error,
        seq: seq,
        attempt: attempt,
        hasStream: !!stream,
        // 现场复盘用：连续闪断次数与上次出画时刻（闪断闸门的两个输入）
        flapCount: flapCount,
        lastLiveAt: lastLiveAt,
        liveTracks: stream ? trackList(stream).filter(function (t) { return t.readyState === 'live'; }).length : 0,
        resolution: resolution,
        // 「请求档位」与「实际档位」同时暴露：现场核对「设了最高档但没生效」时，
        // 两者不一致就是驱动降档的铁证（getResolution() 只给实际档位）
        resolutionRequest: resolutionRequest,
        resolutionSource: resolutionSource,
        preferredId: preferredId,
        alive: alive,
        trackBinds: trackBinds.length,
      };
    }

    /* ---------- 摄像头原生亮度（brightness）调节 ----------
     * 取代自动曝光辅助引擎（v1.2.19）。亮度直接下发到相机 ISP 层（advanced:[{brightness}]），
     * 预览与成片同源。能力不支持时一切 no-op，由渲染层禁用滑块并提示。
     * 持久化形状（由注入的 loadBrightnessPref/saveBrightnessPref 读写）：
     *   { default: number|null, devices: { [deviceId]: number } }
     * 优先级：设备覆盖 devices[id] > 全局默认 default > 设备自身默认（settings.brightness）。 */

    function persistBrightness(value, scope, deviceId) {
      if (!saveBrightnessPref) return;
      var store = loadBrightnessPref() || {};
      if (typeof store.default !== 'number') store.default = null;
      if (!store.devices || typeof store.devices !== 'object') store.devices = {};
      if (scope === 'device') {
        if (value == null) delete store.devices[deviceId];
        else store.devices[deviceId] = value;
      } else {
        store.default = value == null ? null : value;
        delete store.devices[deviceId]; // 跟随全局默认
      }
      try { saveBrightnessPref(store); } catch (e) { /* 持久化失败不影响本次调节 */ }
    }

    function resolveBrightnessTarget(cap, settings, deviceId) {
      var store = loadBrightnessPref() || {};
      var devices = (store && store.devices && typeof store.devices === 'object') ? store.devices : {};
      var def = (store && typeof store.default === 'number') ? store.default : null;
      if (deviceId && Object.prototype.hasOwnProperty.call(devices, deviceId) && typeof devices[deviceId] === 'number') {
        return { value: clampBrightnessValue(devices[deviceId], cap), source: 'device' };
      }
      if (def != null) {
        return { value: clampBrightnessValue(def, cap), source: 'default' };
      }
      return { value: defaultBrightnessValue(cap, settings), source: 'native' };
    }

    function deviceIdOfTrack(track) {
      var s = readRawSettings(track);
      return s && s.deviceId ? s.deviceId : '';
    }

    // 把亮度下发到当前 track（advanced 约束），沿用 tryApplyRung 的超时竞速兜底：
    // 部分 UVC 摄像头 applyConstraints 永不 settle，必须 race 超时否则卡死。
    async function applyBrightnessToTrack(value, mySeq) {
      var track = activeTrack();
      if (!track || typeof track.applyConstraints !== 'function') return false;
      var cst = { advanced: [{ brightness: value }] };
      var r = await raceApplyConstraints(track, cst, mySeq);
      if (r.result === 'stale') return 'stale';
      if (r.result === 'fail') {
        log('warn', 'CAM_BRIGHT_FAIL', {
          seq: mySeq, device: shortDeviceId(deviceIdOfTrack(track)),
          value: value, reason: r.timedOut ? 'apply-timeout' : ((r.err && r.err.name) || 'apply-error')
        });
        return false;
      }
      return true;
    }

    // 开流进入 LIVE 时由渲染层调用：探测能力、按记忆恢复亮度、立即下发。
    // 这样重启 / 换设备后亮度自动回到上次设定（预览即所见）。
    async function refreshBrightness() {
      var track = activeTrack();
      brightnessCap = { supported: false, min: 0, max: 0, step: 1 };
      brightnessEffective = 0;
      brightnessSource = 'native';
      if (!track || typeof track.getCapabilities !== 'function') return getBrightnessState();
      var cap = capabilityProbeBrightness(track.getCapabilities());
      brightnessCap = cap;
      if (!cap.supported) return getBrightnessState();
      var settings = (typeof track.getSettings === 'function') ? track.getSettings() : null;
      var deviceId = deviceIdOfTrack(track);
      var t = resolveBrightnessTarget(cap, settings, deviceId);
      brightnessEffective = t.value;
      brightnessSource = t.source;
      await applyBrightnessToTrack(brightnessEffective, seq);
      return getBrightnessState();
    }

    // 滑块实时拖动（persist=false）只下发不存档；松手（persist=true）才写持久化。
    async function setBrightness(value, opts) {
      var o = opts || {};
      if (!brightnessCap.supported) return { applied: false, value: brightnessEffective, source: brightnessSource };
      var v = clampBrightnessValue(value, brightnessCap);
      var applied = await applyBrightnessToTrack(v, seq);
      if (applied === 'stale') return { applied: false, value: brightnessEffective, source: brightnessSource };
      brightnessEffective = v;
      if (o.persist) {
        var track = activeTrack();
        var deviceId = deviceIdOfTrack(track);
        persistBrightness(v, o.scope === 'default' ? 'default' : 'device', deviceId);
        var settings = (track && typeof track.getSettings === 'function') ? track.getSettings() : null;
        var resolved = o.scope === 'default'
          ? { value: clampBrightnessValue(v, brightnessCap), source: 'default' }
          : resolveBrightnessTarget(brightnessCap, settings, deviceId);
        brightnessSource = resolved.source;
      }
      return { applied: applied !== false, value: brightnessEffective, source: brightnessSource };
    }

    // 清除当前设备的亮度覆盖，回退到全局默认 / 设备自身默认并立即下发。
    async function resetBrightness() {
      if (!brightnessCap.supported) return getBrightnessState();
      var track = activeTrack();
      var deviceId = deviceIdOfTrack(track);
      persistBrightness(null, 'device', deviceId); // 清设备覆盖
      var settings = (track && typeof track.getSettings === 'function') ? track.getSettings() : null;
      var t = resolveBrightnessTarget(brightnessCap, settings, deviceId);
      brightnessEffective = t.value;
      brightnessSource = t.source;
      await applyBrightnessToTrack(brightnessEffective, seq);
      return getBrightnessState();
    }

    function getBrightnessCapability() { return brightnessCap; }
    function getBrightnessState() {
      return { capability: brightnessCap, effective: brightnessEffective, source: brightnessSource };
    }

    var api = {
      STATES: STATES,
      DEFAULTS: DEFAULTS,
      // 生命周期
      mount: mount,
      unmount: unmount,
      open: open,
      sleep: sleep,
      wake: wake,
      // 闸门与检测
      canCapture: canCapture,
      // 同步单次采样（对外契约不变，供测试与旧调用点使用）
      isBlackFrame: isBlackFrame,
      // 异步复采：拍照前应使用这个，瞬时黑帧不再误拒
      confirmBlackFrame: confirmBlackFrame,
      openPrivacySettings: openPrivacySettings,
      // 供单测/渲染层读取
      getState: function () { return state; },
      getError: function () { return error; },
      getStream: function () { return stream; },
      getTrack: function () { return activeTrack(); },
      getResolution: function () { return resolution; },
      // 请求档位 / 实际档位 / 来源（pref 记忆命中 | already 开流即最高档 | ladder 逐档锁定 | none 未锁定）
      getResolutionInfo: function () {
        return { request: resolutionRequest, actual: resolution, source: resolutionSource };
      },
      getSeq: function () { return seq; },
      getAttempt: function () { return attempt; },
      snapshot: snapshot,
      // 单入口（暴露出来便于断言 I1/I6）
      releaseActive: releaseActive,
      attachStream: attachStream,
      // 事件订阅
      onStateChange: function (cb) { return on('state', cb); },
      onError: function (cb) { return on('error', cb); },
      onDevicesChange: function (cb) { return on('devices', cb); },
      // 摄像头原生亮度（brightness）调节（v1.2.19 取代自动曝光辅助）
      refreshBrightness: refreshBrightness,
      setBrightness: setBrightness,
      resetBrightness: resetBrightness,
      getBrightnessCapability: getBrightnessCapability,
      getBrightnessState: getBrightnessState
    };

    Object.defineProperty(api, 'state', { get: function () { return state; } });
    Object.defineProperty(api, 'error', { get: function () { return error; } });

    return api;
  }

  return {
    STATES: STATES,
    DEFAULTS: DEFAULTS,
    createCameraController: createCameraController,
    create: createCameraController,
    analyzeGraySamples: analyzeGraySamples,
    sampleCenterGray: sampleCenterGray,
    classifyError: classifyError,
    // 摄像头原生亮度（纯函数，供单测直接断言）
    capabilityProbeBrightness: capabilityProbeBrightness,
    clampBrightnessValue: clampBrightnessValue,
    defaultBrightnessValue: defaultBrightnessValue,
    calibrateBrightness: calibrateBrightness,
    // 分辨率锁定（纯函数，供单测直接断言）
    buildResolutionLadder: buildResolutionLadder,
    normalizeResolution: normalizeResolution,
    parseResolutionPref: parseResolutionPref,
    makeResolutionPref: makeResolutionPref,
    buildResolutionConstraints: buildResolutionConstraints,
    RES_PREF_VERSION: RES_PREF_VERSION,
    STANDARD_RATINGS: STANDARD_RATINGS,
    // 摄像头原生亮度（brightness）纯函数：能力探测 / 量程钳位 / 设备默认推导，供单测直接断言。
  };
});
