# Bot de matrícula USC (SINU)

Revisa la oferta cada `intervaloMinutos`, calcula el mejor horario según `config.json`
(solo tu nivel o menor, noche, menos días, días seguidos), inscribe si encuentra uno mejor
y avisa por Telegram cuando:
- se libera un cupo y te inscribe (o mejora tu horario),
- se publica un grupo nuevo (por ejemplo, ISI39),
- el bot falla 3 veces seguidas (clave cambiada, sitio caído, IP bloqueada).

No retira materias por su cuenta: si el mejor horario implica quitar una, te avisa para que lo hagas tú.

## 1. Telegram (gratis, 2 minutos)
1. En Telegram, habla con **@BotFather** → `/newbot` → copia el token.
2. Escríbele cualquier mensaje a tu bot nuevo.
3. Abre `https://api.telegram.org/bot<TOKEN>/getUpdates` y copia el `"chat":{"id": ...}`.
4. Pon ambos en `.env`:
   ```
   SINU_USER=...
   SINU_PASS=...
   TELEGRAM_TOKEN=123456:ABC...
   TELEGRAM_CHAT_ID=987654321
   ```

## 2. Gratis cada 30 min con GitHub Actions
1. Crea un repositorio **público** en GitHub y sube esta carpeta (`.env` y `state.json` están en `.gitignore`, no se suben).
   Público = minutos ilimitados; en uno privado los 2000 min/mes gratis no alcanzan para cada 30 min.
2. En el repo: **Settings → Secrets and variables → Actions → New repository secret**, crea:
   `SINU_USER`, `SINU_PASS`, `TELEGRAM_TOKEN`, `TELEGRAM_CHAT_ID`.
3. **Actions → matricula → Run workflow** para probar ya. Después corre solo cada 30 min.

Notas: GitHub puede arrancar la revisión unos minutos tarde; en repos públicos apaga los cron
tras 60 días sin commits (de sobra para una temporada de matrícula).

## 3. Alternativa: correrlo 24/7 con Docker
```sh
docker build -t matricula-usc .
docker run -d --name matricula --restart unless-stopped --init --ipc=host --env-file .env matricula-usc
docker logs -f matricula          # ver qué está haciendo
```
Prueba sin inscribir nada: `docker run --rm --init --ipc=host --env-file .env matricula-usc xvfb-run -a node bot.mjs --once --dry-run`

El navegador corre "visible" en una pantalla virtual (xvfb) porque el firewall de la USC bloquea Chrome headless.

## Local sin Docker
`npm i && npx playwright install chromium`, luego `npm run dry` (una revisión sin inscribir), `npm start` (vigilante) y `npm test`.
