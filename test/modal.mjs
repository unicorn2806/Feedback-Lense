// A page's modal <dialog>, centred with a transform and overflow: hidden (as
// many UI libraries do it). The browser makes everything outside the dialog
// inert, so our UI has to sit inside it – and must still cover the whole
// viewport: toolbar, picking, areas and the annotation dialog stay visible
// and usable; a popover the page opens later does not cover them; closing or
// removing the dialog brings the UI back to the page.
import { startServer } from './server.mjs';
import { launch } from './launch.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.env.FL_OUT || '/tmp/fl-e2e-out';
mkdirSync(OUT, { recursive: true });
const PORT = 4192;
const APP = `http://localhost:${PORT}/modal.html`;
const failures = [];
const check = (cond, label, detail = '') => {
  if (!cond) failures.push(`${label} → ${detail}`);
  console.log(`${cond ? '✔' : '✘'} ${label}${!cond && detail ? ` → ${detail}` : ''}`);
};

const server = await startServer(PORT);
const { context, sw, extUrl, cleanup } = await launch({ viewport: { width: 1280, height: 800 } });
const errors = [];
try {
  const app = await context.newPage();
  app.on('pageerror', (e) => errors.push(e.message));
  await app.goto(APP);
  const ext = await context.newPage();
  await ext.goto(extUrl('src/popup/popup.html'));
  await ext.evaluate((url) => chrome.runtime.sendMessage({ type: 'fl:startSession', name: 'Modal', url }), APP);
  await ext.close();
  await app.bringToFront();
  await app.waitForSelector('feedback-lens-ui', { state: 'attached' });
  await app.waitForTimeout(500);
  const storage = () => sw.evaluate(() => chrome.storage.local.get(null));
  const sid = (await storage())['fl:active'];
  const command = (action) => sw.evaluate(async ({ action, url }) => {
    const [tab] = (await chrome.tabs.query({})).filter((t) => t.url === url);
    await chrome.tabs.sendMessage(tab.id, { type: 'fl:command', action });
  }, { action, url: APP });
  /** Where the host sits, whether it is in the top layer, and what is on top at the centre of one of our elements. */
  const state = (selector = '.toolbar') =>
    app.evaluate((selector) => {
      const host = document.querySelector('feedback-lens-ui');
      const el = host.shadowRoot.querySelector(selector);
      const r = el?.getBoundingClientRect();
      const hit = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { parent: host.parentNode?.id || host.parentNode?.tagName, top: host.matches(':popover-open'), onTop: hit === host, inView: Boolean(r && r.right <= innerWidth && r.bottom <= innerHeight && r.width > 0) };
    }, selector);

  // --- the dialog opens: the toolbar stays visible and usable -------------------------------
  await app.click('#open');
  await app.waitForTimeout(300);
  let s = await state();
  check(s.parent === 'modal' && s.top && s.onTop && s.inView, 'Modal offen: Leiste sichtbar und obenauf (im Dialog verankert, in der obersten Ebene)', JSON.stringify(s));
  check(await app.evaluate(() => { const d = document.getElementById('modal'); return d.scrollWidth === d.clientWidth && d.scrollHeight === d.clientHeight; }), 'Das Modal bekommt keine Scrollbalken durch die Leiste');
  await app.screenshot({ path: join(OUT, 'modal-1-toolbar.png') });

  // --- pick an element inside the dialog, describe it, save -----------------------------------
  await command('pick');
  const zip = await app.locator('#zip').boundingBox();
  await app.mouse.move(zip.x + 20, zip.y + 5);
  check((await state('.hl')).inView, 'Markierungsrahmen über dem Modal sichtbar');
  await app.mouse.click(zip.x + 20, zip.y + 5);
  const drawer = app.locator('.drawer');
  await drawer.waitFor();
  s = await state('.drawer .d-foot .btn.primary');
  check(s.onTop && s.inView, 'Anmerkungsdialog sichtbar und bedienbar (Speichern-Knopf obenauf)', JSON.stringify(s));
  check((await drawer.locator('.d-target').textContent()).includes('zip'), 'Element im Modal erkannt', await drawer.locator('.d-target').textContent());
  const text = drawer.locator('textarea').first();
  await text.click();
  await app.keyboard.type('PLZ-Feld ');
  // the page opens a popover of its own meanwhile (e.g. a tooltip): ours stays on top, the typing goes on
  await app.evaluate(() => document.getElementById('tip').showPopover());
  await app.waitForTimeout(200);
  await app.keyboard.type('prüft nichts.');
  check((await text.inputValue()) === 'PLZ-Feld prüft nichts.', 'Popover der Seite geht auf: Tippen im Dialog geht weiter', await text.inputValue());
  const tipCovered = await app.evaluate(() => {
    const r = document.getElementById('tip').getBoundingClientRect();
    return document.elementFromPoint(r.x + 5, r.y + 5) === document.querySelector('feedback-lens-ui');
  });
  check(tipCovered, 'Unsere Oberfläche bleibt über dem Popover der Seite');
  await app.evaluate(() => document.getElementById('tip').hidePopover());
  await app.screenshot({ path: join(OUT, 'modal-2-drawer.png') });
  await drawer.locator('.d-foot .btn.primary').click();
  await drawer.waitFor({ state: 'detached' });
  await app.waitForTimeout(300);
  let st = await storage();
  const ann = (st[`fl:ann:${sid}`] || [])[0];
  check(ann?.element?.selector?.includes('zip') && ann.description === 'PLZ-Feld prüft nichts.' && st[`fl:img:${ann.id}:crop`]?.startsWith('data:image/'), 'Gespeichert: Element im Modal mit Screenshot', JSON.stringify({ sel: ann?.element?.selector, crop: Boolean(st[`fl:img:${ann?.id}:crop`]) }));

  // --- an area across the whole page (outside the dialog too) ----------------------------------
  await command('region');
  await app.mouse.move(40, 600);
  await app.mouse.down();
  await app.mouse.move(400, 760, { steps: 5 });
  await app.mouse.up();
  await drawer.waitFor();
  check((await drawer.locator('.d-target').textContent()).includes('360×160'), 'Bereich außerhalb des Modals aufziehbar (ganze Ansicht)', await drawer.locator('.d-target').textContent());
  await drawer.locator('.d-foot .btn', { hasText: 'Abbrechen' }).click();
  await drawer.waitFor({ state: 'detached' });

  // --- the dialog closes: back to the page --------------------------------------------------------
  await app.click('#cancel');
  await app.waitForTimeout(300);
  s = await state();
  check(s.parent === 'HTML' && s.top && s.onTop && s.inView, 'Modal zu: Leiste wieder an der Seite, sichtbar', JSON.stringify(s));

  // --- the page removes an open dialog (e.g. a framework unmounts it) -------------------------------
  await app.click('#open');
  await app.waitForTimeout(300);
  check((await state()).parent === 'modal', 'Modal wieder offen: Leiste im Dialog');
  await app.evaluate(() => document.getElementById('modal').remove());
  let back = null;
  for (let i = 0; i < 20 && !back?.onTop; i++) {
    await app.waitForTimeout(150);
    back = await app.evaluate(() => Boolean(document.querySelector('feedback-lens-ui'))) ? await state() : null;
  }
  check(back?.parent === 'HTML' && back.onTop && back.inView, 'Modal von der Seite entfernt: Leiste kommt zurück', JSON.stringify(back));
  check(errors.length === 0, 'Keine Fehler', errors.join(' | '));
} catch (err) {
  failures.push(String(err?.stack || err));
  console.error(err);
} finally {
  await cleanup();
  server.close();
}
console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen` : '\nalles bestanden');
process.exit(failures.length ? 1 : 0);
