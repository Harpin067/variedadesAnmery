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

    // ── INVENTARIO ────────────────────────────────────────
    filtroCategoria:  '',
    ordenarBajoStock: false,

    // ── TICKET (POS) ──────────────────────────────────────
    ticket:             [],
    descuentoFijo:      0,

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
      subtotalBruto: 0,   // suma cruda sin descuentos
      ingresos:      0,   // subtotalBruto − descuentos
      unidades:      0,
      utilidadBruta: 0,   // utilidad sin restar descuentos
      utilidad:      0,   // utilidadBruta − descuentos
      ventas:        0,
      descuentos:    0,
      detalle:       [],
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

    get inventarioMostrado() {
      let lista = this.filtroCategoria
        ? this._productos.filter(p => p.categoria_id === this.filtroCategoria)
        : [...this._productos];

      if (this.ordenarBajoStock) {
        lista = lista.slice().sort((a, b) => a.stock_actual - b.stock_actual);
      }

      return lista;
    },

    // ════════════════════════════════════════════
    // TICKET / POS
    // ════════════════════════════════════════════
    get subtotal() {
      return this.ticket.reduce((acc, i) => acc + Number(i.precio_venta) * i.qty, 0);
    },
    get total() {
      return Math.max(0, this.subtotal - this.descuentoFijo);
    },

    agregarItem(prod) {
      if (prod.stock_actual <= 0) {
        this.toast('⚠️ Producto agotado, no se puede agregar', true);
        return;
      }
      const existing = this.ticket.find(i => i.id === prod.id);
      if (existing) {
        if (existing.qty >= prod.stock_actual) {
          this.toast('⚠️ Stock máximo alcanzado para "' + prod.nombre + '"', true);
          return;
        }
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

    limpiarTicket() { this.ticket = []; this.descuentoFijo = 0; },

    async eliminarProducto(id, nombre) {
      if (!confirm(`¿Estás segura de eliminar "${nombre}" del sistema?`)) return;

      const { error } = await sb
        .from('productos')
        .update({ activo: false })
        .eq('id', id);

      if (error) {
        this.toast(`❌ Error al eliminar: ${error.message}`, true);
        return;
      }

      this._productos        = this._productos.filter(p => p.id !== id);
      this.productosFiltrados = this.productosFiltrados.filter(p => p.id !== id);
      this.toast(`🗑️ "${nombre}" eliminado del sistema.`);
    },

    aplicarDescuento() {
      const raw = prompt('Ingrese la cantidad a descontar en dólares ($):');
      if (raw === null) return;
      const monto = parseFloat(raw);
      if (isNaN(monto) || monto < 0) {
        alert('Valor inválido. Ingrese un número positivo.');
        return;
      }
      if (monto > this.subtotal) {
        alert(`El descuento ($${monto.toFixed(2)}) no puede superar el subtotal ($${this.subtotal.toFixed(2)}).`);
        return;
      }
      this.descuentoFijo = monto;
    },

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
          .insert({ total: totalVenta, metodo_pago: 'Efectivo', descuento_aplicado: this.descuentoFijo })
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
          .select('id, total, descuento_aplicado')
          .gte('fecha', inicio)
          .lt('fecha', fin);
        if (eV) throw eV;

        if (!ventas.length) {
          this.reporte = {
            subtotalBruto: 0, ingresos: 0, unidades: 0,
            utilidadBruta: 0, utilidad: 0, ventas: 0, descuentos: 0, detalle: [],
          };
          return;
        }

        const ventaIds   = ventas.map(v => v.id);
        const totalDescuentosHoy = ventas.reduce((a, v) => a + Number(v.descuento_aplicado ?? 0), 0);

        // Detalle de ventas con costo_compra
        const { data: detalles, error: eD } = await sb
          .from('detalle_ventas')
          .select('cantidad, precio_unitario, producto_id, productos(nombre, costo_compra)')
          .in('venta_id', ventaIds);
        if (eD) throw eD;

        let subtotalBruto = 0, unidades = 0, utilidadBruta = 0;
        const mapaProducto = {};

        detalles.forEach(d => {
          const costo    = Number(d.productos?.costo_compra ?? 0);
          const precio   = Number(d.precio_unitario);
          const cantidad = d.cantidad;
          const nombre   = d.productos?.nombre ?? '—';

          subtotalBruto += precio * cantidad;
          unidades      += cantidad;
          utilidadBruta += (precio - costo) * cantidad;

          if (!mapaProducto[d.producto_id]) {
            mapaProducto[d.producto_id] = { nombre, cantidad: 0, precio_unitario: precio, costo_compra: costo };
          }
          mapaProducto[d.producto_id].cantidad += cantidad;
        });

        this.reporte = {
          subtotalBruto,
          ingresos:      subtotalBruto - totalDescuentosHoy,
          unidades,
          utilidadBruta,
          utilidad:      utilidadBruta - totalDescuentosHoy,
          ventas:        ventas.length,
          descuentos:    totalDescuentosHoy,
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

      const { data: ventas, error: eV } = await sb
        .from('ventas')
        .select('id, fecha, total, metodo_pago, descuento_aplicado')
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

      // ── Agregar por producto ───────────────────
      const mapaProducto = {};
      detalles.forEach(d => {
        const pid    = d.producto_id;
        const precio = Number(d.precio_unitario);
        const costo  = Number(d.productos?.costo_compra ?? 0);
        if (!mapaProducto[pid]) {
          mapaProducto[pid] = {
            nombre: d.productos?.nombre ?? '—',
            cantidad: 0, precio, costo, subtotal: 0, utilidad: 0,
          };
        }
        mapaProducto[pid].cantidad += d.cantidad;
        mapaProducto[pid].subtotal += precio * d.cantidad;
        mapaProducto[pid].utilidad += (precio - costo) * d.cantidad;
      });

      const filas            = Object.values(mapaProducto);
      const totalArticulos   = filas.reduce((a, r) => a + r.cantidad, 0);
      const subtotalBruto    = filas.reduce((a, r) => a + r.subtotal, 0);
      const utilidadBruta    = filas.reduce((a, r) => a + r.utilidad, 0);
      const totalDescuentos  = ventas.reduce((a, v) => a + Number(v.descuento_aplicado ?? 0), 0);
      const ingresoNeto      = subtotalBruto - totalDescuentos;
      const gananciaNeta     = utilidadBruta - totalDescuentos;

      // ── Paleta de colores ──────────────────────
      const ROSA       = [224, 69, 123];    // #e0457b
      const ROSA_LT    = [255, 179, 193];   // #FFB3C1
      const PURPURA    = [155, 89, 182];    // #9b59b6
      const TEAL       = [46, 196, 182];    // #2ec4b6
      const NARANJA    = [230, 126, 34];    // descuentos
      const ROJO       = [192, 57, 43];
      const GRIS_OSC   = [58, 37, 53];      // --text
      const GRIS_LT    = [255, 248, 248];   // --bg

      const fechaStr     = hoy.toLocaleDateString('es-GT', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      const horaStr      = hoy.toLocaleTimeString('es-GT', { hour: '2-digit', minute: '2-digit' });
      const archivoFecha = hoy.toISOString().slice(0, 10);

      // ── Construir PDF ──────────────────────────
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
      const PW  = 216; // ancho carta en mm

      // Franja de cabecera
      doc.setFillColor(...ROSA);
      doc.rect(0, 0, PW, 34, 'F');

      doc.setTextColor(255, 255, 255);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(20);
      doc.text('Variedades Anmery', 14, 14);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.text('REPORTE DE CIERRE DE CAJA', 14, 21);
      doc.text(`Fecha: ${fechaStr}   Hora: ${horaStr}`, 14, 27);
      doc.text(`Transacciones del día: ${ventas.length}   Artículos despachados: ${totalArticulos}`, 14, 32);

      // Línea acento
      doc.setFillColor(...PURPURA);
      doc.rect(0, 34, PW, 1.5, 'F');

      // ── Tabla de productos ─────────────────────
      doc.autoTable({
        startY: 40,
        head: [['Producto', 'Cant.', 'P. Venta', 'Costo', 'Subtotal', 'Utilidad']],
        body: filas.map(r => [
          r.nombre,
          r.cantidad,
          '$' + r.precio.toFixed(2),
          '$' + r.costo.toFixed(2),
          '$' + r.subtotal.toFixed(2),
          '$' + r.utilidad.toFixed(2),
        ]),
        headStyles: {
          fillColor: ROSA_LT,
          textColor: GRIS_OSC,
          fontStyle: 'bold',
          fontSize:  9,
          halign:    'center',
        },
        bodyStyles: {
          fontSize:  9,
          textColor: GRIS_OSC,
        },
        alternateRowStyles: { fillColor: GRIS_LT },
        columnStyles: {
          0: { cellWidth: 68 },
          1: { halign: 'center',  fontStyle: 'bold' },
          2: { halign: 'right' },
          3: { halign: 'right',   textColor: [140, 100, 120] },
          4: { halign: 'right',   fontStyle: 'bold' },
          5: { halign: 'right',   fontStyle: 'bold', textColor: TEAL },
        },
        margin: { left: 14, right: 14 },
        theme: 'grid',
        tableLineColor: [230, 210, 220],
        tableLineWidth: 0.2,
      });

      // ── Bloque de resumen financiero ───────────
      // Construir filas del resumen como mini-tabla alineada a la derecha
      const yBase  = doc.lastAutoTable.finalY + 8;
      const LBL_X  = 118;   // columna etiqueta (alineada a la derecha)
      const VAL_X  = 202;   // columna valor (pegada al margen derecho)
      const ROW_H  = 8;

      // Fondo del bloque
      const bloqueH = totalDescuentos > 0 ? 46 : 36;
      doc.setFillColor(250, 244, 247);
      doc.setDrawColor(...ROSA);
      doc.setLineWidth(0.4);
      doc.roundedRect(110, yBase, 92, bloqueH, 2, 2, 'FD');

      // Título del bloque
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(...PURPURA);
      doc.text('RESUMEN FINANCIERO', LBL_X, yBase + 6);

      // Línea separadora bajo el título
      doc.setDrawColor(...PURPURA);
      doc.setLineWidth(0.3);
      doc.line(LBL_X, yBase + 7.5, VAL_X, yBase + 7.5);

      // Helper para imprimir una fila etiqueta / valor
      const filaResumen = (label, valor, rowIndex, colorValor) => {
        const y = yBase + 14 + rowIndex * ROW_H;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        doc.setTextColor(...GRIS_OSC);
        doc.text(label, LBL_X, y);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(...colorValor);
        doc.text(valor, VAL_X, y, { align: 'right' });
      };

      filaResumen('Subtotal Bruto:',        '$' + subtotalBruto.toFixed(2),   0, GRIS_OSC);

      if (totalDescuentos > 0) {
        filaResumen('Descuentos Otorgados:', '- $' + totalDescuentos.toFixed(2), 1, ROJO);
        // Línea en el centro del hueco entre fila 1 (y+22) y fila 2 (y+30) → y+26
        const yDiv = yBase + 14 + 1 * ROW_H + (ROW_H / 2);
        doc.setDrawColor(200, 180, 190);
        doc.setLineWidth(0.2);
        doc.line(LBL_X, yDiv, VAL_X, yDiv);
        filaResumen('Ingreso Total Neto:',  '$' + ingresoNeto.toFixed(2),  2, ROSA);
        filaResumen('Ganancia Neta Real:',  '$' + gananciaNeta.toFixed(2), 3, TEAL);
      } else {
        // Línea en el centro del hueco entre fila 0 (y+14) y fila 1 (y+22) → y+18
        const yDiv = yBase + 14 + 0 * ROW_H + (ROW_H / 2);
        doc.setDrawColor(200, 180, 190);
        doc.setLineWidth(0.2);
        doc.line(LBL_X, yDiv, VAL_X, yDiv);
        filaResumen('Ingreso Total Neto:',  '$' + ingresoNeto.toFixed(2),  1, ROSA);
        filaResumen('Ganancia Neta Real:',  '$' + gananciaNeta.toFixed(2), 2, TEAL);
      }

      // ── Pie de página ──────────────────────────
      doc.setFontSize(7.5);
      doc.setFont('helvetica', 'italic');
      doc.setTextColor(180, 150, 165);
      doc.text(
        'Documento generado automáticamente por el sistema POS · Variedades Anmery',
        PW / 2, 274, { align: 'center' }
      );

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
        this.reporte = { subtotalBruto: 0, ingresos: 0, unidades: 0, utilidadBruta: 0, utilidad: 0, ventas: 0, descuentos: 0, detalle: [] };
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
