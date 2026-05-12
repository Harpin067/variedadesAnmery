-- =============================================
-- VARIEDADES ANMERY — DDL + RPC
-- Ejecutar en: Supabase SQL Editor
-- =============================================

-- EXTENSIONES
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- =============================================
-- TABLA: categorias
-- =============================================
CREATE TABLE IF NOT EXISTS categorias (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  nombre     TEXT NOT NULL,
  color_ui   TEXT NOT NULL,
  icono      TEXT,
  posicion   SMALLINT DEFAULT 0
);

INSERT INTO categorias (nombre, color_ui, icono, posicion) VALUES
  ('Bebé',          '#FFB3C1', '🍼', 1),
  ('Niños',         '#AED6F1', '🧸', 2),
  ('Papelería',     '#A9DFBF', '✏️', 3),
  ('Cosmeticos',  '#F9E4B7', '💄', 4),
  ('Perfumería',    '#D7BDE2', '🌸', 5),
  ('Caballero',     '#AEB6BF', '👔', 6),
  ('Dama',          '#F1948A', '👗', 7),
  ('Fiesta',        '#F7DC6F', '🎉', 8),
  ('Detalles',      '#A3E4D7', '🎁', 9),
  ('Tecnológica',   '#85C1E9', '📱', 10);

-- =============================================
-- TABLA: productos
-- =============================================
CREATE TABLE IF NOT EXISTS productos (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  categoria_id    UUID NOT NULL REFERENCES categorias(id) ON DELETE RESTRICT,
  codigo_barras   TEXT UNIQUE,
  nombre          TEXT NOT NULL,
  precio_venta    NUMERIC(10,2) NOT NULL CHECK (precio_venta >= 0),
  costo_compra    NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (costo_compra >= 0),
  stock_actual    INTEGER NOT NULL DEFAULT 0,
  stock_minimo    INTEGER NOT NULL DEFAULT 5,
  activo          BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_productos_categoria  ON productos(categoria_id);
CREATE INDEX idx_productos_barcode    ON productos(codigo_barras) WHERE codigo_barras IS NOT NULL;
CREATE INDEX idx_productos_nombre_gin ON productos USING gin(to_tsvector('spanish', nombre));

-- =============================================
-- TABLA: ventas
-- =============================================
CREATE TABLE IF NOT EXISTS ventas (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  fecha        TIMESTAMPTZ DEFAULT NOW(),
  total        NUMERIC(10,2) NOT NULL CHECK (total >= 0),
  metodo_pago  TEXT NOT NULL CHECK (metodo_pago IN ('Efectivo','Tarjeta','Transferencia')),
  notas        TEXT
);

-- =============================================
-- TABLA: detalle_ventas
-- =============================================
CREATE TABLE IF NOT EXISTS detalle_ventas (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  venta_id         UUID NOT NULL REFERENCES ventas(id) ON DELETE CASCADE,
  producto_id      UUID NOT NULL REFERENCES productos(id) ON DELETE RESTRICT,
  cantidad         INTEGER NOT NULL CHECK (cantidad > 0),
  precio_unitario  NUMERIC(10,2) NOT NULL CHECK (precio_unitario >= 0),
  subtotal         NUMERIC(10,2) GENERATED ALWAYS AS (cantidad * precio_unitario) STORED
);

CREATE INDEX idx_detalle_venta    ON detalle_ventas(venta_id);
CREATE INDEX idx_detalle_producto ON detalle_ventas(producto_id);

-- =============================================
-- RPC: procesar_venta_completa
-- Recibe JSON payload, transacción atómica
-- =============================================
-- Payload esperado:
-- {
--   "metodo_pago": "Efectivo",
--   "notas": "",
--   "items": [
--     { "producto_id": "uuid", "cantidad": 2, "precio_unitario": 15.00 }
--   ]
-- }
-- =============================================
CREATE OR REPLACE FUNCTION procesar_venta_completa(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_venta_id    UUID;
  v_total       NUMERIC(10,2) := 0;
  v_item        JSONB;
  v_stock_ok    INTEGER;
BEGIN
  -- 1. Validar stock de todos los items ANTES de tocar nada
  FOR v_item IN SELECT * FROM jsonb_array_elements(payload->'items') LOOP
    SELECT stock_actual INTO v_stock_ok
    FROM productos
    WHERE id = (v_item->>'producto_id')::UUID
      AND activo = TRUE
    FOR UPDATE;

    IF v_stock_ok IS NULL THEN
      RAISE EXCEPTION 'Producto % no existe o está inactivo', v_item->>'producto_id';
    END IF;

    IF v_stock_ok < (v_item->>'cantidad')::INTEGER THEN
      RAISE EXCEPTION 'Stock insuficiente para producto %: disponible=%, solicitado=%',
        v_item->>'producto_id', v_stock_ok, (v_item->>'cantidad')::INTEGER;
    END IF;

    v_total := v_total + ((v_item->>'cantidad')::INTEGER * (v_item->>'precio_unitario')::NUMERIC);
  END LOOP;

  -- 2. Insertar cabecera de venta
  INSERT INTO ventas (total, metodo_pago, notas)
  VALUES (v_total, payload->>'metodo_pago', COALESCE(payload->>'notas', ''))
  RETURNING id INTO v_venta_id;

  -- 3. Insertar detalles y descontar stock
  FOR v_item IN SELECT * FROM jsonb_array_elements(payload->'items') LOOP
    INSERT INTO detalle_ventas (venta_id, producto_id, cantidad, precio_unitario)
    VALUES (
      v_venta_id,
      (v_item->>'producto_id')::UUID,
      (v_item->>'cantidad')::INTEGER,
      (v_item->>'precio_unitario')::NUMERIC
    );

    UPDATE productos
    SET stock_actual = stock_actual - (v_item->>'cantidad')::INTEGER
    WHERE id = (v_item->>'producto_id')::UUID;
  END LOOP;

  RETURN jsonb_build_object(
    'ok',       TRUE,
    'venta_id', v_venta_id,
    'total',    v_total
  );

EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$$;

-- =============================================
-- RPC: limpiar_ventas_dia
-- Elimina ventas y detalles del día actual
-- =============================================
CREATE OR REPLACE FUNCTION limpiar_ventas_dia()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_inicio  TIMESTAMPTZ := date_trunc('day', NOW());
  v_fin     TIMESTAMPTZ := date_trunc('day', NOW()) + INTERVAL '1 day';
  v_count   INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_count
  FROM ventas
  WHERE fecha >= v_inicio AND fecha < v_fin;

  DELETE FROM ventas
  WHERE fecha >= v_inicio AND fecha < v_fin;

  RETURN jsonb_build_object(
    'ok',            TRUE,
    'ventas_borradas', v_count,
    'fecha',         NOW()::DATE
  );
END;
$$;

-- =============================================
-- RLS: habilitar políticas básicas
-- =============================================
ALTER TABLE categorias     ENABLE ROW LEVEL SECURITY;
ALTER TABLE productos      ENABLE ROW LEVEL SECURITY;
ALTER TABLE ventas         ENABLE ROW LEVEL SECURITY;
ALTER TABLE detalle_ventas ENABLE ROW LEVEL SECURITY;

CREATE POLICY "auth_all" ON categorias     FOR ALL TO authenticated USING (TRUE);
CREATE POLICY "auth_all" ON productos      FOR ALL TO authenticated USING (TRUE);
CREATE POLICY "auth_all" ON ventas         FOR ALL TO authenticated USING (TRUE);
CREATE POLICY "auth_all" ON detalle_ventas FOR ALL TO authenticated USING (TRUE);
