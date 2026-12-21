// Pure scheduling logic: no browser here, so it can be tested.
const DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const min = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// "Lunes&nbsp;18:30&nbsp;-&nbsp;21:30<br/>Miércoles ..." -> [{dia:0, ini:1110, fin:1290}, ...]
export function parseHora(desHora = '') {
  const txt = norm(desHora.replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' '));
  const re = /(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\s+(\d{1,2}:\d\d)\s*-\s*(\d{1,2}:\d\d)/g;
  return [...txt.matchAll(re)].map(m => ({ dia: DIAS.indexOf(m[1]), ini: min(m[2]), fin: min(m[3]) }));
}

const choca = (a, b) => a.some(x => b.some(y => x.dia === y.dia && x.ini < y.fin && y.ini < x.fin));

function puntaje(elegidos, materias, cfg) {
  const ses = elegidos.flatMap(e => e.sesiones);
  const dias = [...new Set(ses.map(s => s.dia))].sort((a, b) => a - b);
  const huecos = dias.length ? dias.at(-1) - dias[0] + 1 - dias.length : 0;
  const inicio = ses.reduce((t, s) => t + s.ini, 0);
  const cambios = elegidos.filter(e => materias.find(m => m.cod === e.cod).inscrito !== e.grupo).length;
  return [
    -elegidos.reduce((t, e) => t + e.creditos, 0), // 1. most credits
    cfg.menosDias ? dias.length : 0,                // 2. fewest days
    cfg.diasSeguidos ? huecos : 0,                  // 3. days in a row
    cambios,                                        // 4. don't move groups for nothing
    cfg.preferir === 'temprano' ? inicio : -inicio, // 5. earlier / later
  ];
}
const mejor = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };

/**
 * materias: [{cod, nombre, nivel, creditos, inscrito: 'GRUPO'|null, grupos: [{grupo, hora, cupo}]}]
 * ignorarCupo: true -> the ideal schedule (what to wait for); false -> best you can get now.
 * Enrolled subjects are not mandatory: they can be swapped out for a better schedule.
 * The group you already hold counts as having a seat.
 */
export function resolver(materias, { nivelMax, maxCreditos, ignorarCupo = false, ...cfg }) {
  const hMin = min(cfg.horaMin ?? '00:00'), hMax = min(cfg.horaMax ?? '23:59');
  const opciones = materias
    .filter(m => m.nivel <= nivelMax)
    .map(m => [
      ...m.grupos
        .map(g => ({ cod: m.cod, grupo: g.grupo, creditos: m.creditos, cupo: g.cupo, sesiones: parseHora(g.hora) }))
        .filter(g => g.sesiones.length && g.sesiones.every(s => s.ini >= hMin && s.fin <= hMax)
          && (ignorarCupo || g.cupo > 0 || g.grupo === m.inscrito)),
      null, // null = don't take this subject
    ]);

  let best = null, bestScore = null;
  (function dfs(i, elegidos, creditos) {
    if (i === opciones.length) {
      const s = puntaje(elegidos, materias, cfg);
      if (!best || mejor(s, bestScore)) { best = [...elegidos]; bestScore = s; }
      return;
    }
    for (const op of opciones[i]) {
      if (op === null) { dfs(i + 1, elegidos, creditos); continue; }
      if (creditos + op.creditos > maxCreditos || elegidos.some(e => choca(e.sesiones, op.sesiones))) continue;
      elegidos.push(op); dfs(i + 1, elegidos, creditos + op.creditos); elegidos.pop();
    }
  })(0, [], 0);
  return best ?? [];
}

export const resumen = plan => plan.map(e => `${e.cod}:${e.grupo}`).sort().join(' ');
