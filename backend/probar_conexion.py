# Script manual para confirmar que las credenciales y PostgreSQL permiten conectarse.
from database import obtener_conexion

try:
    with obtener_conexion() as conexion:
        with conexion.cursor() as cursor:
            cursor.execute("SELECT current_database(), version();")
            resultado = cursor.fetchone()
            if resultado is not None:
                print("Conexión exitosa a la base de datos.")
                print(f"Base de datos: {resultado[0]}")
                print(f"Versión de PostgreSQL: {resultado[1]}")
            else:
                print("No se pudo establecer la conexión a la base de datos.")
                print("Detalle: respuesta vacía de la base de datos.")
except Exception as exc:
    print("No se pudo establecer la conexión a la base de datos.")
    print(f"Detalle: {exc}")
