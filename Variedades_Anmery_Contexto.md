# Documento de Arquitectura y Estrategia: Variedades Anmery - POS Dinámico

## 1. Visión General y Contexto
"Variedades Anmery" requiere un sistema web progresivo (PWA) híbrido que funcionará como Punto de Venta (POS) en mostrador, Gestor de Inventario y, en una segunda fase, como catálogo VIP interactivo con gamificación.

**RESTRICCIÓN CRÍTICA DE HARDWARE (El Cuello de Botella):**
El sistema está diseñado para ejecutarse de forma ininterrumpida en una **Lenovo Tab M10 HD** con las siguientes especificaciones:
*   Resolución: 1280x800 (Uso principal en horizontal/Landscape).
*   RAM: **2GB RAM**. (Prohibido el uso de Virtual DOM pesados que causen memory leaks).
*   Procesador: MediaTek Helio P22T.

## 2. Stack Tecnológico Definido
Para garantizar fluidez y evitar cierres por *Out-of-Memory* (OOM) en el navegador, se utilizará un stack "Serverless y Ligero":
*   **Frontend:** HTML5, CSS3 puro (variables CSS para temas) y **Alpine.js**. Alpine proporciona reactividad directa en el DOM sin el peso de React/Angular.
*   **Backend & Base de Datos:** **Supabase** (PostgreSQL). Actuará como BaaS. Se alojará en la región US-East para garantizar latencia de milisegundos hacia Centroamérica.
*   **Hosting Frontend:** **Vercel** o Cloudflare Pages.
*   **Módulo 3D/RA (Fase 2):** `<model-viewer>` de Google. Delega el renderizado al Scene Viewer nativo de Android.

## 3. Fases del Proyecto y Módulos Core

### FASE 1: Core Operativo (Inventario y POS Offline-First)
El sistema debe permitir registrar ventas en 3 toques y descontar stock transaccionalmente.
*   **Categorías de Negocio Estrictas:** Bebe, Niños, Papeleria, Cosmetologia, Perfumeria, Caballero, Dama, Fiesta, Detalles, Tecnológica.
*   **Diseño POS Asimétrico (UI/UX):** 70% de la pantalla (izq) muestra una cuadrícula de categorías/productos. 30% (der) muestra el "Ticket/Carrito" actual.
*   **Manejo de Estado Local:** El catálogo se precarga en la memoria de la tablet al iniciar el turno. La búsqueda es local (Fuzzy search) para respuesta instantánea.

### FASE 2: Crecimiento y Marketing (CMO)
*   **Gamificación:** Registro de clientes VIP por WhatsApp. Sistema de niveles que otorga puntos por compras.
*   **Catálogo RA:** Visualización de productos top (ej. arreglos, tazas) en 3D antes de la compra.

## 4. Arquitectura de Base de Datos (Supabase / PostgreSQL)

Para evitar anomalías financieras e inventarios en negativo, se requiere integridad referencial estricta.

**Esquema Principal:**
Tabla categorias:

    id (UUID, Primary Key)

    nombre (Text) -> (Bebé, Niños, Papelería, Cosmetología, Perfumería, Caballero, Dama, Fiesta, Detalles, Tecnológica).

    color_ui (Text) -> Código Hexadecimal. Vital para la interfaz táctil rápida.

Tabla productos:

    id (UUID, Primary Key)

    codigo_barras (Text, Unique, Nullable) -> Para futuras expansiones con lector.

    categoria_id (Foreign Key -> categorias.id)

    nombre (Text)

    precio_venta (Decimal)

    costo_compra (Decimal) -> Oculto en el POS, usado para calcular márgenes de ganancia en reportes.

    stock_actual (Integer)

    stock_minimo (Integer) -> Alerta visual en UI cuando queden pocas unidades.

Tabla ventas:

    id (UUID, Primary Key)

    fecha (Timestamptz)

    total (Decimal)

    metodo_pago (Efectivo, Tarjeta, Transferencia)

Tabla detalle_ventas:

    id (UUID, Primary Key)

    venta_id (Foreign Key -> ventas.id)

    producto_id (Foreign Key -> productos.id)

    cantidad (Integer)

    precio_unitario (Decimal)

**Patrón de Transacción (RPC):**
Las ventas NO se insertan haciendo múltiples peticiones desde el frontend. Se creará una función en PostgreSQL (Stored Procedure/RPC) llamada `procesar_venta_completa(json_payload)` que recibe el ticket entero, descuenta el stock de `productos` y crea la `venta` y `detalle_ventas` en una sola transacción atómica a nivel de base de datos.
