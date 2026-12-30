/**
 * 商汤小浣熊状态页 —— 浏览器半边。
 *
 * 挂在「设置 › 小浣熊」，三页：
 *   - 账号管理：当前启用账号的详情卡 + 全部账号的表格（签到 / 启用 / 移除）；
 *   - 添加账号：网页登录与桌面端同步，只放「加账号」的操作；
 *   - 模型管理：模型目录、倍率，以及模型选择栏的勾选。
 *
 * 数据只来自本插件宿主的同源前缀 /plugins/raccoon-status/v1，
 * 宿主再从账号簿里选中的凭据去读上游。
 *
 * 账号页的三条口径：
 *   1. 账号名默认跟随昵称，保留已有备注。
 *   2. 打开设置页只自动刷新「当前启用」那一个（快）；点刷新按钮才全部刷一遍。
 *   3. 移除 = 连凭据一起删（宿主负责），界面上把这件事写明。
 *
 * 宿主契约：
 *   GET  /overview[?fresh=1&scope=active|all]
 *        -> { ok, checkedAt, scope, activeId, limit, desktop,
 *             accounts[{ id, label, name, phone, customLabel, fromLegacy,
 *                        token{valid,expired,expiresAt,issuedAt,daysLeft,lifetimeDays,issuer,sessionId},
 *                        account, balance, rejected, error, health{level,reasons},
 *                        cached, stale, unread }],
 *             totals{count,ok,warn,error,expiring,unread} }
 *   GET  /accounts          -> { ok, activeId, accounts[...], total, limit, desktop }
 *   POST /accounts          -> { action:'activate'|'logout'|'remove', id }
 *   GET  /login             -> { phase, message, target }
 *   POST /login             -> { action:'start'|'cancel' }
 *   GET  /sync              -> { ok, desktop{...}, canAuto }
 *   POST /sync              -> { action:'apply'|'auto', autoApply? }
 *   GET  /checkin           -> { ok, today, autoCheckin, accounts, history }
 *   POST /checkin           -> { action:'run', scope:'one', id } | { action:'claim', ticket, captchaParam } | { action:'auto', autoCheckin }
 *   GET  /models            -> { ok, checkedAt, models[], error?, noCredential? }
 *   GET  /selection         -> { ok, enabledModels[], modelOverrides, adapterPresent }
 *   POST /selection         -> { ok, enabledModels[], modelOverrides }
 *   GET  /write-context     -> { ok, writeToken }
 */

window.__ModuleLoader__.load({
  id: '@liaoshaohua123/dsh-raccoon',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'raccoon-status';
    const SECTION = 'raccoon-status';
    const ROUTE = '/plugins/raccoon-status/v1';

    const CSS = `
.rcs-root{--rcs-line:color-mix(in srgb,var(--dsw-alias-border-l2) 70%,transparent);display:flex;flex-direction:column;gap:14px;max-width:1000px;color:var(--dsw-alias-label-primary);font:inherit}
.rcs-root *{box-sizing:border-box}
.rcs-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}
.rcs-title{margin:0;font-size:16px;font-weight:500}
.rcs-sub{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7;margin-top:3px}
.rcs-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.rcs-btn{height:32px;padding:0 12px;border-radius:var(--dsw-radius-md);border:0.5px solid var(--rcs-line);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.rcs-btn:hover:not([disabled]){border-color:var(--dsw-alias-border-l2)}
.rcs-btn[disabled]{opacity:.55;cursor:default}
.rcs-btn.rcs-batch-off{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);cursor:not-allowed}
.rcs-claim-help{display:grid;gap:5px;padding:9px 12px;border:1px solid var(--rcs-line);border-radius:var(--dsw-radius-md);overflow-wrap:anywhere}
.rcs-btn.sm{height:26px;padding:0 9px;font-size:12px;border-radius:var(--dsw-radius-sm)}
.rcs-btn.primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:#fff;font-weight:500}
.rcs-btn.primary:hover:not([disabled]){filter:brightness(1.06)}
.rcs-btn.danger{color:var(--dsw-alias-state-error-primary)}
.rcs-muted{font-size:12px;color:var(--dsw-alias-label-secondary)}
/* 卡片材质对齐设置页其它页：settings-card-fill/stroke + radius-xl。 */
.rcs-card{border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--rcs-line));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));padding:14px 16px;display:flex;flex-direction:column;gap:11px}
.rcs-card>h3{margin:0;font-size:13px;font-weight:500;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rcs-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px}
.rcs-kv{min-width:0}
.rcs-kv .k{font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.rcs-kv .v{font-size:14px;font-weight:500;line-height:1.45;word-break:break-word}
.rcs-kv .v.sm{font-size:13px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.rcs-kv .v.big{font-size:24px;font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.rcs-bar{height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;margin-top:7px}
.rcs-bar>i{display:block;height:100%;border-radius:2px;transition:width .3s}
.rcs-table-wrap{overflow-x:auto;margin:0 -4px;padding:0 4px}
.rcs-table{width:100%;border-collapse:collapse;font-size:13px}
/* 账号表用固定列宽，才能在窄面板里保证「操作」列不被裁掉；模型表留给内容自适应。 */
.rcs-table.fixed{table-layout:fixed;min-width:510px}
.rcs-table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);padding:7px 6px;border-bottom:0.5px solid var(--rcs-line);white-space:nowrap;font-size:11px}
.rcs-table td{padding:8px 6px;border-bottom:0.5px solid var(--rcs-line);vertical-align:middle}
.rcs-table tbody tr:last-child td{border-bottom:0}
.rcs-table tbody tr:hover{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 60%,transparent)}
.rcs-table tr.on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}
.rcs-table tr.on:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent)}
.rcs-table tr.off{opacity:.55}
.rcs-table tr.off:hover{background:transparent}
.rcs-check input[disabled]{cursor:not-allowed}
.rcs-table code{font-size:12px}
/* 账号表的表头与内容共用 colgroup。仅账号列伸缩，窄屏由外层滚动。 */
.rcs-table.fixed :is(th,td){padding-inline:4px}
.rcs-table.fixed :is(.rcs-td-enable,.rcs-td-state,.rcs-td-ops){text-align:center}
.rcs-table.fixed :is(.rcs-td-points,.rcs-td-life){text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.rcs-table.fixed .rcs-btn.sm{justify-content:center;padding-inline:7px}
.rcs-table.fixed .rcs-td-enable :is(.rcs-btn,.rcs-pill){width:48px;padding-inline:2px}
.rcs-table.fixed .rcs-td-state .rcs-pill{min-width:54px;font-weight:500}
.rcs-table.fixed .rcs-td-state .rcs-pill.ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent)}
.rcs-table.fixed .rcs-td-state .rcs-pill.warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent)}
.rcs-td-name{width:auto;min-width:0}
.rcs-td-name .n{font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;overflow-wrap:anywhere}
.rcs-td-name .m{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:2px;overflow-wrap:anywhere}
.rcs-row-actions{display:flex;align-items:center;justify-content:center;gap:5px}
.rcs-table.fixed .rcs-btn.rcs-row-checkin{padding-inline:2px;width:54px;flex:none;font-weight:600}
.rcs-table.fixed col.rcs-td-enable{width:60px}
.rcs-table.fixed col.rcs-td-points{width:68px}
.rcs-table.fixed col.rcs-td-life{width:74px}
.rcs-table.fixed col.rcs-td-state{width:68px}
.rcs-table.fixed col.rcs-td-ops{width:112px}
.rcs-daily-summary{display:flex;flex-wrap:wrap;gap:5px 14px;color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.rcs-pill{display:inline-block;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;line-height:1.7;white-space:nowrap;border:0.5px solid var(--rcs-line);color:var(--dsw-alias-label-secondary)}
.rcs-pill.free,.rcs-pill.ok{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.rcs-pill.disc,.rcs-pill.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.rcs-pill.cur{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.rcs-pill.exp,.rcs-pill.error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.rcs-note{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7}
.rcs-err{border:0.5px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-md);padding:9px 12px;font-size:12px;line-height:1.7;color:var(--dsw-alias-state-error-primary)}
.rcs-empty{padding:22px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.8}
.rcs-empty strong{color:var(--dsw-alias-label-primary);font-weight:500}
.rcs-check{display:flex;align-items:center;justify-content:center;width:100%;height:100%;cursor:pointer}
.rcs-check input{width:15px;height:15px;cursor:pointer;accent-color:var(--dsw-alias-brand-primary)}
.rcs-check input:disabled{cursor:default;opacity:.5}
.rcs-limit{width:78px;height:28px;padding:0 6px;border:0.5px solid var(--rcs-line);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-variant-numeric:tabular-nums}
.rcs-limit:disabled{opacity:.5;cursor:not-allowed}
.rcs-limit::placeholder{color:var(--dsw-alias-label-secondary);opacity:.8}
.rcs-savebar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:2px}
.rcs-status{font-size:12px;line-height:1.6}
.rcs-status.ok{color:var(--dsw-alias-state-success-primary)}
.rcs-status.err{color:var(--dsw-alias-state-error-primary)}
.rcs-status.warn{color:var(--dsw-alias-state-warn-primary)}
.rcs-status.dirty{color:var(--dsw-alias-state-warn-primary)}
.rcs-checkin-log summary{cursor:pointer;width:fit-content}
.rcs-checkin-log pre{max-height:16rem;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:8px;border:0.5px solid var(--rcs-line);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-primary)}
.rcs-pages{display:flex;gap:8px;flex-wrap:wrap;padding-bottom:10px;border-bottom:1px solid var(--rcs-line)}
.rcs-pages [aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);font-weight:500}
.rcs-page{display:flex;flex-direction:column;gap:14px}
.rcs-page[hidden]{display:none}
.rcs-root :is(button,a,input):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.rcs-picker-footer,.rcs-form-actions{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.rcs-picker-footer{border-top:1px solid var(--rcs-line);padding-top:11px}
.rcs-picker-link{font-size:12px;color:var(--dsw-alias-brand-primary);text-decoration:none}
.rcs-picker-link:hover{text-decoration:underline}
.rcs-chooser-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.rcs-confirm{display:grid;gap:8px;padding:10px 11px;border:1px solid var(--rcs-line);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base)}
/* 当前启用账号的详情卡 */
.rcs-active{border:0.5px solid var(--dsw-alias-state-business-primary);border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));padding:14px 16px;display:flex;flex-direction:column;gap:13px;box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary)}
.rcs-active-head{display:flex;align-items:center;gap:11px;flex-wrap:wrap}
.rcs-account-mark{flex:none;display:grid;place-items:center;width:36px;height:36px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-state-business-primary)}
.rcs-active-copy{display:grid;gap:2px;min-width:0;flex:1}
.rcs-active-copy .cap{font-size:11px;font-weight:500;color:var(--dsw-alias-state-business-primary)}
.rcs-active-copy strong{font-size:17px;font-weight:600;letter-spacing:-.01em;overflow-wrap:anywhere}
.rcs-active-copy .sub{font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.rcs-active-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:14px}
.rcs-active-grid .k{font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.rcs-active-grid .v{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:-.01em;line-height:1.25}
.rcs-active-grid .v.unit{font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary);margin-left:2px}
.rcs-active-grid .x{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px}
.rcs-sum{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary)}
.rcs-sum b{font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.rcs-sum .sep{opacity:.45}
.rcs-rowfail{font-size:11px;color:var(--dsw-alias-state-error-primary);margin-top:2px;overflow-wrap:anywhere}
/* 缓存回放的数据：右下角标出它是什么时候读的，与刚读的区分开。 */
.rcs-stale{font-size:10px;font-weight:400;color:var(--dsw-alias-label-secondary);opacity:.75;margin-top:2px}
`;

    const LEVEL = {
      ok: { cls: 'ok', label: '正常' },
      warn: { cls: 'warn', label: '注意' },
      error: { cls: 'error', label: '异常' },
    };

    function pad(n) { return String(n).padStart(2, '0'); }

    function fmtDate(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function fmtDay(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    /** 只到分钟的时间，用在「这条积分是什么时候读的」。 */
    function fmtTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function fmtNum(n) {
      if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
      return Number(n).toLocaleString('zh-CN');
    }

    function fmtMult(m) {
      if (m === null || m === undefined || Number.isNaN(Number(m))) return '—';
      return Number(m) === 0 ? '免费' : `×${m}`;
    }

    /** 剩余有效期：一个数字 + 一句人话。 */
    function lifeOf(token) {
      if (!token) return { main: '—', unit: '', note: '未知' };
      if (token.expired === true) return { main: '已过期', unit: '', note: token.expiresAt ? fmtDay(token.expiresAt) : '需重新登录' };
      if (typeof token.daysLeft !== 'number') return { main: '—', unit: '', note: '非 JWT，无法读出有效期' };
      // 表格里「29.9 天」既占位又难读；整数天更接近人话，只在半天级精度有意义时才留小数。
      const left = Math.max(0, token.daysLeft);
      const days = left >= 1 ? Math.round(left) : Math.round(left * 10) / 10;
      return {
        main: String(days),
        unit: '天',
        note: token.expiresAt ? `到期 ${fmtDay(token.expiresAt)}` : '',
      };
    }

    /** 有效期进度条的颜色：越接近到期越红。 */
    function lifeColor(token) {
      if (!token || token.expired === true) return 'var(--dsw-alias-state-error-primary)';
      if (typeof token.daysLeft !== 'number') return 'var(--dsw-alias-label-secondary)';
      if (token.daysLeft <= 2) return 'var(--dsw-alias-state-error-primary)';
      if (token.daysLeft <= 5) return 'var(--dsw-alias-state-warn-primary)';
      return 'var(--dsw-alias-state-success-primary)';
    }

    function lifePercent(token) {
      if (!token || typeof token.daysLeft !== 'number') return 0;
      const total = typeof token.lifetimeDays === 'number' && token.lifetimeDays > 0 ? token.lifetimeDays : 30;
      return Math.max(0, Math.min(100, (token.daysLeft / total) * 100));
    }

    async function getJson(path, body, trace) {
      const writing = body !== undefined;
      if (writing && trace) trace('writeContext');
      const writeToken = writing ? (await getJson('/write-context')).writeToken : null;
      if (writing && !/^[0-9a-f]{64}$/.test(writeToken ?? '')) {
        throw new Error('没有取得写入校验码，请重新打开小浣熊设置。');
      }
      if (writing && trace) trace('requestSent');
      const response = await fetch(ROUTE + path, {
        cache: 'no-store', credentials: 'same-origin',
        headers: writing ? { accept: 'application/json', 'content-type': 'application/json', 'x-raccoon-write-token': writeToken }
          : { accept: 'application/json' },
        ...(writing ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      if (trace) trace('responseHttp', response.status);
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const error = new Error((data && data.error) || `HTTP ${response.status}`);
        error.status = response.status;
        error.payload = data;
        throw error;
      }
      return data || {};
    }

    // 只允许固定事件和有限范围的数字；不存账号、票据、校验参数或上游原文。
    const TRACE_KEY = 'raccoon-status:checkin-log:v1';
    const TRACE_LIMIT = 100;
    const TRACE_EVENTS = Object.freeze({
      single: '开始单号签到', batch: '开始批量签到 · 账号数', account: '开始处理本次第几个账号',
      prepare: '预检：开始请求', prepared: '预检完成，需要安全验证', already: '预检确认今日已领取',
      precheckOther: '预检结束，未进入安全验证', precheckUnexpected: '预检响应缺少有效的签到结果',
      writeContext: '正在获取本机写入许可', requestSent: '正在发送请求', responseHttp: '本机接口 HTTP',
      attempt: '开始安全验证 · 尝试次数', sdkLoad: '正在加载安全验证脚本', sdkReady: '安全验证脚本已就绪',
      sdkLoadFailed: '安全验证脚本加载失败', init: '正在初始化安全验证组件', initReady: '安全验证组件已就绪',
      initFailed: '安全验证组件未能就绪（异常或超时）', busy: '上一轮安全验证尚未结束',
      noButton: '安全验证触发节点不存在或不可用', trigger: '已调用安全验证触发按钮，等待反馈',
      triggerFailed: '安全验证按钮触发失败', shown: '检测到滑块弹层出现', hidden: '检测到弹层消失，本轮按关闭结束',
      passed: '收到 SDK 成功回调', failed: '收到 SDK 失败回调', sdkError: '收到 SDK 错误回调',
      dismissed: '已主动关闭安全验证', autoClosed: 'SDK 自动关闭弹窗，等待验证结果',
      retryWait: '可在原弹窗继续验证', webOpen: '已尝试打开官网领取页', webError: '打开官网失败，请点击页面链接',
      sdkPending: '本轮仍在等待验证，不跳转官网',
      webManual: '无法确认验证弹窗已关闭，仅提供手动领取链接',
      timeout: '等待安全验证反馈超时', noParam: '成功回调没有可提交的参数',
      claim: '开始提交领取', claimed: '领取接口确认到账', claimAlready: '领取接口确认今日已领',
      claimRejected: '领取接口未确认到账', businessCode: '上游业务码', retry: '领取接口允许重试，开始下一次验证',
      claimError: '领取阶段发生错误', pause: '验证未完成，本次签到停止', refresh: '正在刷新积分余额',
      finish: '本次签到结束 · 已确认领取账号数', aborted: '签到流程异常结束',
      autoOn: '保存：开启启动自动检查', autoOff: '保存：关闭启动自动检查',
      autoSaved: '自动检查设置已保存', autoError: '自动检查设置保存失败',
    });

    function traceNumber(value) {
      return Number.isSafeInteger(value) && value >= 0 && value <= 9_999_999 ? value : null;
    }

    function readCheckinTrace() {
      try {
        const saved = JSON.parse(window.sessionStorage?.getItem(TRACE_KEY) || '[]');
        return Array.isArray(saved) ? saved.slice(-TRACE_LIMIT)
          .filter(row => Array.isArray(row) && Number.isSafeInteger(row[0]) && Number.isFinite(new Date(row[0]).getTime())
            && typeof row[1] === 'string' && Object.hasOwn(TRACE_EVENTS, row[1]))
          .map(([at, event, detail]) => [at, event, traceNumber(detail)]) : [];
      } catch { return []; }
    }

    function CheckinTrace({ entries }) {
      const [feedback, setFeedback] = React.useState('');
      const text = entries.map(([at, event, detail]) => {
        const time = new Date(at);
        return `${fmtDate(at)}:${pad(time.getSeconds())}.${String(time.getMilliseconds()).padStart(3, '0')}  ${TRACE_EVENTS[event]}${detail === null ? '' : `：${detail}`}`;
      }).join('\n');
      async function copy() {
        try {
          await window.navigator.clipboard.writeText(text);
          setFeedback('已复制');
        } catch { setFeedback('复制不可用，可选中下方文字手动复制。'); }
      }
      return h('details', { className: 'rcs-checkin-log' },
        h('summary', { className: 'rcs-muted' }, `签到操作日志（${entries.length}）`),
        h('p', { className: 'rcs-note' }, '只保留本窗口最近 100 条。不记录账号、凭据或验证内容；卡住时可直接查看。'),
        entries.length ? h(React.Fragment, null,
          h('div', { className: 'rcs-chooser-actions' },
            h('button', { className: 'rcs-btn sm', type: 'button', onClick: () => void copy() }, '复制日志'),
            h('span', { className: 'rcs-muted', role: 'status' }, feedback)),
          h('pre', { tabIndex: 0, 'aria-label': '签到操作日志内容' }, text))
          : h('p', { className: 'rcs-note' }, '还没有签到操作。'));
    }

    // ── 阿里云安全验证（官网同款 SceneId / prefix，正常 success 回调）───────
    // 风控放行时「无痕验证」直接回调成功、不弹滑块；否则在弹出窗里由用户拖一次。
    const ALIYUN_SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
    const CLAIM_PAGE = 'https://xiaohuanxiong.com/work/home';
    let captchaScriptPromise = null;
    let captchaSequence = 0;

    function captchaParamOf(param) {
      const value = typeof param === 'string' ? param : param?.captchaVerifyParam;
      return typeof value === 'string' ? value.trim() : '';
    }

    function sdkCode(result) {
      const code = result?.code ?? result?.Code ?? result?.errorCode ?? result;
      return traceNumber(typeof code === 'string' && /^\d{1,7}$/.test(code) ? Number(code) : code);
    }

    function loadCaptchaSdk() {
      if (window.initAliyunCaptcha) return Promise.resolve();
      if (!captchaScriptPromise) {
        captchaScriptPromise = new Promise((resolve, reject) => {
          window.AliyunCaptchaConfig = { region: 'cn', prefix: 'hk1r5l' };
          const s = document.createElement('script');
          s.src = ALIYUN_SDK_URL;
          s.async = true;
          const fail = () => {
            clearTimeout(timer);
            s.onload = s.onerror = null;
            s.remove?.();
            reject(new Error('安全验证脚本加载失败或超时'));
          };
          const timer = setTimeout(fail, 20000);
          s.onload = () => {
            if (typeof window.initAliyunCaptcha !== 'function') return fail();
            clearTimeout(timer);
            s.onload = s.onerror = null;
            resolve();
          };
          s.onerror = fail;
          document.head.appendChild(s);
        }).catch(error => { captchaScriptPromise = null; throw error; });
      }
      return captchaScriptPromise;
    }

    // 只共享脚本。每轮用独立的节点和闭包，旧实例的迟到回调不能结算新账号。
    function triggerCaptcha(trace, onRetry, signal) {
      return new Promise((resolve, reject) => {
        let done = false, ready = false, triggered = false, closed = false;
        let timer, instance, element, button;
        function finish(error, value) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          try { instance?.destroy?.(); } catch { /* 部分 SDK 不支持销毁 */ }
          element?.remove();
          button?.remove();
          if (error) reject(error);
          else resolve(value);
        }
        function cancel() {
          if (done) return;
          trace('dismissed');
          finish(new Error('已取消安全验证，未提交领取。'));
        }
        function stop(event, message, code = null) {
          if (done) return;
          trace(event, code);
          // 先结束本轮，再由调用方决定是否打开官网。移除挂载节点并不保证 SDK 的浮层也已关闭。
          const error = new Error('内嵌验证未完成，未提交领取。');
          error.webFallback = { message, code, auto: !triggered || closed };
          finish(error);
        }
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        if (!window.initAliyunCaptcha) trace('sdkLoad');
        loadCaptchaSdk().then(() => {
          if (done) return;
          trace('sdkReady');
          const mount = document.getElementById('rcs-captcha-mount');
          if (!mount) return stop('noButton', '安全验证入口未就绪');
          const seq = ++captchaSequence;
          element = document.createElement('div');
          element.id = `rcs-captcha-element-${seq}`;
          button = document.createElement('button');
          button.id = `rcs-captcha-button-${seq}`;
          button.type = 'button';
          button.hidden = true;
          mount.append(element, button);
          trace('init');
          timer = setTimeout(() => stop('initFailed', '安全验证组件初始化超时'), 20000);
          window.initAliyunCaptcha({
            SceneId: '1pkmy0x3', region: 'cn', prefix: 'hk1r5l', mode: 'popup',
            element: `#${element.id}`, button: `#${button.id}`, language: 'cn',
            getInstance(inst) {
              if (done) {
                try { inst?.destroy?.(); } catch { /* 初始化期间已取消 */ }
                return;
              }
              if (ready) return;
              ready = true;
              instance = inst;
              clearTimeout(timer);
              trace('initReady');
              timer = setTimeout(() => stop('timeout', '等待安全验证反馈超时'), 120000);
              // 先让 SDK 完成本次初始化调用栈，避免点击早于按钮事件绑定。
              queueMicrotask(() => {
                if (done) return;
                triggered = true;
                trace('trigger');
                try { button.click(); }
                catch { stop('triggerFailed', '安全验证按钮触发失败'); }
              });
            },
            success(param) {
              if (done || !triggered) return;
              const value = captchaParamOf(param);
              if (!value) return stop('noParam', '验证组件没有返回有效的验证结果');
              trace('passed');
              finish(null, value);
            },
            fail(result) {
              if (done) return;
              const code = sdkCode(result);
              // fail 可能先于滑块出现，既不代表本轮结束，也不能启动另一条领取流程。
              closed = false;
              trace('failed', code);
              trace('sdkPending');
              onRetry(code);
            },
            onError(error) {
              stop('sdkError', triggered ? '验证组件请求或资源加载异常' : '验证组件初始化异常', sdkCode(error));
            },
            onClose(reason) {
              if (done) return;
              if (reason === 'userDismiss') cancel();
              else if (reason === 'verifyComplete') {
                closed = true;
                trace('autoClosed');
              }
            },
          });
        }, () => stop('sdkLoadFailed', '安全验证脚本加载失败或超时'))
          .catch(() => stop('initFailed', '安全验证组件初始化失败'));
      });
    }

    /** 两个 id 数组是否等价（顺序无关）。 */
    function sameSet(left, right) {
      if (left.length !== right.length) return false;
      const set = new Set(right);
      return left.every((id) => set.has(id));
    }

    // 与 DSH 内置模型设置一致：容量可写 8192、64K 或 1M，落盘存正整数 token 数。
    function parseCapacity(text) {
      const trimmed = String(text ?? '').trim();
      if (!trimmed) return undefined;
      const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(trimmed);
      if (!match) return Number.NaN;
      const scale = match[2] && match[2].toLowerCase() === 'k' ? 1000
        : match[2] && match[2].toLowerCase() === 'm' ? 1000000 : 1;
      const scaled = Number(match[1]) * scale;
      const rounded = Math.round(scaled);
      return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled;
    }

    function formatCapacity(value) {
      if (!Number.isInteger(value) || value <= 0) return String(value);
      if (value % 1000000 === 0) return `${value / 1000000}M`;
      if (value % 1000 === 0) return `${value / 1000}K`;
      return String(value);
    }

    /** 只保留合法的容量覆盖。 */
    function cleanOverrides(value) {
      const out = {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
      for (const [id, row] of Object.entries(value)) {
        if (typeof id !== 'string' || !id || !row || typeof row !== 'object' || Array.isArray(row)) continue;
        const next = {};
        if (Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0) next.contextWindow = row.contextWindow;
        if (Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0) next.maxTokens = row.maxTokens;
        if (Object.keys(next).length > 0) out[id] = next;
      }
      return out;
    }

    function sameOverrides(left, right) {
      const a = left || {};
      const b = right || {};
      const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const id of ids) {
        for (const field of ['contextWindow', 'maxTokens']) {
          if ((a[id] && a[id][field] !== undefined ? a[id][field] : null)
            !== (b[id] && b[id][field] !== undefined ? b[id][field] : null)) return false;
        }
      }
      return true;
    }

    /** 把编辑中的文本草稿折算成要落盘的 token 数；留空字段表示跟随默认。 */
    function buildOverrides(texts, saved) {
      const result = {};
      for (const [id, row] of Object.entries(saved || {})) {
        const next = { ...row };
        const draft = texts[id];
        if (draft) {
          for (const field of ['contextWindow', 'maxTokens']) {
            if (draft[field] === undefined) continue;
            const value = parseCapacity(draft[field]);
            if (value === undefined) delete next[field];
            else if (!Number.isSafeInteger(value) || value <= 0) {
              return {
                error: `${field === 'contextWindow' ? '上下文窗口' : '最大输出量'}必须是正整数，例如 512K、64K 或 100000。`,
              };
            } else next[field] = value;
          }
        }
        if (Object.keys(next).length > 0) result[id] = next;
      }
      // 全新编辑的模型（之前没有保存过覆盖）也要计算，包括只删字段的情况。
      for (const [id, draft] of Object.entries(texts || {})) {
        if (Object.prototype.hasOwnProperty.call(saved || {}, id)) continue;
        const next = {};
        for (const field of ['contextWindow', 'maxTokens']) {
          if (draft[field] === undefined) continue;
          const value = parseCapacity(draft[field]);
          if (value === undefined) continue;
          if (!Number.isSafeInteger(value) || value <= 0) {
            return {
              error: `${field === 'contextWindow' ? '上下文窗口' : '最大输出量'}必须是正整数，例如 512K、64K 或 100000。`,
            };
          }
          next[field] = value;
        }
        if (Object.keys(next).length > 0) result[id] = next;
      }
      return { value: result, error: '' };
    }

    /** 表格底部的汇总，跟着当前这份 rows 重算。 */
    function recount(rows) {
      const withHealth = rows.filter(row => row.health);
      return {
        count: rows.length,
        ok: withHealth.filter(row => row.health.level === 'ok').length,
        warn: withHealth.filter(row => row.health.level === 'warn').length,
        error: withHealth.filter(row => row.health.level === 'error').length,
        unread: rows.length - withHealth.length,
        expiring: rows.filter(row => row.token
          && row.token.expired !== true
          && typeof row.token.daysLeft === 'number'
          && row.token.daysLeft <= 5).length,
      };
    }

    /**
     * 读账号总览。
     *
     * 宿主新增了 /overview（一次拿全表 + 按账号读上游）。插件升级后宿主进程
     * 未必立刻跟着重载 —— 那种情况下 /overview 会回「未知接口」。这里退回到
     * 旧宿主也有的 /accounts + /status，界面照常可用，等宿主重启后自动用新接口。
     */
    const UNSUPPORTED = /未知接口|not found|未知的接口/i;

    async function loadOverview({ scope = 'active', fresh = false, id = null } = {}) {
      const query = `?scope=${scope}${fresh ? '&fresh=1' : ''}`
        + (scope === 'one' && id ? `&id=${encodeURIComponent(id)}` : '');
      try {
        const result = await getJson(`/overview${query}`);
        if (result && result.ok === true && Array.isArray(result.accounts)) return result;
        const error = new Error((result && result.error) || '读取账号总览失败。');
        error.unsupported = UNSUPPORTED.test(error.message);
        throw error;
      } catch (caught) {
        const message = (caught && caught.message) || '';
        if ((caught && caught.unsupported) || caught?.status === 404 || UNSUPPORTED.test(message)) {
          return legacyOverview();
        }
        throw caught;
      }
    }

    /** 旧宿主的退路：/accounts 出表格，/status 出「当前启用」那一个的积分与状态。 */
    async function legacyOverview() {
      const book = await getJson('/accounts');
      if (!book || book.ok !== true || !Array.isArray(book.accounts)) {
        throw new Error((book && book.error) || '没有读到账号列表，请重新打开设置后重试。');
      }
      const activeId = typeof book.activeId === 'string' ? book.activeId : null;
      let detail = null;
      if (activeId) {
        try {
          const status = await getJson('/status?fresh=1&scope=account');
          if (status && status.credential && status.credential.configured !== false) detail = status;
        } catch { detail = null; }
      }
      const errors = detail && detail.errors ? Object.values(detail.errors).filter(Boolean) : [];
      const accounts = book.accounts.map(row => {
        const base = {
          id: row.id,
          label: row.label,
          name: row.name || '',
          phone: row.phone || '',
          customLabel: row.customLabel === true,
          fromLegacy: row.fromLegacy === true,
          token: {
            valid: true,
            expired: row.expired === true ? true : row.expired === false ? false : null,
            expiresAt: row.expiresAt || null,
            issuedAt: row.issuedAt || null,
            daysLeft: typeof row.daysLeft === 'number' ? row.daysLeft : null,
            lifetimeDays: null,
          },
          account: null,
          balance: null,
          rejected: false,
          error: null,
          health: null,
          cached: false,
          stale: false,
        };
        if (row.id !== activeId || !detail) {
          // 旧宿主只能读「当前账号」的上游数据；其余行等切换过去才看得到积分。
          return { ...base, partial: true, unread: true };
        }
        return {
          ...base,
          token: detail.token && detail.token.valid !== false ? detail.token : base.token,
          account: detail.account || null,
          balance: detail.balance || null,
          rejected: detail.credential?.rejected === true,
          error: errors.length ? errors.join('；') : null,
          health: detail.health || null,
          partial: false,
          unread: false,
        };
      });
      const withHealth = accounts.filter(row => row.health);
      return {
        ok: true,
        checkedAt: (detail && detail.checkedAt) || new Date().toISOString(),
        scope: 'legacy',
        activeId,
        limit: typeof book.limit === 'number' ? book.limit : null,
        accounts,
        totals: {
          count: accounts.length,
          ok: withHealth.filter(row => row.health.level === 'ok').length,
          warn: withHealth.filter(row => row.health.level === 'warn').length,
          error: withHealth.filter(row => row.health.level === 'error').length,
          unread: accounts.length - withHealth.length,
          expiring: accounts.filter(row => row.token.expired !== true
            && typeof row.token.daysLeft === 'number' && row.token.daysLeft <= 5).length,
        },
        desktop: book.desktop || null,
        legacy: true,
      };
    }

    // ── 当前启用账号 ──────────────────────────────────────────────

    function ActivePanel({ row, totals, checkedAt, blocked, onAdd, onGoList }) {
      if (!row) {
        const hasAccounts = totals.count > 0;
        return h('section', { className: 'rcs-active', 'aria-label': '当前账号' },
          h('div', { className: 'rcs-active-head' },
            h('span', { className: 'rcs-account-mark', 'aria-hidden': true }, h(SectionIcon, { size: 19 })),
            h('div', { className: 'rcs-active-copy' },
              h('span', { className: 'cap' }, '当前启用'),
              h('strong', null, hasAccounts ? '未启用任何账号' : '还没有账号'),
              h('span', { className: 'sub' }, hasAccounts
                // 有账号没启用时，小浣熊请求其实是不通的，别只轻描淡写地让用户去点按钮。
                ? '现在没有可用账号，小浣熊请求会失败。在下面的表格里点「启用」选一个。'
                : '先添加一个账号：网页登录，或接入桌面端的登录态。'))),
          h('div', { className: 'rcs-chooser-actions', style: { marginLeft: 'auto' } },
            // 有账号时主按钮应该是「去启用」，而不是「再加一个」。
            hasAccounts
              ? h('button', { className: 'rcs-btn primary', type: 'button', disabled: blocked, onClick: onGoList }, '去列表启用')
              : h('button', { className: 'rcs-btn primary', type: 'button', disabled: blocked, onClick: onAdd }, '添加账号')));
      }

      const life = lifeOf(row.token);
      const color = lifeColor(row.token);
      const pct = lifePercent(row.token);
      const balance = row.balance;
      const health = row.health ? (LEVEL[row.health.level] || LEVEL.warn) : null;
      const who = [row.phone || row.account?.phone, row.account?.id ? `ID ${row.account.id}` : null].filter(Boolean).join(' · ');

      return h('section', { className: 'rcs-active', 'aria-label': '当前启用的账号' },
        h('div', { className: 'rcs-active-head' },
          h('span', { className: 'rcs-account-mark', 'aria-hidden': true }, h(SectionIcon, { size: 19 })),
          h('div', { className: 'rcs-active-copy' },
            h('span', { className: 'cap' }, '当前启用'),
            h('strong', null, row.label || row.name || '未命名账号'),
            h('span', { className: 'sub' }, who || '—')),
          h('div', { className: 'rcs-chooser-actions', style: { marginLeft: 'auto' } },
            row.fromLegacy ? h('span', { className: 'rcs-pill' }, '迁自全局凭据') : null,
            row.rejected ? h('span', { className: 'rcs-pill error' }, '凭据被拒') : null,
            health ? h('span', { className: `rcs-pill ${health.cls}` }, health.label)
              : h('span', { className: 'rcs-pill' }, row.queryDisabled ? '已停用' : '未读取'))),

        h('div', { className: 'rcs-active-grid' },
          h('div', null,
            h('div', { className: 'k' }, '剩余有效期'),
            h('div', { className: 'v', style: { color } }, life.main, life.unit ? h('span', { className: 'v unit' }, life.unit) : null),
            h('div', { className: 'rcs-bar' }, h('i', { style: { width: `${pct}%`, background: color } })),
            h('div', { className: 'x' }, life.note || '—')),
          h('div', null,
            h('div', { className: 'k' }, '积分余额'),
            h('div', {
              className: 'v',
              style: {
                color: balance && Number.isFinite(balance.availablePoints) && balance.availablePoints > 0
                  ? 'var(--dsw-alias-state-success-primary)'
                  : balance ? 'var(--dsw-alias-state-error-primary)' : 'inherit',
              },
            }, balance ? fmtNum(balance.availablePoints) : '—'),
            h('div', { className: 'x' }, row.unread
              ? '还没读取，点刷新'
              : balance ? `充值 ${fmtNum(balance.topupPoints)} · 奖励 ${fmtNum(balance.rewardPoints)}` : '暂不可用')),
          h('div', null,
            h('div', { className: 'k' }, '今日 / 本月获得'),
            h('div', { className: 'v' }, balance ? fmtNum(balance.dailyPoints) : '—'),
            h('div', { className: 'x' }, balance ? `本月 ${fmtNum(balance.monthlyPoints)}` : '—')),
          h('div', null,
            h('div', { className: 'k' }, '账号 ID'),
            h('div', { className: 'v', style: { fontSize: 13.5 } }, row.account?.id || '—'),
            h('div', { className: 'x' }, row.account?.createdAt ? `注册于 ${fmtDay(row.account.createdAt)}` : '—'))),

        row.error ? h('div', { className: 'rcs-rowfail', role: 'status' }, row.error) : null,

        h('div', { className: 'rcs-sum' },
          h('span', null, '共 ', h('b', null, totals.count), ' 个账号'),
          h('span', { className: 'sep' }, '·'),
          h('span', null, '正常 ', h('b', null, totals.ok)),
          totals.warn ? h('span', null, '注意 ', h('b', null, totals.warn)) : null,
          totals.error ? h('span', null, '异常 ', h('b', null, totals.error)) : null,
          totals.unread ? h('span', null, '未读取 ', h('b', null, totals.unread)) : null,
          totals.expiring ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, '5 天内到期 ', h('b', null, totals.expiring)) : null,
          checkedAt ? h('span', { className: 'sep' }, '·') : null,
          checkedAt ? h('span', null, `最后检查 ${fmtDate(checkedAt)}`) : null));
    }

    // ── 账号表格 ──────────────────────────────────────────────────

    const ACCOUNT_COLUMNS = [
      ['enable', '启用'], ['name', '账号'], ['points', '积分'], ['life', '剩余有效期'], ['state', '今日签到'], ['ops', '操作'],
    ];

    function AccountsTable({ rows, activeId, limit, busy, probing, legacy, sectionRef, onActivate, onRemove, onProbe,
      blocked, checkinControls, checkinDisabled, runningRow, onCheckin }) {
      const [confirmId, setConfirmId] = React.useState(null);

      if (!rows.length) {
        // 空表不再重复一个「添加账号」按钮：上面的当前账号卡已经是唯一入口。
        return h('section', { className: 'rcs-card', ref: sectionRef },
          h('h3', null, '账号列表'),
          checkinControls,
          h('div', { className: 'rcs-empty' },
            h('strong', null, '还没有保存的账号'),
            h('br'),
            '用上方的「添加账号」走一次网页登录，或接入桌面端的登录态。'));
      }

      const counts = new Map();
      for (const { dailyView: { text } } of rows) counts.set(text, (counts.get(text) || 0) + 1);
      const body = rows.map(row => {
        const current = row.id === activeId;
        const health = row.health ? (LEVEL[row.health.level] || LEVEL.warn) : null;
        const life = lifeOf(row.token);
        const color = lifeColor(row.token);
        const busyRow = busy.startsWith(`${row.id}:`);
        const disabled = blocked || Boolean(busy || probing);
        const daily = row.dailyView;
        // 副行：手机号 + 来源。手工改过名的把上游昵称也放这儿，免得忘了原名。
        const meta = [
          row.phone || row.account?.phone,
          row.customLabel && row.name ? `昵称 ${row.name}` : null,
          row.fromLegacy ? '迁自全局' : null,
        ].filter(Boolean).join(' · ');
        const reading = probing === row.id;

        return h(React.Fragment, { key: row.id },
          h('tr', { className: current ? 'on' : undefined },
            h('td', { className: 'rcs-td-enable' },
              current
                ? h('span', { className: 'rcs-pill cur' }, '使用中')
                : h('button', {
                  className: 'rcs-btn sm', type: 'button', disabled,
                  'aria-label': `启用 ${row.label}`,
                  title: `后续小浣熊请求改用 ${row.label}`,
                  onClick: () => onActivate(row),
                }, busyRow ? '…' : '启用')),
            h('td', { className: 'rcs-td-name' },
              h('div', { className: 'n' }, row.label || '未命名账号',
                // 同一件事只说一次：「已过期」只由有效期列表达，这里只留凭据被拒与健康状态。
                row.rejected ? h('span', { className: 'rcs-pill exp' }, '凭据被拒') : null,
                health ? h('span', { className: `rcs-pill ${health.cls}` }, health.label) : null),
              h('div', { className: 'm' }, meta || '—'),
              row.error ? h('div', { className: 'rcs-rowfail' }, row.error) : null),
            h('td', { className: 'rcs-td-num rcs-td-points' },
              row.unread
                ? h('div', null,
                  h('span', { className: 'rcs-muted' }, '未读取'),
                  // 「读取」就地放在它要填的那一格：点完这格就变成积分。
                  !legacy
                    ? h('button', {
                      className: 'rcs-btn sm', type: 'button', disabled: disabled || reading,
                      style: { display: 'flex', margin: '4px 0 0 auto' },
                      title: '只读取这一个账号的积分与状态',
                      onClick: () => onProbe(row),
                    }, reading ? '…' : '读取')
                    : null)
                : h('span', null,
                  row.balance ? fmtNum(row.balance.availablePoints) : '—',
                  // 缓存回放的数据要能看出是什么时候读的，否则和刚读的没区别。
                  row.stale && row.fetchedAt
                    ? h('div', { className: 'rcs-stale' }, fmtTime(row.fetchedAt))
                    : null)),
            h('td', { className: 'rcs-td-num rcs-td-life', style: { color: row.unread ? 'inherit' : color } },
              life.main, life.unit),
            h('td', { className: 'rcs-td-state' },
              h('span', { className: `rcs-pill ${daily.cls}`, title: daily.message }, daily.text)),
            h('td', { className: 'rcs-td-ops' }, h('div', { className: 'rcs-row-actions' },
              onCheckin ? h('button', {
                className: `rcs-btn sm rcs-row-checkin${daily.locked ? '' : ' primary'}`, type: 'button',
                disabled: checkinDisabled || daily.locked === true,
                'aria-label': `签到 ${row.label}`, title: daily.locked ? daily.message : `为「${row.label}」签到，已领取会自动跳过`,
                onClick: () => onCheckin(row),
              }, runningRow === row.id ? '签到中…' : '签到') : null,
              h('button', {
                className: 'rcs-btn sm danger', type: 'button', disabled,
                'aria-label': `移除 ${row.label}`, onClick: () => setConfirmId(row.id),
              }, '移除')))),

          confirmId === row.id ? h('tr', null, h('td', { colSpan: ACCOUNT_COLUMNS.length, style: { paddingTop: 0 } },
            h('div', { className: 'rcs-confirm' },
              h('div', { className: 'rcs-note' }, `移除「${row.label}」？`,
                row.fromLegacy
                  ? '这条来自 DSH 全局 RACCOON_TOKEN：移除会把这个全局凭据一并清掉，不只是从列表里隐藏。'
                  : '这条账号保存的凭据会一起删除，之后要再用它得重新登录。'),
              h('div', { className: 'rcs-form-actions' },
                h('button', { className: 'rcs-btn sm danger', type: 'button', disabled, onClick: () => onRemove(row) }, '确认移除'),
                h('button', { className: 'rcs-btn sm', type: 'button', disabled, onClick: () => setConfirmId(null) }, '取消'))))) : null);
      });

      return h('section', { className: 'rcs-card', ref: sectionRef },
        h('h3', null, '账号列表',
          h('span', { className: 'rcs-muted', style: { fontWeight: 400 } },
            `${rows.length} 个${typeof limit === 'number' ? ` / 上限 ${limit}` : ''}；点「启用」切换当前账号`)),
        checkinControls,
        h('div', { className: 'rcs-daily-summary', role: 'status' },
          h('strong', null, `今日已签到 ${counts.get('已签到') || 0}/${rows.length}`),
          ...['可签到', '待确认', '未读取', '需登录', '不可领', '已停用'].filter(text => counts.has(text))
            .map(text => h('span', { key: text }, `${text} ${counts.get(text)}`))),
        h('div', { className: 'rcs-table-wrap' },
          h('table', { className: 'rcs-table fixed' },
            h('colgroup', null, ACCOUNT_COLUMNS.map(([key]) => h('col', { key, className: `rcs-td-${key}` }))),
            h('thead', null, h('tr', null,
              ACCOUNT_COLUMNS.map(([key, title]) => h('th', { key, scope: 'col', className: `rcs-td-${key}` }, title)))),
            h('tbody', null, body))));
    }

    // ── 账号管理页 ────────────────────────────────────────────────

    // 宿主旧版本的提示仍引用「立即签到」，显示时对齐账号行的新按钮文案。
    function checkinText(text) { return String(text ?? '').replaceAll('立即签到', '签到'); }

    function beijingToday() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); }

    // 同一份展示结果用于账号行、按钮、汇总和底部卡片。不能从余额变化或上次未完成推断未签。
    function dailyView(row, checkin, today) {
      const live = row.queryDisabled ? null : (row.daily?.day === today ? row.daily : null);
      const saved = checkin?.accounts?.[row.id];
      const confirmed = saved?.day === today && ['claimed', 'already'].includes(saved.status);
      const checkedAt = live ? row.fetchedAt : null;
      if (live?.status === 'claimed' || confirmed) {
        const points = (live?.status === 'claimed' && live.points) || (confirmed && saved.points);
        return { text: '已签到', cls: 'ok', locked: true, checkedAt: live?.status === 'claimed' ? checkedAt : saved.checkedAt,
          message: `今日积分已领取${points > 0 ? `，到账 +${fmtNum(points)} 积分` : ''}。` };
      }
      if (row.queryDisabled) {
        return { text: '已停用', cls: '', locked: true, message: '账号信息查询已临时关闭。' };
      }
      if (row.token?.expired || row.rejected) return { text: '需登录', cls: 'error', locked: true, message: '请重新登录后再查询今日签到状态。' };
      if (live?.status === 'claimable') return { text: '可签到', cls: 'warn', checkedAt,
        message: `今日${live.points > 0 ? ` +${fmtNum(live.points)} 积分` : '积分'}可领取，请点账号行的「签到」。` };
      if (live?.status === 'unavailable') return { text: '不可领', cls: '', locked: true, checkedAt, message: '当前账号暂不可领取每日积分。' };
      return { text: row.unread ? '未读取' : '待确认', cls: '', checkedAt,
        message: row.unread ? '还未读取今天的签到状态。' : '暂时无法确认今日签到状态，请刷新后再看。' };
    }

    function CheckinCard({ activeRow, checkin, signing }) {
      const badge = activeRow?.dailyView || { text: '未启用', cls: '' };

      const autoOn = checkin?.autoCheckin === true;
      const history = Array.isArray(checkin?.history) ? checkin.history.filter(item => ['claimed', 'already'].includes(item.status)).slice(0, 3) : [];

      return h('section', { className: 'rcs-card', 'aria-label': '每日积分签到' },
        h('h3', null, '每日积分', h('span', { className: `rcs-pill ${badge.cls}` }, badge.text),
          h('span', { className: 'rcs-muted', style: { fontWeight: 400, marginLeft: 'auto' } },
            badge.checkedAt ? `更新于 ${fmtTime(badge.checkedAt)}` : (autoOn ? '启动自动签到已开' : '启动自动签到已关'))),

        h('div', { style: { fontSize: 13, lineHeight: 1.65 } },
          activeRow ? `「${activeRow.label}」${badge.message}` : '没有启用的账号；仍可直接在账号列表签到。'),

        h('div', { id: 'rcs-captcha-mount', style: { minHeight: 0 } }),

        checkin?.persistError
          ? h('div', { className: 'rcs-status warn' }, `签到记录落盘失败：${checkin.persistError}（不影响本次领取）`)
          : null,

        history.length ? h('div', { style: { display: 'grid', gap: 4, borderTop: '1px solid var(--rcs-line)', paddingTop: 8 } },
          h('div', { className: 'rcs-muted' }, '最近签到记录'),
          history.map((item, index) => h('div', {
            key: `${item.checkedAt || ''}-${index}`,
            className: 'rcs-muted',
            style: { color: item.status === 'error' ? 'var(--dsw-alias-state-error-primary)' : undefined },
          }, `${fmtDate(item.checkedAt) || '—'} · ${item.label || '账号'} · 已领取${item.points > 0 ? ` +${fmtNum(item.points)} 积分` : ''}`))) : null,
        signing ? null : h('div', { className: 'rcs-muted', style: { fontSize: 11 } },
          h('a', { href: CLAIM_PAGE, target: '_blank', rel: 'noopener noreferrer', className: 'rcs-picker-link' }, '官网领取页'),
          h('span', null, '（若内嵌验证异常，可去官网「资源用量 › 积分明细」手动领取）')));
    }

    function AccountsPage({ title, onAdd, onSessionChange, onCount, reloadKey, checkinBusy, setCheckinBusy, checkinLock }) {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState('');
      const [loading, setLoading] = React.useState(false);
      const [busy, setBusy] = React.useState('');
      const [probing, setProbing] = React.useState('');
      const [message, setMessage] = React.useState(null);
      const [checkin, setCheckin] = React.useState(null);
      const [runningRow, setRunningRow] = React.useState(null);
      const [checkinMsg, setCheckinMsg] = React.useState(null);
      const [webHelp, setWebHelp] = React.useState(null);
      const [, setDayTick] = React.useState(0);
      const today = beijingToday();
      React.useEffect(() => {
        // 长时间打开的设置页在北京时间零点让昨日标记失效，不在后台发起签到。
        if (!window.setTimeout) return;
        const timer = window.setTimeout(() => setDayTick(n => n + 1), Date.parse(`${today}T00:00:00+08:00`) + 86400050 - Date.now());
        return () => window.clearTimeout(timer);
      }, [today]);
      const verification = React.useRef(null);
      const [checkinUnsupported, setCheckinUnsupported] = React.useState(false);
      const [checkinTrace, setCheckinTrace] = React.useState(readCheckinTrace);
      const traceRef = React.useRef(checkinTrace);
      const version = React.useRef(0);
      const mounted = React.useRef(true);
      const tableRef = React.useRef(null);
      function trace(event, detail) {
        if (!mounted.current || !Object.hasOwn(TRACE_EVENTS, event)) return;
        const next = [...traceRef.current.slice(-(TRACE_LIMIT - 1)), [Date.now(), event, traceNumber(detail)]];
        traceRef.current = next;
        setCheckinTrace(next);
        try { window.sessionStorage?.setItem(TRACE_KEY, JSON.stringify(next)); } catch { /* 仍在本页显示 */ }
      }
      React.useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          verification.current?.abort();
        };
      }, []);

      const load = React.useCallback(async ({ scope = 'active', fresh = false, id = null } = {}) => {
        const request = ++version.current;
        setLoading(scope !== 'one');
        setError('');
        try {
          const result = await loadOverview({ scope, fresh, id });
          if (request !== version.current) return;
          if (result.ok !== true) {
            setError(result.error || '没有读到账号列表，请重新打开设置后重试。');
            return;
          }
          setData(result);
          // 账号数上抛给分区：切到「添加账号」页时文案才说得准。
          onCount?.(result.accounts.length);
        } catch (caught) {
          if (request === version.current) setError(`请求失败：${(caught && caught.message) || caught}`);
        } finally {
          if (request === version.current) setLoading(false);
        }
      }, []);

      /** 只刷新表格里那一行。 */
      const probeOne = React.useCallback(async row => {
        setProbing(row.id);
        setError('');
        try {
          // 单行刷新只替换这一行：别的行保持原样，不会突然变成「旧」。
          const fresh = await loadOverview({ scope: 'one', fresh: true, id: row.id });
          if (fresh && fresh.ok === true) {
            const updated = (fresh.accounts || []).find(entry => entry.id === row.id);
            setData(current => {
              if (!current) return current;
              const accounts = current.accounts.map(entry => (entry.id === row.id && updated
                ? { ...entry, ...updated, cached: false, stale: false, unread: false }
                : entry));
              return {
                ...current,
                checkedAt: fresh.checkedAt || current.checkedAt,
                accounts,
                totals: recount(accounts),
              };
            });
          }
        } catch (caught) {
          setMessage({ text: `刷新「${row.label}」失败：${(caught && caught.message) || caught}`, tone: 'err' });
        } finally {
          setProbing('');
        }
      }, [load]);

      const loadCheckin = React.useCallback(async () => {
        try {
          const result = await getJson('/checkin');
          if (!mounted.current) return;
          if (result && result.ok !== false) setCheckin(result);
        } catch (caught) {
          if (mounted.current && (caught?.status === 404 || /未知接口/.test(caught?.message || ''))) {
            setCheckinUnsupported(true);
          }
        }
      }, []);

      // 打开设置页（或切回本页）时自动刷新一次「当前启用」那一个。
      React.useEffect(() => {
        if (!mounted.current) return;
        setMessage(null);
        void load({ scope: 'active', fresh: true });
        void loadCheckin();
      }, [load, loadCheckin, reloadKey]);

      async function runCheckin(row) {
        if (checkinLock.current || busy || probing || loading || !row?.id || row.dailyView?.locked) return;
        checkinLock.current = true;
        setCheckinBusy('one');
        setRunningRow(row.id);
        setWebHelp(null);
        trace('single');
        const progress = `「${row.label}」`;
        function onRetry(code) {
          if (!mounted.current) return;
          const detail = code === null ? '' : `（SDK 码：${code}）`;
          setCheckinMsg({
            text: `${progress}：验证仍在进行${detail}。请等待滑块出现或刷新后再试。`, tone: 'warn', waiting: true,
          });
        }
        function offerWeb({ message, code, auto }) {
          if (!mounted.current) return;
          const reason = code === null ? message : `${message}（SDK 码：${code}）`;
          setWebHelp({ label: row.label, reason, auto });
          if (!auto) return trace('webManual');
          // 浏览器可能拦截异步弹窗，noopener 也可能返回 null，始终保留可点击的链接。
          trace('webOpen');
          try { window.open(CLAIM_PAGE, '_blank', 'noopener,noreferrer'); }
          catch { trace('webError'); }
        }
        try {
          setCheckinMsg({ text: `${progress}：正在查询今日积分状态…`, tone: 'ok' });
          trace('prepare');
          const first = await getJson('/checkin', { action: 'run', scope: 'one', id: row.id }, trace);
          if (!mounted.current) return;
          if (first.ok !== true || !first.summary) throw new Error(first.error || '签到请求失败。');
          if (first.checkin) setCheckin(first.checkin);
          let result = first.summary.results?.[0];
          if (result) {
            trace(result.ok && result.status === 'already' ? 'already' : 'precheckOther');
          } else {
            const job = first.summary.captchaJobs?.[0];
            if (!job || job.accountId !== row.id) {
              trace('precheckUnexpected');
              throw new Error(`「${row.label}」未返回对应的签到结果。`);
            }
            trace('prepared');
            let lastErr = '安全验证未完成';
            for (let attempt = 0; attempt < 2; attempt += 1) {
              trace('attempt', attempt + 1);
              setCheckinMsg({
                text: `${progress}：正在等待安全验证，若弹出滑块请拖动完成。`, tone: 'ok', waiting: true,
              });
              let captchaParam;
              const controller = new AbortController();
              verification.current = controller;
              try {
                captchaParam = await triggerCaptcha(trace, onRetry, controller.signal);
              } catch (caught) {
                lastErr = (caught && caught.message) || String(caught);
                trace('pause');
                if (!controller.signal.aborted && caught?.webFallback) offerWeb(caught.webFallback);
                break;
              } finally {
                verification.current = null;
              }
              if (!mounted.current) return;
              setWebHelp(null);
              try {
                setCheckinMsg({ text: `${progress}：验证已完成，正在提交领取…`, tone: 'ok' });
                trace('claim');
                const claimed = await getJson('/checkin', { action: 'claim', ticket: job.ticket, captchaParam }, trace);
                if (!mounted.current) return;
                if (claimed.checkin) setCheckin(claimed.checkin);
                if (claimed.ok === true && claimed.result) {
                  trace(claimed.result.status === 'already' ? 'claimAlready' : 'claimed');
                  result = { ...claimed.result, ok: true };
                  break;
                }
                lastErr = claimed.error || '领取未成功';
                trace('claimRejected');
                if (traceNumber(claimed.code) !== null) trace('businessCode', claimed.code);
                if (claimed.retryable !== true) break;
                if (attempt === 0) trace('retry');
              } catch (caught) {
                trace('claimError');
                lastErr = (caught && caught.message) || String(caught);
                break;
              }
            }
            result ??= { message: lastErr, ok: false, status: 'need_captcha' };
          }

          if (!mounted.current) return;
          setRunningRow(null);
          if (result.ok) {
            trace('refresh');
            setCheckinMsg({ text: '正在刷新签到后的积分余额…', tone: 'ok' });
            await probeOne(row);
          }
          if (!mounted.current) return;

          trace('finish', result.ok ? 1 : 0);
          const tone = result.ok ? 'ok' : ['need_captcha', 'not_yet'].includes(result.status) ? 'warn' : 'err';
          setCheckinMsg({ text: `${progress}：${checkinText(result.message)}`, tone });
        } catch (caught) {
          trace('aborted');
          if (mounted.current) setCheckinMsg({ text: `签到失败：${checkinText(caught?.message || caught)}`, tone: 'err' });
          await loadCheckin();
        } finally {
          checkinLock.current = false;
          if (mounted.current) {
            setRunningRow(null);
            setCheckinBusy('');
          }
        }
      }

      async function toggleCheckinAuto(enabled) {
        if (checkinLock.current) return;
        checkinLock.current = true;
        setCheckinBusy('auto');
        setWebHelp(null);
        setCheckinMsg(null);
        trace(enabled ? 'autoOn' : 'autoOff');
        try {
          const result = await getJson('/checkin', { action: 'auto', autoCheckin: enabled === true }, trace);
          if (result.ok !== true) throw new Error(result.error || '保存签到设置失败。');
          trace('autoSaved');
          if (mounted.current) {
            setCheckin(result.checkin || null);
            setCheckinMsg({
              text: enabled ? '已开启：每次启动 DSH 自动检查当前账号积分；待领取时可从账号列表签到。' : '已关闭启动自动签到；仍可从账号列表手动领取。',
              tone: 'ok',
            });
          }
        } catch (caught) {
          trace('autoError');
          if (mounted.current) setCheckinMsg({ text: `设置失败：${(caught && caught.message) || caught}`, tone: 'err' });
        } finally {
          checkinLock.current = false;
          if (mounted.current) setCheckinBusy('');
        }
      }

      const afterMutation = React.useCallback(async (text, tone = 'ok') => {
        setMessage({ text, tone });
        await load({ scope: 'active', fresh: true });
        onSessionChange();
      }, [load, onSessionChange]);

      async function act(row, body, text) {
        if (checkinLock.current) return false;
        setBusy(`${row.id}:${body.action}`);
        setMessage(null);
        try {
          const result = await getJson('/accounts', body);
          if (result.ok !== true) throw new Error(result.error || '账号操作失败。');
          await afterMutation(text);
          return true;
        } catch (caught) {
          setMessage({ text: (caught && caught.message) || String(caught), tone: 'err' });
          return false;
        } finally {
          setBusy('');
        }
      }

      const rows = (data?.accounts ?? []).map(row => ({ ...row, dailyView: dailyView(row, checkin, today) }));
      const oldOverview = data && !data.legacy && !data.today && rows.length > 0 && !rows.some(row => row.daily);
      const activeRow = rows.find(row => row.id === data?.activeId) || null;
      const checkinDisabled = Boolean(checkinBusy || busy || probing || loading);
      const autoOn = checkin?.autoCheckin === true;
      const queryDisabled = data?.queryDisabled === true;
      const checkinControls = checkinUnsupported ? null : h(React.Fragment, null,
        h('div', { className: 'rcs-chooser-actions' },
          h('button', {
            className: 'rcs-btn rcs-batch-off', type: 'button', disabled: true,
            title: '批量签到暂未开放，请使用账号行的「签到」。',
          }, '全部账号签到'),
          h('button', {
            className: 'rcs-btn', type: 'button', 'aria-pressed': autoOn, disabled: Boolean(checkinBusy) || queryDisabled,
            title: '启动时只检查当前账号，不弹安全验证；待领取时可点账号行的「签到」。',
            onClick: () => void toggleCheckinAuto(!autoOn),
          }, autoOn ? '自动签到：开' : '自动签到：关')),
        webHelp ? h('div', { className: 'rcs-claim-help', role: 'alert' },
          h('strong', { className: 'rcs-status warn' }, `「${webHelp.label}」：${webHelp.reason}`),
          h('div', { className: 'rcs-note' }, webHelp.auto ? '若未自动弹出，' : '若滑块仍在，请先关闭，再',
            h('a', { href: CLAIM_PAGE, target: '_blank', rel: 'noopener noreferrer', className: 'rcs-picker-link' }, '点此打开官网领取页'),
            '。请确认官网登录的是同一账号，在「资源用量 → 积分明细」领取。领取后点「刷新全部账号」确认到账。')) : null,
        h('div', { className: 'rcs-chooser-actions' },
          h('div', { className: `rcs-status ${checkinMsg?.tone || ''}`, role: 'status' }, checkinMsg?.text),
          checkinMsg?.waiting ? h('button', {
            className: 'rcs-btn sm', type: 'button', onClick: () => verification.current?.abort(),
          }, '结束等待') : null),
        h(CheckinTrace, { entries: checkinTrace }));
      // 汇总跟着当前 rows 走：单行刷新后不用等下一次整体刷新。
      const totals = rows.length ? recount(rows) : (data?.totals ?? { count: 0, ok: 0, warn: 0, error: 0, expiring: 0, unread: 0 });

      return h(React.Fragment, null,
        h('div', { className: 'rcs-head' },
          h('div', null,
            h('h2', { className: 'rcs-title' }, title),
            h('div', { className: 'rcs-sub' },
              '打开时只查当前账号；刷新全部账号可同步官网领取结果，不会自动签到。')),
          h('div', { className: 'rcs-actions' },
            h('button', { className: 'rcs-btn primary', type: 'button', disabled: Boolean(checkinBusy), onClick: onAdd }, '添加账号'),
            h('button', {
              className: 'rcs-btn', type: 'button', disabled: checkinDisabled,
              title: '逐个核对账号、余额和今天是否领过积分，不发起签到',
              onClick: () => {
                if (checkinLock.current || probing || busy || loading) return;
                setMessage(null);
                setCheckinMsg(null);
                setWebHelp(null);
                void loadCheckin();
                void load({ scope: 'all', fresh: true });
              },
            }, loading ? '刷新中…' : '刷新全部账号'))),

        h(ActivePanel, {
          row: activeRow,
          totals,
          checkedAt: data?.checkedAt,
          blocked: Boolean(checkinBusy),
          onAdd,
          onGoList: () => tableRef.current?.scrollIntoView({ block: 'nearest' }),
        }),

        message
          ? h('div', {
            className: `rcs-status ${message.tone === 'err' ? 'err' : 'ok'}`,
            role: message.tone === 'err' ? 'alert' : 'status',
          }, message.text)
          : null,
        error ? h('div', { className: 'rcs-err', role: 'alert' }, error) : null,
        data?.queryDisabled
          ? h('div', { className: 'rcs-status warn', role: 'status' },
            '账号信息查询已临时关闭：只显示本地保存的账号，不读取昵称、积分和签到状态。')
          : null,
        oldOverview ? h('div', { className: 'rcs-status warn', role: 'status' },
          '当前宿主还没有返回在线签到状态。请重启 DSH，再点「刷新全部账号」。') : null,

        data
          ? h(AccountsTable, {
            rows,
            activeId: data.activeId,
            limit: data.limit,
            busy,
            probing,
            blocked: Boolean(checkinBusy || loading),
            checkinControls,
            checkinDisabled,
            runningRow,
            onCheckin: checkinUnsupported ? null : row => void runCheckin(row),
            legacy: data.legacy === true,
            sectionRef: tableRef,
            onProbe: row => { if (!checkinLock.current) void probeOne(row); },
            onActivate: row => void act(row, { action: 'activate', id: row.id },
              `已启用「${row.label}」，后续小浣熊请求都用这个账号。`),
            onRemove: row => void act(row, { action: 'remove', id: row.id },
              `已移除「${row.label}」，它保存的凭据一并删除。`),
          })
          : loading ? h('div', { className: 'rcs-empty', role: 'status' }, '正在读取账号…') : null,

        checkinUnsupported ? null : h(CheckinCard, { activeRow, checkin, signing: checkinBusy === 'one' }),

        h('div', { className: 'rcs-note' },
          '同一个账号重新登录只会更新它自己那一条（旧凭据直接丢弃）；换一个账号登录就新增一条，'
          + '原来的账号都留着，点「启用」即可切回去。'),

        // 旧宿主只能读到「当前启用」那一个的上游数据，把这件事说明白，
        // 免得用户以为别的账号没有积分。
        data?.legacy
          ? h('div', { className: 'rcs-note' },
            '宿主进程还是旧版本：目前只能读取「使用中」那个账号的积分与状态；',
            '重启 DSH 后，表格每一行都会各自显示昵称、积分与有效期。')
          : null);
    }

    // ── 添加账号页 ────────────────────────────────────────────────

    const DESKTOP_STATE = {
      unavailable: { text: '未找到桌面端登录文件', tone: '' },
      same: { text: '与当前账号一致', tone: 'ok' },
      applied: { text: '已接入', tone: 'ok' },
      pending: { text: '有新登录态待接入', tone: 'warn' },
      other: { text: '可接入', tone: 'warn' },
      idle: { text: '未接入', tone: '' },
    };

    const LOGIN_PHASE = {
      idle: '',
      pending: '等待浏览器完成授权…',
      exchanging: '正在接入登录态…',
      done: '登录成功。',
      error: '',
      expired: '',
      cancelled: '',
    };

    function DesktopPanel({ onDone }) {
      const [desktop, setDesktop] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState(null);
      const [failed, setFailed] = React.useState('');

      const load = React.useCallback(async () => {
        try {
          const result = await getJson('/sync');
          if (result && result.ok) { setDesktop(result.desktop); setFailed(''); }
          else { setDesktop(null); setFailed((result && result.error) || '桌面端同步状态不可用。'); }
        } catch (error) {
          setDesktop(null);
          setFailed((error && error.message) || '桌面端同步状态不可用。');
        }
      }, []);
      React.useEffect(() => { void load(); }, [load]);
      // 读不到就别整张卡消失 —— 用户会以为「从桌面端接入」这个功能没了。
      if (!desktop) {
        return h('section', { className: 'rcs-card', 'aria-labelledby': 'rcs-desktop-title' },
          h('h3', { id: 'rcs-desktop-title' },
            h('span', null, '从桌面端接入'),
            h('span', { className: 'rcs-pill' }, failed ? '不可用' : '读取中')),
          h('div', { className: 'rcs-note' }, failed || '正在读取桌面端登录态…'));
      }

      const state = DESKTOP_STATE[desktop.state] || DESKTOP_STATE.idle;
      const canApply = desktop.found && desktop.state !== 'same';
      const otherAccount = desktop.state === 'other';

      async function send(body) {
        const result = await getJson('/sync', body);
        if (!result.ok) throw new Error(result.error || '桌面端同步失败。');
        return result;
      }

      async function apply() {
        setBusy('apply');
        setNote(null);
        try {
          const result = await send({ action: 'apply' });
          const applied = result.applied;
          setNote({
            text: applied
              ? (applied.replaced
                ? `已用桌面端的新凭据更新「${applied.label}」${applied.active ? '，当前使用它。' : '，当前账号保持不变。'}`
                : `已把桌面端登录态保存到账号列表「${applied.label}」${applied.active ? '，并设为当前账号。' : '，当前账号保持不变。'}`)
              : '桌面端登录态已经是最新，无需接入。',
          });
          await load();
          await onDone();
        } catch (error) {
          setNote({ error: true, text: `接入失败：${(error && error.message) || error}` });
        } finally { setBusy(''); }
      }

      async function toggle(next) {
        setBusy('auto');
        setNote(null);
        try {
          const result = await send({ action: 'auto', autoApply: next });
          setNote({
            text: result && result.autoApply
              ? '已开启自动跟随：桌面端是当前账号的新凭据时自动更新；账号不同时只提示，不自动接入。'
              : '已关闭自动跟随：需要时点「立即接入」。',
          });
          await load();
        } catch (error) {
          setNote({ error: true, text: `保存失败：${(error && error.message) || error}` });
        } finally { setBusy(''); }
      }

      const detail = (() => {
        if (!desktop.found) return desktop.message || '桌面端没登录过，或登录文件不在默认位置。';
        if (desktop.state === 'same') return `桌面端更新于 ${fmtDate(desktop.updatedAt)}；与当前账号是同一份凭据。`;
        if (desktop.state === 'applied') return `已接入（桌面端更新于 ${fmtDate(desktop.updatedAt)}）。`;
        if (otherAccount) return `桌面端登录态与当前启用的账号不同（更新于 ${fmtDate(desktop.updatedAt)}）。点「接入」会把它保存到账号列表，不会改动当前账号。`;
        if (desktop.state === 'pending') return `桌面端更新于 ${fmtDate(desktop.updatedAt)}，有可接入的新凭据。`;
        return `桌面端更新于 ${fmtDate(desktop.updatedAt)}，比当前账号的凭据旧，未接入。`;
      })();

      return h('section', { className: 'rcs-card', 'aria-labelledby': 'rcs-desktop-title' },
        h('h3', { id: 'rcs-desktop-title' },
          h('span', null, '从桌面端接入'),
          h('span', { className: `rcs-pill${state.tone ? ` ${state.tone}` : ''}` }, state.text)),
        h('div', { className: 'rcs-note' }, detail),
        desktop.found && typeof desktop.daysLeft === 'number'
          ? h('div', { className: 'rcs-note' }, `这份登录态有效期至 ${fmtDate(desktop.expiresAt)}（剩 ${desktop.daysLeft} 天）。`)
          : null,
        h('div', { className: 'rcs-chooser-actions' },
          h('button', {
            className: `rcs-btn${canApply ? ' primary' : ''}`, type: 'button',
            disabled: !canApply || Boolean(busy), onClick: () => void apply(),
          }, busy === 'apply' ? '接入中…' : otherAccount ? '接入' : '立即接入'),
          h('label', { className: 'rcs-note', style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox', checked: desktop.enabled !== false, disabled: Boolean(busy),
              onChange: event => void toggle(event.target.checked),
            }),
            '自动跟随桌面端登录')),
        h('div', { className: 'rcs-note' },
          '宿主读取桌面端的登录文件 ', h('code', null, desktop.file || 'auth.json'),
          '；自动跟随只同步当前账号的新凭据，账号不同时等你点「接入」。'),
        note ? h('div', { className: `rcs-status ${note.error ? 'err' : 'ok'}`, role: note.error ? 'alert' : 'status' }, note.text) : null);
    }

    function LoginPanel({ onDone, hasAccounts }) {
      const [phase, setPhase] = React.useState('idle');
      const [message, setMessage] = React.useState('');
      const [url, setUrl] = React.useState('');
      const [target, setTarget] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const poll = React.useRef(null);
      // onDone 是父组件每次渲染新建的函数；用 ref 读取最新的那份，不放进 check 的依赖。
      // 否则 done → onDone → 父组件重渲染 → check 变化 → 再查一次 done 会无限循环。
      const onDoneRef = React.useRef(onDone);
      onDoneRef.current = onDone;
      // 同一次 done 只通知父组件一次；新一轮登录进入 pending/exchanging 时再解锁。
      const notified = React.useRef(false);

      const stopPolling = React.useCallback(() => {
        if (poll.current) { clearInterval(poll.current); poll.current = null; }
      }, []);

      const check = React.useCallback(async () => {
        try {
          const result = await getJson('/login');
          setPhase(result.phase || 'idle');
          setMessage(result.message || '');
          setTarget(result.target || null);
          if (result.phase === 'done') {
            stopPolling();
            if (!notified.current) {
              notified.current = true;
              await onDoneRef.current();
            }
          } else {
            if (result.phase === 'pending' || result.phase === 'exchanging') notified.current = false;
            else stopPolling();
          }
          return result.phase;
        } catch { stopPolling(); }
      }, [stopPolling]);

      const watch = React.useCallback(() => {
        stopPolling();
        poll.current = setInterval(() => { void check(); }, 2000);
      }, [check, stopPolling]);

      React.useEffect(() => {
        let mounted = true;
        void check().then(result => { if (mounted && (result === 'pending' || result === 'exchanging')) watch(); });
        return () => { mounted = false; stopPolling(); };
      }, [check, stopPolling, watch]);

      async function start() {
        setBusy(true);
        setMessage('');
        try {
          const result = await getJson('/login', { action: 'start' });
          setPhase(result.phase || 'pending');
          if (result.url) {
            setUrl(result.url);
            window.open(result.url, '_blank', 'noopener,noreferrer');
          } else if (result.reused) {
            setMessage('上一次登录还在等浏览器确认，可点「重新打开授权页」。');
          } else {
            setMessage('没有拿到授权地址，请重试。');
          }
          if (result.phase === 'pending' || result.phase === 'exchanging') {
            notified.current = false;
            watch();
          }
        } catch (error) {
          setMessage(`发起失败：${(error && error.message) || error}`);
        } finally { setBusy(false); }
      }

      async function cancel() {
        setBusy(true);
        try {
          const result = await getJson('/login', { action: 'cancel' });
          setPhase(result.phase || 'idle');
          setMessage(result.message || '');
          if (result.phase !== 'pending' && result.phase !== 'exchanging') stopPolling();
        } catch (error) {
          setMessage(`取消失败：${(error && error.message) || error}`);
        } finally { setBusy(false); }
      }

      const active = phase === 'pending' || phase === 'exchanging';
      const tone = phase === 'done' ? 'ok' : (phase === 'error' || phase === 'expired' ? 'err' : active ? 'dirty' : '');
      const line = message || LOGIN_PHASE[phase] || '';

      return h('section', { className: 'rcs-card', 'aria-labelledby': 'rcs-login-title' },
        h('h3', { id: 'rcs-login-title' }, '网页登录',
          h('span', { className: 'rcs-muted', style: { fontWeight: 400 } }, '推荐')),
        h('div', { className: 'rcs-note' },
          '在浏览器里登录小浣熊并授权，拿到的登录态会写进账号列表：',
          '同一个账号换一份新凭据（旧的直接丢弃），不同账号各存一条，原有账号都不受影响。'),
        h('div', { className: 'rcs-note' },
          '已有启用的账号时，添加不会切换它；需要换用时到账号列表点「启用」。'),
        h('div', { className: 'rcs-chooser-actions' },
          h('button', {
            className: `rcs-btn${active ? '' : ' primary'}`, type: 'button', disabled: busy,
            onClick: () => void start(),
          }, busy ? '处理中…' : active ? '重新打开授权页' : '网页登录'),
          active ? h('button', { className: 'rcs-btn', type: 'button', disabled: busy, onClick: () => void cancel() }, '取消') : null,
          phase === 'pending' && url
            ? h('a', { className: 'rcs-picker-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, '打开授权页（也可复制链接）↗')
            : null),
        line ? h('div', { className: `rcs-status ${tone}`, role: tone === 'err' ? 'alert' : 'status' }, line) : null);
    }

    function AddAccountPage({ title, onDone, hasAccounts, onBack }) {
      return h(React.Fragment, null,
        h('div', { className: 'rcs-head' },
          h('div', null,
            h('h2', { className: 'rcs-title' }, title),
            h('div', { className: 'rcs-sub' }, '在这里添加账号；可在账号管理页启用、签到和移除。')),
          h('div', { className: 'rcs-actions' },
            h('button', { className: 'rcs-btn', type: 'button', onClick: onBack }, '← 回到账号列表'))),
        h(LoginPanel, { onDone, hasAccounts }),
        h(DesktopPanel, { onDone }),
        h('div', { className: 'rcs-card' },
          h('h3', null, '说明'),
          h('div', { className: 'rcs-note' },
            h('div', null, '· 账号名默认跟随上游昵称，刷新账号时自动更新。'),
            h('div', null, '· 凭据有效期 30 天，到期前重新走一次网页登录即可换新。'),
            h('div', null, '· 最多保存 ', h('code', null, '16'), ' 个账号。'),
            h('div', null, '· 手工粘贴 token 的入口已移除：网页登录和桌面端接入已经覆盖全部情况。'))));
    }

    // ── 模型管理页 ────────────────────────────────────────────────

    function ModelsCard({ models, enabled, onToggle, saving, dirty, limitError, ready, savedOverrides, limitTexts, onLimitChange }) {
      const [showAll, setShowAll] = React.useState(false);
      const all = Array.isArray(models) ? models : [];
      if (!all.length) {
        return h('div', { className: 'rcs-card' }, h('h3', null, '模型目录'), h('div', { className: 'rcs-empty' }, '模型目录暂不可用'));
      }
      const visible = all.filter((m) => m.visible);
      const shown = showAll ? all : visible;
      const hiddenCount = all.length - visible.length;
      // 空勾选 = 不限制，界面上按「可见模型全选」显示，避免看起来像什么都没开。
      // 隐藏模型是桌面端内部路由，不提供勾选，显示为未勾选 + 不可勾选。
      const checked = enabled.length === 0 ? null : new Set(enabled);
      const isOn = (m) => m.visible === true && (checked === null || checked.has(m.id));
      const limitText = (m, field) => {
        const draft = limitTexts && limitTexts[m.id] ? limitTexts[m.id][field] : undefined;
        if (draft !== undefined) return draft;
        const saved = savedOverrides && savedOverrides[m.id] ? savedOverrides[m.id][field] : undefined;
        return saved === undefined ? '' : formatCapacity(saved);
      };
      const rows = shown.map((m) => {
        let pill = h('span', { className: 'rcs-pill' }, '正常');
        if (m.billingStatus === 'limited_free' || m.effectiveMultiplier === 0) pill = h('span', { className: 'rcs-pill free' }, '限免');
        else if (m.billingStatus === 'discount') pill = h('span', { className: 'rcs-pill disc' }, '折扣');
        const effStrong = (m.effectiveMultiplier !== null && m.multiplier !== null && m.effectiveMultiplier < m.multiplier) || m.effectiveMultiplier === 0;
        const hidden = m.visible !== true;
        const on = isOn(m);
        const limitInput = (field, label) => h('input', {
          className: 'rcs-limit',
          type: 'text',
          inputMode: 'numeric',
          value: limitText(m, field),
          placeholder: m[field] === null || m[field] === undefined ? '默认' : formatCapacity(m[field]),
          disabled: saving || !ready || hidden,
          'aria-label': `${label} ${m.label || m.id}`,
          title: hidden ? '隐藏模型仅供查看' : `留空跟随上游默认${m[field] ? `（${formatCapacity(m[field])}）` : ''}`,
          onChange: (event) => { if (!hidden) onLimitChange(m.id, field, event.target.value) },
        });
        return h('tr', { key: m.id, className: hidden ? 'off' : on ? 'on' : undefined },
          h('td', null,
            h('label', { className: 'rcs-check', title: hidden ? '隐藏模型仅供查看，不能进入模型选择栏' : undefined },
              h('input', {
                type: 'checkbox',
                checked: on,
                disabled: saving || !ready || hidden,
                'aria-label': `在模型选择栏显示 ${m.label || m.id}`,
                onChange: (event) => { if (!hidden) onToggle(m.id, event.target.checked) },
              }))),
          h('td', null,
            h('code', null, m.id),
            h('div', { className: 'rcs-muted', style: { marginTop: 2 } }, m.label)),
          h('td', null, fmtMult(m.multiplier)),
          h('td', { style: { fontWeight: effStrong ? 700 : 400, color: effStrong ? 'var(--dsw-alias-state-success-primary)' : 'inherit' } }, fmtMult(m.effectiveMultiplier)),
          h('td', null, pill, m.billingNote ? h('div', { className: 'rcs-muted', style: { marginTop: 2 } }, m.billingNote) : null),
          h('td', null, limitInput('contextWindow', '上下文窗口')),
          h('td', null, limitInput('maxTokens', '最大输出量')),
          h('td', null, m.vision ? '是' : ''),
          h('td', null, m.thinking && m.thinking.supported ? (m.thinking.canDisable ? '可关' : '常开') : '—'));
      });
      const onCount = checked === null ? visible.length : visible.filter((m) => checked.has(m.id)).length;
      return h('div', { className: 'rcs-card' },
        h('h3', null, '模型目录',
          h('span', { className: 'rcs-muted', style: { fontWeight: 400 } },
            `共 ${all.length} 个，可见 ${visible.length} 个；已勾选 ${onCount} 个进入模型选择栏`)),
        h('div', { className: 'rcs-table-wrap' },
          h('table', { className: 'rcs-table' },
            h('thead', null, h('tr', null,
              h('th', { key: 'pick', title: '勾选的可见模型才会出现在模型选择栏；隐藏模型不可勾选' }, '选'),
              ['模型', '标价倍率', '实际倍率', '状态', '上下文', '最大输出', '视觉', '思考档'].map((title) => h('th', { key: title }, title)))),
            h('tbody', null, rows))),
        h('div', { className: 'rcs-savebar' },
          h('button', {
            type: 'button',
            className: 'rcs-btn primary',
            disabled: saving || !ready || !dirty || Boolean(limitError),
            onClick: () => onToggle(null, null),
          }, saving ? '保存中…' : '保存'),
          h('span', { className: dirty ? 'rcs-status dirty' : 'rcs-muted' },
            !ready ? '等待读取已保存的配置' : dirty ? '有未保存的改动' : '模型设置与选择栏一致'),
          h('span', { className: 'rcs-muted' }, '｜'),
          h('button', {
            type: 'button',
            className: 'rcs-btn',
            disabled: saving || !ready,
            onClick: () => onToggle('__all__', true),
          }, '全选'),
          h('button', {
            type: 'button',
            className: 'rcs-btn',
            disabled: saving || !ready,
            title: '清空勾选 = 不限制，模型选择栏显示全部可用模型',
            onClick: () => onToggle('__none__', false),
          }, '恢复默认')),
        hiddenCount > 0
          ? h('button', { type: 'button', className: 'rcs-btn', onClick: () => setShowAll((value) => !value) },
            showAll ? '只看可见模型' : `显示全部（含 ${hiddenCount} 个隐藏，不可勾选）`)
          : null,
        limitError ? h('div', { className: 'rcs-status err', role: 'alert' }, limitError) : null,
        h('div', { className: 'rcs-note' },
          '勾选并保存后写进小浣熊适配器的 ', h('code', null, 'enabledModels'), ' 配置；适配器随之重启，模型选择栏会自动刷新。',
          '未勾选任何可见模型时视为不限制（显示目录里的全部可见模型）；隐藏模型不可勾选，也不会进入模型选择栏。',
          h('br'),
          '上下文窗口 / 最大输出量可填 token 数或 512K、64K、1M 这类写法，留空跟随上游默认；改完与勾选一起点「保存」生效。'));
    }

    function ModelPage({ title, active, revision, openAccounts }) {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState('');
      const [loading, setLoading] = React.useState(false);
      const [ready, setReady] = React.useState(false);
      /** 已落盘的勾选（空数组 = 不限制）。 */
      const [enabled, setEnabled] = React.useState([]);
      /** 未保存的草稿；null 表示与已落盘一致。 */
      const [draft, setDraft] = React.useState(null);
      /** 已落盘的容量覆盖（模型 id → { contextWindow?, maxTokens? }，正整数 token）。 */
      const [overrides, setOverrides] = React.useState({});
      /** 编辑中的容量文本；空字符串表示清空该字段的覆盖。 */
      const [limitTexts, setLimitTexts] = React.useState({});
      const [saving, setSaving] = React.useState(false);
      const [saveMsg, setSaveMsg] = React.useState(null);
      const requestVersion = React.useRef(0);

      const load = React.useCallback(async () => {
        const version = ++requestVersion.current;
        setLoading(true);
        setError('');
        try {
          const result = await getJson('/models');
          if (requestVersion.current !== version) return;
          setData(result);
          if (result.ok === false) setError(result.error || '读取模型目录失败');
        } catch (caught) {
          if (requestVersion.current === version) setError(`请求失败：${(caught && caught.message) || caught}`);
        } finally {
          if (requestVersion.current === version) setLoading(false);
        }
      }, []);

      /** 读回已保存的勾选；不覆盖正在编辑的草稿。 */
      const loadSelection = React.useCallback(async () => {
        setReady(false);
        try {
          const result = await getJson('/selection');
          if (result && result.ok) {
            setEnabled(Array.isArray(result.enabledModels) ? result.enabledModels : []);
            setOverrides(cleanOverrides(result.modelOverrides));
            setLimitTexts({});
            setReady(true);
          } else if (result && result.error) setSaveMsg({ tone: 'err', text: result.error });
        } catch (caught) {
          setSaveMsg({ tone: 'err', text: `读取勾选失败：${(caught && caught.message) || caught}` });
        }
      }, []);

      const lastRevision = React.useRef(null);
      React.useEffect(() => {
        if (!active || lastRevision.current === revision) return;
        lastRevision.current = revision;
        setData(null);
        void load();
        void loadSelection();
      }, [active, revision, load, loadSelection]);

      // 草稿为空数组代表「全不选」，与「不限制」在落盘层同义，这里保持一致。
      const current = draft === null ? enabled : draft;
      const selectionDirty = draft !== null && !sameSet(draft, enabled);
      const overridesDraft = buildOverrides(limitTexts, overrides);
      const limitError = overridesDraft.error;
      const limitsDirty = !limitError && Object.keys(limitTexts).length > 0
        && !sameOverrides(overridesDraft.value, overrides);
      const dirty = selectionDirty || limitsDirty;

      const onLimitChange = React.useCallback((id, field, text) => {
        setSaveMsg(null);
        setLimitTexts((previous) => ({ ...previous, [id]: { ...(previous[id] || {}), [field]: text } }));
      }, []);

      /** 勾选变化 / 全选 / 全不选 / 保存，都由这一个入口处理。 */
      const onToggle = React.useCallback((id, next) => {
        setSaveMsg(null);
        if (id === null) {
          if (overridesDraft.error) {
            setSaveMsg({ tone: 'err', text: overridesDraft.error });
            return;
          }
          const payload = { enabledModels: current, modelOverrides: overridesDraft.value };
          setSaving(true);
          getJson('/selection', payload)
            .then(result => {
              if (!result.ok) throw new Error(result.error || '未能保存模型设置。');
              const saved = Array.isArray(result.enabledModels) ? result.enabledModels : payload.enabledModels;
              const savedOverrides = result.modelOverrides !== undefined
                ? cleanOverrides(result.modelOverrides) : payload.modelOverrides;
              setEnabled(saved);
              setDraft(null);
              setOverrides(savedOverrides);
              setLimitTexts({});
              setSaveMsg({ tone: 'ok', text: `已保存 ${saved.length || '全部'} 个模型与容量设置；模型选择栏已刷新。` });
            })
            .catch((caught) => {
              setSaveMsg({ tone: 'err', text: `保存失败：${(caught && caught.message) || caught}` });
            })
            .finally(() => setSaving(false));
          return;
        }
        if (id === '__all__' || id === '__none__') {
          const all = (data && Array.isArray(data.models) ? data.models : []).filter((m) => m.visible).map((m) => m.id);
          setDraft(id === '__all__' ? all : []);
          return;
        }
        // 「不限制」时第一次点勾选：以可见模型为基准展开。隐藏模型是桌面端内部路由，
        // 不能勾选，旧配置里若混进隐藏模型 id 也顺手剔除。
        const catalog = data && Array.isArray(data.models) ? data.models : [];
        const hiddenIds = new Set(catalog.filter((m) => m.visible !== true).map((m) => m.id));
        const base = new Set((current.length === 0
          ? catalog.filter((m) => m.visible === true).map((m) => m.id)
          : current).filter((id) => !hiddenIds.has(id)));
        if (next) base.add(id); else base.delete(id);
        setDraft([...base]);
      }, [current, data, overridesDraft]);

      return h(React.Fragment, null,
        h('div', { className: 'rcs-head' },
          h('div', null,
            h('h2', { className: 'rcs-title' }, title),
            h('div', { className: 'rcs-sub' }, '查看当前账号的模型目录、倍率，并设置哪些模型出现在对话的模型选择栏。',
              data?.checkedAt ? h(React.Fragment, null, h('br'), `最后检查：${fmtDate(data.checkedAt)}`) : null)),
          h('div', { className: 'rcs-actions' },
            h('button', { type: 'button', className: 'rcs-btn', disabled: loading,
              onClick: () => { void load(); void loadSelection(); } }, loading ? '读取中…' : '刷新'))),
        data?.noCredential
          ? h('div', { className: 'rcs-card' },
            h('div', { role: 'status' }, '登录小浣熊后即可查看模型目录。'),
            h('div', null, h('button', { className: 'rcs-btn primary', type: 'button', onClick: openAccounts }, '前往账号管理')))
          : error ? h('div', { className: 'rcs-err', role: 'alert' }, error) : null,
        !data && loading ? h('div', { className: 'rcs-empty', role: 'status' }, '正在读取模型目录…') : null,
        data?.ok ? h(ModelsCard, {
          models: data.models,
          enabled: current,
          onToggle,
          saving,
          dirty,
          limitError,
          ready,
          savedOverrides: overrides,
          limitTexts,
          onLimitChange,
        }) : null,
        saveMsg
          ? h('div', { className: saveMsg.tone === 'ok' ? 'rcs-status ok' : 'rcs-status err', role: 'status' }, saveMsg.text)
          : null);
    }

    // ── 设置分区 ──────────────────────────────────────────────────

    function RaccoonStatusSection({ t }) {
      const [page, setPage] = React.useState('accounts');
      const [revision, setRevision] = React.useState(0);
      // 三态：null = 还不知道（还没读到账号簿），true/false = 读到了。
      // 不能默认 false —— 那会让已有账号的人看到「还没有账号…」。
      const [hasAccounts, setHasAccounts] = React.useState(null);
      const [reloadKey, setReloadKey] = React.useState(0);
      const [checkinBusy, setCheckinBusy] = React.useState('');
      const checkinLock = React.useRef(false);
      const accountsButton = React.useRef(null);
      const notify = React.useCallback(() => setRevision(value => value + 1), []);

      // 切回账号页时也让账号页自己再刷一次「当前启用」那一个。
      const go = React.useCallback(next => {
        if (checkinLock.current) return;
        setPage(next);
        if (next === 'accounts') setReloadKey(value => value + 1);
      }, []);

      // 挂载时直接问一次账号簿：切到「添加账号」页之前就知道有没有账号，
      // 免得文案说反。
      const onCount = React.useCallback(count => setHasAccounts(count > 0), []);

      return h('div', { className: 'rcs-root' },
        h('nav', { className: 'rcs-pages', 'aria-label': t('section') }, ['accounts', 'add', 'models'].map(key =>
          h('button', {
            key, type: 'button', className: 'rcs-btn', 'aria-pressed': page === key,
            disabled: Boolean(checkinBusy),
            'aria-controls': `rcs-page-${key}`,
            ref: key === 'accounts' ? accountsButton : undefined,
            onClick: () => go(key),
          }, t(key)))),
        h('section', { id: 'rcs-page-accounts', className: 'rcs-page', hidden: page !== 'accounts', 'aria-label': t('accounts') },
          h(AccountsPage, {
            title: t('accounts'),
            reloadKey,
            checkinBusy,
            setCheckinBusy,
            checkinLock,
            onAdd: () => go('add'),
            onSessionChange: notify,
            onCount,
          })),
        h('section', { id: 'rcs-page-add', className: 'rcs-page', hidden: page !== 'add', 'aria-label': t('add') },
          h(AddAccountPage, {
            title: t('add'),
            hasAccounts: hasAccounts === true,
            onBack: () => { go('accounts'); accountsButton.current?.focus(); },
            onDone: async () => {
              notify();
              setHasAccounts(true);
              setReloadKey(value => value + 1);
            },
          })),
        h('section', { id: 'rcs-page-models', className: 'rcs-page', hidden: page !== 'models', 'aria-label': t('models') },
          h(ModelPage, {
            title: t('models'), active: page === 'models', revision,
            openAccounts: () => { go('accounts'); accountsButton.current?.focus(); },
          })));
    }

    function SectionIcon(props) {
      const size = (props && Number(props.size)) || 16;
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M4.2 9.4c0-1.6 1.3-2.9 2.9-2.9h9.8c1.6 0 2.9 1.3 2.9 2.9v5.2c0 1.6-1.3 2.9-2.9 2.9H7.1a2.9 2.9 0 0 1-2.9-2.9Z' }),
        h('path', { d: 'M7.6 8.2 6 5.4M16.4 8.2 18 5.4' }),
        h('circle', { cx: 9.3, cy: 12, r: 1.15, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 14.7, cy: 12, r: 1.15, fill: 'currentColor', stroke: 'none' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dict = {
          zh: { section: '小浣熊', accounts: '账号管理', add: '添加账号', models: '模型管理' },
          en: { section: 'Raccoon', accounts: 'Accounts', add: 'Add account', models: 'Models' },
        };
        ctx.effect(() => ctx.locale.register(NS, dict), 'raccoon-status: locale dictionaries');
        const t = ctx.locale.bind(NS);

        ctx.effect(() => {
          const style = document.createElement('style');
  style.dataset.plugin = 'dsh-raccoon';
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => { if (style.parentNode) style.parentNode.removeChild(style); };
        }, 'raccoon-status: styles');

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION,
          order: 18,
          label: () => t('section'),
          locale: NS,
        }, () => h(RaccoonStatusSection, { t })));

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION,
        }, SectionIcon));
      },
    };
  },
});
