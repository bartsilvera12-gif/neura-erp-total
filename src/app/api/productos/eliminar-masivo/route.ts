import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { getAuthWithRol, isAdmin } from "@/lib/middleware/auth";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";

/**
 * POST /api/productos/eliminar-masivo  { ids: string[] }
 *
 * Elimina (baja logica: activo=false, igual que DELETE /api/productos/[id])
 * varios productos de una. Los que tienen movimientos de inventario o ventas
 * asociadas NO se tocan y se informan con el motivo.
 * Solo administradores (igual que las demas acciones masivas).
 */

const MAX_IDS = 500;
const CHUNK = 200;

interface Resultado {
  id: string;
  nombre: string;
  sku: string;
  motivo: string;
}

export async function POST(request: NextRequest) {
  try {
    const auth = await getAuthWithRol(request);
    if (!auth) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    if (!isAdmin(auth)) {
      return NextResponse.json(
        errorResponse("Solo un administrador puede eliminar productos en masa."),
        { status: 403 },
      );
    }
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const empresaId = ctx.auth.empresa_id;

    let body: { ids?: unknown };
    try {
      body = (await request.json()) as { ids?: unknown };
    } catch {
      return NextResponse.json(errorResponse("Cuerpo inválido."), { status: 400 });
    }
    if (!Array.isArray(body.ids)) {
      return NextResponse.json(errorResponse("Faltan los productos a eliminar."), { status: 400 });
    }
    const ids = [...new Set(body.ids.filter((x): x is string => typeof x === "string" && !!x))];
    if (ids.length === 0) {
      return NextResponse.json(errorResponse("No seleccionaste ningún producto."), { status: 400 });
    }
    if (ids.length > MAX_IDS) {
      return NextResponse.json(
        errorResponse(`Son demasiados de una (máx. ${MAX_IDS}).`),
        { status: 400 },
      );
    }

    const eliminados: Resultado[] = [];
    const noEliminados: Resultado[] = [];

    for (let i = 0; i < ids.length; i += CHUNK) {
      const lote = ids.slice(i, i + CHUNK);

      const { data: prods, error: pErr } = await ctx.supabase
        .from("productos")
        .select("id, nombre, sku, activo")
        .eq("empresa_id", empresaId)
        .in("id", lote);
      if (pErr) throw new Error(pErr.message);
      const encontrados = (prods ?? []) as unknown as {
        id: string;
        nombre: string;
        sku: string;
        activo: boolean;
      }[];
      const porId = new Map(encontrados.map((p) => [p.id, p]));

      for (const id of lote) {
        if (!porId.has(id)) {
          noEliminados.push({ id, nombre: "(desconocido)", sku: "", motivo: "No se encontró el producto." });
        }
      }

      const conMov = new Set<string>();
      const conVentas = new Set<string>();
      const tablas: { tabla: "movimientos_inventario" | "ventas_items" | "factura_items"; set: Set<string> }[] = [
        { tabla: "movimientos_inventario", set: conMov },
        { tabla: "ventas_items", set: conVentas },
        { tabla: "factura_items", set: conVentas },
      ];
      const idsExistentes = encontrados.map((p) => p.id);
      if (idsExistentes.length > 0) {
        for (const t of tablas) {
          const { data, error } = await ctx.supabase
            .from(t.tabla)
            .select("producto_id")
            .eq("empresa_id", empresaId)
            .in("producto_id", idsExistentes)
            .limit(5000);
          if (error) throw new Error(error.message);
          for (const r of (data ?? []) as unknown as { producto_id: string }[]) t.set.add(r.producto_id);
        }
      }

      const aBorrar: string[] = [];
      for (const p of encontrados) {
        const base = { id: p.id, nombre: p.nombre, sku: p.sku };
        if (conVentas.has(p.id)) {
          noEliminados.push({ ...base, motivo: "Tiene ventas o facturas asociadas." });
        } else if (conMov.has(p.id)) {
          noEliminados.push({ ...base, motivo: "Tiene movimientos de inventario." });
        } else {
          aBorrar.push(p.id);
          eliminados.push({ ...base, motivo: "" });
        }
      }

      if (aBorrar.length > 0) {
        const { error } = await ctx.supabase
          .from("productos")
          .update({ activo: false })
          .eq("empresa_id", empresaId)
          .in("id", aBorrar);
        if (error) throw new Error(error.message);
      }
    }

    return NextResponse.json(
      successResponse({ eliminados, no_eliminados: noEliminados }),
    );
  } catch (err) {
    console.error("[/api/productos/eliminar-masivo POST]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudieron eliminar los productos."), { status: 500 });
  }
}
