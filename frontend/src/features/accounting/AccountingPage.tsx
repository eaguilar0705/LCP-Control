import { useCallback, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { FileSpreadsheet } from 'lucide-react'
import {
  Button,
  Card,
  ErrorState,
  Input,
  LoadingState,
  Select,
} from '../../components/ui'
import type { Currency } from '../../lib/domain'
import { validStatementRate } from './statementCurrency'
import { useServices } from '../../services/useServices'
import { useQuery } from '../../lib/useQuery'
import { refreshQueries } from '../../lib/queryRefresh'
import { accountingExchangeRate } from '../../lib/exchangeRates'
import { errorMessage } from '../../lib/errors'
import { adjustRange, localDay, requestedReportDay } from '../reports/model'
import { accountingViews } from './accountingModel'
import { AccountingTables, AccountCatalog } from './AccountingTables'
import { AccountMovements } from './AccountMovements'
import { readLedger } from './journalService'
import { journalModel } from './journalModel'
import { AccountingMonth } from './AccountingMonth'
import { useAccess } from '../../app/AccessContext'
import { JournalWorkspace } from './JournalWorkspace'
import { PurchaseClassification } from './PurchaseClassification'
import { LedgerAccountsManager } from './LedgerAccountsManager'
import { emptyLedger } from './finance'
import { CreditWorkspace } from './CreditWorkspace'
import { InventoryValuation } from './InventoryValuation'
import { InventoryReceiptsPanel } from '../inventory/InventoryReceiptsPanel'
import '../../styles/accounting.css'
import '../../styles/business-day.css'

const views = {
  journal: 'Comprobantes',
  movements: 'Movimientos por cuenta',
  credits: 'Cobros y pagos',
  receipts: 'Recepciones pendientes',
  ...accountingViews,
}
export function AccountingPage() {
  const { role } = useAccess()
  const { salesService, settingsService } = useServices()
  const [reportCurrency, setReportCurrency] = useState<Currency>('NIO')
  const [params] = useSearchParams()
  const sectionQuery = params.get('section')
  const dayQuery = params.get('day')
  const [view, setView] = useState<keyof typeof views>(() => {
    return sectionQuery && Object.hasOwn(views, sectionQuery)
      ? (sectionQuery as keyof typeof views)
      : 'journal'
  })
  const [range, setRange] = useState(() => {
    const today = localDay(new Date())
    const day = requestedReportDay(dayQuery, today)
    if (day) return { from: day, to: day }
    return { from: today.slice(0, 7) + '-01', to: today }
  })
  const [appliedQuery, setAppliedQuery] = useState({
    day: dayQuery,
    section: sectionQuery,
  })
  if (appliedQuery.day !== dayQuery || appliedQuery.section !== sectionQuery) {
    setAppliedQuery({ day: dayQuery, section: sectionQuery })
    const nextView =
      sectionQuery && Object.hasOwn(views, sectionQuery)
        ? (sectionQuery as keyof typeof views)
        : 'journal'
    if (view !== nextView) setView(nextView)
    if (appliedQuery.day !== dayQuery) {
      const today = localDay(new Date())
      const day = requestedReportDay(dayQuery, today)
      const next = day
        ? { from: day, to: day }
        : { from: today.slice(0, 7) + '-01', to: today }
      if (range.from !== next.from || range.to !== next.to) setRange(next)
    }
  }
  const needsLedger = view !== 'movements'
  const load = useCallback(async () => {
    if (!needsLedger) return null
    const [ledger, business, rate] = await Promise.all([
      readLedger(range.from, range.to),
      salesService.getBusiness(),
      settingsService.getExchangeRate(),
    ])
    return {
      ledger,
      name: business?.name ?? 'La Casa del Perfume',
      exchangeRate: accountingExchangeRate(rate),
    }
  }, [range, salesService, settingsService, needsLedger])
  const { data, error, loading, retry, refresh } = useQuery(load)
  const model = useMemo(
    () => (data ? journalModel(data.ledger, data.name) : null),
    [data],
  )
  const current =
    data?.ledger.from === range.from && data.ledger.to === range.to
  const canConvert = validStatementRate(data?.exchangeRate)
  const currency = canConvert ? reportCurrency : 'NIO'
  const isStatement =
    view === 'trial' || view === 'income' || view === 'balance'
  const [exporting, setExporting] = useState(false),
    [failure, setFailure] = useState('')
  async function download() {
    if (!model || !current) return
    setExporting(true)
    setFailure('')
    try {
      const { accountingWorkbook } = await import('./accountingWorkbook')
      accountingWorkbook(model, {
        currency: isStatement ? currency : 'NIO',
        exchangeRate: data?.exchangeRate,
      })
    } catch (e) {
      setFailure(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }
  return (
    <>
      <div className="page-heading">
        <h1>Contabilidad</h1>
        <InventoryValuation
          onChanged={needsLedger ? refresh : refreshQueries}
        />
      </div>
      <nav
        className="accounting-tabs accounting-tabs-standalone"
        aria-label="Secciones de contabilidad"
      >
        {(Object.keys(views) as (keyof typeof views)[]).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            onClick={() => setView(id)}
          >
            {views[id]}
          </button>
        ))}
      </nav>
      {view === 'journal' && role === 'superadmin' && (
        <AccountingMonth onRange={setRange} />
      )}
      {view !== 'receipts' && view !== 'movements' && (
        <Card className="report-filters">
          <div className="filter-grid">
            <Input
              label="Desde"
              type="date"
              value={range.from}
              max={range.to}
              onChange={(e) => {
                if (e.target.value) {
                  const day =
                    e.target.value > localDay(new Date())
                      ? localDay(new Date())
                      : e.target.value
                  setRange((current) => adjustRange(current, 'from', day))
                }
              }}
            />
            <Input
              label="Hasta"
              type="date"
              value={range.to}
              min={range.from}
              max={localDay(new Date())}
              onChange={(e) => {
                if (e.target.value) {
                  const day =
                    e.target.value > localDay(new Date())
                      ? localDay(new Date())
                      : e.target.value
                  setRange((current) => adjustRange(current, 'to', day))
                }
              }}
            />
            {isStatement && (
              <Select
                label="Moneda del reporte"
                value={currency}
                onChange={(e) => setReportCurrency(e.target.value as Currency)}
              >
                <option value="NIO">C$ Córdobas</option>
                <option value="USD" disabled={!canConvert}>
                  US$ Dólares equivalentes
                </option>
              </Select>
            )}
            <div className="period-export">
              <Button
                variant="secondary"
                disabled={!model || !current || exporting}
                onClick={() => void download()}
              >
                <FileSpreadsheet size={17} />
                {exporting ? 'Generando…' : 'Descargar Excel'}
              </Button>
            </div>
          </div>
          {isStatement && data && !canConvert && (
            <p role="status" className="inline-error">
              Configura el tipo de cambio contable en Negocio para consultar en
              dólares.
            </p>
          )}
          {failure && (
            <p role="alert" className="inline-error">
              {failure}
            </p>
          )}
        </Card>
      )}
      {view === 'movements' ? (
        <AccountMovements />
      ) : view === 'receipts' ? (
        <InventoryReceiptsPanel onChanged={refresh} />
      ) : error ? (
        <ErrorState message={error} retry={retry} />
      ) : loading || !data || !model || !current ? (
        <LoadingState />
      ) : view === 'journal' ? (
        <>
          <PurchaseClassification data={data.ledger} onChanged={refresh} />
          <JournalWorkspace data={data.ledger} onChanged={refresh} />
        </>
      ) : view === 'credits' ? (
        <CreditWorkspace
          range={range}
          bankAccounts={data.ledger.accounts.filter(
            (a) =>
              a.code.startsWith('1120-') && a.postable && a.active !== false,
          )}
          onChanged={refresh}
        />
      ) : view === 'catalog' ? (
        <>
          <LedgerAccountsManager onSaved={refresh} />
          <AccountCatalog accounts={model.catalog} />
        </>
      ) : (
        <AccountingTables
          view={view}
          model={model}
          ledger={emptyLedger}
          onChanged={refresh}
          readOnly
          currency={currency}
          exchangeRate={data.exchangeRate}
        />
      )}
    </>
  )
}
