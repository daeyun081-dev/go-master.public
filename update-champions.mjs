#!/usr/bin/env node
/**
 * 포챔스(Pokémon Champions) 사용률·기술·도구 데이터 자동 갱신 크롤러
 *
 *  원본  : Smogon 월간 래더 통계  https://www.smogon.com/stats/{YYYY-MM}/chaos/{format}-{rating}.json
 *          (PokeTools 같은 사이트도 결국 이 파일을 가공해서 보여주는 것)
 *  결과  : data/champions.json  (앱이 접속할 때마다 읽어서 랭킹·기술·도구 아이콘을 덮어씀)
 *  실행  : node scripts/update-champions.mjs [--force] [--dry]
 *  필요  : Node 18+ (외부 패키지 없음)
 *
 *  - Smogon은 한 달에 한 번 파일을 올리므로, 새 달 파일이 올라오면 이 스크립트가 알아서 감지해서 교체한다.
 *  - 새 규정(Reg M-D 등)이 생기면 파일 이름 패턴으로 가장 최신 규정을 자동 선택한다.
 *  - 10세대·11세대·레전드 시리즈 등 새 게임의 래더가 올라와도 세대 번호·시리즈 이름으로 자동 인식해서 갈아탄다(코드 수정 불필요).
 *  - 이미 최신이면 아무것도 다운로드/수정하지 않는다(→ 커밋도 생기지 않음).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'champions.json');
const FORCE = process.argv.includes('--force') || process.env.FORCE === '1';
const DRY = process.argv.includes('--dry');
const FIXTURE_DIR = process.env.FIXTURE_DIR || '';   // 테스트용: 네트워크 대신 파일에서 읽기

const STATS = 'https://www.smogon.com/stats/';
const SD = 'https://play.pokemonshowdown.com/data/';
const PKAPI_CSV = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/';
const RATING_PREF = [1760, 1630, 1500, 0];   // 높은 실력대 우선 (앱의 기존 수치도 1760+ 기준)
const MONTHS_TO_SCAN = 4;
const MIN_BATTLES = { single: 3000, double: 20000 };   // 이보다 적으면 덜 모인 데이터로 보고 이전 달 사용
const MAX_ROWS = 400;
const MIN_USAGE = 0.01;   // %

// 싱글/더블 구분과 환경변수만 남기고, 파일 이름 해석은 아래 parseFile()이 게임(세대·시리즈)에 상관없이 처리한다.
const KINDS = {
  single: { env: 'SINGLE_FORMAT' },   // bss / battlestadiumsingles
  double: { env: 'DOUBLE_FORMAT' },   // vgc / battlestadiumdoubles
};

/* ---- 게임(세대·시리즈) 자동 인식 ----
 *  gen9championsvgc2026regmc-1760.json 같은 이름을 하드코딩 없이 해석해서 '가장 최신 게임의 규정 래더'를 고른다.
 *  10세대·11세대·레전드 시리즈 래더가 올라와도 코드 수정이 필요 없다.
 *  우선순위: ① 세대 번호(클수록 최신) → ② 시리즈(SERIES_ORDER 앞일수록 최신, 목록에 없는 새 시리즈는 자동으로 가장 최신)
 *            → ③ VGC 연도 → ④ 규정(Reg) → ⑤ 월(최신 달)                                                            */
const SERIES_ORDER = ['champions', 'legends'];
const FILE_RE = /^(gen(\d+)([a-z]*?)(bss|vgc|battlestadiumsingles|battlestadiumdoubles)(\d{4})?(?:reg)?([a-z0-9]*?)(bo3)?)-(\d+)\.json$/;
const MAX_TRY = 8;   // 한 모드에서 최대 몇 개 후보까지 내려받아 볼지

function parseFile(f) {
  const m = String(f).match(FILE_RE); if (!m || m[7]) return null;   // bo3 제외
  const rating = +m[8]; if (!RATING_PREF.includes(rating)) return null;
  return { file: f, format: m[1], gen: +m[2], series: m[3] || '', kind: /^(vgc|battlestadiumdoubles)$/.test(m[4]) ? 'double' : 'single', yr: m[5] || '', reg: m[6] || '', rating };
}
function seriesRank(s) {
  if (!s) return 99;   // 시리즈 이름이 없는 본편은 가장 뒤
  const i = SERIES_ORDER.findIndex(x => s.startsWith(x));
  return i >= 0 ? i : -1;   // 처음 보는 시리즈 = 새 게임 → 가장 앞
}
const regKey = c => c.yr + '|' + String(c.reg.length).padStart(2, '0') + c.reg;
function cmpFormat(a, b) {   // 앞쪽(음수)이 더 최신
  return (b.gen - a.gen) || (seriesRank(a.series) - seriesRank(b.series)) || regKey(b).localeCompare(regKey(a))
    || (a.month < b.month ? 1 : a.month > b.month ? -1 : 0) || (RATING_PREF.indexOf(a.rating) - RATING_PREF.indexOf(b.rating));
}
function labelOf(c) {
  const reg = /^m[a-z]$/.test(c.reg) ? `M-${c.reg[1].toUpperCase()}` : c.reg.toUpperCase();
  const game = c.series ? c.series[0].toUpperCase() + c.series.slice(1) : (c.gen !== 9 ? `Gen ${c.gen}` : '');
  const regPart = reg ? ` Reg ${reg}` : '';
  if (c.kind === 'double') return `${(c.series === 'champions' || !game) ? '' : game + ' '}VGC${c.yr ? ' ' + c.yr : ''}${regPart}`;
  return `${game ? game + ' ' : ''}BSS${regPart}`;
}

const log = (...a) => console.log(...a);
const warn = m => console.log(`::warning::${m}`);
const regLabel = r => (/^m[a-z]$/.test(r) ? `M-${r[1].toUpperCase()}` : r.toUpperCase());
const toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const toSlug = s => String(s || '').toLowerCase().replace(/[.'’:]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- 네트워크 ---------------- */
async function get(url, kind = 'text') {
  if (FIXTURE_DIR) {
    const f = path.join(FIXTURE_DIR, url.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9.-]+/g, '_'));
    if (!fs.existsSync(f)) throw new Error('fixture 없음: ' + f);
    const t = fs.readFileSync(f, 'utf8');
    return kind === 'json' ? JSON.parse(t) : t;
  }
  let err;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'GoMasterDataBot/1.0 (personal hobby project)' }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return kind === 'json' ? await r.json() : await r.text();
    } catch (e) { err = e; await sleep(1500 * (i + 1)); }
  }
  throw new Error(`${url} → ${err && err.message}`);
}
const hrefs = html => [...html.matchAll(/href="([^"?#]+)"/g)].map(m => decodeURIComponent(m[1]).replace(/^\.?\//, ''));

/* ---------------- 기존 데이터 ---------------- */
let prev = null;
try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { /* 처음 실행 */ }

// 기존 표에서 slug → {types, ko} 를 기억해 둔다 (한글 이름 같은 사람이 손본 정보 보존)
const known = {};
for (const k of ['single', 'double']) {
  const raw = prev && prev[k] && prev[k].raw;
  if (!raw) continue;
  for (const ln of raw.split(';')) {
    const f = ln.split(',');
    if (f[4]) known[f[4]] = { types: (f[3] || '').split('/').filter(Boolean), ko: f[5] || '', dex: +f[0], flag: f[1] || '' };
  }
}

/* ---------------- Smogon 파일 찾기 ---------------- */
// 반환: 가장 최신 게임·규정 → 오래된 순. 규정마다 달마다 가장 높은 실력대 파일 하나.
let _all = null;
async function discoverAll() {
  if (_all) return _all;
  const root = hrefs(await get(STATS));
  const months = [...new Set(root.map(h => (h.match(/^(\d{4}-\d{2})\/?$/) || [])[1]).filter(Boolean))].sort().reverse().slice(0, MONTHS_TO_SCAN);
  const all = [];
  for (const month of months) {
    let files;
    try { files = hrefs(await get(`${STATS}${month}/chaos/`)).filter(h => h.endsWith('.json')); }
    catch (e) { continue; }
    const byFormat = {};
    for (const f of files) {
      const c = parseFile(f); if (!c) continue; c.month = month;
      const cur = byFormat[c.format];
      if (!cur || RATING_PREF.indexOf(c.rating) < RATING_PREF.indexOf(cur.rating)) byFormat[c.format] = c;
    }
    all.push(...Object.values(byFormat));
  }
  return (_all = all);
}
async function discover(kind) {
  const forced = process.env[KINDS[kind].env];   // 예) SINGLE_FORMAT=gen9championsbssregmc
  return (await discoverAll()).filter(c => c.kind === kind && (!forced || c.format === forced)).sort(cmpFormat);
}

/* ---------------- Showdown 사전 (이름 → 도감번호/타입, 기술/도구 id → 이름) ---------------- */
const TYPE_ABBR = { Normal: 'nor', Fire: 'fir', Water: 'wat', Electric: 'ele', Grass: 'gra', Ice: 'ice', Fighting: 'fig', Poison: 'poi', Ground: 'gro', Flying: 'fly', Psychic: 'psy', Bug: 'bug', Rock: 'roc', Ghost: 'gho', Dragon: 'dra', Dark: 'dar', Steel: 'ste', Fairy: 'fai' };
let DEX = {}, MOVES = {}, ITEMS = {}, dictsLoaded = false;
async function loadDicts() {
  if (dictsLoaded) return; dictsLoaded = true;
  const tryLoad = async (n) => { try { return await get(SD + n + '.json', 'json'); } catch (e) { warn(`Showdown ${n}.json 로드 실패: ${e.message}`); return {}; } };
  [DEX, MOVES, ITEMS] = await Promise.all([tryLoad('pokedex'), tryLoad('moves'), tryLoad('items')]);
}

/** Smogon 이름 → {dex, flag, types, slug, ko} (못 찾으면 null) */
function resolveMon(name) {
  let mega = '', rest = name;
  const mm = rest.match(/-Mega(?:-([XYZ]))?$/); if (mm) { mega = 'M' + (mm[1] || ''); rest = rest.slice(0, mm.index); }
  let region = '';
  const rm = rest.match(/-(Alola|Galar|Hisui)(?=$|-)/); if (rm) region = { Alola: 'A', Galar: 'G', Hisui: 'H' }[rm[1]];
  let female = /-F$/.test(rest), male = /-M$/.test(rest);

  const full = DEX[toID(name)];
  const sp = full || DEX[toID(rest)] || DEX[toID(rest.replace(/-[MF]$/, ''))] || DEX[toID(rest.split('-')[0])];
  if (!sp || !(sp.num > 0)) return null;

  let flag = mega || region || (female ? 'F' : '');
  if (mega && female) flag = mega;   // 메가가 우선 (슬러그가 모든 것을 구분)
  // 슬러그: 기본 폼은 없음, 폼이 있는 포켓몬만 PokeAPI 식 이름
  const isForm = !!(mega || region || female || male || (sp.forme && (full || rest !== sp.name)) || (full && full.baseSpecies && full.baseSpecies !== full.name && !/^(Porygon-Z|Ho-Oh|Jangmo-o|Hakamo-o|Kommo-o|Type: Null|Mr\. (Mime|Rime)|Nidoran-[MF]|Mime Jr\.|Flabébé|Farfetch.d|Sirfetch.d)$/.test(full.name)));
  let slug = '';
  if (isForm) {
    slug = toSlug(name).replace(/-f$/, '-female').replace(/-m$/, '-male').replace(/^(tauros-paldea-(?:combat|blaze|aqua))$/, '$1-breed');
    if (male && !mega) slug = toSlug(name).replace(/-m$/, '-male');
  }
  let types = (full && full.types || []).map(t => TYPE_ABBR[t]).filter(Boolean);
  if (slug && known[slug] && known[slug].types.length && !types.length) types = known[slug].types;
  if (!types.length) types = (sp.types || []).map(t => TYPE_ABBR[t]).filter(Boolean);
  if (!types.length) return null;
  const ko = (slug && known[slug] && known[slug].ko) || '';
  return { dex: sp.num, flag, types, slug, ko };
}

/* ---------------- 변환 ---------------- */
const pctOf = (w, total) => (total > 0 ? (w / total) * 100 : 0);
const sumVals = o => Object.values(o || {}).reduce((s, v) => s + (+v || 0), 0);
const mvDisplay = id => (MOVES[id] && MOVES[id].name) || null;

function reduceChaos(json, kind) {
  const info = json.info || {};
  const battles = +(info['number of battles'] ?? info.numberOfBattles ?? 0);
  const data = json.data;
  if (!data || typeof data !== 'object') throw new Error('chaos JSON 구조가 예상과 다름 (data 없음)');
  const rows = [];
  for (const [name, d] of Object.entries(data)) {
    if (!d || typeof d !== 'object') continue;
    const raw = +d['Raw count'] || 0;
    const use = (typeof d.usage === 'number' ? d.usage * 100 : (battles ? (raw / (2 * battles)) * 100 : 0));
    if (use < MIN_USAGE) continue;
    rows.push({ name, use, raw, d });
  }
  rows.sort((a, b) => b.use - a.use || b.raw - a.raw);

  const out = [], moves = {}, items = {}, newMoveNames = new Set(), mvType = {};
  const seen = new Set();
  let skipped = 0; const skippedNames = [];
  for (const r of rows) {
    if (out.length >= MAX_ROWS) break;
    const m = resolveMon(r.name);
    if (!m) { skipped++; if (skippedNames.length < 8) skippedNames.push(r.name); continue; }
    const key = m.slug || ('d' + m.dex + m.flag);
    const dedupe = m.dex + '|' + m.flag + '|' + m.slug;
    if (seen.has(dedupe)) continue; seen.add(dedupe);
    out.push([m.dex, m.flag, r.use.toFixed(1), m.types.join('/'), m.slug, m.ko].join(',').replace(/,+$/, ''));

    const total = sumVals(r.d.Abilities) || sumVals(r.d.Items) || sumVals(r.d.Moves);
    const mv = Object.entries(r.d.Moves || {}).filter(([id, w]) => id && id !== 'nomove' && w > 0)
      .sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([id, w]) => { const nm = mvDisplay(id) || id; newMoveNames.add(nm); if (MOVES[id] && TYPE_ABBR[MOVES[id].type]) mvType[nm] = TYPE_ABBR[MOVES[id].type]; return [nm, Math.round(pctOf(w, total) * 10) / 10]; });
    if (mv.length) moves[key] = mv;

    const top = Object.entries(r.d.Items || {}).filter(([id]) => id && id !== 'nothing').sort((a, b) => b[1] - a[1])[0];
    if (top && pctOf(top[1], total) >= 20 && ITEMS[top[0]]) items[key] = toSlug(ITEMS[top[0]].name);
  }
  if (!out.length) throw new Error('변환 결과가 비어 있음');
  if (skipped) warn(`${kind}: 이름을 해석하지 못해 건너뛴 포켓몬 ${skipped}마리 (예: ${skippedNames.join(', ')})`);
  return { battles, raw: out.join(';'), rows: out.length, moves, items, newMoveNames, mvType };
}

/* PokeAPI CSV 에서 새 기술의 한글 이름 보충 (실패해도 영어로 표시될 뿐) */
async function koMoveNames(names) {
  const res = {};
  if (!names.length) return res;
  try {
    const parse = t => t.split('\n').slice(1).filter(Boolean).map(l => { const o = []; let cur = '', q = false; for (const c of l) { if (c === '"') q = !q; else if (c === ',' && !q) { o.push(cur); cur = ''; } else cur += c; } o.push(cur.replace(/\r$/, '')); return o; });
    const idOf = {}; for (const r of parse(await get(PKAPI_CSV + 'moves.csv'))) idOf[r[1]] = r[0];
    const koOf = {}; for (const r of parse(await get(PKAPI_CSV + 'move_names.csv'))) if (r[1] === '3') koOf[r[0]] = r[2];
    for (const n of names) { const id = idOf[toSlug(n)]; if (id && koOf[id]) res[n] = koOf[id]; }
  } catch (e) { warn('새 기술 한글 이름 보충 실패(영어로 표시됨): ' + e.message); }
  return res;
}

/* ---------------- 시즌 중 더블 통계 (Pikalytics 공개 AI 페이지) ----------------
 *  Smogon 은 달이 끝나야 올라오므로, 진행 중인 규정의 더블 통계는 여기서 받는다. 싱글은 Smogon 유지. */
const PIKA = 'https://www.pikalytics.com/ai/pokedex';
const regOf = f => (String(f || '').match(/reg([a-z]+)$/) || [])[1] || '';
const isOlder = (c, cur) => regOf(c.format) < regOf(cur.format) || (regOf(c.format) === regOf(cur.format) && c.month < cur.month);
const section = (md, title) => (md.split(new RegExp('^## ' + title + '[^\\n]*$', 'm'))[1] || '').split(/^## /m)[0];
const pctList = text => [...text.matchAll(/^- \*\*(.+?)\*\*: ([\d.]+)%/gm)].map(m => [m[1], +m[2]]);

async function liveDouble(next, allNew) {
  const home = await get(PIKA);
  const format = (home.match(/gen\d+championsvgc\d{4}reg[a-z]+(?![a-z0-9])/) || [])[0];
  if (!format) throw new Error('현재 규정 코드를 못 찾음');
  const index = await get(`${PIKA}/${format}`);
  const date = (index.match(/Data Updated\*\*:?[\s|]*(\d{4}-\d{2}-\d{2})/) || [])[1];
  if (!date) throw new Error('데이터 날짜를 못 찾음');
  const cur = next.double || {};
  if (regOf(format) < regOf(cur.format) || (!FORCE && cur.format === format && cur.dataDate === date)) return false;
  const list = [...index.matchAll(/^\|\s*\d+\s*\|\s*\*\*(.+?)\*\*\s*\|\s*([\d.]+)%/gm)];
  if (list.length < 30) throw new Error('순위표 형식이 바뀐 것 같음 (' + list.length + '줄)');
  await loadDicts();
  const out = [], moves = {}, items = {};
  for (const [, name, use] of list) {
    const m = resolveMon(name); if (!m) continue;
    const key = m.slug || ('d' + m.dex + m.flag);
    out.push([m.dex, m.flag, (+use).toFixed(1), m.types.join('/'), m.slug, m.ko].join(',').replace(/,+$/, ''));
    try {
      const page = await get(`${PIKA}/${format}/${encodeURIComponent(name)}`);
      const mv = pctList(section(page, 'Common Moves')).slice(0, 4);
      mv.forEach(([n]) => { allNew.add(n); const t = MOVES[toID(n)] && TYPE_ABBR[MOVES[toID(n)].type]; if (t) next.mvType[n] = t; });
      if (mv.length) moves[key] = mv.map(([n, p]) => [n, Math.round(p * 10) / 10]);
      const it = pctList(section(page, 'Common Items'))[0];
      if (it && it[1] >= 20) items[key] = toSlug(it[0]);
    } catch (e) { warn(`${name} 상세 읽기 실패: ${e.message}`); }
    if (!FIXTURE_DIR) await sleep(700);   // 상대 서버에 부담 주지 않기
  }
  if (out.length < 30) throw new Error('해석된 포켓몬이 너무 적음');
  next.double = { format, label: `VGC ${format.match(/\d{4}(?=reg)/)[0]} Reg M-${regOf(format).slice(-1).toUpperCase()}`, gen: 9, series: 'champions', month: date.slice(0, 7), dataDate: date, rating: 0, battles: 0, source: 'Pikalytics', url: `https://www.pikalytics.com/pokedex/${format}`, raw: out.join(';') };
  next.moves.double = moves; next.items.double = items;
  log(`[double] Pikalytics 갱신: ${format} ${date} · ${out.length}종`);
  return true;
}

/* ---------------- 메인 ---------------- */
async function main() {
  const next = prev ? JSON.parse(JSON.stringify(prev)) : { schema: 1, single: {}, double: {}, moves: { single: {}, double: {} }, items: { single: {}, double: {} }, mvKo: {}, mvType: {} };
  next.schema = 1; delete next.seed;
  let changed = false;
  const allNew = new Set();

  for (const kind of ['single', 'double']) {
    let cands;
    try { cands = await discover(kind); } catch (e) { warn(`${kind}: Smogon 목록을 못 읽음 (${e.message}) — 기존 데이터 유지`); continue; }
    if (!cands.length) { warn(`${kind}: Smogon에서 맞는 파일을 못 찾음 — 파일 이름 규칙이 바뀌었는지 확인 필요 (SINGLE_FORMAT / DOUBLE_FORMAT 환경변수로 지정 가능)`); continue; }

    let done = false;
    for (const c of cands.slice(0, MAX_TRY)) {
      const cur = next[kind] || {};
      if (cur.source && isOlder(c, cur)) { done = true; break; }   // 더 최신 실시간 데이터가 있으면 옛 달로 덮지 않음
      if (!FORCE && prev && !prev.seed && cur.format === c.format && cur.month === c.month && cur.rating === c.rating) { log(`[${kind}] 이미 최신: ${c.format} ${c.month} (${c.rating}+)`); done = true; break; }
      let json;
      try { json = await get(`${STATS}${c.month}/chaos/${c.file}`, 'json'); }
      catch (e) { warn(`[${kind}] ${c.format} ${c.month} 다운로드 실패: ${e.message}`); continue; }
      let red;
      await loadDicts();   // 새 데이터가 있을 때만 필요
      try { red = reduceChaos(json, kind); }
      catch (e) { warn(`[${kind}] ${c.format} ${c.month} 변환 실패: ${e.message}`); continue; }
      if (red.battles && red.battles < MIN_BATTLES[kind]) { log(`[${kind}] ${c.month} 은 아직 ${red.battles}전뿐이라 건너뜀 → 이전 달 확인`); continue; }
      next[kind] = { format: c.format, label: labelOf(c), gen: c.gen, series: c.series, month: c.month, rating: c.rating, battles: red.battles, raw: red.raw };
      next.moves[kind] = red.moves; next.items[kind] = red.items;
      Object.assign(next.mvType, red.mvType);
      red.newMoveNames.forEach(n => allNew.add(n));
      log(`[${kind}] 갱신: ${c.format} ${c.month} (${c.rating}+) · ${red.battles}전 · ${red.rows}종`);
      log('   상위 5: ' + red.raw.split(';').slice(0, 5).map(l => { const f = l.split(','); return `${f[4] || '#' + f[0]} ${f[2]}%`; }).join(' / '));
      changed = true; done = true; break;
    }
    if (!done) warn(`[${kind}] 사용 가능한 최신 데이터를 못 찾음 — 기존 데이터 유지`);
  }

  try { if (await liveDouble(next, allNew)) changed = true; }
  catch (e) { warn(`Pikalytics 더블 통계 실패: ${e.message} — 기존 데이터 유지`); }

  if (!changed) { log('변경 없음 — 파일을 건드리지 않음'); return; }

  const missingKo = [...allNew].filter(n => !next.mvKo[n]);
  Object.assign(next.mvKo, await koMoveNames(missingKo));
  next.updated = new Date().toISOString();
  if (DRY) { log('--dry: 저장하지 않음'); return; }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(next));
  log('저장 완료: ' + path.relative(ROOT, OUT));
}

main().catch(e => { console.error('::error::' + (e && e.stack || e)); process.exit(1); });
