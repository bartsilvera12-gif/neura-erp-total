"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { getProductosPaginated } from "@/lib/inventario/storage";
import type { Producto, MetodoValuacion } from "@/lib/inventario/types";
import ExportExcelButton from "@/components/ui/ExportExcelButton";
import ImportExcelButton from "@/components/ui/ImportExcelButton";
import EdgeScrollArea from "@/components/ui/EdgeScrollArea";
import { useIsAdmin } from "@/lib/auth/use-is-admin";
import {
  Search,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Plus,
  Package,
  Loader2,
  X,
  Pencil,
  Trash2,
  Store,
  EyeOff,
  Star,
  StarOff,
} from "lucide-react";

const metodoBadge: Record<MetodoValuacion, string> = {
  CPP: "bg-blue-100 text-blue-700",
  FIFO: "bg-green-100 text-green-700",
  LIFO: "bg-purple-100 text-purple-700",
};

function formatGs(valor: number) {
  return `Gs. ${valor.toLocaleString("es-PY")}`;
}

function formatStock(valor: number) {
  return valor.toLocaleString("es-PY", { maximumFractionDigits: 3 });
}

function calcularMargenVenta(costo: number, precio: number): number {
  if (precio === 0) return 0;
  return ((precio - costo) / precio) * 100;
}

function margenColor(margen: number): string {
  if (margen >= 40) return "text-green-600";
  if (margen >= 20) return "text-yellow-600";
  return "text-red-600";
}

/**
 * Devuelve un color consistente para una categoria basado en hash del nombre.
 * Cada categoria distinta queda con su color propio, asi el ojo escanea
 * rapido la columna y ve grupos de la misma cat. Paleta soft tipo Linear/Notion.
 */
const CATEGORY_PALETTE = [
  { dot: "#0ea5e9", bg: "#f0f9ff" },  // sky
  { dot: "#10b981", bg: "#ecfdf5" },  // emerald
  { dot: "#f59e0b", bg: "#fffbeb" },  // amber
  { dot: "#8b5cf6", bg: "#f5f3ff" },  // violet
  { dot: "#ec4899", bg: "#fdf2f8" },  // pink
  { dot: "#06b6d4", bg: "#ecfeff" },  // cyan
  { dot: "#ef4444", bg: "#fef2f2" },  // red
  { dot: "#14b8a6", bg: "#f0fdfa" },  // teal
  { dot: "#a855f7", bg: "#faf5ff" },  // purple
  { dot: "#f97316", bg: "#fff7ed" },  // orange
  { dot: "#84cc16", bg: "#f7fee7" },  // lime
  { dot: "#6366f1", bg: "#eef2ff" },  // indigo
];
function categoryColor(name: string): { dot: string; bg: string } {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return CATEGORY_PALETTE[h % CATEGORY_PALETTE.length];
}

interface CategoriaLite {
  id: string;
  nombre: string;
}

const PAGE_SIZE_OPTIONS = [25, 50, 100, 200] as const;

export default function InventarioPage() {
  const { isAdmin } = useIsAdmin();

  // Datos
  const [productos, setProductos] = useState<Producto[]>([]);
  const [total, setTotal] = useState(0);
  const [categorias, setCategorias] = useState<CategoriaLite[]>([]);
  const [loading, setLoading] = useState(true);
  /** Id del producto que se está guardando en la tienda, para no tocarlo dos veces */
  const [tiendaGuardando, setTiendaGuardando] = useState<string | null>(null);
  const [tiendaError, setTiendaError] = useState<string | null>(null);

  /**
   * Publica o saca un producto de la tienda online, o lo marca como destacado.
   *
   * La decisión vive en `productos`, no en una tabla del sitio: así se marca
   * acá, con el producto a la vista, y el sitio la lee por su vista pública.
   * La dirección del producto la arma la base si está vacía.
   */
  async function alternarTienda(
    p: Producto,
    campo: "visible_web" | "destacado",
    valor: boolean,
  ) {
    setTiendaGuardando(p.id);
    setTiendaError(null);

    // Optimista: el check responde al instante y se revierte si falla
    const antes = productos;
    setProductos((lista) =>
      lista.map((x) =>
        x.id === p.id
          ? { ...x, [campo]: valor, ...(campo === "visible_web" && !valor ? { destacado: false } : {}) }
          : x,
      ),
    );

    try {
      const cuerpo: Record<string, unknown> = { [campo]: valor };
      // Sacarlo de la tienda también lo saca de los destacados: no tendría dónde verse
      if (campo === "visible_web" && !valor) cuerpo.destacado = false;

      const r = await fetch(`/api/productos/${p.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error ?? "No se pudo guardar");
      }
    } catch (e) {
      setProductos(antes);
      setTiendaError(
        e instanceof Error ? e.message : "No se pudo actualizar la tienda",
      );
    } finally {
      setTiendaGuardando(null);
    }
  }
  const [refreshKey, setRefreshKey] = useState(0);

  /**
   * Selección para las acciones en masa.
   *
   * Guarda ids, no índices de fila: así sobrevive a cambiar de página y el
   * usuario puede juntar productos de varias páginas antes de publicarlos.
   *
   * `todoElFiltro` es el otro modo: "todos los que coinciden con lo que estoy
   * viendo", sin tener los ids. Los resuelve el server con los mismos filtros.
   * Hace falta porque el catálogo son 3.391 productos en 137 páginas y nadie
   * va a tildar 948 checks para publicar la categoría Cocina.
   */
  const [seleccion, setSeleccion] = useState<Set<string>>(new Set());
  const [todoElFiltro, setTodoElFiltro] = useState(false);
  const [masivoGuardando, setMasivoGuardando] = useState(false);
  const [masivoAviso, setMasivoAviso] = useState<string | null>(null);

  // Filtros / paginacion
  const [search, setSearch] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [categoriaId, setCategoriaId] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(25);

  // Clasificación ABC (rotación por ventas, últimos 3 meses). Misma lógica que
  // el reporte /reportes/rotacion-abc — se consume su API para no duplicarla.

  // Modal de eliminacion
  const [deleting, setDeleting] = useState<Producto | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function confirmarEliminar() {
    if (!deleting) return;
    setDeleteLoading(true);
    setDeleteError(null);
    try {
      const r = await fetch(`/api/productos/${deleting.id}`, {
        method: "DELETE",
        credentials: "include",
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j?.success) {
        setDeleteError((j as { error?: string })?.error ?? "No se pudo eliminar.");
        return;
      }
      setDeleting(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Error de red");
    } finally {
      setDeleteLoading(false);
    }
  }

  // Debounce del search (350ms)
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      setSearch(searchDraft.trim());
      setPage(1);
    }, 350);
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, [searchDraft]);

  // Cargar categorias 1 sola vez
  useEffect(() => {
    let cancel = false;
    fetch("/api/inventario/categorias", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel || !j?.success) return;
        const list: CategoriaLite[] = ((j.data?.categorias ?? []) as Array<{ id: string; nombre: string }>)
          .map((c) => ({ id: c.id, nombre: c.nombre }))
          .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
        setCategorias(list);
      })
      .catch(() => undefined);
    return () => {
      cancel = true;
    };
  }, []);

  // Cargar productos paginados cuando cambia algun parametro
  useEffect(() => {
    let cancel = false;
    setLoading(true);
    getProductosPaginated({ page, pageSize, q: search, categoria: categoriaId })
      .then(({ productos, total }) => {
        if (cancel) return;
        setProductos(productos);
        setTotal(total);
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, [page, pageSize, search, categoriaId, refreshKey]);

  // Unidades averiadas por producto: se muestran junto al stock para que el
  // producto devuelto averiado sea visible acá, sin salir del inventario.
  const [averiadosPorProducto, setAveriadosPorProducto] = useState<Record<string, { etiqueta: string; cantidad: number }[]>>({});
  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        const r = await fetch("/api/averiados?activos=1", { credentials: "include", cache: "no-store" });
        const j = await r.json().catch(() => ({}));
        const filas = (j?.data?.filas ?? []) as Array<{ producto_id: string; cantidad: number; etiqueta: string | null }>;
        const map: Record<string, { etiqueta: string; cantidad: number }[]> = {};
        for (const a of filas) {
          if (!a.producto_id) continue;
          const et = (a.etiqueta ?? "Averiado").trim() || "Averiado";
          const arr = map[a.producto_id] ?? (map[a.producto_id] = []);
          const ex = arr.find((x) => x.etiqueta === et);
          if (ex) ex.cantidad += Number(a.cantidad || 1);
          else arr.push({ etiqueta: et, cantidad: Number(a.cantidad || 1) });
        }
        if (!cancel) setAveriadosPorProducto(map);
      } catch { /* el badge es informativo, no bloquea */ }
    })();
    return () => { cancel = true; };
  }, [refreshKey]);

  // Paginacion derivada
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const fromIdx = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const toIdx = Math.min(safePage * pageSize, total);

  // Mapa de categorias para mostrar nombre rapido
  const categoriaById = useMemo(
    () => new Map(categorias.map((c) => [c.id, c.nombre])),
    [categorias]
  );

  const hasFilters = !!search || !!categoriaId;

  const productosMostrados = productos;

  function limpiarFiltros() {
    setSearchDraft("");
    setSearch("");
    setCategoriaId("");
    setPage(1);
  }

  // ── Selección en masa ──────────────────────────────────────────────────────

  /** Cambiar de filtro cambia el universo: una selección vieja ya no significa
   *  lo mismo, sobre todo la de "todo el filtro". Se limpia. */
  useEffect(() => {
    setSeleccion(new Set());
    setTodoElFiltro(false);
  }, [search, categoriaId]);

  const seleccionadosEnPagina = useMemo(
    () => productosMostrados.filter((p) => seleccion.has(p.id)).length,
    [productosMostrados, seleccion],
  );
  const paginaCompleta =
    productosMostrados.length > 0 && seleccionadosEnPagina === productosMostrados.length;
  /** Cuántos productos va a tocar realmente la acción. */
  const cantidadAfectada = todoElFiltro ? total : seleccion.size;
  const hayAlgoSeleccionado = cantidadAfectada > 0;

  function alternarFila(id: string, marcado: boolean) {
    setTodoElFiltro(false);
    setSeleccion((prev) => {
      const next = new Set(prev);
      if (marcado) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function alternarPagina(marcado: boolean) {
    setTodoElFiltro(false);
    setSeleccion((prev) => {
      const next = new Set(prev);
      for (const p of productosMostrados) {
        if (marcado) next.add(p.id);
        else next.delete(p.id);
      }
      return next;
    });
  }

  function limpiarSeleccion() {
    setSeleccion(new Set());
    setTodoElFiltro(false);
    setMasivoAviso(null);
  }

  /**
   * Aplica el cambio a todo lo seleccionado de una sola llamada.
   *
   * Cuando es "todo el filtro" manda el filtro en vez de los ids: son miles de
   * uuid que no tiene sentido pasear por la red, y el server los resuelve con
   * los mismos filtros del listado.
   */
  async function aplicarMasivo(campo: "visible_web" | "destacado", valor: boolean) {
    if (!hayAlgoSeleccionado || masivoGuardando) return;

    const verbo =
      campo === "visible_web"
        ? valor
          ? "publicar en la tienda"
          : "sacar de la tienda"
        : valor
        ? "destacar"
        : "sacar de destacados";
    // El sitio es público: confirmar antes de mover cientos de productos ahí.
    if (
      cantidadAfectada > 1 &&
      !window.confirm(
        `Vas a ${verbo} ${cantidadAfectada.toLocaleString("es-PY")} productos. ¿Seguimos?`,
      )
    ) {
      return;
    }

    setMasivoGuardando(true);
    setMasivoAviso(null);
    setTiendaError(null);
    try {
      const cuerpo: Record<string, unknown> = { [campo]: valor };
      if (todoElFiltro) cuerpo.filtro = { q: search, categoria: categoriaId };
      else cuerpo.ids = [...seleccion];

      const r = await fetch("/api/productos/tienda-masivo", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j?.success) {
        throw new Error((j as { error?: string })?.error ?? "No se pudo guardar.");
      }

      const { actualizados = 0, omitidos = 0 } = (j.data ?? {}) as {
        actualizados?: number;
        omitidos?: number;
      };
      setMasivoAviso(
        omitidos > 0
          ? `Listo: ${actualizados.toLocaleString("es-PY")} productos. Quedaron ${omitidos.toLocaleString("es-PY")} afuera` +
            (campo === "visible_web" && valor
              ? " porque son insumos y no se publican."
              : " porque todavía no están en la tienda.")
          : `Listo: ${actualizados.toLocaleString("es-PY")} productos.`,
      );
      limpiarSeleccion();
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setTiendaError(e instanceof Error ? e.message : "No se pudo actualizar la tienda.");
    } finally {
      setMasivoGuardando(false);
    }
  }

  /** Elimina los productos tildados; el server saltea los que tienen movimientos o ventas. */
  async function eliminarMasivo() {
    if (seleccion.size === 0 || masivoGuardando || todoElFiltro) return;
    if (
      !window.confirm(
        `Vas a eliminar ${seleccion.size.toLocaleString("es-PY")} producto${seleccion.size === 1 ? "" : "s"}. ` +
          "Los que tengan movimientos o ventas no se eliminan. ¿Seguimos?",
      )
    ) {
      return;
    }
    setMasivoGuardando(true);
    setMasivoAviso(null);
    setTiendaError(null);
    try {
      const r = await fetch("/api/productos/eliminar-masivo", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...seleccion] }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j?.success) {
        throw new Error((j as { error?: string })?.error ?? "No se pudo eliminar.");
      }
      const { eliminados = [], no_eliminados = [] } = (j.data ?? {}) as {
        eliminados?: { sku: string }[];
        no_eliminados?: { nombre: string; sku: string; motivo: string }[];
      };
      let msg = `Eliminados: ${eliminados.length.toLocaleString("es-PY")}.`;
      if (no_eliminados.length > 0) {
        msg +=
          ` No se pudieron eliminar ${no_eliminados.length}: ` +
          no_eliminados.map((n) => `${n.sku ? n.sku + " " : ""}${n.nombre} (${n.motivo})`).join("; ");
      }
      setMasivoAviso(msg);
      setSeleccion(new Set());
      setTodoElFiltro(false);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setTiendaError(e instanceof Error ? e.message : "No se pudo eliminar.");
    } finally {
      setMasivoGuardando(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full bg-[#4FAEB2]"
              style={{ boxShadow: "0 0 0 3px rgba(79, 174, 178, 0.18)" }}
            />
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#4FAEB2]">
              Zentra · Stock
            </p>
          </div>
          <h1 className="mt-1 text-xl font-bold tracking-tight text-slate-900">Inventario</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            Gestión de productos y control de stock
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ExportExcelButton url="/api/inventario/productos/export" />
          <ImportExcelButton
            entidad="Productos"
            previewUrl="/api/inventario/productos/import/preview"
            commitUrl="/api/inventario/productos/import/commit"
            templateUrl="/api/inventario/productos/import/template"
            permiteCrearFaltantes
            visible={isAdmin}
            onCompleted={() => setRefreshKey((k) => k + 1)}
          />
        </div>
      </header>

      {/* Tarjeta principal */}
      <section className="rounded-2xl border-2 border-[#4FAEB2]/20 bg-white shadow-[0_2px_10px_-2px_rgba(79,174,178,0.12)]">
        {/* Barra de acciones + filtros */}
        <div className="flex flex-col gap-3 border-b border-[#4FAEB2]/15 bg-gradient-to-r from-[#4FAEB2]/5 to-transparent p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#4FAEB2]/10 text-[#4FAEB2]">
                <Package className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-slate-900">Productos</h2>
                <p className="text-[11px] text-slate-500">
                  {loading
                    ? "Cargando..."
                    : total === 0
                    ? "Sin resultados"
                    : `Mostrando ${fromIdx.toLocaleString("es-PY")}-${toIdx.toLocaleString("es-PY")} de ${total.toLocaleString("es-PY")}`}
                </p>
              </div>
            </div>
            <div className="ml-auto">
              <Link
                href="/inventario/nuevo"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4FAEB2] px-3.5 py-2 text-xs font-semibold text-white shadow-sm shadow-[#4FAEB2]/30 transition-all hover:bg-[#3F8E91] active:scale-95"
              >
                <Plus className="h-3.5 w-3.5" />
                Nuevo producto
              </Link>
            </div>
          </div>

          {/* Filtros */}
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
            {/* Search — ocupa el espacio disponible */}
            <div className="relative lg:flex-1 lg:min-w-[240px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
                placeholder="Buscar por nombre o SKU..."
                className="h-10 w-full rounded-lg border-2 border-slate-200 bg-white pl-9 pr-9 text-sm outline-none transition-all focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/20"
              />
              {searchDraft && (
                <button
                  type="button"
                  onClick={() => setSearchDraft("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                  aria-label="Limpiar búsqueda"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Selects agrupados, alineados a la derecha en desktop */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:flex lg:items-center lg:gap-2">
              <select
                value={categoriaId}
                onChange={(e) => { setCategoriaId(e.target.value); setPage(1); }}
                className="h-10 w-full rounded-lg border-2 border-slate-200 bg-white px-3 text-sm text-slate-700 outline-none transition-all focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/20 lg:w-[190px]"
                aria-label="Filtrar por categoría"
              >
                <option value="">Todas las categorías</option>
                <option value="__sin__">— Sin categoría —</option>
                {categorias.map((c) => (
                  <option key={c.id} value={c.id}>{c.nombre}</option>
                ))}
              </select>

              <select
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
                className="col-span-2 h-10 w-full rounded-lg border-2 border-slate-200 bg-white px-3 text-sm text-slate-700 outline-none transition-all focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/20 sm:col-span-1 lg:w-[120px]"
                aria-label="Cantidad por página"
              >
                {PAGE_SIZE_OPTIONS.map((n) => (
                  <option key={n} value={n}>{n} / pág</option>
                ))}
              </select>
            </div>
          </div>

          {hasFilters && (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>Filtros activos:</span>
              {search && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[#4FAEB2]/10 px-2 py-0.5 font-medium text-[#4FAEB2]">
                  Búsqueda: &quot;{search}&quot;
                </span>
              )}
              {categoriaId && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[#4FAEB2]/10 px-2 py-0.5 font-medium text-[#4FAEB2]">
                  {categoriaId === "__sin__"
                    ? "Sin categoría"
                    : categoriaById.get(categoriaId) ?? "Categoría"}
                </span>
              )}
              <button
                type="button"
                onClick={limpiarFiltros}
                className="ml-auto rounded text-slate-400 underline-offset-2 hover:text-slate-700 hover:underline"
              >
                Limpiar
              </button>
            </div>
          )}
        </div>

        {tiendaError && (
          <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {tiendaError}
          </div>
        )}

        {masivoAviso && (
          <div className="border-b border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900 sm:px-5">
            {masivoAviso}
          </div>
        )}

        {/*
          Barra de acciones en masa. Aparece sola cuando hay algo tildado y se
          queda pegada arriba al scrollear: con 137 páginas, la selección se
          arma scrolleando y el botón tiene que seguir a mano.
        */}
        {isAdmin && hayAlgoSeleccionado && (
          <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 border-b-2 border-[#4FAEB2]/30 bg-[#4FAEB2]/10 px-4 py-3 backdrop-blur sm:px-5">
            <span className="text-sm font-semibold text-[#3F8E91]">
              {todoElFiltro
                ? `Los ${total.toLocaleString("es-PY")} del filtro`
                : `${seleccion.size.toLocaleString("es-PY")} seleccionado${seleccion.size === 1 ? "" : "s"}`}
            </span>

            {/* El salto de "esta página" a "todo el filtro": sin esto, publicar
                una categoría de 948 serían 10 páginas de tildar. */}
            {!todoElFiltro && paginaCompleta && total > productosMostrados.length && (
              <button
                type="button"
                onClick={() => setTodoElFiltro(true)}
                className="rounded-md px-2 py-1 text-xs font-semibold text-[#3F8E91] underline underline-offset-2 hover:bg-white/60"
              >
                Seleccionar los {total.toLocaleString("es-PY")} que coinciden
              </button>
            )}

            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={masivoGuardando}
                onClick={() => aplicarMasivo("visible_web", true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4FAEB2] px-3 py-2 text-xs font-semibold text-white shadow-sm transition-all hover:bg-[#3F8E91] active:scale-95 disabled:opacity-50"
              >
                {masivoGuardando ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Store className="h-3.5 w-3.5" />
                )}
                Publicar en la tienda
              </button>
              <button
                type="button"
                disabled={masivoGuardando}
                onClick={() => aplicarMasivo("visible_web", false)}
                className="inline-flex items-center gap-1.5 rounded-lg border-2 border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 transition-all hover:border-slate-300 hover:text-slate-800 active:scale-95 disabled:opacity-50"
              >
                <EyeOff className="h-3.5 w-3.5" />
                Sacar de la tienda
              </button>
              <button
                type="button"
                disabled={masivoGuardando}
                onClick={() => aplicarMasivo("destacado", true)}
                title="Aparecen en «Elegidos de Total», en la portada. Solo cuenta para los que ya están publicados."
                className="inline-flex items-center gap-1.5 rounded-lg border-2 border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 transition-all hover:border-slate-300 hover:text-slate-800 active:scale-95 disabled:opacity-50"
              >
                <Star className="h-3.5 w-3.5" />
                Destacar
              </button>
              <button
                type="button"
                disabled={masivoGuardando}
                onClick={() => aplicarMasivo("destacado", false)}
                className="inline-flex items-center gap-1.5 rounded-lg border-2 border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 transition-all hover:border-slate-300 hover:text-slate-800 active:scale-95 disabled:opacity-50"
              >
                <StarOff className="h-3.5 w-3.5" />
                Quitar destacado
              </button>
              <button
                type="button"
                disabled={masivoGuardando || todoElFiltro}
                onClick={eliminarMasivo}
                title={todoElFiltro ? "Tildá los productos de a una página para eliminarlos" : undefined}
                className="inline-flex items-center gap-1.5 rounded-lg border-2 border-red-200 bg-white px-3 py-2 text-xs font-semibold text-red-600 transition-all hover:border-red-300 hover:bg-red-50 active:scale-95 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Eliminar seleccionados
              </button>
              <button
                type="button"
                disabled={masivoGuardando}
                onClick={limpiarSeleccion}
                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-white/60 hover:text-slate-700 disabled:opacity-50"
                aria-label="Limpiar selección"
                title="Limpiar selección"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        {/* Tabla */}
        <EdgeScrollArea>
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead>
              <tr className="border-b-2 border-[#4FAEB2]/15 bg-[#4FAEB2]/5 text-[11px] font-bold uppercase tracking-wider text-[#3F8E91]">
                {isAdmin && (
                  <th className="w-10 pl-5 pr-1 py-3">
                    <input
                      type="checkbox"
                      checked={paginaCompleta}
                      ref={(el) => {
                        // Medio tildado cuando la página está a medias: dice
                        // "hay algo elegido acá" sin mentir que está todo.
                        if (el) el.indeterminate = seleccionadosEnPagina > 0 && !paginaCompleta;
                      }}
                      onChange={(e) => alternarPagina(e.target.checked)}
                      disabled={productosMostrados.length === 0}
                      className="h-3.5 w-3.5 cursor-pointer accent-[#4FAEB2] disabled:opacity-40"
                      aria-label="Seleccionar todos los de esta página"
                      title="Seleccionar todos los de esta página"
                    />
                  </th>
                )}
                <th className="px-5 py-3">Producto</th>
                <th className="hidden px-3 py-3 lg:table-cell">SKU</th>
                <th className="hidden px-3 py-3 md:table-cell">Categoría</th>
                <th className="px-3 py-3 text-right">Costo</th>
                <th className="px-3 py-3 text-right">Precio</th>
                <th className="px-3 py-3 text-center">Stock</th>
                <th className="hidden px-3 py-3 text-right lg:table-cell">Margen</th>
                <th className="hidden px-3 py-3 text-center lg:table-cell">Valuación</th>
                <th className="px-3 py-3 text-center">Tienda</th>
                <th className="px-5 py-3 text-center">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && productos.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 11 : 10} className="px-5 py-16 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-slate-400" />
                    <p className="mt-2 text-xs text-slate-500">Cargando productos...</p>
                  </td>
                </tr>
              ) : productosMostrados.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 11 : 10} className="px-5 py-16 text-center">
                    <Package className="mx-auto h-8 w-8 text-slate-300" />
                    <p className="mt-3 text-sm font-medium text-slate-700">
                      No se encontraron productos
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {hasFilters
                        ? "Probá con otra búsqueda o cambiá los filtros."
                        : "Aún no cargaste productos. Empezá creando uno nuevo."}
                    </p>
                  </td>
                </tr>
              ) : (
                productosMostrados.map((p) => {
                  const stockBajo = p.stock_actual <= p.stock_minimo;
                  const margen = calcularMargenVenta(p.costo_promedio, p.precio_venta);
                  const sinControl = p.controla_stock === false;
                  const catNombre = p.categoria_principal_id
                    ? categoriaById.get(p.categoria_principal_id) ?? "—"
                    : "—";
                  const averiadosDeP = averiadosPorProducto[p.id] ?? [];
                  return (
                    <Fragment key={`grp-${p.id}`}>
                    <tr
                      key={p.id}
                      className={`border-b border-slate-100 transition-colors hover:bg-[#4FAEB2]/5 ${
                        seleccion.has(p.id) || todoElFiltro ? "bg-[#4FAEB2]/10" : ""
                      }`}
                    >
                      {isAdmin && (
                        <td className="w-10 pl-5 pr-1 py-3.5">
                          <input
                            type="checkbox"
                            checked={todoElFiltro || seleccion.has(p.id)}
                            onChange={(e) => alternarFila(p.id, e.target.checked)}
                            className="h-3.5 w-3.5 cursor-pointer accent-[#4FAEB2]"
                            aria-label={`Seleccionar ${p.nombre}`}
                          />
                        </td>
                      )}
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-bold text-slate-900">
                              {p.nombre}
                            </p>
                            <p className="mt-0.5 font-mono text-[11px] text-slate-600 lg:hidden">
                              {p.sku}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="hidden px-3 py-3.5 font-mono text-xs text-slate-600 lg:table-cell">
                        {p.sku}
                      </td>
                      <td className="hidden px-3 py-3.5 text-xs text-slate-600 md:table-cell">
                        {catNombre === "—" ? (
                          <span className="text-slate-400">— Sin categoría</span>
                        ) : (
                          (() => {
                            const c = categoryColor(catNombre);
                            return (
                              <span
                                className="inline-flex max-w-full items-center gap-1.5 truncate whitespace-nowrap rounded-md border border-slate-200/70 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
                                title={catNombre}
                              >
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                                  style={{
                                    background: c.dot,
                                    boxShadow: `0 0 0 3px ${c.bg}`,
                                  }}
                                />
                                <span className="truncate">{catNombre}</span>
                              </span>
                            );
                          })()
                        )}
                      </td>
                      <td className="px-3 py-3.5 text-right tabular-nums text-slate-700">
                        {formatGs(p.costo_promedio)}
                      </td>
                      <td className="px-3 py-3.5 text-right tabular-nums font-semibold text-slate-900">
                        {formatGs(p.precio_venta)}
                      </td>
                      <td className="px-3 py-3.5 text-center">
                        {sinControl ? (
                          <span className="text-xs font-medium text-slate-500">— sin control</span>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums ${
                              stockBajo
                                ? "bg-red-50 text-red-700 ring-1 ring-red-100"
                                : p.stock_actual > 0
                                ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-100"
                                : "bg-slate-50 text-slate-500 ring-1 ring-slate-200"
                            }`}
                          >
                            {formatStock(p.stock_actual)}
                            <span className="text-[10px] font-normal opacity-80">
                              {p.unidad_medida}
                            </span>
                          </span>
                        )}
                      </td>
                      <td
                        className={`hidden px-3 py-3.5 text-right tabular-nums font-semibold lg:table-cell ${margenColor(margen)}`}
                      >
                        {margen.toFixed(1)}%
                      </td>
                      <td className="hidden px-3 py-3.5 text-center lg:table-cell">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold tracking-wider ${metodoBadge[p.metodo_valuacion]}`}
                        >
                          {p.metodo_valuacion}
                        </span>
                      </td>
                      {/*
                        Tienda online. Se decide acá, con el producto a la vista:
                        el sitio lee `visible_web` y no hay que entrar a otro panel.
                        El destacado va al lado porque solo tiene sentido si está publicado.
                      */}
                      <td className="px-3 py-3.5">
                        <div className="flex flex-col items-center gap-1">
                          <label
                            className="flex cursor-pointer items-center gap-1.5"
                            title={p.es_vendible === false
                              ? "Los insumos no se publican en la tienda"
                              : "Mostrar este producto en la tienda online"}
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(p.visible_web)}
                              disabled={p.es_vendible === false || tiendaGuardando === p.id}
                              onChange={(e) => alternarTienda(p, "visible_web", e.target.checked)}
                              className="h-3.5 w-3.5 accent-[#4FAEB2] disabled:opacity-40"
                            />
                            <span className="text-[10px] font-semibold text-slate-600">
                              En la tienda
                            </span>
                          </label>
                          {p.visible_web && (
                            <label className="flex cursor-pointer items-center gap-1.5" title="Aparece en «Elegidos de Total», en la portada">
                              <input
                                type="checkbox"
                                checked={Boolean(p.destacado)}
                                disabled={tiendaGuardando === p.id}
                                onChange={(e) => alternarTienda(p, "destacado", e.target.checked)}
                                className="h-3.5 w-3.5 accent-[#4FAEB2] disabled:opacity-40"
                              />
                              <span className="text-[10px] text-slate-500">Destacado</span>
                            </label>
                          )}
                        </div>
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center justify-center gap-1">
                          <Link
                            href={`/inventario/${p.id}/editar`}
                            title="Editar producto"
                            aria-label={`Editar ${p.nombre}`}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-all hover:bg-[#4FAEB2]/10 hover:text-[#4FAEB2]"
                          >
                            <Pencil className="h-4 w-4" />
                          </Link>
                          <button
                            type="button"
                            onClick={() => {
                              setDeleting(p);
                              setDeleteError(null);
                            }}
                            title="Eliminar producto"
                            aria-label={`Eliminar ${p.nombre}`}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-all hover:bg-red-50 hover:text-red-600"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                    {averiadosDeP.map((av) => (
                      <tr key={`${p.id}-${av.etiqueta}`} className="bg-amber-50/40 text-amber-800">
                        <td className="px-5 py-2 text-sm">
                          <span className="font-medium">{p.nombre}</span>
                          <span className="mx-1.5 text-amber-400">—</span>
                          <span className="font-semibold">{av.etiqueta}</span>
                          <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold">apartado</span>
                        </td>
                        <td className="hidden lg:table-cell" />
                        <td className="hidden md:table-cell" />
                        <td className="px-3 py-2 text-right tabular-nums text-sm" />
                        <td className="px-3 py-2 text-right tabular-nums text-sm" />
                        <td className="px-3 py-2 text-center text-sm font-semibold">{av.cantidad}</td>
                        <td className="hidden lg:table-cell" />
                        <td className="hidden lg:table-cell" />
                        <td />
                      </tr>
                    ))}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </EdgeScrollArea>

        {/* Paginacion */}
        {total > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-[#4FAEB2]/15 bg-gradient-to-r from-[#4FAEB2]/5 to-transparent px-4 py-3 sm:px-5">
            <p className="text-xs text-slate-500">
              Página{" "}
              <span className="font-semibold text-slate-900">{safePage}</span>{" "}
              de{" "}
              <span className="font-semibold text-slate-900">{totalPages.toLocaleString("es-PY")}</span>
            </p>
            <div className="flex items-center gap-1">
              <PagBtn
                onClick={() => setPage(1)}
                disabled={safePage === 1}
                title="Primera página"
              >
                <ChevronsLeft className="h-4 w-4" />
              </PagBtn>
              <PagBtn
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={safePage === 1}
                title="Anterior"
              >
                <ChevronLeft className="h-4 w-4" />
              </PagBtn>
              <div className="mx-1 flex items-center gap-1.5 text-xs text-slate-600">
                <span>Ir a</span>
                <input
                  type="number"
                  min={1}
                  max={totalPages}
                  value={safePage}
                  onChange={(e) => {
                    const n = parseInt(e.target.value, 10);
                    if (Number.isFinite(n)) setPage(Math.max(1, Math.min(totalPages, n)));
                  }}
                  className="h-8 w-16 rounded-md border border-slate-200 bg-white px-2 text-center text-xs outline-none focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/20"
                />
              </div>
              <PagBtn
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage >= totalPages}
                title="Siguiente"
              >
                <ChevronRight className="h-4 w-4" />
              </PagBtn>
              <PagBtn
                onClick={() => setPage(totalPages)}
                disabled={safePage >= totalPages}
                title="Última página"
              >
                <ChevronsRight className="h-4 w-4" />
              </PagBtn>
            </div>
          </div>
        )}
      </section>

      {/* Modal de confirmacion de eliminar */}
      {deleting && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 backdrop-blur-sm animate-[fadeIn_.15s_ease-out]"
          onClick={() => !deleteLoading && setDeleting(null)}
        >
          <div
            className="w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-900/5 animate-[popIn_.22s_cubic-bezier(.2,.7,.2,1)]"
            onClick={(e) => e.stopPropagation()}
            style={{ animationFillMode: "both" }}
          >
            {/* Cabecera con icono centrado */}
            <div className="flex flex-col items-center px-6 pt-7 pb-2">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-rose-50 ring-4 ring-rose-50/60">
                <Trash2 className="h-5 w-5 text-rose-600" />
              </div>
              <h3 className="mt-4 text-center text-base font-semibold tracking-tight text-slate-900">
                ¿Eliminar este producto?
              </h3>
              <p className="mt-1.5 text-center text-[13px] leading-relaxed text-slate-500">
                El producto deja de aparecer en el inventario y en el sitio
                público. Se puede reactivar después si fue por error.
              </p>
            </div>

            {/* Tarjeta del producto a eliminar */}
            <div className="mx-6 mt-3 rounded-xl border border-slate-200 bg-slate-50/60 px-4 py-3">
              <p className="truncate text-[13px] font-semibold text-slate-900">
                {deleting.nombre}
              </p>
              {deleting.sku && (
                <p className="mt-0.5 text-[11px] uppercase tracking-wider text-slate-400">
                  SKU{" "}
                  <span className="font-mono text-slate-500">
                    {deleting.sku}
                  </span>
                </p>
              )}
            </div>

            {deleteError && (
              <div className="mx-6 mt-3 rounded-lg border border-rose-100 bg-rose-50/70 px-3 py-2 text-[12px] text-rose-700">
                {deleteError}
              </div>
            )}

            {/* Acciones */}
            <div className="mt-5 flex gap-2 border-t border-slate-100 bg-slate-50/40 px-5 py-3">
              <button
                type="button"
                onClick={() => setDeleting(null)}
                disabled={deleteLoading}
                className="flex-1 rounded-lg border-2 border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-all hover:border-slate-300 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={confirmarEliminar}
                disabled={deleteLoading}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white shadow-sm shadow-rose-600/25 transition-all hover:bg-rose-700 active:scale-[0.98] disabled:opacity-60"
              >
                {deleteLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                {deleteLoading ? "Eliminando..." : "Eliminar"}
              </button>
            </div>
          </div>

          <style jsx>{`
            @keyframes fadeIn {
              from {
                opacity: 0;
              }
              to {
                opacity: 1;
              }
            }
            @keyframes popIn {
              from {
                opacity: 0;
                transform: translateY(8px) scale(0.96);
              }
              to {
                opacity: 1;
                transform: translateY(0) scale(1);
              }
            }
          `}</style>
        </div>
      )}
    </div>
  );
}

function PagBtn({
  children,
  onClick,
  disabled,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 transition-all hover:border-[#4FAEB2] hover:text-[#4FAEB2] disabled:cursor-not-allowed disabled:border-slate-100 disabled:bg-slate-50 disabled:text-slate-300"
    >
      {children}
    </button>
  );
}
