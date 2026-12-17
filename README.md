# PARQUEADERO

Aplicación móvil Expo/React Native con API Flask y base de datos PostgreSQL.

## Contenido

- `frontend/`: aplicación móvil Expo, estilos, recursos, configuración y dependencias.
- `backend/`: API Flask, conexión PostgreSQL, script de verificación y SQL de alertas/reubicaciones.
- `parqueadero_db.sql` y `00x_*.sql`: esquema base y migraciones SQL, que deben aplicarse en orden.

## Requisitos

- Node.js y npm
- Python 3.10 o superior
- PostgreSQL
- Expo Go para prueba rápida; para GPS y notificaciones en segundo plano use una compilación de desarrollo/Android adecuada.

## Preparar backend

1. Cree una base de datos PostgreSQL llamada `parqueadero_db` (o configure otro nombre en `.env`).
2. Ejecute primero `parqueadero_db.sql` y luego, en orden, `002_visitors_layout.sql` hasta `009_reubicaciones_estacionamiento.sql` (los archivos 008 y 009 están en `backend/`).
3. En `backend/`, cree un entorno virtual e instale dependencias:

   ```bash
   python -m venv .venv
   # Windows:
   .venv\Scripts\activate
   # macOS/Linux:
   # source .venv/bin/activate
   pip install -r requirements.txt
   ```

4. Copie `.env.example` como `.env` y complete los datos locales de PostgreSQL y una clave JWT larga y aleatoria. No suba `.env` al repositorio.
5. Inicie Flask desde `backend/`:

   ```bash
   python app.py
   ```

## Preparar frontend

1. Desde `frontend/`, instale paquetes y ejecute Expo:

   ```bash
   npm ci
   npx expo start
   ```

2. En `frontend/App.js`, actualice las direcciones IP del backend para la red Wi-Fi/hotspot donde se probará. El teléfono y la computadora deben poder comunicarse por esa red.
3. `frontend/app.json` no incluye `google-services.json` para evitar publicar configuración vinculada a un proyecto Firebase. Antes de compilar Android con notificaciones push, agregue el archivo autorizado por el proyecto y configure las credenciales FCM de EAS; manténgalo fuera del repositorio si la institución así lo requiere.

## Archivos excluidos de esta copia

Se omitieron respaldos históricos, entornos virtuales, dependencias instaladas, cachés, APKs, el repositorio Git anidado del frontend, archivos `.env` y la configuración Firebase `google-services.json`. El código fuente original no se modificó.


