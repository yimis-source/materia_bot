// SINU (USC) bot: reads the offer, picks the best schedule, enrolls, and watches for seats.
// Usage: npm start | npm run once | npm run dry   (flags: --once --dry-run)
import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolver } from './solver.mjs';

const SINU = 'https://sinu.usc.edu.co:8443/sinugwt/';
const args = new Set(process.argv.slice(2));
const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)));
const DRY = args.has('--dry-run') || !cfg.autoInscribir;
const { SINU_USER, SINU_PASS, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID } = process.env;
if (!SINU_USER || !SINU_PASS) throw new Error('Falta SINU_USER / SINU_PASS en .env');

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
// State survives restarts (GitHub Actions starts fresh every run): sent messages, seen groups, failures.
const ESTADO = process.env.STATE_FILE ?? 'state.json';
const estado = existsSync(ESTADO) ? JSON.parse(readFileSync(ESTADO)) : {};
const enviados = new Set(estado.enviados); // each message is sent once, so polling doesn't spam
function avisar(msg) {
  log('🔔', msg);
  if (enviados.has(msg)) return;
  enviados.add(msg);
  execFile('notify-send', ['-u', 'critical', 'Matrícula USC', msg], () => {}); // fails silently on servers
  if (TELEGRAM_TOKEN && TELEGRAM_CHAT_ID)
    fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: `🎓 ${msg}` }),
    }).then(r => r.ok || log('Telegram error', r.status)).catch(e => log('Telegram error', e.message));
}
let gruposVistos = estado.grupos ? new Set(estado.grupos) : null; // `${cod}:${grupo}` seen last time
let fallos = estado.fallos ?? 0;
const guardar = () => writeFileSync(ESTADO, JSON.stringify({ enviados: [...enviados], grupos: gruposVistos && [...gruposVistos], fallos }));
const esOferta = r => r.url().includes('/matf32/srcofematricula/fetch');
const esMaterias = r => r.url().includes('/matf32/srctemmatricula/fetch');

async function abrirMatricula(page) {
  await page.goto(SINU, { timeout: 90_000 }); // SINU is often slow from GitHub's servers
  await page.getByRole('textbox', { name: 'Usuario' }).fill(SINU_USER);
  await page.getByRole('textbox', { name: 'Clave' }).fill(SINU_PASS);
  await page.getByRole('textbox', { name: 'Clave' }).press('Enter');
  const menu = page.getByText('Matrícula individual', { exact: true }).first();
  // "Usted ya inició sesión en esta máquina. ¿Desea cerrar la sesión abierta?" -> OK
  const yaLogueado = page.getByText('Usted ya inició sesión', { exact: false });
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
    materias.push({
      cod: t.cod_materia, nombre: t.nom_materia, nivel: t.num_nivel, creditos: t.uni_teorica,
      inscrito: grupos.find(g => g.ind_mat_temporal)?.num_grupo ?? t.num_grupo ?? null,
      grupos: grupos.map(g => ({ grupo: g.num_grupo, hora: g.des_hora, cupo: g.num_cupo })),
    });
  }
  return materias;
}

// Click the "Inscribir" radio of one group. The radio lives in SmartGWT's frozen column,
// a separate table whose rows share aria-posinset with the data rows.
async function inscribir(page, cod, grupo) {
  await abrirMateria(page, cod);
  const pos = await page.locator('tr[aria-posinset]', { has: page.getByText(grupo, { exact: true }) })
    .last().getAttribute('aria-posinset');
  const radio = page.locator(`tr[aria-posinset="${pos}"] img[src*="radio_"]`).last();
  if (!(await radio.count())) { await cerrarMateria(page, cod); return false; } // no radio = clash or no seat
  await radio.click();
  // Accept any confirmation ("¿Está seguro...?", "RETO", etc.)
  for (let i = 0; i < 3; i++) {
    const btn = page.getByRole('button', { name: /^(Sí|Si|Aceptar|OK|Yes)$/i }).or(page.getByText(/^(Sí|Aceptar)$/)).first();
    if (!(await btn.isVisible({ timeout: 2000 }).catch(() => false))) break;
    await btn.click(); await page.waitForTimeout(800);
  }
  await page.waitForTimeout(1500);
  await cerrarMateria(page, cod);
  const ok = (await abrirMateria(page, cod)).find(g => g.num_grupo === grupo)?.ind_mat_temporal === true;
  await cerrarMateria(page, cod);
  return ok;
}

const fmt = (materias, plan) => plan.map(e => {
  const g = materias.find(m => m.cod === e.cod).grupos.find(g => g.grupo === e.grupo);
  return `  ${e.cod} ${e.grupo}  ${g.hora.replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' | ')}  (cupo ${g.cupo})`;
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
    const grupos = materias.flatMap(m => m.grupos.map(g => ({ m, g, k: `${m.cod}:${g.grupo}` })));
    if (gruposVistos) for (const { m, g, k } of grupos) if (!gruposVistos.has(k))
      avisar(`Nuevo grupo publicado: ${m.cod} ${m.nombre} ${g.grupo} · ${g.hora.replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' | ')} · cupo ${g.cupo}`);
    gruposVistos = new Set(grupos.map(x => x.k));
    const sinGrupos = materias.filter(m => !m.grupos.length).map(m => m.cod);
    if (sinGrupos.length) log(`📭 Sin horarios publicados: ${sinGrupos.join(', ')}`);

    // shortcut: un-enrolling isn't automated (never tried on the real site); the user is told to drop by hand.
    const retirar = actual.filter(a => !ahora.some(e => e.cod === a.cod));
    if (retirar.length) avisar(`Retira a mano: ${retirar.map(a => `${a.cod} ${a.grupo}`).join(', ')} (el bot no retira materias)`);
    let cambios = ahora.filter(e => materias.find(m => m.cod === e.cod).inscrito !== e.grupo);
    if (cambios.length) {
      avisar(`Mejor horario disponible: ${cambios.map(e => `${e.cod} ${e.grupo}`).join(', ')}`);
      // Two passes: a move can be blocked by a clash that the other move removes.
      for (let pass = 0; pass < 2 && cambios.length && !DRY; pass++) {
        const fallidos = [];
        for (const e of cambios) {
          const ok = await inscribir(page, e.cod, e.grupo);
          log(ok ? `✅ Inscrito ${e.cod} ${e.grupo}` : `⚠️ No se pudo inscribir ${e.cod} ${e.grupo}`);
          if (ok) avisar(`Inscrito ${e.cod} ${e.grupo}`); else fallidos.push(e);
        }
        cambios = fallidos;
      }
      if (DRY) log('(dry-run: no se inscribió nada)');
    }
    const espera = ideal.filter(e => !ahora.some(a => a.cod === e.cod && a.grupo === e.grupo));
    if (espera.length) log(`👀 Esperando cupo en: ${espera.map(e => `${e.cod} ${e.grupo}`).join(', ')}`);
    else avisar(`Tienes el horario ideal: ${ahora.map(e => `${e.cod} ${e.grupo}`).join(', ')}. Sigo vigilando grupos nuevos.`);
  } finally {
    await page.getByText('Salir', { exact: true }).click({ timeout: 3000 }).catch(() => {}); // free the session
    await page.waitForTimeout(1000);
    await page.close();
  }
}

// Visible browser: the university firewall blocks headless Chrome. On a server run it under xvfb-run.
const browser = await chromium.launch({ headless: false });
avisar(`Bot de matrícula activo${DRY ? ' (solo avisos, sin inscribir)' : ''}.`);
try {
  while (true) {
    try { await ciclo(browser); fallos = 0; } catch (e) {
      log('Error:', e.message);
      if (++fallos === 3) avisar(`El bot falla seguido: ${e.message}`); // e.g. password changed, site down, IP blocked
      process.exitCode = 1; // so a failed check shows red in GitHub Actions
    }
    guardar();
    if (args.has('--once')) break;
    await new Promise(r => setTimeout(r, cfg.intervaloMinutos * 60_000));
  }
} finally {
  await browser.close();
}
