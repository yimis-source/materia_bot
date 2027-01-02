import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHora, resolver, resumen } from './solver.mjs';

// Real 2027A offer captured from SINU (level 8 + some level 9/10).
const M = (cod, nivel, inscrito, grupos) => ({ cod, nivel, creditos: 3, inscrito, grupos: grupos.map(([grupo, hora, cupo]) => ({ grupo, hora, cupo })) });
const materias = [
  M('ISI40', 8, null, [['CMO01', 'Lunes&nbsp;18:30&nbsp;-&nbsp;21:30', 0], ['CMO02', 'Viernes 18:30 - 21:30', 19]]),
  M('ISI39', 8, null, []),
  M('ISI38', 8, 'PIP03', [['PIP03', 'Martes 18:30 - 21:30', 35], ['PIP02', 'Lunes 18:30 - 21:30', 40], ['PIP01', 'Martes 14:00 - 17:00', 29]]),
  M('ISI42', 8, 'GST01', [['GST01', 'Jueves 18:30 - 21:30', 17]]),
  M('ISI41', 8, 'POW04', [['POW04', 'Viernes 18:30 - 21:30', 26], ['POW03', 'Sábado 07:00 - 10:00', 49], ['POW02', 'Jueves 18:30 - 21:30', 19]]),
  M('ISI47', 9, null, [['ARE01', 'Lunes 18:30 - 21:30', 41]]), // higher level: must be ignored
];
const cfg = { nivelMax: 8, maxCreditos: 15, horaMin: '18:00', horaMax: '23:00', menosDias: true, diasSeguidos: true, preferir: 'temprano' };

test('parseHora handles nbsp, accents and several sessions', () => {
  assert.deepEqual(parseHora('Miércoles&nbsp;07:00&nbsp;-&nbsp;10:00<br/>Sábado 18:30 - 21:30'),
    [{ dia: 2, ini: 420, fin: 600 }, { dia: 5, ini: 1110, fin: 1290 }]);
});

test('ideal waits for full CMO01; never picks level 9', () => {
  assert.equal(resumen(resolver(materias, { ...cfg, ignorarCupo: true })), 'ISI38:PIP03 ISI40:CMO01 ISI41:POW04 ISI42:GST01');
});

test('with real seats: keeps current groups, no night slot for ISI40', () => {
  assert.equal(resumen(resolver(materias, cfg)), 'ISI38:PIP03 ISI41:POW04 ISI42:GST01');
});

test('when CMO01 frees a seat it is taken', () => {
  const m = structuredClone(materias); m[0].grupos[0].cupo = 1;
  assert.equal(resumen(resolver(m, cfg)), 'ISI38:PIP03 ISI40:CMO01 ISI41:POW04 ISI42:GST01');
});

test('an enrolled subject can be dropped for consecutive days', () => {
  const m = [
    M('A', 1, 'A1', [['A1', 'Lunes 18:30 - 21:30', 0]]),
    M('B', 1, 'B1', [['B1', 'Jueves 18:30 - 21:30', 9]]),
    M('C', 1, null, [['C1', 'Martes 18:30 - 21:30', 9]]),
  ];
  assert.equal(resumen(resolver(m, { ...cfg, maxCreditos: 6 })), 'A:A1 C:C1'); // Mon+Tue, B dropped
});

// Real state on 2026-12-30: ISI41 moved by hand to Saturday morning, ISI40 to Friday night.
const dic30 = [
  M('ISI40', 8, 'CMO02', [['CMO01', 'Lunes 18:30 - 21:30', 0], ['CMO02', 'Viernes 18:30 - 21:30', 2]]),
  M('ISI38', 8, 'PIP03', [['PIP03', 'Martes 18:30 - 21:30', 28], ['PIP02', 'Lunes 18:30 - 21:30', 40]]),
  M('ISI42', 8, 'GST01', [['GST01', 'Jueves 18:30 - 21:30', 4]]),
  M('ISI41', 8, 'POW03', [['POW04', 'Viernes 18:30 - 21:30', 16], ['POW03', 'Sábado 07:00 - 10:00', 41], ['POW02', 'Jueves 18:30 - 21:30', 19]]),
];

test('a day group I hold is kept, never dropped for losing credits', () => {
  assert.equal(resumen(resolver(dic30, cfg)), 'ISI38:PIP03 ISI40:CMO02 ISI41:POW03 ISI42:GST01');
  assert.equal(resumen(resolver(dic30, { ...cfg, ignorarCupo: true })), 'ISI38:PIP03 ISI40:CMO01 ISI41:POW04 ISI42:GST01');
});

test('once CMO01 frees, it moves everything to the night', () => {
  const m = structuredClone(dic30); m[0].grupos[0].cupo = 1;
  assert.equal(resumen(resolver(m, cfg)), 'ISI38:PIP03 ISI40:CMO01 ISI41:POW04 ISI42:GST01');
});

test('fewer and consecutive days win over spread ones', () => {
  const m = [
    M('A', 1, null, [['A1', 'Lunes 18:30 - 20:00', 5], ['A2', 'Martes 18:30 - 20:00', 5]]),
    M('B', 1, null, [['B1', 'Martes 20:00 - 21:30', 5], ['B2', 'Jueves 18:30 - 20:00', 5]]),
    M('C', 1, null, [['C1', 'Miércoles 18:30 - 20:00', 5], ['C2', 'Viernes 18:30 - 20:00', 5]]),
  ];
  assert.equal(resumen(resolver(m, cfg)), 'A:A2 B:B1 C:C1'); // Tue+Wed
});

test('a held group SINU stopped listing (hours unknown) is kept, not dropped', () => {
  const m = structuredClone(dic30); m[1].grupos = [{ grupo: 'PIP03', hora: '', cupo: 0 }]; // what bot.mjs injects (jan 2)
  assert.equal(resumen(resolver(m, cfg)), 'ISI38:PIP03 ISI40:CMO02 ISI41:POW03 ISI42:GST01');
});
