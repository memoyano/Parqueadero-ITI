# Lee la configuración de conexión desde el entorno o el archivo .env.
import os
import psycopg
from dotenv import load_dotenv

# Cargar variables de entorno desde el archivo .env
load_dotenv()

# Abre una conexión PostgreSQL con los datos configurados para el parqueadero.
def obtener_conexion():
    return psycopg.connect(
        host=os.getenv("DB_HOST", "localhost"),
        port=os.getenv("DB_PORT", "5432"),
        dbname=os.getenv("DB_NAME","parqueadero_db"),
        user=os.getenv("DB_USER","postgres"),
        password=os.getenv("DB_PASSWORD")
    )

