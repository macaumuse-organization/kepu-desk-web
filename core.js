// 审稿台网页的纯函数（不碰网络、不碰页面）：仓库文件树 → 每集状态；node 也能跑（desk/check.mjs 钉住）。
// 仓库布局见 pipeline/desk.py 开头：tasks/<阶段>/<片子>/page.html、claims/<阶段>/<片子>.json、results/<阶段>/<片子>/<账号>.json、imported/<阶段>/<片子>.json

// 顺序就是流程（11-12 用户定）：挑版本（哪段想改当场改）→ 配音前对着文字细改 → 配音 → 听评
export const STAGES = { pick: '三选一', edit: '细改', listen: '听评' };
export const STAGE_HINT = {
  pick: '三版并排，每一栏顶上写着是哪一版：每一段点那一栏的「用这版」，想改字当场改',
  edit: '配音之前对着整篇文字改：点哪句改哪句，改定了才去配音',
  listen: '对着配音听：有没有念错、停顿不对，最后的微调；画面风格默认「自由发挥」，想固定用某一种再点',
};
export const STALE_HOURS = 12; // 认领超过这么久没交，别人可以直接接手
export const NO_DOMAIN = '其他';

/** git/trees?recursive=1 的 tree 数组 → { tasks, claims, results, imported, texts, sha }（前四样按阶段 → 片子；texts：三选一各小集的文字版 tasks/pick/<片子>/text.json，片子 → 路径） */
export function parseTree(entries) {
  const t = { tasks: {}, claims: {}, results: {}, imported: {}, texts: {}, sha: {} };
  for (const st of Object.keys(STAGES)) {
    t.tasks[st] = {};
    t.claims[st] = {};
    t.results[st] = {};
    t.imported[st] = {};
  }
  for (const e of entries || []) {
    if (!e || e.type !== 'blob' || typeof e.path !== 'string') continue;
    t.sha[e.path] = e.sha;
    const p = e.path.split('/');
    if (!STAGES[p[1]]) continue;
    if (p[0] === 'tasks' && p.length === 4 && p[3] === 'page.html') t.tasks[p[1]][p[2]] = { page: e.path, pageSha: e.sha, metaSha: '' };
    else if (p[0] === 'tasks' && p[1] === 'pick' && p.length === 4 && p[3] === 'text.json') t.texts[p[2]] = e.path;
    else if (p[0] === 'claims' && p.length === 3 && p[2].endsWith('.json')) t.claims[p[1]][p[2].slice(0, -5)] = e.path;
    else if (p[0] === 'results' && p.length === 4 && p[3].endsWith('.json')) (t.results[p[1]][p[2]] = t.results[p[1]][p[2]] || []).push(p[3].slice(0, -5));
    else if (p[0] === 'imported' && p.length === 3 && p[2].endsWith('.json')) t.imported[p[1]][p[2].slice(0, -5)] = e.path;
  }
  for (const st of Object.keys(STAGES)) {
    for (const pid of Object.keys(t.tasks[st])) t.tasks[st][pid].metaSha = t.sha[`tasks/${st}/${pid}/meta.json`] || '';
    for (const pid of Object.keys(t.results[st])) t.results[st][pid].sort();
  }
  return t;
}

/** 片子排序：先按领域、再按集号、再按上中下、再按名字 */
const PART_ORDER = { 上: 1, 中: 2, 下: 3 };
export function sortKey(pid, ep) {
  const e = ep || {};
  return [String(e.domain || ''), String(e.episode || ''), PART_ORDER[e.part] || 9, pid];
}

/** 一行属于哪个领域（没标的归「其他」） */
export function domainOf(r) {
  return ((r && r.ep) || {}).domain || NO_DOMAIN;
}

/** 这些行里有哪几个领域（去重、排好序；「其他」放最后）。order（desk.json 的 domain_order，11-21）里列了的按它排，没列的按名字排在后面 */
export function domainsOf(rs, order = []) {
  const rank = (d) => { const i = (order || []).indexOf(d); return i < 0 ? Infinity : i; };
  const ds = [...new Set(rs.map(domainOf))].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  return ds.filter((d) => d !== NO_DOMAIN).concat(ds.includes(NO_DOMAIN) ? [NO_DOMAIN] : []);
}
function cmp(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

/** 一个阶段的每一行：state = imported（已导入流水线）/ done（有人交了）/ mine（我在做）/ taken（别人在做）/ free（没人做） */
export function rows(tree, desk, claimInfo, me, stage) {
  const eps = (desk && desk.episodes) || {};
  const pids = Object.keys((tree && tree.tasks[stage]) || {});
  pids.sort((a, b) => cmp(sortKey(a, eps[a]), sortKey(b, eps[b])));
  return pids.map((pid) => {
    const hasClaim = !!tree.claims[stage][pid];
    const info = (claimInfo || {})[`${stage}/${pid}`];
    const claim = hasClaim ? info || { by: '', at: '' } : null;
    const results = (tree.results[stage][pid] || []).slice();
    const imported = !!tree.imported[stage][pid];
    let state = 'free';
    if (imported) state = 'imported';
    else if (results.length) state = 'done';
    else if (claim) state = claim.by && claim.by === me ? 'mine' : 'taken';
    return { stage, pid, ep: eps[pid] || {}, claim, results, imported, mineDone: results.includes(me), state };
  });
}

export const STATE_NAME = { imported: '已导入', done: '已完成', mine: '我在做', taken: '有人在做', free: '没人做' };

/** 这一集现在锁没锁、谁能解（11-20 用户定：一集有人交过，别人只能看、不能再交；只有交的人自己能清空，管理员谁的都能清、谁的认领都能放）。
 *  r = rows() 的一行；admins = desk.json 里的管理员账号。回：
 *    locked = 我不能交；why = 'imported'（已导入流水线，谁也不能再交）/ 'done'（别人交过）/ 'taken'（别人正在做，认领还没过期）；by = 是谁
 *    canClear = 我能清空这一集交上来的（自己交的，或者我是管理员；已导入的在网页上谁也清不了）
 *    canRelease = 我能放掉这一集的认领（自己认领的，或者我是管理员；已经有人交了就走清空）
 *  认领超过 STALE_HOURS 没交算过期，别人可以接手（不然随手点开一集就把它锁死了）。 */
export function lockOf(r, me, admins = [], now = Date.now()) {
  const results = (r && r.results) || [];
  const admin = (admins || []).includes(me);
  const others = results.filter((k) => k !== me);
  const claimBy = (r && r.claim && r.claim.by) || '';
  let locked = false;
  let why = '';
  let by = '';
  if (r.imported) { locked = true; why = 'imported'; by = results.join('、'); }
  else if (others.length && !results.includes(me)) { locked = true; why = 'done'; by = others.join('、'); }
  else if (!results.length && r.claim && claimBy !== me && !isStale(r.claim, now)) { locked = true; why = 'taken'; by = claimBy; }
  const canClear = !r.imported && results.length > 0 && (admin || results.includes(me));
  const canRelease = !r.imported && !results.length && !!r.claim && (admin || claimBy === me);
  return { locked, why, by, canClear, canRelease, admin };
}

/** 各状态的个数 */
export function summary(rs) {
  const s = { total: rs.length, imported: 0, done: 0, mine: 0, taken: 0, free: 0 };
  for (const r of rs) s[r.state] += 1;
  return s;
}

/** 还没人交的有几集 */
export function openCount(rs) {
  const s = summary(rs);
  return s.total - s.imported - s.done;
}

/** 做完这一集接着做哪一集：同一张表里它后面第一条「没人做 / 我在做」的，后面没有就从头找；没有回 null */
export function nextRow(rs, pid) {
  const i = rs.findIndex((r) => r.pid === pid);
  const order = rs.slice(i + 1).concat(rs.slice(0, Math.max(i, 0)));
  return order.find((r) => r.pid !== pid && (r.state === 'free' || r.state === 'mine')) || null;
}

/** 第一次来落在哪：有活的第一个领域、那个领域里有活的第一个阶段（都没有就第一个领域、第一个有页面的阶段） */
export function firstStop(byStage, domains) {
  const stages = Object.keys(STAGES);
  for (const d of domains) for (const st of stages) if (openCount((byStage[st] || []).filter((r) => domainOf(r) === d))) return { domain: d, stage: st };
  for (const d of domains) for (const st of stages) if ((byStage[st] || []).some((r) => domainOf(r) === d)) return { domain: d, stage: st };
  return { domain: domains[0] || '', stage: stages[0] };
}

/** 地址栏 # 后面那段 ↔ { domain, stage, pid }（刷新、后退、发链接都落回原处） */
export function makeHash(v) {
  const parts = [v.domain || '', v.stage || ''];
  if (v.pid) parts.push(v.pid);
  return '#/' + parts.map(encodeURIComponent).join('/');
}
export function parseHash(h) {
  const p = String(h || '').replace(/^#\/?/, '').split('/').map((x) => { try { return decodeURIComponent(x); } catch { return ''; } });
  return { domain: p[0] || '', stage: STAGES[p[1]] ? p[1] : '', pid: p[2] || '' };
}

/** 草稿在浏览器里的名字（一个仓库、一个阶段、一集一份） */
export function draftKey(repo, stage, pid) {
  return `draft:${repo}:${stage}:${pid}`;
}

/** 「3 分钟前」 */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return '刚才';
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}

export function isStale(claim, now = Date.now()) {
  const t = Date.parse((claim && claim.at) || '');
  return Number.isFinite(t) && now - t > STALE_HOURS * 3600 * 1000;
}

/** UTF-8 字符串 → base64（GitHub 的 contents 接口要 base64） */
export function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 仓库里的路径 → URL 路径（每段各自转义） */
export function encPath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}

/** 「账号/仓库」：也认整条 github.com 链接、带 .git 的 */
export function normRepo(s) {
  return String(s || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '').replace(/\.git$/, '');
}

/** 交上去的那份：页面导出的原样 + 谁、什么时候、对着哪份页面。
 *  state = 页面上每一栏填了什么（11-20 起一起存）：别人点进来、自己换一台电脑打开，都靠它把页面填回去；页面没给就不带这一格。 */
export function makeResult(stage, pid, me, payload, task, app, now = new Date(), state = null) {
  const r = { stage, project: pid, by: me, at: now.toISOString(), app, task: { page_sha: (task && task.pageSha) || '', meta_sha: (task && task.metaSha) || '' }, payload };
  if (state) r.state = state;
  return r;
}

/** 一集交过的几份（{ 账号: 那一份 }）里给这个人看哪一份：自己交过看自己的，不然看最晚交的。回 [账号, 那一份]，一份都没有回 ['', null] */
export function resultToShow(results, me) {
  const ks = Object.keys(results || {});
  if (!ks.length) return ['', null];
  const k = ks.includes(me) ? me : ks.sort((a, b) => cmp([String((results[a] || {}).at || ''), a], [String((results[b] || {}).at || ''), b])).pop();
  return [k, results[k]];
}

/** 三选一交上来的结果 → 页面上每一栏填了什么（11-20 以前交的没存 state，靠这个反推）。
 *  键的写法和页面里 deskKey 一样（pipeline/auto_page.py DESK_JS）：单选是 radio|名字，别的是 标签|类型|名字|class|data-unit|data-scene|id；
 *  控件见 pipeline/compare_page.py（总体 overall、每段 sc_<场>、意见 input.c、改后的整段 textarea.seg、原因 select.rs、总的意见 #g）。 */
export function pickStateFromPayload(p) {
  const v = {};
  const q = p || {};
  if (q.overall) v['radio|overall'] = String(q.overall);
  for (const [sid, lab] of Object.entries(q.scenes || {})) if (lab) v[`radio|sc_${sid}`] = String(lab);
  for (const [sid, text] of Object.entries(q.comments || {})) if (text) v[`INPUT|text||c||${sid}|`] = String(text);
  for (const seg of q.segs || []) {
    if (!seg || !seg.scene) continue;
    if (seg.text) v[`TEXTAREA|textarea||seg||${seg.scene}|`] = String(seg.text);
    if (seg.reason) v[`SELECT|select-one||rs||${seg.scene}|`] = String(seg.reason);
  }
  if (q.general) v['TEXTAREA|textarea|||||g'] = String(q.general);
  return { v, x: null };
}

/** 一份提交 → 能发回页面填上的 state。回 { state, why }：why 空 = 能填；'page' = 页面在提交之后换过（里面的稿、各版的对应关系可能变了，填上去会张冠李戴，不填）；
 *  'old' = 旧版网页交的、没存 state，细改 / 听评反推不了；'empty' = 这一份读不出东西。 */
export function stateOfResult(stage, result, pageSha) {
  if (!result || !result.payload) return { state: null, why: 'empty' };
  if (((result.task || {}).page_sha || '') !== (pageSha || '')) return { state: null, why: 'page' };
  if (result.state) return { state: result.state, why: '' };
  if (stage === 'pick') return { state: pickStateFromPayload(result.payload), why: '' };
  return { state: null, why: 'old' };
}

/** 各页共用的文件在仓库里的路径（12-01：听评页的风格样张只存一份，在 shared/ 下，页面向外壳要）。只认 shared/ 下单层的普通文件名，别的回 '' */
export function sharedPath(name) {
  const n = String(name || '');
  return /^\w[\w.-]*$/.test(n) ? `shared/${n}` : '';
}

/** 页面交上来的是不是这一集这一阶段的 */
export function payloadOk(stage, pid, msg) {
  return !!(msg && msg.desk === 'submit' && msg.stage === stage && msg.payload && msg.payload.project === pid);
}

// ---------------------------------------------------------------- 下载文案（12-07 用户：勾几集，把讲稿原文和几版文案下载成一个 MD，和之前整理的抽样文件一个样）

/** 「下载文案」的勾选清单：三选一台上的小集按领域 → 讲稿编号分组，一个编号算一集（上中下几小集一起下）。
 *  回 [{ domain, eps: [{ key, episode, title, writer, pids, missing }] }]：领域按 order 排，编号按名字排，小集按上中下；
 *  writer = 这一集几个小集的写手（desk.json 里记的，去重）；missing = 还没有文字版的小集数（有的话这一集下不了） */
export function dlGroups(tree, desk, order = []) {
  const eps = (desk && desk.episodes) || {};
  const pids = Object.keys((tree && tree.tasks.pick) || {});
  pids.sort((a, b) => cmp(sortKey(a, eps[a]), sortKey(b, eps[b])));
  const by = {};
  for (const pid of pids) {
    const ep = eps[pid] || {};
    const d = ep.domain || NO_DOMAIN;
    const e = String(ep.episode || pid);
    const g = ((by[d] = by[d] || {})[e] = by[d][e] || { key: `${d}|${e}`, episode: e, title: ep.title || pid, writers: [], pids: [], missing: 0 });
    g.pids.push(pid);
    for (const w of String(ep.writer || '').split('、')) if (w && !g.writers.includes(w)) g.writers.push(w);
    if (!(tree.texts || {})[pid]) g.missing++;
  }
  return domainsOf(pids.map((pid) => ({ ep: eps[pid] })), order).map((d) => ({
    domain: d,
    eps: Object.values(by[d] || {}).sort((a, b) => (a.episode < b.episode ? -1 : a.episode > b.episode ? 1 : 0))
      .map(({ writers, ...g }) => ({ ...g, writer: writers.join('、') })),
  }));
}

const PART_NAME = { 上: '上集', 中: '中集', 下: '下集' };
const wan = (n) => Math.round(n / 1000) / 10;                     // 字数 → 「约几万字」
const strip = (s) => String(s || '').replace(/^\s+|\s+$/g, '');

/** 几个小集的文字版（tasks/pick/<片子>/text.json，pipeline/desk.py pick_text 出的，按要的次序排好）→ 一个 Markdown 文件的全文。
 *  样子和 12-06 整理的抽样文件一样：开头说明 + 目录表；然后 领域 → 一集（写手、教授写的学习目标和术语）→ 每一小集先放讲稿原文（逐帧引用块），再接几版稿（一场一段）。
 *  at = 下载的时间（写进说明里） */
export function textsToMarkdown(texts, at = '') {
  const doms = [];
  for (const t of texts) {
    let d = doms.find((x) => x.domain === t.domain);
    if (!d) doms.push((d = { domain: t.domain, eps: [] }));
    let e = d.eps.find((x) => x.episode === t.episode);
    if (!e) d.eps.push((e = { episode: t.episode, title: t.title, subs: [] }));
    e.subs.push(t);
  }
  const st = { subs: 0, drafts: 0, draftChars: 0, origChars: 0, frames: 0 };
  const writerOf = (e) => [...new Set(e.subs.flatMap((t) => String(t.writer || '').split('、')).filter(Boolean))].join('、') || '不详';
  const vers = [];                                                // 出现过的版本（说明里讲哪版是谁写的）
  const md = [];
  for (const d of doms) {
    md.push(`\n# ${d.domain}\n`);
    for (const e of d.eps) {
      md.push(`\n## ${e.episode} ${e.title}\n`, `写手：${writerOf(e)}\n`);
      const t0 = e.subs[0];
      const req = [['学习目标', t0.goals], ['术语', t0.terms]].filter(([, v]) => strip(v));
      if (req.length) md.push('教授给这一集写的要求：\n', ...req.map(([k, v]) => `- ${k}：${strip(v)}`), '');
      for (const t of e.subs) {
        st.subs++;
        const fr = t.frames || [];
        md.push(`\n${`### ${t.episode} ${PART_NAME[t.part] || t.part || ''}`.replace(/\s+$/, '')}（讲稿第 ${fr[0]}–${fr[1]} 帧）\n`, '#### 讲稿原文\n');
        for (const f of t.lecture || []) {
          st.frames++;
          const block = [`**第 ${f.n} 帧 · ${f.title}**`, ''];
          for (const p of String(f.narration || '').split(/\r\n|\r|\n/)) {
            if (strip(p)) { block.push(strip(p), ''); st.origChars += [...strip(p)].length; }
          }
          if (f.points) block.push(`要点：${f.points}`, '');
          if ((f.visuals || []).length) block.push(`画面提示：${f.visuals.join('；')}`, '');
          for (const [a, b] of f.fixes || []) block.push(`（核实后稿子按这个写：「${a}」→「${b}」）`, '');
          md.push(...block.join('\n').replace(/\s+$/, '').split('\n').map((l) => (strip(l) ? '> ' + l : '>')), '');
        }
        for (const v of t.versions || []) {
          st.drafts++;
          if (!vers.some((x) => x.name === v.name)) vers.push(v);
          md.push(`\n#### ${v.name}\n`);
          for (const [, lines] of v.scenes || []) {
            const para = lines.join('');
            st.draftChars += [...para].length;
            md.push(para + '\n');
          }
        }
      }
    }
  }
  const byWriter = vers.filter((v) => v.kind === 'writer').map((v) => v.name);
  const verLine = [byWriter.length ? `${byWriter.join('、')}是写手写的（每一集开头标了写手）` : '', ...vers.filter((v) => v.kind !== 'writer').map((v) => `${v.name}是 ${v.by}${v.kind === 'rewrite' ? '的' : '写的'}`)]
    .filter(Boolean).join('；');
  const nEp = doms.reduce((n, d) => n + d.eps.length, 0);
  const head = [
    '# 审稿台讲课视频文案（附讲稿原文）',
    '',
    `- 从审稿台「三选一」下载${at ? `，${at}` : ''}。共 ${nEp} 集、${st.subs} 小集。`,
    '- 一集按讲稿编号算（如 AI-1-36），一个编号下面的上中下几小集都放进来。',
    '- 每一小集先放「讲稿原文」：这一小集对着的那几帧，逐帧是帧标题、旁白原文、要点、画面提示（灰色引用块），和审稿台原文栏同一份，是教授的原稿；'
      + '核实时更正过的地方在那一帧底下注一句稿子是按什么写的。后面接台上的几版稿，顺序和三选一页上一样，一场一段。',
    '- 每一集开头列了教授给这一集写的学习目标和术语。',
    ...(verLine ? [`- 版本：${verLine}。`] : []),
    `- 合计 ${st.subs} 小集：讲稿原文 ${st.frames} 帧、约 ${wan(st.origChars)} 万字；稿 ${st.drafts} 份、约 ${wan(st.draftChars)} 万字。`,
    '',
    '| 领域 | 编号 | 题目 | 小集数 | 写手 |',
    '|---|---|---|---|---|',
    ...doms.flatMap((d) => d.eps.map((e) => `| ${d.domain} | ${e.episode} | ${e.title} | ${e.subs.length} | ${writerOf(e)} |`)),
    '',
  ];
  return head.join('\n') + md.join('\n') + '\n';
}
