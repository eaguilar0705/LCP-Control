import { useCallback, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  Button,
  Card,
  Input,
  Select,
  LoadingState,
  ErrorState,
} from '../../components/ui'
import { useServices } from '../../services/useServices'
import { useQuery } from '../../lib/useQuery'
import { journalRpc } from '../accounting/journalService'
import './product-kardex.css'
import { localDay } from '../reports/model'

type Row = {
  id: string
  created_at: string
  location: string
  type: string
  reference: string | null
  delta: number | null
  stock: number
  unit: number | null
  amount: number | null
  average_after: number | null
  balance: number | null
}
type Report = {
  rows: Row[]
  average: number | null
  quantity: number | null
  value: number | null
}
const number = (value: number | null, digits = 2) =>
  value === null
    ? '—'
    : value.toLocaleString('es-NI', {
        minimumFractionDigits: digits === 6 ? 2 : digits,
        maximumFractionDigits: digits,
      })
const types: Record<string, string> = {
  SALE: 'Venta',
  VOID_SALE: 'Venta anulada',
  ENTRY: 'Entrada',
  EXIT: 'Salida',
  DAMAGED: 'Dañado',
  ADJUSTMENT: 'Ajuste',
  TRANSFER: 'Traslado',
  VALUE: 'Cambio de valor',
}
export function ProductKardex() {
  const { inventoryService } = useServices()
  const products = useQuery(
    useCallback(() => inventoryService.getInventory(true), [inventoryService]),
  )
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const productId = params.get('producto') ?? ''
  const items = products.data ?? []
  const selected = items.find((i) => i.product.id === productId)
  const term = search.trim().toLocaleLowerCase()
  const options = items.filter(
    ({ product: p }) =>
      p.id === productId ||
      [p.manufacturerBarcode, p.name, p.brand, p.barcode]
        .join(' ')
        .toLocaleLowerCase()
        .includes(term),
  )
  return (
    <section className="product-kardex">
      <h1>Kárdex de un producto</h1>
      <Card className="form-card">
        <div className="form-grid">
          <Input
            label="Buscar por nombre, marca o código"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Select
            label="Perfume"
            value={productId}
            onChange={(e) =>
              setParams(e.target.value ? { producto: e.target.value } : {})
            }
          >
            <option value="">Selecciona un perfume</option>
            {options.map(({ product: p }) => (
              <option value={p.id} key={p.id}>
                {p.barcode} · {p.brand} · {p.name} {p.size} {p.unit}
              </option>
            ))}
          </Select>
        </div>
        {products.loading && <LoadingState />}
        {products.error && (
          <ErrorState message={products.error} retry={products.retry} />
        )}
      </Card>
      {selected && <History key={productId} id={productId} />}
    </section>
  )
}
function History({ id }: { id: string }) {
  const today = localDay(new Date())
  const [from, setFrom] = useState(today.slice(0, 7) + '-01'),
    [to, setTo] = useState(today),
    [location, setLocation] = useState(''),
    [offset, setOffset] = useState(0)
  const key = JSON.stringify([id, from, to, location, offset])
  const valid = !from || !to || from <= to
  const query = useQuery(
    useCallback(
      async () => ({
        key,
        report: valid
          ? await journalRpc<Report>('product_kardex', {
              p_product: id,
              p_from: from || null,
              p_to: to || null,
              p_location: location || null,
              p_offset: offset,
            })
          : null,
      }),
      [id, from, to, location, offset, key, valid],
    ),
  )
  const report = query.data?.key === key ? query.data.report : null
  return (
    <Card className="form-card">
      <div className="form-grid">
        <Input
          label="Desde"
          type="date"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value)
            setOffset(0)
          }}
        />
        <Input
          label="Hasta"
          type="date"
          value={to}
          onChange={(e) => {
            setTo(e.target.value)
            setOffset(0)
          }}
        />
        <Select
          label="Ubicación"
          value={location}
          onChange={(e) => {
            setLocation(e.target.value)
            setOffset(0)
          }}
        >
          <option value="">Todas</option>
          <option value="store">Tienda</option>
          <option value="warehouse">Bodega</option>
        </Select>
      </div>
      {!valid ? (
        <p role="alert">
          La fecha final debe ser igual o posterior a la inicial.
        </p>
      ) : query.error ? (
        <ErrorState message={query.error} retry={query.retry} />
      ) : !report ? (
        <LoadingState />
      ) : (
        <>
          <dl className="kardex-summary">
            <div><dt>Costo promedio actual</dt><dd>C$ {number(report.average,6)}</dd></div>
            <div><dt>Existencia total actual</dt><dd>{number(report.quantity,0)} uds.</dd></div>
            <div><dt>Valor actual del inventario</dt><dd>C$ {number(report.value)}</dd></div>
          </dl>
          {report.rows.length === 0 ? (
            <p>Sin movimientos para este período y ubicación.</p>
          ) : (
            <div className="kardex-scroll" role="region" aria-label="Movimientos en córdobas" tabIndex={0}>
              <table className="data-table">
                <caption>Movimientos en córdobas</caption>
                <thead>
                  <tr>
                    {[
                      'Fecha',
                      'Ubicación',
                      'Movimiento',
                      'Referencia',
                      'Entrada',
                      'Salida',
                      'Costo unitario',
                      'Total entrada',
                      'Total salida',
                      'Existencia en ubicación',
                      'Promedio al cierre',
                      'Valor al cierre (consolidado)',
                    ].map((h) => (
                      <th key={h}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.rows.slice(0, 50).map((r) => (
                    <tr key={r.id}>
                      <td>
                        {new Date(r.created_at).toLocaleString('es-NI', {
                          timeZone: 'America/Managua',
                        })}
                      </td>
                      <td>
                        {r.location === 'all'
                          ? 'Consolidado'
                          : r.location === 'store'
                            ? 'Tienda'
                            : 'Bodega'}
                      </td>
                      <td>{types[r.type] ?? r.type}</td>
                      <td>{r.reference}</td>
                      <td>{r.delta !== null && r.delta > 0 ? r.delta : '—'}</td>
                      <td>
                        {r.delta !== null && r.delta < 0 ? -r.delta : '—'}
                      </td>
                      <td>{number(r.unit, 6)}</td>
                      <td>
                        {r.delta !== null && r.delta > 0
                          ? number(r.amount)
                          : '—'}
                      </td>
                      <td>
                        {r.delta !== null && r.delta < 0
                          ? number(r.amount)
                          : '—'}
                      </td>
                      <td>{r.stock}</td>
                      <td>{number(r.average_after, 6)}</td>
                      <td>{number(r.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p>
            El guion indica que el importe no aplica o que falta el dato
            histórico.
          </p>
          {(offset > 0 || report.rows.length > 50) && (
            <>
              <Button disabled={!offset} onClick={() => setOffset(offset - 50)}>
                Anterior
              </Button>
              <Button
                disabled={report.rows.length <= 50}
                onClick={() => setOffset(offset + 50)}
              >
                Siguiente
              </Button>
            </>
          )}
        </>
      )}
    </Card>
  )
}
