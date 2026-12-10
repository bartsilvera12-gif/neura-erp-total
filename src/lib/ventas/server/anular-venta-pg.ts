/**
 * Anulación de venta ATÓMICA (pool PG directo, BEGIN/COMMIT) con
 * SELECT ... FOR UPDATE sobre la venta, para que dos requests simultáneos
 * (doble-click / retry) NO puedan revertir el stock dos veces.
 *
 * Reemplaza la versión best-effort (PostgREST, sin transacción ni row-lock) que
 * permitía la carrera: stock 6 → dos anulaciones → stock 8. Con el lock, el
 * segundo request ve la venta ya 'anulada' y no reprocesa: siempre termina en 7.
 *
 * Mismo patrón robusto que devoluciones-pg.ts.
 */
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { anularDevolucionConClient } from "@/lib/devoluciones/server/devoluciones-pg";
import {
  buildSifenCancelacionPreview,
  normalizePlazoCancelacionHoras,
} from "@/lib/sifen/sifen-cancelacion-rules";

function pool() {
  const p = getChatPostgresPool();
  if (!p) throw new Error("Pool no disponible.");
  return p;
}

export type AnularVentaCode =
  | "venta_no_encontrada"
  | "venta_ya_anulada"
  | "venta_de_guarda"
  | "sin_caja"
  | "caja_cerrada"
  | "factura_aprobada_sifen"
  | "factura_cancelable_sifen";

/** Error tipado para mapear a HTTP en la ruta (404/409/400). */
export class AnularVentaError extends Error {
  code: AnularVentaCode;
  puedeCancelar?: boolean;
  facturaId?: string;
  constructor(
    code: AnularVentaCode,
    message: string,
    extra?: { puedeCancelar?: boolean; facturaId?: string }
  ) {
    super(message);
    this.name = "AnularVentaError";
    this.code = code;
    this.puedeCancelar = extra?.puedeCancelar;
    this.facturaId = extra?.facturaId;
  }
}

export interface AnularVentaResult {
  ventaId: string;
  numeroControl: string | null;
  movimientosRevertidos: number;
}

/**
 * Anula una venta ACTIVA cuya caja esté ABIERTA. Revierte el stock UNA sola vez,
 * marca las SALIDAs de origen 'venta' como anuladas, crea exactamente UNA ENTRADA
 * por reversión (origen 'anulacion_venta', referencia ANUL-<numero_control>),
 * libera series, anula caja_movimientos y la CxC, y marca la venta 'anulada'.
 * Todo en una transacción; ante cualquier error, ROLLBACK.
 */
export async function anularVentaPg(
  schemaRaw: string,
  empresaId: string,
  ventaId: string,
  usuario: { id: string | null; nombre: string | null },
  motivo: string | null,
  opts: { cancelarSifen?: boolean } = {}
): Promise<AnularVentaResult> {
  const schema = assertAllowedChatDataSchema(schemaRaw);
  const tV = quoteSchemaTable(schema, "ventas");
  const tMI = quoteSchemaTable(schema, "movimientos_inventario");
  const tP = quoteSchemaTable(schema, "productos");
  const tCajas = quoteSchemaTable(schema, "cajas");
  const tCM = quoteSchemaTable(schema, "caja_movimientos");
  const tCxc = quoteSchemaTable(schema, "cuentas_por_cobrar");
  const tSeries = quoteSchemaTable(schema, "producto_series");
  const tD = quoteSchemaTable(schema, "devoluciones_venta");
  const tRes = quoteSchemaTable(schema, "reservas");
  const tFac = quoteSchemaTable(schema, "facturas");
  const tFE = quoteSchemaTable(schema, "factura_electronica");
  const tFEEv = quoteSchemaTable(schema, "factura_electronica_evento");
  const tCfg = quoteSchemaTable(schema, "empresa_sifen_config");
  const tPagos = quoteSchemaTable(schema, "pagos");

  const client = await pool().connect();
  try {
    await client.query("BEGIN");

    // ── 1) Bloquear la venta (serialización): nadie más la anula en paralelo.
    const vQ = await client.query<{
      numero_control: string | null;
      estado: string;
      caja_id: string | null;
      factura_id: string | null;
    }>(
      `SELECT numero_control, estado, caja_id::text AS caja_id, factura_id::text AS factura_id
         FROM ${tV} WHERE id = $1::uuid AND empresa_id = $2::uuid FOR UPDATE`,
      [ventaId, empresaId]
    );
    const venta = vQ.rows[0];
    if (!venta) {
      await client.query("ROLLBACK");
      throw new AnularVentaError("venta_no_encontrada", "Venta no encontrada.");
    }
    // Idempotencia: si ya está anulada, no reprocesar stock.
    if (String(venta.estado) === "anulada") {
      await client.query("ROLLBACK");
      throw new AnularVentaError("venta_ya_anulada", "La venta ya está anulada.");
    }
    // Ventas originadas desde una guarda: el stock salió por la reserva, no por
    // esta venta. Anular acá no revierte stock correctamente → se gestiona desde
    // la guarda. Se bloquea con mensaje claro.
    const resQ = await client.query(
      `SELECT 1 FROM ${tRes} WHERE venta_id = $1::uuid AND empresa_id = $2::uuid LIMIT 1`,
      [ventaId, empresaId]
    );
    if (resQ.rows[0]) {
      await client.query("ROLLBACK");
      throw new AnularVentaError(
        "venta_de_guarda",
        "Esta venta proviene de una guarda y debe gestionarse desde la guarda para evitar alterar incorrectamente el stock."
      );
    }

    // ── 2) Regla "solo caja actual": la caja de la venta debe estar abierta.
    if (!venta.caja_id) {
      await client.query("ROLLBACK");
      throw new AnularVentaError("sin_caja", "No se puede anular: la venta no tiene caja asociada.");
    }
    const cQ = await client.query<{ estado: string }>(
      `SELECT estado FROM ${tCajas} WHERE id = $1::uuid AND empresa_id = $2::uuid`,
      [venta.caja_id, empresaId]
    );
    if (!cQ.rows[0] || String(cQ.rows[0].estado) !== "abierta") {
      // Si la factura electrónica ya fue aprobada por la SET, la salida correcta es la
      // Nota de Crédito: lo decimos junto con el motivo de la caja.
      let hintNc = false;
      if (venta.factura_id) {
        const feHint = await client.query<{ estado_sifen: string }>(
          `SELECT estado_sifen FROM ${tFE} WHERE factura_id = $1::uuid AND empresa_id = $2::uuid LIMIT 1`,
          [venta.factura_id, empresaId]
        );
        hintNc = String(feHint.rows[0]?.estado_sifen ?? "") === "aprobado";
      }
      await client.query("ROLLBACK");
      throw new AnularVentaError(
        "caja_cerrada",
        hintNc
          ? "No se puede anular: la caja de esta venta ya está cerrada y la factura electrónica ya fue aprobada por la SET. Para corregirla emití una Nota de Crédito."
          : "No se puede anular: la caja de esta venta ya está cerrada.",
        hintNc ? { puedeCancelar: false, facturaId: venta.factura_id ?? undefined } : undefined
      );
    }

    // ── 2c) Factura electrónica: si el DE ya fue aprobado/enviado a la SET, NO se
    // puede cancelar localmente; la corrección fiscal se hace con Nota de Crédito.
    // Si nunca llegó a la SET (borrador/generado/firmado/error_envio/rechazado),
    // se marca 'cancelado' más abajo junto con la factura.
    if (venta.factura_id) {
      const feQ = await client.query<{
        id: string;
        estado_sifen: string;
        sifen_aprobado_at: string | null;
        sifen_cancelado_at: string | null;
      }>(
        `SELECT id::text AS id, estado_sifen, sifen_aprobado_at::text AS sifen_aprobado_at,
                sifen_cancelado_at::text AS sifen_cancelado_at
           FROM ${tFE}
          WHERE factura_id = $1::uuid AND empresa_id = $2::uuid
          LIMIT 1 FOR UPDATE`,
        [venta.factura_id, empresaId]
      );
      const fe = feQ.rows[0] ?? null;
      const estSifen = fe ? String(fe.estado_sifen) : null;
      if (estSifen === "aprobado") {
        // ¿Se puede cancelar el DE (plazo y sin pagos)? Mismas reglas que
        // /api/facturas/[id]/sifen/cancelar.
        const cfgQ = await client.query<{ plazo: unknown }>(
          `SELECT sifen_plazo_cancelacion_horas AS plazo FROM ${tCfg} WHERE empresa_id = $1::uuid LIMIT 1`,
          [empresaId]
        );
        const pagosQ = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ${tPagos} WHERE factura_id = $1::uuid AND empresa_id = $2::uuid`,
          [venta.factura_id, empresaId]
        );
        const preview = buildSifenCancelacionPreview({
          estadoSifen: estSifen,
          sifenAprobadoAtIso: fe!.sifen_aprobado_at,
          sifenCanceladoAtIso: fe!.sifen_cancelado_at,
          plazoHoras: normalizePlazoCancelacionHoras(cfgQ.rows[0]?.plazo ?? 48),
          pagosCount: Number(pagosQ.rows[0]?.n) || 0,
          nowMs: Date.now(),
        });
        if (!preview.puede_cancelar) {
          await client.query("ROLLBACK");
          throw new AnularVentaError(
            "factura_aprobada_sifen",
            `No se puede cancelar la factura electrónica: ${preview.motivo_bloqueo ?? "no cumple las condiciones"} Emití una Nota de Crédito para devolver la mercadería y revertir la factura.`,
            { puedeCancelar: false, facturaId: venta.factura_id }
          );
        }
        if (!opts.cancelarSifen) {
          await client.query("ROLLBACK");
          throw new AnularVentaError(
            "factura_cancelable_sifen",
            "La factura electrónica ya fue aprobada por la SET, pero todavía está dentro del plazo de cancelación. Podés cancelarla en SIFEN y anular la venta.",
            { puedeCancelar: true, facturaId: venta.factura_id }
          );
        }
        // Cancelar el DE (estado, motivo y evento) en la MISMA transacción.
        const motivoCanc = (motivo && motivo.length >= 5 ? motivo : `Anulación de venta ${venta.numero_control ?? ""}`).slice(0, 2000);
        await client.query(
          `UPDATE ${tFE} SET estado_sifen = 'cancelado', sifen_cancelado_at = now(), sifen_cancelacion_motivo = $1
            WHERE id = $2::uuid AND empresa_id = $3::uuid`,
          [motivoCanc, fe!.id, empresaId]
        );
        await client.query(
          `INSERT INTO ${tFEEv} (empresa_id, factura_electronica_id, tipo, detalle)
           VALUES ($1::uuid, $2::uuid, 'cancelacion', $3::jsonb)`,
          [empresaId, fe!.id, JSON.stringify({
            origen: "anular_venta", venta_id: ventaId, factura_id: venta.factura_id,
            motivo: motivoCanc, cancelado_en: new Date().toISOString(),
          })]
        );
      } else if (estSifen === "enviado") {
        await client.query("ROLLBACK");
        throw new AnularVentaError(
          "factura_aprobada_sifen",
          "No se puede anular: la factura electrónica fue enviada a la SET y todavía no tiene respuesta. Esperá la aprobación (Consultar lote SET) y volvé a intentar."
        );
      }
    }

    // ── 2b) Anular las devoluciones confirmadas de esta venta DENTRO de la MISMA
    // transacción (atomicidad total: todo commitea o todo rollbackea junto). Usa
    // el MISMO client. Idempotente: una devolución ya anulada es no-op.
    const devsQ = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM ${tD}
        WHERE empresa_id = $1::uuid AND venta_id = $2::uuid AND estado = 'confirmada'`,
      [empresaId, ventaId]
    );
    for (const dv of devsQ.rows) {
      await anularDevolucionConClient(client, schemaRaw, empresaId, usuario, String(dv.id), "Anulación de venta");
    }

    // ── 3) SALIDAs de origen 'venta' aún vigentes (las de devolución ya las
    // revirtió anularDevolucionConClient arriba; filtrar por origen evita doble
    // reversión).
    const movQ = await client.query<{
      id: string;
      producto_id: string;
      producto_nombre: string | null;
      producto_sku: string | null;
      cantidad: string;
      costo_unitario: string | null;
    }>(
      `SELECT id::text AS id, producto_id::text AS producto_id, producto_nombre, producto_sku,
              cantidad::text AS cantidad, costo_unitario::text AS costo_unitario
         FROM ${tMI}
        WHERE empresa_id = $1::uuid AND venta_id = $2::uuid
          AND tipo = 'SALIDA' AND COALESCE(origen,'venta') = 'venta'
          AND anulado_at IS NULL`,
      [empresaId, ventaId]
    );

    const referencia = `ANUL-${venta.numero_control ?? ""}`;
    let revertidos = 0;
    for (const m of movQ.rows) {
      const cantidad = Number(m.cantidad) || 0;
      // 3a) Sumar stock UNA sola vez (incremento atómico: sin read-modify-write).
      await client.query(
        `UPDATE ${tP} SET stock_actual = stock_actual + $1::numeric, updated_at = now()
          WHERE id = $2::uuid AND empresa_id = $3::uuid`,
        [cantidad, m.producto_id, empresaId]
      );
      // 3b) Marcar la SALIDA original como anulada (auditoría; no se borra).
      await client.query(
        `UPDATE ${tMI} SET anulado_at = now(), anulado_por = $1::uuid
          WHERE id = $2::uuid AND empresa_id = $3::uuid`,
        [usuario.id, m.id, empresaId]
      );
      // 3c) Crear EXACTAMENTE UNA ENTRADA de reversión, con origen propio.
      await client.query(
        `INSERT INTO ${tMI} (empresa_id, producto_id, producto_nombre, producto_sku,
           tipo, cantidad, costo_unitario, origen, referencia, fecha, venta_id, created_by, usuario_nombre)
         VALUES ($1::uuid,$2::uuid,$3,$4,'ENTRADA',$5::numeric,$6::numeric,'anulacion_venta',$7,now(),$8::uuid,$9::uuid,$10)`,
        [empresaId, m.producto_id, m.producto_nombre, m.producto_sku, cantidad,
         Number(m.costo_unitario) || 0, referencia, ventaId, usuario.id, usuario.nombre]
      );
      revertidos += 1;
    }

    // ── 4) Liberar números de serie de la venta (vuelven a en_stock).
    await client.query(
      `UPDATE ${tSeries}
          SET estado = 'en_stock', venta_id = NULL, venta_item_id = NULL,
              cliente_id = NULL, fecha_venta = NULL
        WHERE empresa_id = $1::uuid AND venta_id = $2::uuid AND estado = 'vendido'`,
      [empresaId, ventaId]
    );

    // ── 5) Anular movimientos de caja vinculados a la venta.
    await client.query(
      `UPDATE ${tCM} SET anulado_at = now(), anulado_por = $1::uuid
        WHERE empresa_id = $2::uuid AND venta_id = $3::uuid AND anulado_at IS NULL`,
      [usuario.id, empresaId, ventaId]
    );

    // ── 6) Si era a crédito, anular la cuenta por cobrar (no falla si no hay).
    await client.query(
      `UPDATE ${tCxc} SET estado = 'anulado', saldo = 0
        WHERE empresa_id = $1::uuid AND venta_id = $2::uuid AND estado <> 'anulado'`,
      [empresaId, ventaId]
    );

    // ── 6b) Anular la factura ERP y cancelar el DE local (si existe y no llegó a
    // la SET; los ya aprobados/enviados fueron bloqueados en el paso 2c).
    if (venta.factura_id) {
      await client.query(
        `UPDATE ${tFac} SET estado = 'Anulado', saldo = 0
          WHERE id = $1::uuid AND empresa_id = $2::uuid AND estado <> 'Anulado'`,
        [venta.factura_id, empresaId]
      );
      await client.query(
        `UPDATE ${tFE} SET estado_sifen = 'cancelado'
          WHERE factura_id = $1::uuid AND empresa_id = $2::uuid
            AND estado_sifen NOT IN ('aprobado', 'enviado', 'cancelado')`,
        [venta.factura_id, empresaId]
      );
    }

    // ── 7) Marcar la venta como ANULADA.
    await client.query(
      `UPDATE ${tV}
          SET estado = 'anulada', anulada_at = now(), anulada_por = $1::uuid, anulada_motivo = $2
        WHERE id = $3::uuid AND empresa_id = $4::uuid`,
      [usuario.id, motivo, ventaId, empresaId]
    );

    await client.query("COMMIT");
    return { ventaId, numeroControl: venta.numero_control, movimientosRevertidos: revertidos };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}
