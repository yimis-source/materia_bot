// SINU (USC) bot: reads the offer, picks the best schedule, enrolls, and watches for seats.
// Usage: npm start | npm run once | npm run dry   (flags: --once --dry-run, --inscribir COD GRUPO)
import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolver } from './solver.mjs';

const SINU = 'https://sinu.usc.edu.co:8443/sinugwt/';
const argv = process.argv.slice(2), args = new Set(argv);
const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)));
const DRY = args.has('--dry-run') || !cfg.autoInscribir;
const { SINU_USER, SINU_PASS, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID } = process.env;
if (!SINU_USER || !SINU_PASS) throw new Error('Falta SINU_USER / SINU_PASS en .env');

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
// State survives restarts (GitHub Actions starts fresh every run): sent messages, seen groups, failures.
const ESTADO = process.env.STATE_FILE ?? 'state.json';
const estado = existsSync(ESTADO) ? JSON.parse(readFileSync(ESTADO)) : {};
const enviados = new Set(estado.enviados); // each message is sent once, so polling doesn't spam
const tg = (metodo, body) => fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/${metodo}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(r => r.json()).catch(e => ({ ok: false, description: e.message }));
async function telegram(text) {
  execFile('notify-send', ['-u', 'critical', 'Matrícula USC', text], () => {}); // fails silently on servers
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return;
  const r = await tg('sendMessage', { chat_id: TELEGRAM_CHAT_ID, text: `🎓 ${text}` });
  if (!r.ok) log('Telegram error', r.description);
}
function avisar(msg) {
  log('🔔', msg);
  if (enviados.has(msg)) return;
  enviados.add(msg);
  pendientes.push(telegram(msg));
}
const pendientes = []; // awaited before exit so --once doesn't drop messages
// Did I write /estado to the bot since the last run? Only my own chat counts.
async function pidioEstado() {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return false;
  const r = await tg('getUpdates', { offset: (estado.tgOffset ?? 0) + 1, allowed_updates: ['message'] });
  const ups = r.ok ? r.result : [];
  if (ups.length) estado.tgOffset = ups.at(-1).update_id;
  return ups.some(u => String(u.message?.chat.id) === String(TELEGRAM_CHAT_ID) && /^\/estado/i.test(u.message.text ?? ''));
}
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
let gruposVistos = estado.grupos ? new Set(estado.grupos) : null; // `${cod}:${grupo}` seen last time
let fallos = estado.fallos ?? 0;
let dia = estado.dia ?? { fecha: hoy(), ok: 0, fallos: 0 }; // today's check counts, for the daily summary
const guardar = () => writeFileSync(ESTADO, JSON.stringify({
  ...estado, enviados: [...enviados], grupos: gruposVistos && [...gruposVistos], fallos, dia,
}));
const esOferta = r => r.url().includes('/matf32/srcofematricula/fetch');
const esMaterias = r => r.url().includes('/matf32/srctemmatricula/fetch');

async function abrirMatricula(page) {
  await page.goto(SINU, { timeout: 90_000 }); // SINU is often slow from GitHub's servers
  await page.getByRole('textbox', { name: 'Usuario' }).fill(SINU_USER);
  await page.getByRole('textbox', { name: 'Clave' }).fill(SINU_PASS);
  await page.getByRole('textbox', { name: 'Clave' }).press('Enter');
  const menu = page.getByText('Matrícula individual', { exact: true }).first();
  // "Usted ya inició sesión en esta máquina. ¿Desea cerrar la sesión abierta?" -> OK
  const yaLogueado = page.getByText(/Usted (ya )?inició sesión/); // "...en esta máquina" or "...desde la máquina [IP]"
  await menu.or(yaLogueado).first().waitFor({ timeout: 30000 }).catch(() => { throw new Error('Login falló (¿clave?)'); });
  if (await yaLogueado.isVisible()) await page.getByText('OK', { exact: true }).click();
  await menu.waitFor({ timeout: 30000 }).catch(() => { throw new Error('Login falló (¿clave?)'); });
  await menu.click();
  const periodo = page.getByText(/^\d{4}[A-Z]$/).first(); // current period row, e.g. 2027A
  await periodo.waitFor();
  // The page calls this endpoint several times; some replies carry no list.
  const conLista = async r => esMaterias(r) && r.ok() && Array.isArray((await r.json().catch(() => ({}))).response);
  const [resp] = await Promise.all([page.waitForResponse(conLista, { timeout: 30000 }), periodo.click()]);
  await page.getByText('Grupos ofertados').first().waitFor();
  await page.waitForTimeout(1000);
  const campo = label => page.evaluate(l => {
    const lab = [...document.querySelectorAll('label')].find(e => e.textContent.trim().startsWith(l));
    return Number(document.getElementById(lab?.htmlFor)?.value);
  }, label);
  return {
    periodo: await periodo.textContent(),
    nivelMax: await campo('Nivel Académico'),
    maxCreditos: await campo('Máximo unidades a matricular'),
    materias: (await resp.json()).response,
  };
}

// Expand a subject row and return its groups (from the JSON the page itself requests).
async function abrirMateria(page, cod) {
  const fila = page.getByText(cod, { exact: true }).first();
  await fila.scrollIntoViewIfNeeded();
  const [r] = await Promise.all([page.waitForResponse(r => esOferta(r) && r.ok(), { timeout: 20000 }), fila.click()]);
  await page.waitForTimeout(800);
  return (await r.json()).response ?? [];
}
async function cerrarMateria(page, cod) {
  await page.getByText(cod, { exact: true }).first().click();
  await page.waitForTimeout(500);
}

async function leerOferta(page, base) {
  const materias = [];
  for (const t of base.materias) {
    if (!t.num_grupo && t.num_nivel > base.nivelMax) continue; // only my level and lower (plus what I already have)
    const grupos = await abrirMateria(page, t.cod_materia);
    await cerrarMateria(page, t.cod_materia);
    const m = {
      cod: t.cod_materia, nombre: t.nom_materia, nivel: t.num_nivel, creditos: t.uni_teorica,
      inscrito: grupos.find(g => g.ind_mat_temporal)?.num_grupo ?? t.num_grupo ?? null,
      grupos: grupos.map(g => ({ grupo: g.num_grupo, hora: g.des_hora, cupo: g.num_cupo })),
    };
    estado.horas ??= {};
    for (const g of m.grupos) estado.horas[`${m.cod}:${g.grupo}`] = g.hora; // remember hours in case SINU hides a group
    // SINU sometimes stops listing a group you still hold: keep it (last known hours) so it isn't "dropped".
    if (m.inscrito && !m.grupos.some(g => g.grupo === m.inscrito)) {
      m.grupos.push({ grupo: m.inscrito, hora: estado.horas[`${m.cod}:${m.inscrito}`] ?? '', cupo: 0, oculto: true });
      m.oculto = true;
    }
    materias.push(m);
  }
  return materias;
}

// One SINU session: login, open Matrícula individual, run fn, always log out.
async function conSesion(browser, fn) {
  const page = await browser.newPage({ viewport: { width: 1900, height: 1400 } });
  try {
    return await fn(page, await abrirMatricula(page));
  } catch (e) {
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-error.png` }).catch(() => {});
    throw e;
  } finally {
    await page.getByText('Salir', { exact: true }).click({ timeout: 3000 }).catch(() => {}); // free the session
    await page.waitForTimeout(1000);
    await page.close();
  }
}

// Move a subject to a group. After a change SINU reloads and reorders the grid, so each move
// gets a fresh session, and the result is read from yet another one.
async function mover(browser, cod, grupo) {
  const clic = await conSesion(browser, page => inscribir(page, cod, grupo));
  if (clic === 'ya') return true;
  if (!clic) return false;
  return conSesion(browser, (page, base) => base.materias.find(t => t.cod_materia === cod)?.num_grupo === grupo);
}

// Click the "Inscribir" radio of one group. The radio lives in SmartGWT's frozen column,
// a separate table whose rows share aria-posinset with the data rows.
// Returns 'ya' (already mine), false (no radio / withdraw prompt), or true (clicked).
async function inscribir(page, cod, grupo) {
  await abrirMateria(page, cod);
  const pos = await page.locator('tr[aria-posinset]', { has: page.getByText(grupo, { exact: true }) })
    .last().getAttribute('aria-posinset');
  const radio = page.locator(`tr[aria-posinset="${pos}"] img[src*="radio_"]`).last();
  if (!(await radio.count())) { await cerrarMateria(page, cod); return false; } // no radio = clash or no seat
  // Clicking the group you already hold asks "Retiro de Grupo" = WITHDRAW it. Never do that.
  if ((await radio.getAttribute('src')).includes('radio_check')) return 'ya';
  await radio.click();
  // SINU dialogs are SmartGWT windows (no button role). Confirm with OK, except a withdraw prompt.
  for (let i = 0; i < 3; i++) {
    await page.waitForTimeout(1500);
    if (await page.getByText('Retiro de Grupo', { exact: true }).isVisible().catch(() => false)) {
      await page.getByText('Cancelar', { exact: true }).last().click();
      log('⚠️ El SINU pidió retirar un grupo: cancelado');
      await page.waitForTimeout(1000);
      return false;
    }
    const ok = page.getByText(/^(OK|Sí|Si|Aceptar)$/).last();
    if (!(await ok.isVisible().catch(() => false))) break;
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${i}.png` }); // debug: what was confirmed
    await ok.click();
  }
  await page.waitForTimeout(2000); // let SINU save before logging out
  return true;
}

const fmt = (materias, plan) => plan.map(e => {
  const g = materias.find(m => m.cod === e.cod).grupos.find(g => g.grupo === e.grupo);
  return `  ${e.cod} ${e.grupo}  ${(g.hora || 'horario oculto en el SINU').replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' | ')}  (cupo ${g.cupo})`;
}).join('\n');

async function ciclo(browser) {
  const page = await browser.newPage({ viewport: { width: 1900, height: 1400 } });
  try {
    const base = await abrirMatricula(page);
    const materias = await leerOferta(page, base);
    const opts = { ...cfg, nivelMax: base.nivelMax, maxCreditos: base.maxCreditos };
    const ideal = resolver(materias, { ...opts, ignorarCupo: true });
    const ahora = resolver(materias, opts);
    const actual = materias.filter(m => m.inscrito).map(m => ({ cod: m.cod, grupo: m.inscrito }));
    log(`${base.periodo} · nivel ≤ ${base.nivelMax} · máx ${base.maxCreditos} créditos`);
    log(`Inscrito:\n${fmt(materias, actual)}\nIdeal:\n${fmt(materias, ideal)}\nPosible ahora:\n${fmt(materias, ahora)}`);

    // New groups published (e.g. ISI39 had none) -> tell me, even if they don't fit my rules.
    const grupos = materias.flatMap(m => m.grupos.filter(g => !g.oculto).map(g => ({ m, g, k: `${m.cod}:${g.grupo}` })));
    if (gruposVistos) for (const { m, g, k } of grupos) if (!gruposVistos.has(k))
      avisar(`Nuevo grupo publicado: ${m.cod} ${m.nombre} ${g.grupo} · ${g.hora.replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' | ')} · cupo ${g.cupo}`);
    gruposVistos = new Set(grupos.map(x => x.k));
    const sinGrupos = materias.filter(m => !m.grupos.length).map(m => m.cod);
    if (sinGrupos.length) log(`📭 Sin horarios publicados: ${sinGrupos.join(', ')}`);
    for (const m of materias.filter(m => m.oculto))
      avisar(`Tu grupo ${m.cod} ${m.inscrito} ya no aparece en la oferta del SINU. Sigues inscrito; revisa que no lo hayan cancelado.`);

    // shortcut: un-enrolling isn't automated (never tried on the real site); the user is told to drop by hand.
    const retirar = actual.filter(a => !ahora.some(e => e.cod === a.cod));
    if (retirar.length) avisar(`Retira a mano: ${retirar.map(a => `${a.cod} ${a.grupo}`).join(', ')} (el bot no retira materias)`);
    // Move every subject that needs it (seat freed in the ideal -> change the whole schedule).
    let cambios = ahora.filter(e => materias.find(m => m.cod === e.cod).inscrito !== e.grupo);
    const hubo = cambios.length > 0;
    if (cambios.length) {
      avisar(`Mejor horario disponible: ${cambios.map(e => `${e.cod} ${e.grupo}`).join(', ')}`);
      // Two passes: a move can be blocked by a clash that the other move removes.
      for (let pass = 0; pass < 2 && cambios.length && !DRY; pass++) {
        const fallidos = [];
        for (const e of cambios) {
          const ok = await mover(browser, e.cod, e.grupo).catch(err => (log('Error al mover:', err.message), false));
          log(ok ? `✅ Inscrito ${e.cod} ${e.grupo}` : `⚠️ No se pudo inscribir ${e.cod} ${e.grupo}`);
          if (ok) avisar(`Inscrito ${e.cod} ${e.grupo}`); else fallidos.push(e);
        }
        cambios = fallidos;
      }
      if (DRY) log('(dry-run: no se inscribió nada)');
      else if (cambios.length) avisar(`Quedaron sin cambiar: ${cambios.map(e => `${e.cod} ${e.grupo}`).join(', ')}. Revisa el SINU.`);
    }
    const espera = ideal.filter(e => !ahora.some(a => a.cod === e.cod && a.grupo === e.grupo));
    if (espera.length) log(`👀 Esperando cupo en: ${espera.map(e => `${e.cod} ${e.grupo}`).join(', ')}`);
    else avisar(`Tienes el horario ideal: ${ahora.map(e => `${e.cod} ${e.grupo}`).join(', ')}. Sigo vigilando grupos nuevos.`);
    const tras = hubo && !DRY ? ahora : actual; // after moving, what I (should) have now
    return [
      `📋 Matrícula ${base.periodo}`,
      `Inscrito:\n${fmt(materias, tras)}`,
      espera.length ? `Esperando cupo:\n${fmt(materias, espera)}` : '✅ Ya tienes el horario ideal',
      sinGrupos.length ? `Sin horarios: ${sinGrupos.join(', ')}` : '',
    ].filter(Boolean).join('\n');
  } finally {
    await page.getByText('Salir', { exact: true }).click({ timeout: 3000 }).catch(() => {}); // free the session
    await page.waitForTimeout(1000);
    await page.close();
  }
}

const esperar = min => new Promise(r => setTimeout(r, min * 60_000));

// Visible browser: the university firewall blocks headless Chrome. On a server run it under xvfb-run.
const browser = await chromium.launch({ headless: false });
try {
  if (args.has('--inscribir')) { // manual move, e.g. --inscribir ISI41 POW01
    const [cod, grupo] = argv.slice(argv.indexOf('--inscribir') + 1);
    const ok = await mover(browser, cod, grupo);
    log(ok ? `✅ Inscrito ${cod} ${grupo}` : `⚠️ No se pudo inscribir ${cod} ${grupo}`);
    await telegram(ok ? `Inscrito ${cod} ${grupo} (manual)` : `No se pudo inscribir ${cod} ${grupo} (manual)`);
    process.exitCode = ok ? 0 : 1;
  } else {
    avisar(`Bot de matrícula activo${DRY ? ' (solo avisos, sin inscribir)' : ''}.`);
    const quiereEstado = await pidioEstado();
    while (true) {
      if (dia.fecha !== hoy()) dia = { fecha: hoy(), ok: 0, fallos: 0, ayer: { fecha: dia.fecha, ok: dia.ok, fallos: dia.fallos } };
      let resumen = null;
      for (let intento = 1; intento <= 3 && !resumen; intento++) { // SINU often times out: retry
        try { resumen = await ciclo(browser); } catch (e) {
          log(`Error (intento ${intento}/3):`, e.message);
          if (intento < 3) await esperar(1); else {
            dia.fallos++;
            if (++fallos === 3) avisar(`El bot falla seguido: ${e.message}`); // e.g. password changed, site down, IP blocked
            process.exitCode = 1; // so a failed check shows red in GitHub Actions
          }
        }
      }
      if (resumen) {
        if (fallos >= 3) { // recovered: say so, and let the same error alert again next time
          for (const m of enviados) if (m.startsWith('El bot falla seguido')) enviados.delete(m);
          pendientes.push(telegram('El bot volvió a funcionar ✅'));
        }
        fallos = 0; dia.ok++;
        if (estado.resumenFecha !== hoy()) { // first good check of the day -> daily summary
          const a = dia.ayer;
          await telegram(`${resumen}${a ? `\nRevisiones del ${a.fecha}: ${a.ok} bien, ${a.fallos} fallidas` : ''}`);
          estado.resumenFecha = hoy();
        } else if (quiereEstado) await telegram(resumen);
      }
      guardar();
      if (args.has('--once')) break;
      await esperar(cfg.intervaloMinutos);
    }
  }
} finally {
  await Promise.all(pendientes);
  await browser.close();
}
