import assert from 'node:assert/strict'
import {
  database,
  admin,
  outsider,
  identity,
  rpc,
} from './database-fixture.mjs'

const db = await database()
const query = async (sql, values = []) => (await db.query(sql, values)).rows[0]
const as = (id) => identity(db, id)
const date = (d) =>
  query("select set_config('lcp.test_now',$1,false)", [d + 'T17:00:00Z'])
const post = (kind, day, debit, credit, amount) => ({
  requestId: crypto.randomUUID(),
  kind,
  occurredOn: day,
  currency: 'NIO',
  exchangeRate: 1,
  description: 'Comprobante de prueba aislada',
  reference: '',
  lines: [
    { account: debit, debit: amount, credit: 0 },
    { account: credit, debit: 0, credit: amount },
  ],
})
const month = '2026-11-01'
const day = '2026-11-30'
const set = async (open, revision) =>
  (
    await query('select public.set_accounting_month($1,$2,$3) state', [
      month,
      open,
      revision,
    ])
  ).state
const totals = async (start, end, account) =>
  (
    await query(
      `select coalesce(sum(l.debit_nio-l.credit_nio),0)::float8 net
 from public.journal_lines l join public.journal_entries e on e.id=l.entry_id where e.occurred_on between $1 and $2 and l.account=$3 and e.voided_at is null`,
      [start, end, account],
    )
  ).net
try {
  await db.exec(
    "create or replace function pg_catalog.now() returns timestamptz language sql stable as $$select current_setting('lcp.test_now')::timestamptz$$",
  )
  await date(month)
  await db.query(
    "insert into public.staff_members(user_id,display_name,role) values($1,'Admin','admin'),($2,'Dueño','superadmin')",
    [admin, outsider],
  )
  await as(outsider)
  await rpc(
    db,
    'record_journal_entry',
    post('opening', month, '1120-001', '3110-001', 1000),
  )
  await date(day)
  await rpc(db, 'open_business_day', {
    requestId: crypto.randomUUID(),
    openingNio: 0,
    openingUsd: 0,
  })
  const d = (await query('select public.get_business_day($1) d', [day])).d
  await rpc(db, 'close_business_day', {
    requestId: crypto.randomUUID(),
    day,
    expectedRevision: d.revision,
    expectedStateToken: d.stateToken,
    countedNio: 0,
    countedUsd: 0,
    reason: '',
  })
  await date('2026-12-01')
  const expense = post('expense', day, '5130-001', '1120-001', 180)
  const transfer = post('transfer', day, '1120-003', '1120-001', 230)
  await assert.rejects(
    rpc(db, 'record_journal_entry', expense),
    /cerrada|cerrado|abrir/i,
  )
  await as(admin)
  await assert.rejects(set(true, 0), { code: '42501' })
  await as(outsider)
  assert.equal((await set(true, 0)).revision, 1)
  assert.equal((await set(true, 0)).revision, 1)
  await assert.rejects(set(false, 0), /cambió/i)
  await as(admin)
  await assert.rejects(rpc(db, 'record_journal_entry', expense), /superadmin/i)
  await as(outsider)
  const id = await rpc(db, 'record_journal_entry', expense)
  await rpc(db, 'record_journal_entry', transfer)
  const edit = {
    ...expense,
    requestId: crypto.randomUUID(),
    entryId: id,
    expectedRevision: 0,
    lines: expense.lines.map((l) => ({
      ...l,
      currency: 'NIO',
      exchangeRate: 1,
      debit: l.debit ? 200 : 0,
      credit: l.credit ? 200 : 0,
    })),
  }
  await rpc(db, 'correct_journal_entry', edit)
  assert.equal(await totals(day, day, '1120-001'), -430)
  assert.equal(await totals(day, day, '5130-001'), 200)
  assert.equal(await totals(day, day, '1120-003'), 230)
  assert.equal(await totals('2026-12-01', '2026-12-31', '5130-001'), 0)
  assert.equal(
    (await query('select public.get_business_day($1) d', [day])).d.status,
    'closed',
  )
  const report = async (start, end) =>
    (await query('select public.ledger_report($1,$2) r', [start, end])).r
  const nov = (await report(month, day)).accounts.find(
    (a) => a.code === '1120-001',
  )
  const dec = (await report('2026-12-01', '2026-12-01')).accounts.find(
    (a) => a.code === '1120-001',
  )
  assert.equal(nov.closing, 570)
  assert.equal(dec.closing, 570)
  const cashExpense = post('expense', day, '5130-001', '1110-001', 15)
  const cashId = await rpc(db, 'record_journal_entry', cashExpense)
  const cashState = async () =>
    (await query('select public.get_business_day($1) d', [day])).d
  assert.equal((await cashState()).report.expectedNio, -15)
  assert.equal((await cashState()).report.countedNio, 0)
  assert.equal((await cashState()).report.differenceNio, 15)
  assert.equal(await rpc(db, 'record_journal_entry', cashExpense), cashId)
  const cashEdit = {
    ...cashExpense,
    requestId: crypto.randomUUID(),
    entryId: cashId,
    expectedRevision: 0,
    lines: cashExpense.lines.map((l) => ({
      ...l,
      currency: 'NIO',
      exchangeRate: 1,
      debit: l.debit ? 10 : 0,
      credit: l.credit ? 10 : 0,
    })),
  }
  await rpc(db, 'correct_journal_entry', cashEdit)
  assert.equal((await cashState()).report.expectedNio, -10)
  assert.equal((await cashState()).status, 'closed')
  assert.equal((await set(false, 1)).open, false)
  assert.equal(await rpc(db, 'record_journal_entry', expense), id)
  await rpc(db, 'correct_journal_entry', edit)
  await assert.rejects(
    rpc(db, 'record_journal_entry', {
      ...expense,
      requestId: crypto.randomUUID(),
    }),
    /mes contable está cerrado/i,
  )
  await assert.rejects(
    rpc(db, 'correct_journal_entry', {
      ...edit,
      requestId: crypto.randomUUID(),
      expectedRevision: 1,
    }),
    /mes contable está cerrado/i,
  )
  console.log(
    'PASS reapertura de noviembre, permisos, días cerrados, duplicados, edición y movimientos por mes',
  )
} finally {
  await db.close()
}
