import { useCallback, useState } from 'react'
import { Button, Card, Input } from '../../components/ui'
import { errorMessage } from '../../lib/errors'
import { useQuery } from '../../lib/useQuery'
import { addDays, localDay } from '../reports/model'
import { journalRpc } from './journalService'

type MonthState = { period: string; open: boolean; revision: number }

export function AccountingMonth({
  onRange,
}: {
  onRange: (range: { from: string; to: string }) => void
}) {
  const today = localDay(new Date())
  const currentStart = today.slice(0, 7) + '-01'
  const latest = addDays(currentStart, -1).slice(0, 7)
  const [month, setMonth] = useState(latest)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = month + '-01'
  const valid = /^\d{4}-\d{2}$/.test(month) && month <= latest
  const load = useCallback(
    async () =>
      valid
        ? journalRpc<MonthState>('accounting_month', { p_period: start })
        : null,
    [start, valid],
  )
  const query = useQuery(load)
  const state = valid && query.data?.period === start ? query.data : null
  function selectRange() {
    const next = addDays(start, 32).slice(0, 7) + '-01'
    onRange({ from: start, to: addDays(next, -1) })
  }
  async function change() {
    if (!state || busy) return
    setBusy(true)
    setError('')
    try {
      const result = await journalRpc<MonthState>('set_accounting_month', {
        p_period: start,
        p_open: !state.open,
        p_revision: state.revision,
      })
      if (result.open) selectRange()
      else onRange({ from: currentStart, to: today })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      query.retry()
      setBusy(false)
    }
  }
  return (
    <Card className="accounting-card">
      <details>
        <summary>Trabajar en un mes anterior</summary>
        <div className="journal-fields">
          <Input
            label="Mes contable"
            type="month"
            max={latest}
            value={month}
            disabled={busy}
            onChange={(e) => {
              setMonth(e.target.value)
              setError('')
            }}
          />
          {state && (
            <p role="status">
              {state.open ? 'Abierto para comprobantes' : 'Mes cerrado'}
            </p>
          )}
        </div>
        <div className="journal-actions">
          <Button disabled={busy || !state} onClick={() => void change()}>
            {state?.open ? 'Cerrar mes' : 'Reabrir mes'}
          </Button>
          {state?.open && (
            <Button variant="secondary" disabled={busy} onClick={selectRange}>
              Ver comprobantes del mes
            </Button>
          )}
        </div>
        {!valid && <p>Selecciona un mes anterior al actual.</p>}
        {(error || query.error) && (
          <p role="alert">
            {error || query.error}{' '}
            <Button variant="ghost" onClick={query.retry}>
              Actualizar
            </Button>
          </p>
        )}
      </details>
    </Card>
  )
}
