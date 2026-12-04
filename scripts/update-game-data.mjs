#!/usr/bin/env node
/**
 * 포챔스(Pokémon Champions) '게임 데이터' 자동 갱신 — 새 메가 · 기술/특성 패치 · 배울 수 있는 기술 목록
 *
 *  원본  : Pokémon Showdown 저장소/도감 (data/pokedex · data/mods/<게임>/moves.ts·abilities.ts·learnsets.ts) + PokeAPI(도감번호·한글 특성명)
 *  결과  : data/game-data.json
 *            roster : 새로 나온 메가 폼(도감번호·타입·종족값·특성) + 특성 이름/설명      → 검색·계산기에 자동 추가
 *            patch  : 포챔스에서 바뀐 기술(위력·명중·PP·타입…)·특성, 포챔스에서 배울 수 있는 기술 전체 → 어써러셔의 땅가르기처럼 '못 배우게 된 것' 반영
 *  실행  : node scripts/update-game-data.mjs [--force] [--dry]
 *  필요  : Node 18+ (외부 패키지 없음)
 *
 *  - 앱은 접속할 때마다 이 파일을 읽는다(브라우저가 Showdown을 직접 못 읽는 환경에서도 동작하도록). 앱이 직접 읽은 값이 있으면 그쪽이 더 최신이라 우선한다.
 *  - 바뀐 게 없으면 파일을 다시 쓰지 않는다(→ 커밋도 생기지 않음).
 *  - 어떤 게임(포챔스·레전드 시리즈 등)을 따라갈지는 data/champions.json 의 규정 이름에서 자동으로 읽는다. 강제로 정하려면 환경변수 GAME_GEN=9 GAME_SERIES=champions
 *  - 일부만 실패하면 그 부분은 이전 값을 그대로 유지한다(데이터가 망가지는 사고 방지).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTable, build, buildLearn } from './lib/showdown-parse.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'game-data.json');
const CHAMPS = path.join(ROOT, 'data', 'champions.json');
const FORCE = process.argv.includes('--force') || process.env.FORCE === '1';
const DRY = process.argv.includes('--dry');
const FIXTURE_DIR = process.env.FIXTURE_DIR || '';   // 테스트용: 네트워크 대신 파일에서 읽기 (파일 이름 규칙은 update-champions.mjs 와 같음)

const SD = 'https://play.pokemonshowdown.com/data/';
const RAW = 'https://raw.githubusercontent.com/smogon/pokemon-showdown/master/';
const MODS_API = 'https://api.github.com/repos/smogon/pokemon-showdown/contents/data/mods';
const PK = 'https://pokeapi.co/api/v2/';

const log = (...a) => console.log(...a);
const warn = m => console.log(`::warning::${m}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toSlug = s => String(s || '').toLowerCase().replace(/[.'’:]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const title = sl => String(sl).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/* ---------------- 네트워크 ---------------- */
async function get(url, kind = 'text') {
  if (FIXTURE_DIR) {
    const f = path.join(FIXTURE_DIR, url.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9.-]+/g, '_'));
    if (!fs.existsSync(f)) throw new Error('fixture 없음: ' + f);
    const t = fs.readFileSync(f, 'utf8');
    return kind === 'json' ? JSON.parse(t) : t;
  }
  const headers = { 'User-Agent': 'GoMasterDataBot/1.0 (personal hobby project)' };
  if (/^https:\/\/api\.github\.com\//.test(url) && process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
  let err;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
      if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
      return kind === 'json' ? await r.json() : await r.text();
    } catch (e) { err = e; if (e.status === 404) break; await sleep(1500 * (i + 1)); }
  }
  const e2 = new Error(`${url} → ${err && err.message}`); e2.status = err && err.status; throw e2;
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; try { await fn(it); } catch (e) { /* 개별 실패는 건너뜀 */ } }
  }));
}

/* ---------------- 기존 결과 ---------------- */
let prev = null;
try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { /* 처음 실행 */ }

/* ---------------- 따라갈 게임 (앱의 liveInfo 와 같은 규칙) ---------------- */
function gameInfo() {
  if (process.env.GAME_GEN || process.env.GAME_SERIES) return { gen: process.env.GAME_GEN || '9', series: process.env.GAME_SERIES || 'champions', reg: (process.env.GAME_REG || '').toLowerCase(), format: '' };
  let f = '';
  try { const c = JSON.parse(fs.readFileSync(CHAMPS, 'utf8')); f = String((c.single && c.single.format) || (c.double && c.double.format) || ''); } catch (e) { /* 없으면 기본값 */ }
  const m = /^gen(\d+)([a-z]*?)(?:bss|vgc|battlestadium)/.exec(f);
  if (!m) return { gen: '9', series: 'champions', reg: '', format: f };
  const r = /reg([a-z0-9]+)$/i.exec(f);
  return { gen: m[1], series: m[2] || '', reg: r ? r[1].toLowerCase() : '', format: f };
}

/* 그 게임의 Showdown mod 폴더 찾기 (규정 전용 폴더 → 시리즈 폴더 → 세대+시리즈 폴더 → 이름이 비슷한 폴더) */
async function modDirs(info) {
  const s = info.series, g = 'gen' + info.gen + s, reg = info.reg;
  if (!s) return [];   // 시리즈 이름이 없는 본편 = Showdown 기본 데이터가 곧 그 게임 → 덮어쓸 패치 없음
  try {
    const list = await get(MODS_API, 'json');
    const names = (list || []).map(x => String((x && x.name) || '')), out = [];
    const add = n => { if (n && !out.includes(n)) out.push(n); };
    if (reg) names.filter(n => (n.startsWith(s) || n.startsWith(g)) && n.toLowerCase().slice(-reg.length) === reg).forEach(add);
    if (names.includes(s)) add(s);
    if (names.includes(g)) add(g);
    if (!out.length) names.filter(n => n.startsWith(s) || n.startsWith(g)).sort((x, y) => x.length - y.length || (x < y ? -1 : 1)).forEach(add);
    return out;
  } catch (e) {
    warn('mod 폴더 목록을 못 읽어서 흔한 이름으로 추측합니다: ' + e.message);
    return [s, g].filter(n => /^[a-z0-9]+$/.test(n));
  }
}
async function modFile(dirs, file) {
  for (const d of dirs) {
    try { return { text: await get(`${RAW}data/mods/${d}/${file}`), dir: d }; } catch (e) { /* 다음 폴더 */ }
  }
  return null;
}

/* ---------------- 로스터: 메가 폼 (앱의 rsFromShowdown 과 같은 규칙) ---------------- */
const rsXOf = slug => { const m = /-mega-([xyz])$/.exec(slug); return m ? m[1].toUpperCase() : ''; };
function megasFromDex(sd) {
  const out = {};
  for (const k of Object.keys(sd || {})) {
    const e = sd[k];
    if (!e || typeof e.forme !== 'string' || !/(^|-)Mega(-[XYZ])?$/.test(e.forme) || !e.baseSpecies || !(e.num > 0) || !e.baseStats || !e.types || !e.abilities) continue;
    if (e.isNonstandard === 'CAP' || e.isNonstandard === 'Custom') continue;
    const fx = /Mega-([XYZ])$/.exec(e.forme), slug = toSlug(e.baseSpecies) + '-mega' + (fx ? '-' + fx[1].toLowerCase() : '');
    if (out[slug]) continue;   // 겉모습만 다른 폼(싸리용 컬리/드루피/스트레치 등)은 하나로
    const b = e.baseStats, ab = [], seen = {};
    for (const key of Object.keys(e.abilities)) {
      if (key === 'S') continue;
      const nm = e.abilities[key], sl = toSlug(nm);
      if (!sl || seen[sl]) continue; seen[sl] = 1;
      ab.push({ s: sl, en: nm, h: key === 'H' ? 1 : 0 });
    }
    const st = [b.hp, b.atk, b.def, b.spa, b.spd, b.spe];
    if (!ab.length || st.some(n => typeof n !== 'number')) continue;
    out[slug] = { slug, dex: e.num, x: rsXOf(slug), types: e.types.map(t => String(t).toLowerCase()), st, ab };
  }
  return out;
}

async function buildRoster(dirs) {
  const prevR = prev && prev.roster;
  const prevMap = {}; ((prevR && prevR.megas) || []).forEach(m => { prevMap[m.slug] = m; });

  // 1) Showdown 도감 (+ 그 게임 mod 에 따로 적힌 폼/종족값이 있으면 덮어씀)
  let dex = null;
  try { dex = await get(SD + 'pokedex.json', 'json'); }
  catch (e) {
    try { dex = parseTable(await get(RAW + 'data/pokedex.ts')); warn('pokedex.json 대신 pokedex.ts 로 읽었어요.'); }
    catch (e2) { warn('Showdown 도감을 못 읽었어요: ' + e2.message); }
  }
  if (dex && dirs.length) {
    const mf = await modFile(dirs, 'pokedex.ts');
    if (mf) {
      try {
        const T = parseTable(mf.text);
        for (const k of Object.keys(T)) {
          const me = T[k]; if (!me || typeof me !== 'object') continue;
          const base = dex[k] || {};
          dex[k] = Object.assign({}, base, me, { baseStats: Object.assign({}, base.baseStats, me.baseStats), abilities: Object.assign({}, base.abilities, me.abilities) });
        }
      } catch (e) { warn('mod pokedex.ts 해석 실패(기본 도감만 사용): ' + e.message); }
    }
  }
  const recs = dex ? megasFromDex(dex) : {};

  // 2) PokeAPI: 도감번호(폼 id) + Showdown 에 없는 메가
  let pk = null;
  try { pk = await get(PK + 'pokemon?limit=4000', 'json'); } catch (e) { warn('PokeAPI 목록을 못 읽었어요: ' + e.message); }
  const pkId = {}, pkNames = [];
  ((pk && pk.results) || []).forEach(x => {
    if (!/-mega(-[xyz])?$/.test(x.name)) return;
    const q = /\/pokemon\/(\d+)\/?$/.exec(x.url || ''); if (!q) return;
    pkId[x.name] = +q[1]; pkNames.push(x.name);
  });
  Object.keys(recs).forEach(sl => { if (pkId[sl]) recs[sl].id = pkId[sl]; else if (prevMap[sl] && prevMap[sl].id) recs[sl].id = prevMap[sl].id; });
  Object.keys(prevMap).forEach(sl => { if (!recs[sl]) recs[sl] = prevMap[sl]; });   // 이전에 찾은 건 계속 유지
  const need = pkNames.filter(n => !recs[n]);
  await pool(need, 4, async name => {
    const j = await get(PK + 'pokemon/' + pkId[name], 'json');
    const sp = /\/pokemon-species\/(\d+)\/?$/.exec((j.species && j.species.url) || ''), m = {};
    (j.stats || []).forEach(t => { m[t.stat.name] = t.base_stat; });
    const st = [m['hp'], m['attack'], m['defense'], m['special-attack'], m['special-defense'], m['speed']];
    if (!sp || st.some(n => typeof n !== 'number')) return;
    const types = (j.types || []).slice().sort((a, b) => a.slot - b.slot).map(t => t.type.name);
    const ab = (j.abilities || []).slice().sort((a, b) => a.slot - b.slot).map(a => ({ s: a.ability.name, en: title(a.ability.name), h: a.is_hidden ? 1 : 0 }));
    if (!types.length || !ab.length) return;
    recs[name] = { slug: name, dex: +sp[1], id: pkId[name], x: rsXOf(name), types, st, ab };
  });

  // 3) 같은 (도감번호|X·Y·Z) 는 하나로 (이름이 짧은 쪽)
  const dd = {};
  Object.values(recs).forEach(r => { const key = r.dex + '|' + (r.x || ''); if (!dd[key] || r.slug.length < dd[key].slug.length) dd[key] = r; });
  const megas = Object.values(dd).sort((a, b) => (a.dex - b.dex) || (a.slug < b.slug ? -1 : 1));
  if (megas.length < 5) throw new Error('메가 목록이 너무 적음(' + megas.length + ') — 로스터는 이전 값 유지');

  // 4) 특성 이름·설명 (이미 아는 건 다시 안 받음)
  const abil = Object.assign({}, prevR && prevR.abil);
  const fresh = {};
  megas.forEach(m => (m.ab || []).forEach(a => { if (!abil[a.s]) fresh[a.s] = a.en || title(a.s); }));
  const freshList = Object.keys(fresh);
  if (freshList.length) {
    let sdAb = {};
    try { sdAb = await get(SD + 'abilities.json', 'json'); } catch (e) { warn('Showdown 특성 설명을 못 읽었어요: ' + e.message); }
    const bySlug = {}; Object.keys(sdAb).forEach(k => { const a = sdAb[k]; if (a && a.name) bySlug[toSlug(a.name)] = a; });
    await pool(freshList, 4, async sl => {
      const rec = { en: (bySlug[sl] && bySlug[sl].name) || fresh[sl] };
      if (bySlug[sl]) rec.sd = String(bySlug[sl].shortDesc || bySlug[sl].desc || '').slice(0, 300);
      abil[sl] = rec;
      try {
        const a = await get(PK + 'ability/' + sl, 'json');
        const ko = ((a.names || []).filter(n => n.language && n.language.name === 'ko')[0] || {}).name;
        const fl = (a.flavor_text_entries || []).filter(f => f.language && f.language.name === 'ko');
        if (ko) rec.ko = ko;
        if (fl.length) rec.kd = String(fl[fl.length - 1].flavor_text).replace(/\s+/g, ' ');
      } catch (e) { /* PokeAPI 에 아직 없으면 영문으로 먼저 보임 */ }
    });
  }
  // 앱이 쓰는 특성만 남기고(오래돼 안 쓰는 건 정리) 키 순서를 고정
  const used = {}; megas.forEach(m => (m.ab || []).forEach(a => { used[a.s] = 1; }));
  const abilOut = {}; Object.keys(abil).filter(k => used[k]).sort().forEach(k => { abilOut[k] = abil[k]; });
  return { v: 1, megas, abil: abilOut };
}

/* ---------------- 패치: 기술·특성 수정분 + 배울 수 있는 기술 ---------------- */
async function buildPatch(info, dirs) {
  const mod = info.gen + ':' + info.series;
  const prevP = prev && prev.mod === mod ? prev.patch : null;
  if (!dirs.length) return { patch: { moves: {}, abilities: {}, learn: null }, used: [] };   // 덮어쓸 mod 가 없는 게임
  const [mv, ab, lr] = await Promise.all([modFile(dirs, 'moves.ts'), modFile(dirs, 'abilities.ts'), modFile(dirs, 'learnsets.ts')]);
  if (!mv && !ab && !lr) throw new Error('Showdown mod 파일을 하나도 못 읽음 (폴더: ' + dirs.join(', ') + ') — 패치는 이전 값 유지');
  const used = [...new Set([mv, ab, lr].filter(Boolean).map(x => x.dir))];
  let moves = prevP ? prevP.moves : {}, abilities = prevP ? prevP.abilities : {}, learn = prevP ? prevP.learn : null;
  try {
    const b = build(mv ? mv.text : '', ab ? ab.text : '');
    if (mv) moves = b.moves; if (ab) abilities = b.abilities;
  } catch (e) { warn('기술/특성 패치 해석 실패(이전 값 유지): ' + e.message); }
  try {
    const l = lr ? buildLearn(lr.text) : null;
    if (l) learn = l; else if (lr) warn('learnsets.ts 를 읽었지만 쓸 만한 목록이 없어 이전 값을 유지합니다.');
  } catch (e) { warn('배울 수 있는 기술 목록 해석 실패(이전 값 유지): ' + e.message); }
  return { patch: { moves, abilities, learn }, used };
}

/* ---------------- main ---------------- */
async function main() {
  const info = gameInfo();
  log(`게임: gen${info.gen} ${info.series || '(본편)'} ${info.reg ? 'reg ' + info.reg : ''}`);
  const dirs = await modDirs(info);
  log('mod 폴더 후보:', dirs.join(', ') || '(없음)');

  let roster = prev && prev.roster || { v: 1, megas: [], abil: {} };
  try { roster = await buildRoster(dirs); log(`메가 ${roster.megas.length}종 · 특성 ${Object.keys(roster.abil).length}개`); }
  catch (e) { warn('로스터 갱신 실패(이전 값 유지): ' + e.message); }

  let patch = prev && prev.mod === info.gen + ':' + info.series ? prev.patch : { moves: {}, abilities: {}, learn: null }, used = (prev && prev.dirs) || [];
  try { const r = await buildPatch(info, dirs); patch = r.patch; used = r.used; log(`기술 패치 ${Object.keys(patch.moves).length}개 · 특성 패치 ${Object.keys(patch.abilities).length}개 · 기술목록 ${patch.learn ? Object.keys(patch.learn).length : 0}종 (폴더: ${used.join(', ') || '-'})`); }
  catch (e) { warn('패치 갱신 실패(이전 값 유지): ' + e.message); }

  const body = { schema: 1, game: { gen: info.gen, series: info.series, reg: info.reg, format: info.format }, mod: info.gen + ':' + info.series, dirs: used, roster, patch };
  const stable = JSON.stringify(body);
  const prevStable = prev ? JSON.stringify((({ updated, checked, ...r }) => r)(prev)) : '';
  if (!FORCE && stable === prevStable) { log('변경 없음 — 파일을 쓰지 않습니다.'); return; }
  if (!roster.megas.length && !Object.keys(patch.moves).length && !patch.learn) throw new Error('받은 데이터가 하나도 없어서 저장하지 않습니다.');
  const out = Object.assign({ updated: new Date().toISOString() }, body);
  if (DRY) { log('--dry: 저장하지 않음 (', Math.round(JSON.stringify(out).length / 1024), 'KB )'); return; }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  log('저장:', path.relative(ROOT, OUT), Math.round(JSON.stringify(out).length / 1024) + 'KB');
}
main().catch(e => { console.error(e); process.exit(1); });
