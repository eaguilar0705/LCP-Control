import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { browserDatabase } from './browser-database.mjs'

process.env.VITE_SUPABASE_URL = 'https://local-test.supabase.co'
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_local_test'
process.env.VITE_DATA_MODE = 'supabase'
const server = await createServer({
  configFile: 'frontend/vite.config.ts',
  server: { host: '127.0.0.1', port: 5228, strictPort: true, hmr: false },
})
await server.listen()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const page = await browser.newPage({
    timezoneId: 'America/Managua',
    viewport: { width: 390, height: 844 },
  })
  page.setDefaultTimeout(12000)
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Managua',
  }).format(new Date())
  const lastDay = new Date(
    Date.parse(today.slice(0, 7) + '-01T12:00:00Z') - 86400000,
  )
    .toISOString()
    .slice(0, 10)
  const fixture = await browserDatabase(page, {
    openingDay: lastDay.slice(0, 7) + '-01',
  })
  try {
    await page.goto('http://127.0.0.1:5228/login')
    await page
      .getByLabel('Correo electrónico', { exact: true })
      .fill('auditoria@example.test')
    await page
      .getByLabel('Contraseña', { exact: true })
      .fill('Local-test-password!')
    await page
      .getByRole('button', { name: 'Iniciar sesión', exact: true })
      .click()
    await page.getByRole('heading', { name: 'Inicio', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Abrir menú' }).click()
    await page.getByRole('link', { name: 'Contabilidad', exact: true }).click()
    await page.getByText('Trabajar en un mes anterior', { exact: true }).click()
    await page.getByRole('button', { name: 'Reabrir mes', exact: true }).click()
    await page.getByText('Abierto para comprobantes', { exact: true }).waitFor()
    await page
      .getByRole('button', { name: 'Comprobante de egreso', exact: true })
      .click()
    const form = page.getByRole('dialog')
    assert.equal(
      await form.getByLabel('Fecha', { exact: true }).inputValue(),
      lastDay,
    )
    await form
      .getByLabel('Concepto', { exact: true })
      .fill('Gasto de noviembre')
    await form.getByLabel('Cuenta 1', { exact: true }).selectOption('5130-001')
    await form.getByLabel('Cuenta 2', { exact: true }).selectOption('1120-001')
    await form.getByLabel('Debe', { exact: true }).first().fill('200')
    await form.getByLabel('Haber', { exact: true }).last().fill('200')
    await form
      .getByRole('button', { name: 'Guardar comprobante', exact: true })
      .click()
    await form.waitFor({ state: 'hidden' })
    await page
      .getByText('Gasto de noviembre', { exact: true })
      .first()
      .waitFor()
    await page.getByRole('button', { name: 'Cerrar mes', exact: true }).click()
    await page.getByText('Mes cerrado', { exact: true }).waitFor()
    assert.equal(
      await page.getByLabel('Hasta', { exact: true }).inputValue(),
      today,
    )
    console.log(
      'PASS navegador: reabrir, registrar egreso con fecha histórica, ver el comprobante y cerrar mes',
    )
  } finally {
    await fixture.db.close()
  }
} finally {
  await browser.close()
  await server.close()
}
