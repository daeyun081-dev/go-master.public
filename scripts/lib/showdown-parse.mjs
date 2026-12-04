/**
 * Showdown mod(.ts) 해석기 — index.html 의 '포챔스 패치 레이어'(parseTable · moveOverride · build · buildLearn)와 같은 코드.
 * (앱은 브라우저에서, 이 폴더의 스크립트는 깃허브 액션에서 같은 방식으로 읽는다. 한쪽을 고치면 다른 쪽도 같이 고쳐 주세요.)
 */
  function parseTable(src) {
    var i = 0, n = src.length;
    function ws() {
      for (;;) {
        while (i < n && /\s/.test(src[i])) i++;
        if (src[i] === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; }
        else if (src[i] === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? n : i + 2; }
        else break;
      }
    }
    function skipStr(q) {   // src[i] === q
      i++;
      while (i < n && src[i] !== q) { if (src[i] === '\\') i++; else if (q === '`' && src[i] === '$' && src[i + 1] === '{') { i += 2; var d = 1; while (i < n && d) { if (src[i] === '{') d++; else if (src[i] === '}') d--; i++; } continue; } i++; }
      i++;
    }
    function readStr() { var q = src[i], s = i + 1; skipStr(q); return src.slice(s, i - 1).replace(/\\(.)/g, '$1'); }
    function skipBalanced() {   // 열린 괄호 하나를 짝 맞춰 건너뜀
      var d = 0;
      do {
        var c = src[i];
        if (c === '"' || c === "'" || c === '`') { skipStr(c); continue; }
        if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? n : i + 2; continue; }
        if (c === '{' || c === '[' || c === '(') d++; else if (c === '}' || c === ']' || c === ')') d--;
        i++;
      } while (i < n && d > 0);
    }
    function skipExpr() {   // 값 하나(함수·식 등)를 최상위 ',' 또는 닫는 '}' 앞까지 건너뜀
      var d = 0;
      while (i < n) {
        var c = src[i];
        if (c === '"' || c === "'" || c === '`') { skipStr(c); continue; }
        if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? n : i + 2; continue; }
        if (c === '{' || c === '[' || c === '(') d++;
        else if (c === '}' || c === ']' || c === ')') { if (d === 0) return; d--; }
        else if (c === ',' && d === 0) return;
        i++;
      }
    }
    function parseArr() {   // src[i] === '[' : 문자열 배열만 값으로 읽고, 그 밖의 원소(객체 등)는 건너뜀
      var a = []; i++;
      for (;;) {
        ws();
        if (i >= n) return a;
        var c = src[i];
        if (c === ']') { i++; return a; }
        if (c === ',') { i++; continue; }
        if (c === '"' || c === "'") { a.push(readStr()); continue; }
        var before = i; skipExpr(); if (i === before) i++;
      }
    }
    function parseValue() {
      ws();
      var c = src[i];
      if (c === '{') return parseObj();
      if (c === '[') return parseArr();
      if (c === '"' || c === "'") { var s = readStr(); ws(); if (src[i] === ',' || src[i] === '}' || src[i] === ']' || i >= n) return s; skipExpr(); return undefined; }
      var m = /^-?\d+(?:\.\d+)?(?![\w.])/.exec(src.slice(i, i + 24));
      if (m) { var save = i; i += m[0].length; ws(); if (src[i] === ',' || src[i] === '}' || i >= n) return +m[0]; i = save; skipExpr(); return undefined; }
      m = /^(true|false|null)(?![\w$])/.exec(src.slice(i, i + 8));
      if (m) { var sv = i; i += m[0].length; ws(); if (src[i] === ',' || src[i] === '}' || i >= n) return m[0] === 'true' ? true : m[0] === 'false' ? false : null; i = sv; skipExpr(); return undefined; }
      skipExpr(); return undefined;   // 함수 · 배열 · 식 등
    }
    function parseObj() {   // src[i] === '{'
      var o = {}; i++;
      for (;;) {
        ws();
        if (i >= n) return o;
        if (src[i] === '}') { i++; return o; }
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '.' && src.substr(i, 3) === '...') { i += 3; skipExpr(); continue; }
        var key;
        if (src[i] === '"' || src[i] === "'") key = readStr();
        else if (src[i] === '[') { skipBalanced(); key = null; }
        else { var m = /^[A-Za-z_$][\w$]*|^\d+/.exec(src.slice(i, i + 80)); if (!m) { i++; continue; } key = m[0]; i += key.length; }
        ws();
        if (src[i] === ':') { i++; var v = parseValue(); if (key !== null && v !== undefined) o[key] = v; ws(); }
        else if (src[i] === '(') { skipBalanced(); ws(); if (src[i] === '{') skipBalanced(); }   // 메서드 onHit(...) { ... }
        /* 그 밖(축약 속성 등)은 무시 */
      }
    }
    // "export const Moves ... = {" 같은 첫 객체 리터럴을 찾는다
    var m0 = /export\s+const\s+\w+[^=]*=\s*\{/.exec(src);
    if (!m0) throw new Error('표를 못 찾음');
    i = m0.index + m0[0].length - 1;
    return parseObj();
  }

  function moveOverride(e) {
    var o = {};
    if (typeof e.basePower === 'number') o.pw = e.basePower;
    if (typeof e.accuracy === 'number') o.ac = e.accuracy; else if (e.accuracy === true) o.ac = 0;
    if (typeof e.pp === 'number') o.pp = e.pp;
    if (typeof e.priority === 'number') o.pr = e.priority;
    if (typeof e.critRatio === 'number') o.cr = Math.max(0, e.critRatio - 1);
    if (typeof e.type === 'string') o.ty = e.type.toLowerCase();
    if (typeof e.category === 'string') o.cat = e.category.toLowerCase();
    if (e.secondary === null) { o.sc = 0; }
    else if (e.secondary && typeof e.secondary === 'object') {
      if (typeof e.secondary.chance === 'number') {
        o.sc = e.secondary.chance;
        o.sk = e.secondary.volatileStatus === 'flinch' ? 'flinch' : e.secondary.status ? 'ail' : 'stat';
      }
    }
    return Object.keys(o).length ? o : null;
  }

  function build(movesSrc, abSrc) {
    var moves = {}, ab = {}, nm = 0, na = 0;
    if (movesSrc) {
      var T = parseTable(movesSrc);
      Object.keys(T).forEach(function (id) {
        var e = T[id]; if (!e || typeof e !== 'object') return;
        if (e.inherit !== true) return;   // 본편에 이미 있는 기술의 수정분만 (포챔스에 새로 생긴 기술은 PokeAPI에 없어 대상 아님)
        var o = moveOverride(e); if (o) { moves[id] = o; nm++; }
      });
    }
    if (abSrc) {
      var A = parseTable(abSrc);
      Object.keys(A).forEach(function (id) { var e = A[id]; if (e && typeof e === 'object' && e.inherit === true) { ab[id] = 1; na++; } });
    }
    return { moves: moves, abilities: ab, nm: nm, na: na };
  }

  function buildLearn(src) {
    var out = {}, cnt = 0, T = parseTable(src);
    Object.keys(T).forEach(function (id) {
      var e = T[id]; if (!e || typeof e !== 'object' || !e.learnset || typeof e.learnset !== 'object') return;
      var ids = Object.keys(e.learnset).filter(function (k) { var v = e.learnset[k]; return !Array.isArray(v) || v.length; });
      if (ids.length >= 4) { out[id] = ids.join(','); cnt++; }
    });
    return cnt >= 50 ? out : null;   // 이상하게 적게 읽혔으면 쓰지 않음(기술 목록이 망가지는 사고 방지)
  }

export { parseTable, moveOverride, build, buildLearn };
