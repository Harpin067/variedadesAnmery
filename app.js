// ── CONFIG ────────────────────────────────────────────────
const SUPABASE_URL = 'https://panxzkyyddyelgfgdxil.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBhbnh6a3l5ZGR5ZWxnZmdkeGlsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1MzI3MzAsImV4cCI6MjA5NDEwODczMH0.WjmDw-j7CGs5iikHcDL4z3YAYUiKouS5xJgXmMMBhxM';

// ── ALPINE APP ────────────────────────────────────────────
function posApp() {
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

  return {
    // ── ESTADO GLOBAL ─────────────────────────────────────
    cargando:           true,
    procesando:         false,
    errorMsg:           '',
    vista:              'pos',       // 'pos' | 'agregar' | 'inventario' | 'reportes'
    turnoHora:          '',
    toastVisible:       false,
    toastError:         false,
    toastMsg:           '',
    _toastTimer:        null,

    // ── CATÁLOGO ──────────────────────────────────────────
    categorias:         [],
    _productos:         [],
    productosFiltrados: [],
    catActiva:          null,
    query:              '',

    // ── TICKET (POS) ──────────────────────────────────────
    ticket:             [],

    // ── FORMULARIO AGREGAR PRODUCTO ───────────────────────
    formProd: {
      categoria_id:  '',
      nombre:        '',
      precio_venta:  '',
      costo_compra:  '',
      stock_actual:  0,
      stock_minimo:  5,
      codigo_barras: '',
    },

    // ── REPORTE ───────────────────────────────────────────
    reporte: {
      ingresos:  0,
      unidades:  0,
      utilidad:  0,
      ventas:    0,
      detalle:   [],
    },

    // ════════════════════════════════════════════
    // INIT
    // ════════════════════════════════════════════
    async init() {
      this.turnoHora = new Date().toLocaleTimeString('es-GT', {
        hour: '2-digit', minute: '2-digit',
      });

      try {
        const [catsRes, prodsRes] = await Promise.all([
          sb.from('categorias').select('*').order('posicion'),
          sb.from('productos').select('*').eq('activo', true).order('nombre'),
        ]);

        if (catsRes.error) throw catsRes.error;
        if (prodsRes.error) throw prodsRes.error;

        this.categorias = catsRes.data ?? [];
        this._productos = (prodsRes.data ?? []).map(p => ({
          ...p,
          _searchKey: this._normalize(p.nombre),
        }));
        this.productosFiltrados = this._productos;

        // Realtime: stock updates
        await sb.removeAllChannels();
        sb.channel('stock-changes-' + Date.now())
          .on('postgres_changes',
            { event: 'UPDATE', schema: 'public', table: 'productos' },
            ({ new: u }) => {
              const i = this._productos.findIndex(p => p.id === u.id);
              if (i !== -1) {
                this._productos[i].stock_actual = u.stock_actual;
                const v = this.productosFiltrados.findIndex(p => p.id === u.id);
                if (v !== -1) this.productosFiltrados[v].stock_actual = u.stock_actual;
              }
            })
          .subscribe();

      } catch (err) {
        this.errorMsg = err?.message ?? err?.details ?? JSON.stringify(err);
        console.error('[POS] init error:', err);
      } finally {
        this.cargando = false;
      }
    },

    // ════════════════════════════════════════════
    // NAVEGACIÓN
    // ════════════════════════════════════════════
    async cambiarVista(v) {
      this.vista = v;
      if (v === 'reportes') await this.cargarReporte();
    },

    // ════════════════════════════════════════════
    // BÚSQUEDA Y FILTROS
    // ════════════════════════════════════════════
    _normalize(str) {
      return str
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '');  // elimina tildes/diacríticos
    },

    buscar() {
      // 1. Limpiamos y normalizamos lo que escribe la administradora
      const q = this._normalize(this.query.trim());

      // 2. Si el buscador está VACÍO, mostramos solo la categoría actual
      if (!q) {
        this.productosFiltrados = this.catActiva
          ? this._productos.filter(p => p.categoria_id === this.catActiva)
          : this._productos;
        return;
      }

      // 3. Si el buscador TIENE TEXTO, buscamos en TODOS los productos,
      // ignorando la categoría en la que esté actualmente.
      const tokens = q.split(/\s+/).filter(Boolean);
      
      this.productosFiltrados = this._productos.filter(p =>
        tokens.every(t => p._searchKey.includes(t))
      );
    },

    filtrarCat(catId) {
      this.catActiva = catId;
      this.query = '';
      this.productosFiltrados = catId
        ? this._productos.filter(p => p.categoria_id === catId)
        : [...this._productos];
    },

    nombreCategoria(catId) {
      return this.categorias.find(c => c.id === catId)?.nombre ?? '—';
    },

    // ════════════════════════════════════════════
    // TICKET / POS
    // ════════════════════════════════════════════
    get total() {
      return this.ticket.reduce((acc, i) => acc + Number(i.precio_venta) * i.qty, 0);
    },

    agregarItem(prod) {
      // Permite stock negativo: sin bloqueo por stock
      const existing = this.ticket.find(i => i.id === prod.id);
      if (existing) {
        existing.qty++;
      } else {
        this.ticket.push({ ...prod, qty: 1 });
      }
    },

    cambiarQty(idx, delta) {
      const item = this.ticket[idx];
      const nueva = item.qty + delta;
      if (nueva <= 0) { this.quitarItem(idx); return; }
      item.qty = nueva;
    },

    quitarItem(idx) { this.ticket.splice(idx, 1); },

    limpiarTicket() { this.ticket = []; },

    // ════════════════════════════════════════════
    // COBRAR — permite stock negativo
    // (el RPC debe tener el CHECK de stock removido
    //  o usar esta función directa si el RPC bloquea)
    // ════════════════════════════════════════════
    async cobrar() {
      if (!this.ticket.length || this.procesando) return;
      this.procesando = true;

      try {
        // Insertar venta y detalles directamente (sin RPC que valide stock)
        const totalVenta = this.total;

        const { data: venta, error: eVenta } = await sb
          .from('ventas')
          .insert({ total: totalVenta, metodo_pago: 'Efectivo' })
          .select('id')
          .single();

        if (eVenta) throw eVenta;

        const detalles = this.ticket.map(i => ({
          venta_id:        venta.id,
          producto_id:     i.id,
          cantidad:        i.qty,
          precio_unitario: Number(i.precio_venta),
        }));

        const { error: eDetalle } = await sb.from('detalle_ventas').insert(detalles);
        if (eDetalle) throw eDetalle;

        // Descontar stock (permite negativo)
        for (const item of this.ticket) {
          const { error: eStock } = await sb.rpc('descontar_stock', {
            p_producto_id: item.id,
            p_cantidad:    item.qty,
          });
          // Si no existe el RPC, actualiza directo
          if (eStock) {
            const prod = this._productos.find(x => x.id === item.id);
            const nuevoStock = (prod?.stock_actual ?? 0) - item.qty;
            await sb.from('productos')
              .update({ stock_actual: nuevoStock })
              .eq('id', item.id);
          }
        }

        // Actualizar estado local
        this.ticket.forEach(item => {
          const p = this._productos.find(x => x.id === item.id);
          if (p) p.stock_actual = p.stock_actual - item.qty;
        });
        this.buscar();
        this.limpiarTicket();
        this.toast(`✔ Venta $${totalVenta.toFixed(2)} registrada`);

      } catch (err) {
        this.toast('Error: ' + (err?.message ?? 'Fallo al registrar venta'), true);
        console.error('[POS] cobrar error:', err);
      } finally {
        this.procesando = false;
      }
    },

    // ════════════════════════════════════════════
    // AGREGAR PRODUCTO
    // ════════════════════════════════════════════
    async guardarProducto() {
      const f = this.formProd;
      if (!f.categoria_id || !f.nombre.trim() || !f.precio_venta) {
        this.toast('Completa categoría, nombre y precio', true);
        return;
      }
      this.procesando = true;
      try {
        const payload = {
          categoria_id:  f.categoria_id,
          nombre:        f.nombre.trim(),
          precio_venta:  parseFloat(f.precio_venta),
          costo_compra:  parseFloat(f.costo_compra) || 0,
          stock_actual:  parseInt(f.stock_actual) || 0,
          stock_minimo:  parseInt(f.stock_minimo) || 5,
          codigo_barras: f.codigo_barras.trim() || null,
          activo:        true,
        };

        const { data, error } = await sb.from('productos').insert(payload).select().single();
        if (error) throw error;

        // Agregar al catálogo local sin recargar
        this._productos.push({ ...data, _searchKey: this._normalize(data.nombre) });
        this._productos.sort((a, b) => a.nombre.localeCompare(b.nombre));
        this.productosFiltrados = [...this._productos];

        // Reset form
        this.formProd = {
          categoria_id: '', nombre: '', precio_venta: '',
          costo_compra: '', stock_actual: 0, stock_minimo: 5, codigo_barras: '',
        };
        this.toast('✔ Producto guardado correctamente');

      } catch (err) {
        this.toast('Error: ' + (err?.message ?? 'No se pudo guardar'), true);
        console.error('[POS] guardarProducto error:', err);
      } finally {
        this.procesando = false;
      }
    },

    // ════════════════════════════════════════════
    // INVENTARIO — editar stock
    // ════════════════════════════════════════════
    async actualizarStock(prod, nuevoValor) {
      const stock = parseInt(nuevoValor);
      if (isNaN(stock)) { this.toast('Ingresa un número válido', true); return; }

      const { error } = await sb
        .from('productos')
        .update({ stock_actual: stock })
        .eq('id', prod.id);

      if (error) {
        this.toast('Error al actualizar stock: ' + error.message, true);
        return;
      }

      // Actualizar local
      prod.stock_actual = stock;
      const pf = this.productosFiltrados.find(p => p.id === prod.id);
      if (pf) pf.stock_actual = stock;

      this.toast(`✔ Stock de "${prod.nombre}" → ${stock}`);
    },

    // ════════════════════════════════════════════
    // REPORTES
    // ════════════════════════════════════════════
    async cargarReporte() {
      this.cargando = true;
      try {
        const hoy = new Date();
        const inicio = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate()).toISOString();
        const fin    = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + 1).toISOString();

        // Ventas del día
        const { data: ventas, error: eV } = await sb
          .from('ventas')
          .select('id, total')
          .gte('fecha', inicio)
          .lt('fecha', fin);
        if (eV) throw eV;

        if (!ventas.length) {
          this.reporte = { ingresos: 0, unidades: 0, utilidad: 0, ventas: 0, detalle: [] };
          return;
        }

        const ventaIds = ventas.map(v => v.id);

        // Detalle de ventas con costo_compra
        const { data: detalles, error: eD } = await sb
          .from('detalle_ventas')
          .select('cantidad, precio_unitario, producto_id, productos(nombre, costo_compra)')
          .in('venta_id', ventaIds);
        if (eD) throw eD;

        let ingresos = 0, unidades = 0, utilidad = 0;
        const mapaProducto = {};

        detalles.forEach(d => {
          const costo    = Number(d.productos?.costo_compra ?? 0);
          const precio   = Number(d.precio_unitario);
          const cantidad = d.cantidad;
          const nombre   = d.productos?.nombre ?? '—';

          ingresos += precio * cantidad;
          unidades += cantidad;
          utilidad += (precio - costo) * cantidad;

          if (!mapaProducto[d.producto_id]) {
            mapaProducto[d.producto_id] = { nombre, cantidad: 0, precio_unitario: precio, costo_compra: costo };
          }
          mapaProducto[d.producto_id].cantidad += cantidad;
        });

        this.reporte = {
          ingresos,
          unidades,
          utilidad,
          ventas: ventas.length,
          detalle: Object.values(mapaProducto).sort((a, b) => b.cantidad - a.cantidad),
        };

      } catch (err) {
        this.toast('Error al cargar reporte: ' + (err?.message ?? ''), true);
        console.error('[POS] reporte error:', err);
      } finally {
        this.cargando = false;
      }
    },

    // ════════════════════════════════════════════
    // EXPORTAR PDF
    // ════════════════════════════════════════════
    async exportarPDF() {
      const hoy    = new Date();
      const inicio = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate()).toISOString();
      const fin    = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + 1).toISOString();

      // Obtener ventas del día
      const { data: ventas, error: eV } = await sb
        .from('ventas')
        .select('id, fecha, total, metodo_pago')
        .gte('fecha', inicio)
        .lt('fecha', fin)
        .order('fecha');

      if (eV) throw eV;
      if (!ventas.length) {
        this.toast('No hay ventas hoy para exportar', true);
        return false;
      }

      const ventaIds = ventas.map(v => v.id);
      const { data: detalles, error: eD } = await sb
        .from('detalle_ventas')
        .select('cantidad, precio_unitario, producto_id, productos(nombre, costo_compra)')
        .in('venta_id', ventaIds);

      if (eD) throw eD;

      // Agregar por producto
      const mapaProducto = {};
      detalles.forEach(d => {
        const pid    = d.producto_id;
        const precio = Number(d.precio_unitario);
        const costo  = Number(d.productos?.costo_compra ?? 0);
        if (!mapaProducto[pid]) {
          mapaProducto[pid] = {
            nombre:   d.productos?.nombre ?? '—',
            cantidad: 0,
            precio,
            costo,
            total:    0,
            utilidad: 0,
          };
        }
        mapaProducto[pid].cantidad += d.cantidad;
        mapaProducto[pid].total    += precio * d.cantidad;
        mapaProducto[pid].utilidad += (precio - costo) * d.cantidad;
      });

      const filas = Object.values(mapaProducto);
      const totalArticulos = filas.reduce((a, r) => a + r.cantidad, 0);
      const totalIngresos  = filas.reduce((a, r) => a + r.total, 0);
      const totalUtilidad  = filas.reduce((a, r) => a + r.utilidad, 0);

      // ── Construir PDF ──────────────────────────
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });

      const ROSA    = [224, 69, 123];   // #e0457b
      const PURPURA = [155, 89, 182];   // #9b59b6
      const GRIS    = [80, 50, 70];
      const GRIS_LT = [245, 240, 243];

      const fechaStr  = hoy.toLocaleDateString('es-GT', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      const horaStr   = hoy.toLocaleTimeString('es-GT', { hour: '2-digit', minute: '2-digit' });
      const archivoFecha = hoy.toISOString().slice(0, 10);

      // Encabezado — franja de color
      doc.setFillColor(...ROSA);
      doc.rect(0, 0, 216, 32, 'F');

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(18);
      doc.setFont('helvetica', 'bold');
      doc.text('Variedades Anmery', 14, 13);

      doc.setFontSize(10);
      doc.setFont('helvetica', 'normal');
      doc.text('Reporte de Cierre de Caja', 14, 21);
      doc.text(`Generado: ${fechaStr}  ${horaStr}`, 14, 28);

      // Línea decorativa
      doc.setFillColor(...PURPURA);
      doc.rect(0, 32, 216, 2, 'F');

      // Tabla de productos
      doc.autoTable({
        startY: 40,
        head: [['Producto', 'Cant.', 'P. Venta ($)', 'Costo ($)', 'Total ($)', 'Utilidad ($)']],
        body: filas.map(r => [
          r.nombre,
          r.cantidad,
          r.precio.toFixed(2),
          r.costo.toFixed(2),
          r.total.toFixed(2),
          r.utilidad.toFixed(2),
        ]),
        headStyles: {
          fillColor: PURPURA,
          textColor: [255, 255, 255],
          fontStyle: 'bold',
          fontSize: 9,
        },
        bodyStyles: {
          fontSize: 9,
          textColor: GRIS,
        },
        alternateRowStyles: { fillColor: GRIS_LT },
        columnStyles: {
          0: { cellWidth: 70 },
          1: { halign: 'center' },
          2: { halign: 'right' },
          3: { halign: 'right' },
          4: { halign: 'right', fontStyle: 'bold' },
          5: { halign: 'right', fontStyle: 'bold', textColor: [46, 196, 182] },
        },
        margin: { left: 14, right: 14 },
        theme: 'grid',
      });

      // Bloque resumen
      const y = doc.lastAutoTable.finalY + 10;

      doc.setFillColor(...GRIS_LT);
      doc.roundedRect(14, y, 188, 38, 3, 3, 'F');
      doc.setDrawColor(...ROSA);
      doc.setLineWidth(0.5);
      doc.roundedRect(14, y, 188, 38, 3, 3, 'S');

      doc.setFontSize(11);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...GRIS);
      doc.text('Resumen del Día', 20, y + 8);

      doc.setFontSize(10);
      doc.setFont('helvetica', 'normal');

      const col1 = 20, col2 = 80, col3 = 150;
      const fy   = y + 18;

      doc.setTextColor(...GRIS);
      doc.text('Artículos Vendidos:', col1, fy);
      doc.text('Ingresos Totales:', col2, fy);
      doc.text('Ganancia Neta:', col3, fy);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);

      doc.setTextColor(...PURPURA);
      doc.text(String(totalArticulos), col1, fy + 9);

      doc.setTextColor(...ROSA);
      doc.text('$' + totalIngresos.toFixed(2), col2, fy + 9);

      doc.setTextColor(46, 196, 182);
      doc.text('$' + totalUtilidad.toFixed(2), col3, fy + 9);

      // Pie de página
      doc.setFontSize(8);
      doc.setFont('helvetica', 'italic');
      doc.setTextColor(180, 160, 170);
      doc.text('Documento generado automáticamente por el sistema POS Variedades Anmery', 14, 274);

      doc.save(`Cierre_Anmery_${archivoFecha}.pdf`);
      return true;
    },

    // ════════════════════════════════════════════
    // CIERRE DE DÍA
    // ════════════════════════════════════════════
    async cierreDeDia() {
      const ok = confirm(
        '¿Estás segura de que quieres hacer el Cierre de Día?\n\n' +
        'Esto generará el PDF de cierre y eliminará las ventas de hoy del sistema.\n\n' +
        'Esta acción NO se puede deshacer.'
      );
      if (!ok) return;

      this.procesando = true;
      try {
        // 1. Generar y descargar PDF
        const exportado = await this.exportarPDF();
        if (!exportado) { this.procesando = false; return; }

        // 2. Limpiar ventas del día en Supabase
        const { data, error } = await sb.rpc('limpiar_ventas_dia');
        if (error) throw error;

        // 3. Resetear vista de reportes
        this.reporte = { ingresos: 0, unidades: 0, utilidad: 0, ventas: 0, detalle: [] };
        this.toast(`✔ Cierre completado — ${data.ventas_borradas} venta(s) archivadas en PDF`);

      } catch (err) {
        this.toast('Error en cierre: ' + (err?.message ?? ''), true);
        console.error('[POS] cierreDeDia error:', err);
      } finally {
        this.procesando = false;
      }
    },

    // ════════════════════════════════════════════
    // TOAST
    // ════════════════════════════════════════════
    toast(msg, err = false) {
      this.toastMsg     = msg;
      this.toastError   = err;
      this.toastVisible = true;
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => { this.toastVisible = false; }, 3000);
    },
  };
}
